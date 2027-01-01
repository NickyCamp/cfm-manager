// Holiday redemptions, phase 3: /redemptionchannels, /redemptionupdate and the posts that follow what happens on the site. The real
// database adapters (redemptionDb, redemptionPostDb, grantQueueDb) run against a small in-memory client, and Discord is a fake that keeps
// its channels and messages. No network, no database; every id and name is made up.
import { test } from "node:test";
import assert from "node:assert/strict";
import { isDeepStrictEqual } from "node:util";
import { discordWorld, smallLeague } from "./fixtures/discordWorld";
import { NOT_ADMIN } from "../src/lib/discord/admin";
import { redemptionChannelsCmd, type SetupDeps } from "../src/lib/discord/redemptionChannels";
import { grantQueueEnv, redemptionEventChoices, redemptionUpdateCmd, type TapDeps, type UpdateDeps } from "../src/lib/discord/redemptionCommands";
import { channelsOf, GRANT_QUEUE_IDS, leftoverPosts, removeLeftoverPosts, postDatePassed, postEvent, realPostDeps, redrawUsePosts, refreshGrantPost, refreshLiveEvents, splitMessages, type PostDeps } from "../src/lib/discord/redemptionTracker";
import { queueCancelGate, queueTap, refreshQueueMessage, type QueueMsgDeps } from "../src/lib/discord/storeQueue";
import { rowOf } from "../src/lib/store/queueDb";
import { redrawStoreOthers } from "../src/lib/store/queueSite";
import { viewOf } from "../src/lib/store/queueText";
import { COMMANDS } from "../src/lib/discord/commands";
import type { LinkedLeague } from "../src/lib/discord/links";
import type { ComponentInteraction } from "../src/lib/discord/marketButtons";
import { publishAndPost, redeem, unpublishEvent } from "../src/lib/redemptions/actions";
import { grantQueueDb, redemptionDb, redemptionPostDb } from "../src/lib/redemptions/db";
import { LOCK_UNREAD } from "../src/lib/discord/lock";
import type { Leftovers } from "../src/lib/redemptions/types";
import { deleteAndUnpost } from "../src/lib/redemptions/site";
import { afterEventChanged, afterEventDeleted, afterGrantApplied, afterGrantCancelled, afterGrantUse, afterPick, afterPickCancelled } from "../src/lib/redemptions/hooks";
import { siteGrantQueue, type GrantQueueSiteDeps } from "../src/lib/redemptions/site";
import type { RedemptionChannels } from "../src/lib/redemptions/types";

const LEAGUE = "league-a";
const GUILD = "900000000000000001";
const BOT = "900000000000000099";
const ME = "100000000000000001";
const ADMIN = "100000000000000009";
const NOW = new Date("2026-12-24T12:00:00.000Z");
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const EVENT = uuid(1), OPTION_A = uuid(2), OPTION_B = uuid(3), ITEM_STEROID = uuid(4), ITEM_SPECIAL = uuid(5), ITEM_OTA = uuid(6);
const rid = (n: number) => `abcdef0123456789${String(n).padStart(4, "0")}`;

type Row = Record<string, unknown>;

// ---------- the database ----------

/** Supabase's query builder, as far as these reads and writes use it, over rows in memory. */
function fakeClient(tables: Record<string, Row[]>) {
  let ids = 500;
  const from = (table: string) => {
    const rows = (tables[table] ??= []);
    const tests: ((r: Row) => boolean)[] = [];
    let change: Row | null = null, added: Row | null = null, removing = false, window: [number, number] | null = null;
    const sorts: { col: string; asc: boolean }[] = [];
    const run = () => {
      if (added) {
        const row = { id: uuid(++ids), status: "active", redeemed_at: NOW.toISOString(), log_message_id: null, ...structuredClone(added) };
        rows.push(row);
        return { data: null, count: null, error: null };
      }
      let hit = rows.filter((r) => tests.every((t) => t(r)));
      if (removing) for (const r of hit) rows.splice(rows.indexOf(r), 1);
      if (change) hit.forEach((r) => Object.assign(r, structuredClone(change!)));
      for (const s of [...sorts].reverse()) hit = [...hit].sort((a, b) => String(a[s.col] ?? "").localeCompare(String(b[s.col] ?? "")) * (s.asc ? 1 : -1));
      if (window) hit = hit.slice(window[0], window[1] + 1);
      return { data: structuredClone(hit), count: hit.length, error: null };
    };
    const q = {
      select: () => q,
      insert: (row: Row) => { added = row; return q; },
      update: (patch: Row) => { change = patch; return q; },
      delete: () => { removing = true; return q; },
      eq: (col: string, v: unknown) => { tests.push((r) => (r[col] && typeof r[col] === "object" ? isDeepStrictEqual(r[col], JSON.parse(String(v))) : r[col] === v)); return q; },
      is: (col: string, v: unknown) => { tests.push((r) => (r[col] ?? null) === v); return q; },
      in: (col: string, list: unknown[]) => { tests.push((r) => list.includes(r[col])); return q; },
      not: (col: string) => { tests.push((r) => r[col] != null); return q; },
      order: (col: string, o?: { ascending?: boolean }) => { sorts.push({ col, asc: o?.ascending !== false }); return q; },
      range: (a: number, b: number) => { window = [a, b]; return q; },
      limit: (n: number) => { window = [0, n - 1]; return q; },
      maybeSingle: async () => { const r = run(); return { data: r.data?.[0] ?? null, error: r.error }; },
      then: (done: (x: ReturnType<typeof run>) => unknown) => Promise.resolve(run()).then(done),
    };
    return q;
  };
  const rpc = async (name: string, args: { p_event: string }) => {
    assert.equal(name, "redemption_unpublish_event");
    if (tables.redemptions.some((r) => r.event_id === args.p_event)) return { data: "redeemed", error: null };
    Object.assign(tables.redemption_events.find((e) => e.id === args.p_event)!, { published_at: null });
    return { data: "ok", error: null };
  };
  return () => ({ from, rpc }) as never;
}

const item = (id: string, position: number, grant_key: string, label: string, qty: number) => ({ id, position, grant_key, label, qty, special: null });
const eventRow = (over: Row = {}): Row => ({
  league_id: LEAGUE, id: EVENT, title: "Holiday Redemption", opens_at: "2026-12-24T05:00:00.000Z", closes_at: "2027-01-08T04:59:00.000Z", use_by: null,
  published_at: null, info_message_ids: null,
  redemption_options: [
    { id: OPTION_A, position: 1, label: "Option A", redemption_option_items: [item(ITEM_STEROID, 1, "steroid", "Steroid", 2)] },
    { id: OPTION_B, position: 2, label: "Option B", redemption_option_items: [item(ITEM_SPECIAL, 1, "special:mini_or_bulk", "Mini Steroid / Special Bulk", 3), item(ITEM_OTA, 2, "ota_xl", "OTA-XL", 5)] },
  ],
  ...over,
});

const grantRow = (n: number, pickId: string, over: Row = {}): Row => ({
  league_id: LEAGUE, message_id: `grant:${rid(n)}`, event_id: EVENT, redemption_id: pickId, option_item_id: ITEM_STEROID, discord_user_id: ME,
  grant_key: "steroid", item_key: "steroid", raw_name: "Steroid", qty: 1, carried: false, used_at: NOW.toISOString(), source: "site",
  details: { players: [{ id: "77", name: "Alex Example", position: "QB" }], choice: "thp" }, status: "pending", needs_review: false, review_note: null,
  applied_by: null, applied_at: null, queue_message_id: null, completed_message_id: null, log_message_id: null, before_snapshot: null, verify_state: null, ...over,
});

// ---------- Discord ----------

type Chan = { id: string; name: string; type: number; parent_id?: string | null; position?: number };
type Msg = { channel: string; content: string; components?: { components: { custom_id: string; label: string }[] }[]; allowed_mentions: { parse: string[]; users?: string[] }; /** The attached pictures' names. */ files: string[] };
type Call = { method: string; path: string; body?: Row };

function fakeDiscord(start: Chan[] = []) {
  const chans = start.map((c) => ({ ...c }));
  const messages = new Map<string, Msg>();
  const calls: Call[] = [];
  let next = 7000000000000;
  /** uploads: refused. unanswered: a new picture gets no answer, having arrived or not. edits: the status an edit of a picture gets. */
  const down = { on: false, uploads: false, unanswered: null as "arrived" | "lost" | null, edits: 0, deletes: 0, reading: false };
  const reply = (status: number, data: unknown = {}) => ({ ok: status >= 200 && status < 300, status, data: data as Row });
  const dc = async (method: string, path: string, body?: unknown, files?: { filename: string }[]) => {
    const b = body as Row | undefined;
    calls.push({ method, path, body: b });
    if (down.on) throw new Error("discord is down");
    if (/^\/guilds\/\d+\/channels$/.test(path)) {
      if (method === "GET") return reply(200, chans as unknown as Row);
      const c: Chan = { id: String(++next), name: String(b?.name), type: Number(b?.type), parent_id: (b?.parent_id as string) ?? null };
      chans.push(c);
      return reply(200, { id: c.id });
    }
    if (path === "/users/@me") return reply(200, { id: BOT });
    const list = /^\/channels\/([^/]+)\/messages\?limit=\d+$/.exec(path);
    if (list) {
      if (down.reading) return reply(403);
      return reply(200, [...messages].filter(([, x]) => x.channel === list[1]).reverse()
        .map(([id, x]) => ({ id, content: x.content, author: { id: BOT }, attachments: x.files.map((filename) => ({ filename })) })));
    }
    const m = /^\/channels\/([^/]+)\/messages(?:\/([^/]+))?$/.exec(path);
    if (m) {
      const [, channel, id] = m;
      if (files?.length && down.uploads) return reply(403, { code: 50013 });
      const sent = files?.map((f) => f.filename);
      if (method === "POST") {
        const unanswered = sent ? down.unanswered : null;
        if (unanswered === "lost") return reply(0);
        const made = String(++next);
        messages.set(made, { ...(b as Omit<Msg, "channel" | "files">), channel, files: sent ?? [] });
        return unanswered ? reply(0) : reply(200, { id: made });
      }
      if (messages.get(id)?.channel !== channel) return reply(404);
      if (method === "PATCH" && sent && down.edits) return reply(down.edits);
      if (method === "DELETE" && down.deletes) return reply(down.deletes);
      if (method === "DELETE") messages.delete(id);
      else messages.set(id, { ...messages.get(id)!, ...(b as Partial<Msg>), ...(sent ? { files: sent } : b && "attachments" in b ? { files: [] } : {}) });
      return reply(200);
    }
    return reply(200);
  };
  const inChannel = (channel: string) => [...messages].filter(([, m]) => m.channel === channel).map(([id, m]) => ({ id, ...m }));
  return { chans, messages, calls, dc, inChannel, down, mark: () => calls.length };
}

const CFG: RedemptionChannels = {
  guildId: GUILD, infoChannelId: "C-info", logChannelId: "C-log", trackerChannelId: "C-track", completedChannelId: "C-done", queueChannelId: "C-queue",
};

function world(o: { events?: Row[]; cfg?: RedemptionChannels | null } = {}) {
  const tables: Record<string, Row[]> = { redemption_events: o.events ?? [eventRow()], redemptions: [], redemption_uses: [], store_uses: [] };
  const client = fakeClient(tables);
  const discord = fakeDiscord();
  const logs: string[] = [];
  /** What each picture drawn would show: the event as it was then. */
  const drawn: { title: string; leagueName: string }[] = [];
  const picture = { broken: false };
  const cfg = o.cfg === undefined ? CFG : o.cfg;
  /** The league's settings, for the posts of deleted events still to remove. `down`: they can't be read or saved. */
  const held = { settings: {} as Record<string, unknown>, down: false };
  const deps: PostDeps = {
    leftovers: (leagueId, change) => leftoverPosts(leagueId, change, async (_l, mutate) => {
      if (held.down) return { ok: false, changed: false, settings: null, error: "Couldn't read the league's settings." };
      const next = mutate(structuredClone(held.settings));
      if (next) held.settings = next;
      return { ok: true, changed: Boolean(next), settings: held.settings };
    }),
    channels: async () => (cfg ? { slug: "test", name: "Test League", cfg } : null),
    draw: async (event, opts) => {
      if (picture.broken) return undefined;
      drawn.push({ title: event.title, ...opts });
      return { data: Buffer.alloc(2000), filename: "redemption.png", contentType: "image/png" };
    },
    db: () => redemptionPostDb(LEAGUE, client),
    dc: discord.dc as PostDeps["dc"],
    serial: (_l, work) => work(),
    base: "https://example.test",
    now: () => NOW,
    log: (m) => logs.push(m),
  };
  const db = redemptionDb(LEAGUE, client);
  const update: UpdateDeps = { db: async () => db, live: (l) => refreshLiveEvents(l, deps), now: () => NOW };
  // posting needs an advance deadline; the tests here are about an event already live on calendar dates, so it has one only while it is posted
  const publish = async () => {
    const row = tables.redemption_events[0];
    row.use_by_super_bowl = true;
    try { return await publishAndPost(db, NOW, { eventId: EVENT, by: ADMIN }, (eventId) => { delete row.use_by_super_bowl; return postEvent(LEAGUE, eventId, deps); }); }
    finally { delete row.use_by_super_bowl; }
  };
  const pick = async (member = ME, option = OPTION_A) => {
    assert.ok((await redeem(db, NOW, { discordId: member, eventId: EVENT, optionId: option })).ok);
    await afterPick({ leagueId: LEAGUE, eventId: EVENT, discordId: member }, deps);
    return String(tables.redemptions.find((r) => r.discord_user_id === member && r.status === "active")!.id);
  };
  const use = async (n: number, pickId: string, over: Row = {}) => {
    tables.redemption_uses.push(grantRow(n, pickId, over));
    await afterGrantUse({ leagueId: LEAGUE, messageId: `grant:${rid(n)}` }, deps);
    return tables.redemption_uses.at(-1)!;
  };
  const tapDeps: TapDeps = {
    leagueId: async () => LEAGUE,
    db: async () => grantQueueDb(LEAGUE, client),
    done: (what, e) => (what === "applied" ? afterGrantApplied(e, deps) : afterGrantCancelled(e, deps)),
    now: () => NOW,
  };
  const only = (channel: string) => { const all = discord.inChannel(channel); assert.equal(all.length, 1, `one message in ${channel}`); return all[0]; };
  return { tables, client, discord, deps, db, logs, drawn, picture, held, update, publish, pick, use, tapDeps, only };
}

const tap = (custom_id: string, over: Row = {}) => ({ type: 3, guild_id: GUILD, member: { user: { id: ADMIN, username: "a" }, roles: [] }, data: { custom_id, ...over } }) as unknown as ComponentInteraction;
const buttons = (m: { components?: Msg["components"] }) => (m.components ?? []).flatMap((r) => r.components.map((c) => c.custom_id));

// ---------- /redemptionchannels ----------

function setup(chans: Chan[]) {
  const discord = fakeDiscord(chans);
  const lg: LinkedLeague = { id: LEAGUE, slug: "test", name: "Test", is_public: true, settings: { discord: { guildId: GUILD } } };
  const deps: SetupDeps = {
    dc: discord.dc as never,
    lock: async () => [{ id: GUILD, type: 0, allow: "0", deny: String(BigInt(1) << BigInt(11)) }, { id: BOT, type: 1, allow: String((BigInt(1) << BigInt(10)) | (BigInt(1) << BigInt(11))), deny: "0" }],
    league: async () => lg,
    save: async (_id, cfg) => { lg.settings.redemption = cfg; return { ok: true }; },
    serial: (_id, _busy, work) => work(),
  };
  return { discord, lg, run: () => redemptionChannelsCmd("test", deps) };
}
const SERVER: Chan[] = [
  { id: "10", name: "Admin", type: 4 },
  { id: "11", name: "admin-redemptions", type: 0, parent_id: "10", position: 1 },
  { id: "12", name: "store", type: 0, parent_id: "10", position: 2 },
];

test("/redemptionchannels makes the category, four read-only channels and #spins once, adopts #admin-redemptions untouched and posts nothing", async () => {
  const s = setup(SERVER);
  const first = await s.run();
  const made = s.discord.calls.filter((c) => c.method === "POST");
  assert.deepEqual(made.map((c) => c.body!.name), ["Redemption", "redemption-info", "redemption-log", "redemption-tracker", "redemption-completed", "spins"]);
  assert.ok(made.slice(1).every((c) => Array.isArray(c.body!.permission_overwrites)), "never made without its own permissions");
  const cfg = s.lg.settings.redemption as RedemptionChannels;
  assert.equal(cfg.queueChannelId, "11");
  assert.equal(channelsOf(s.lg)?.cfg.infoChannelId, cfg.infoChannelId);
  assert.match(first, /<#11>/);
  assert.match(first, /Nothing about any event was posted/);
  assert.doesNotMatch(first, /Holiday/);

  const again = s.discord.mark();
  const second = await s.run();
  const calls = s.discord.calls.slice(again);
  assert.equal(calls.filter((c) => c.method === "POST").length, 0, "nothing is made twice");
  assert.match(second, /already there/);
  assert.deepEqual(s.lg.settings.redemption, cfg);
  // the admins' channel and the server's #store channel are never written to, and no message is posted anywhere
  assert.ok(!s.discord.calls.some((c) => c.path === "/channels/11" || c.path === "/channels/12"));
  assert.ok(!s.discord.calls.some((c) => c.path.includes("/messages")));
  assert.deepEqual(s.discord.chans.find((c) => c.id === "11"), SERVER[1]);
});

test("/redemptionchannels without #admin-redemptions says so and sets up the rest; another server's ids aren't used", async () => {
  const s = setup([]);
  const reply = await s.run();
  assert.match(reply, /couldn't find #admin-redemptions/);
  const cfg = s.lg.settings.redemption as RedemptionChannels;
  assert.equal(cfg.queueChannelId, undefined);
  assert.ok(cfg.infoChannelId && cfg.trackerChannelId);
  assert.equal(s.discord.chans.filter((c) => c.name === "admin-redemptions").length, 0, "the bot never makes it");
  s.lg.settings.discord = { guildId: "900000000000000002" };
  assert.equal(channelsOf(s.lg), null);
});

// ---------- #spins (Nick, 2026-12-29) ----------

const posts = (s: ReturnType<typeof setup>) => s.discord.calls.filter((c) => c.method === "POST" && c.path === `/guilds/${GUILD}/channels`);
const spinsPosts = (s: ReturnType<typeof setup>) => posts(s).filter((c) => c.body!.name === "spins");
type Ow = { id: string; type: number; allow: string; deny: string };
const TALK = (BigInt(1) << BigInt(11)) | (BigInt(1) << BigInt(16)), VIEW = BigInt(1) << BigInt(10);

test("#spins is made in the Redemption category, writable by everyone who sees it, and nothing is posted in it", async () => {
  const s = setup([]);
  const reply = await s.run();
  const cfg = s.lg.settings.redemption as RedemptionChannels;
  const [made] = spinsPosts(s);
  assert.equal(spinsPosts(s).length, 1);
  assert.equal(made.body!.parent_id, cfg.categoryId);
  const everyone = (made.body!.permission_overwrites as Ow[]).find((o) => o.id === GUILD)!;
  assert.equal(BigInt(everyone.allow) & TALK, TALK, "can send and read");
  assert.equal(BigInt(everyone.deny) & TALK, BigInt(0));
  assert.ok(cfg.spinsChannelId && reply.includes(`<#${cfg.spinsChannelId}>`));
  assert.match(reply, /bot posts nothing in it/);
  assert.ok(!s.discord.calls.some((c) => c.path.startsWith(`/channels/${cfg.spinsChannelId}`)));
});

test("#spins keeps the category's permissions: a role that sees it may talk, one it is hidden from stays hidden", async () => {
  const s = setup([{ id: "20", name: "Redemption", type: 4, permission_overwrites: [
    { id: GUILD, type: 0, allow: "0", deny: String(VIEW | TALK) },
    { id: "55", type: 0, allow: String(VIEW), deny: String(TALK) },
    { id: "66", type: 0, allow: "0", deny: String(TALK) },
  ] } as Chan]);
  await s.run();
  const ows = spinsPosts(s)[0].body!.permission_overwrites as Ow[];
  const of = (id: string) => { const o = ows.find((x) => x.id === id)!; return [BigInt(o.allow), BigInt(o.deny)]; };
  assert.deepEqual(of(GUILD), [TALK, VIEW], "still hidden from everyone, as the category is");
  assert.deepEqual(of("55"), [VIEW, BigInt(0)], "can see it, so can talk");
  assert.deepEqual(of("66"), [BigInt(0), TALK], "a mute stays");
});

test("an existing #spins is adopted by name, neither moved nor re-permissioned, and a re-run makes no second one", async () => {
  const own: Chan = { id: "30", name: "spins", type: 0, parent_id: "10", position: 3 };
  const s = setup([...SERVER, own]);
  const reply = await s.run();
  assert.equal(spinsPosts(s).length, 0);
  assert.equal((s.lg.settings.redemption as RedemptionChannels).spinsChannelId, "30");
  assert.match(reply, /Using the existing <#30>/);
  await s.run();
  assert.equal(spinsPosts(s).length, 0);
  assert.ok(!s.discord.calls.some((c) => c.path.startsWith("/channels/30")), "never written to");
  assert.deepEqual(s.discord.chans.find((c) => c.id === "30"), own);
});

test("a made #spins is found again by a re-run, even when its id wasn't saved", async () => {
  const s = setup([]);
  await s.run();
  const id = (s.lg.settings.redemption as RedemptionChannels).spinsChannelId!;
  await s.run();
  delete (s.lg.settings.redemption as RedemptionChannels).spinsChannelId;
  await s.run();
  assert.equal(spinsPosts(s).length, 1);
  assert.equal((s.lg.settings.redemption as RedemptionChannels).spinsChannelId, id);
});

test("#spins that can't be made says so and the other channels are still set up", async () => {
  for (const how of ["refused", "no answer"] as const) {
    const s = setup([]);
    const inner = s.discord.dc;
    const tried: unknown[] = [];
    const deps: SetupDeps = {
      dc: (async (method: string, path: string, body?: Row) => {
        if (method === "POST" && body?.name === "spins") {
          tried.push(body.permission_overwrites);
          if (how === "no answer") throw new Error("timed out");
          return { ok: false, status: 403, data: {} };
        }
        return inner(method, path, body);
      }) as never,
      lock: async () => [{ id: GUILD, type: 0, allow: "0", deny: "0" }],
      league: async () => s.lg,
      save: async (_id, cfg) => { s.lg.settings.redemption = cfg; return { ok: true }; },
      serial: (_id, _busy, work) => work(),
    };
    const reply = await redemptionChannelsCmd("test", deps);
    assert.match(reply, /couldn't make #spins/);
    assert.match(reply, /are set up/);
    const cfg = s.lg.settings.redemption as RedemptionChannels;
    assert.ok(cfg.infoChannelId && cfg.logChannelId && cfg.trackerChannelId && cfg.completedChannelId);
    assert.equal(cfg.spinsChannelId, undefined);
    // a refusal is tried once more without its own permissions
    assert.equal(tried.length, how === "refused" ? 2 : 1);
  }
});

test("#spins whose permissions Discord refuses is made without them, and the reply asks for a check instead of calling it open", async (t) => {
  const s = setup([]);
  const inner = s.discord.dc;
  const deps: SetupDeps = {
    dc: (async (method: string, path: string, body?: Row) => (method === "POST" && body?.name === "spins" && body.permission_overwrites
      ? { ok: false, status: 403, data: {} } : inner(method, path, body))) as never,
    lock: async () => [{ id: GUILD, type: 0, allow: "0", deny: "0" }],
    league: async () => s.lg,
    save: async (_id, cfg) => { s.lg.settings.redemption = cfg; return { ok: true }; },
    serial: (_id, _busy, work) => work(),
  };
  const said: string[] = [];
  t.mock.method(console, "error", (...a: unknown[]) => { said.push(a.map(String).join(" ")); });
  const reply = await redemptionChannelsCmd("test", deps);
  const id = (s.lg.settings.redemption as RedemptionChannels).spinsChannelId;
  assert.ok(id);
  assert.ok(reply.includes(`Made <#${id}>, but Discord refused the channel's permissions; check that members can send messages in #spins.`), reply);
  assert.doesNotMatch(reply, /members can talk there/);
  assert.ok(said.some((l) => /Discord refused the permissions of #spins/.test(l)), said.join("\n"));
});

test("the two commands are registered with short descriptions", () => {
  for (const name of ["redemptionchannels", "redemptionupdate"]) {
    const c = COMMANDS.find((x) => x.name === name) as { description: string; options?: { name: string; description: string; autocomplete?: boolean }[] };
    assert.ok(c.description.startsWith("Admins:") && c.description.length <= 100, c.description);
    for (const o of c.options ?? []) assert.ok(o.description.length <= 100 && (o.autocomplete || o.name === "redraw"), o.description);
  }
});

// ---------- drafts and publishing ----------

test("a draft is never posted: not by a save, not by a bare /redemptionupdate, which doesn't publish it either", async () => {
  const w = world();
  await afterEventChanged({ leagueId: LEAGUE, eventId: EVENT }, w.deps);
  const reply = await redemptionUpdateCmd(LEAGUE, { by: ADMIN }, w.update);
  assert.match(reply, /No events are live/);
  assert.doesNotMatch(reply, /Holiday/);
  assert.equal(w.discord.calls.length, 0);
  assert.equal(w.tables.redemption_events[0].published_at, null);
});

test("publishing posts the picture with the link, and the tracker, once and without pings; a title change redraws it in place", async () => {
  const w = world();
  assert.ok((await w.publish()).ok);
  const info = w.only("C-info"), tracker = w.only("C-track");
  assert.equal(info.content, "🎁 **Holiday Redemption**\nPick on the site: <https://example.test/l/test/redeem> or use /redeem pick in Discord");
  assert.deepEqual(info.files, ["redemption.png"]);
  assert.deepEqual(w.drawn, [{ title: "Holiday Redemption", leagueName: "Test League" }]);
  assert.match(tracker.content, /Nobody has picked yet/);
  assert.deepEqual([info.allowed_mentions, tracker.allowed_mentions], [{ parse: [] }, { parse: [] }]);
  assert.deepEqual(w.tables.redemption_events[0].info_message_ids, { info: [info.id], tracker: [tracker.id] });

  w.tables.redemption_events[0].title = "New Year Redemption";
  await afterEventChanged({ leagueId: LEAGUE, eventId: EVENT }, w.deps);
  assert.match(w.only("C-info").content, /New Year/);
  assert.equal(w.drawn.at(-1)!.title, "New Year Redemption");
  assert.deepEqual(w.only("C-info").files, ["redemption.png"]);
  assert.equal(w.only("C-info").id, info.id);
  assert.equal(w.only("C-track").id, tracker.id);
});

test("/redemptionupdate with a draft publishes and posts it; run again it only edits; a deleted post is posted again", async () => {
  const w = world();
  w.tables.redemption_events[0].use_by_super_bowl = true;
  const reply = await redemptionUpdateCmd(LEAGUE, { eventId: EVENT, by: ADMIN }, w.update);
  assert.match(reply, /Published \*\*Holiday Redemption\*\*/);
  assert.match(reply, /up to date for \*\*Holiday Redemption\*\*/);
  assert.equal(w.tables.redemption_events[0].published_at, NOW.toISOString());
  const first = [w.only("C-info").id, w.only("C-track").id];
  assert.match(await redemptionUpdateCmd(LEAGUE, { eventId: EVENT, by: ADMIN }, w.update), /already live/);
  assert.deepEqual([w.only("C-info").id, w.only("C-track").id], first);
  w.discord.messages.delete(first[0]);
  await redemptionUpdateCmd(LEAGUE, { by: ADMIN }, w.update);
  assert.notEqual(w.only("C-info").id, first[0]);
  assert.equal(w.only("C-track").id, first[1]);
});

test("without channels everything is skipped silently, and /redemptionupdate says how to get them", async () => {
  const w = world({ cfg: null });
  w.tables.redemption_events[0].use_by_super_bowl = true;
  assert.match(await redemptionUpdateCmd(LEAGUE, { eventId: EVENT, by: ADMIN }, w.update), /Published[\s\S]*\/redemptionchannels/);
  delete w.tables.redemption_events[0].use_by_super_bowl;
  const pickId = await w.pick();
  await w.use(1, pickId);
  assert.equal(w.discord.calls.length, 0);
  assert.deepEqual(w.logs, []);
});

test("Discord being down never fails the action or throws", async () => {
  const w = world();
  w.discord.down.on = true;
  assert.ok((await w.publish()).ok);
  const pickId = await w.pick();
  await w.use(1, pickId);
  await afterGrantApplied({ leagueId: LEAGUE, messageId: `grant:${rid(1)}` }, w.deps);
  assert.equal(w.tables.redemptions.length, 1);
  assert.match(w.logs.join("\n"), /discord is down/);
});

test("the event box offers drafts and live events to admins only", async () => {
  const events = [eventRow(), eventRow({ id: uuid(20), title: "Old one", published_at: NOW.toISOString() })];
  const w = world({ events });
  const box = (admin: boolean) => redemptionEventChoices({}, LEAGUE, "", { isAdmin: async () => admin, events: () => redemptionPostDb(LEAGUE, w.client).events() });
  assert.deepEqual(await box(false), []);
  assert.deepEqual((await box(true)).map((c) => c.name), ["Holiday Redemption (draft)", "Old one (live)"]);
});

test("a picture that can't be drawn or isn't accepted goes out as text, and comes back as a picture later", async () => {
  const w = world();
  w.picture.broken = true;
  await w.publish();
  const words = w.only("C-info");
  assert.deepEqual(words.files, []);
  assert.match(words.content, /2 × Steroid/);
  assert.match(words.content, /3 × Mini Steroid \/ Special Bulk: Each one is a Mini Steroid \(\+1 ACC, AGI, COD, JMP\) or a Special Bulk/);
  assert.doesNotMatch(words.content, /store/i);
  assert.match(words.content, /Pick on the site: <https:\/\/example\.test\/l\/test\/redeem> or use \/redeem pick in Discord/);

  w.picture.broken = false;
  await afterEventChanged({ leagueId: LEAGUE, eventId: EVENT }, w.deps);
  assert.deepEqual(w.only("C-info").files, ["redemption.png"]);
  assert.equal(w.only("C-info").id, words.id);

  w.discord.down.uploads = true; // the bot lacks Attach Files
  await afterEventChanged({ leagueId: LEAGUE, eventId: EVENT }, w.deps);
  assert.deepEqual(w.only("C-info").files, []);
  assert.match(w.only("C-info").content, /2 × Steroid/);
  assert.match(w.logs.join("\n"), /picture didn't go up/);
});

// ---------- picks, uses and the admins' queue ----------

test("a pick edits the tracker and logs one line", async () => {
  const w = world();
  await w.publish();
  const tracker = w.only("C-track").id;
  await w.pick();
  assert.equal(w.only("C-track").id, tracker);
  assert.match(w.only("C-track").content, new RegExp(`<@${ME}> · \\*\\*Option A\\*\\* · Steroid: 0 used, 2 left`));
  assert.match(w.only("C-log").content, new RegExp(`<@${ME}> picked \\*\\*Option A\\*\\*`));
  await afterPick({ leagueId: LEAGUE, eventId: EVENT, discordId: ME }, w.deps);
  assert.equal(w.discord.inChannel("C-log").length, 1, "the pick is logged once");
});

test("a use posts a queue message with buttons, logs it and counts it in the tracker", async () => {
  const w = world();
  await w.publish();
  const row = await w.use(1, await w.pick());
  const post = w.only("C-queue");
  assert.deepEqual(buttons(post), [`rqa|${rid(1)}`, `rqc|${rid(1)}`]);
  assert.match(post.content, /To apply in Madden/);
  assert.match(post.content, /Alex Example/);
  assert.equal(row.queue_message_id, post.id);
  const line = w.discord.inChannel("C-log").at(-1)!;
  assert.match(line.content, /used \*\*Steroid\*\* on \*\*Alex Example\*\* \(QB\): Steroid: \+1 THP/);
  assert.equal(row.log_message_id, line.id);
  assert.match(w.only("C-track").content, /Steroid: 1 used, 1 left/);
});

test("Applied on the site edits the queue post and posts to #redemption-completed", async () => {
  const w = world();
  await w.publish();
  const row = await w.use(1, await w.pick());
  const posts: Promise<void>[] = [];
  const site: GrantQueueSiteDeps = {
    leagueId: async () => LEAGUE, userId: async () => "user-1", isAdmin: async () => true, discordId: async () => ADMIN,
    db: () => grantQueueDb(LEAGUE, w.client),
    done: (what, e) => { posts.push(what === "applied" ? afterGrantApplied(e, w.deps) : afterGrantCancelled(e, w.deps)); },
  };
  const r = await siteGrantQueue("test", { action: "apply", requestId: rid(1) }, site);
  assert.equal(r.status, 200);
  await Promise.all(posts);
  const post = w.only("C-queue");
  assert.match(post.content, /Applied/);
  assert.deepEqual(buttons(post), []);
  const done = w.only("C-done");
  assert.match(done.content, new RegExp(`<@${ME}>.*Steroid.*Alex Example`));
  assert.deepEqual(done.allowed_mentions, { parse: [], users: [ME] });
  assert.equal(row.completed_message_id, done.id);
});

test("the buttons: a non-admin is refused; an admin's Applied and Cancel redraw the post and the rest follows", async () => {
  const w = world();
  await w.publish();
  const pickId = await w.pick();
  const first = await w.use(1, pickId);
  const second = await w.use(2, pickId);
  const nobody = grantQueueEnv(w.tapDeps, async () => false);
  assert.equal((await queueTap(tap(`rqa|${rid(1)}`), nobody)).reply, NOT_ADMIN);
  const modal = { components: [{ components: [{ custom_id: "reason", value: "wrong player" }] }] };
  assert.equal((await queueTap(tap(`rqm|${rid(2)}`, modal), nobody)).reply, NOT_ADMIN);
  const gate = await queueCancelGate(tap(`rqc|${rid(2)}`), async () => false, 2000, GRANT_QUEUE_IDS);
  assert.equal(gate.data.content, NOT_ADMIN);
  assert.deepEqual([first.status, second.status], ["pending", "pending"]);

  const env = grantQueueEnv(w.tapDeps, async () => true);
  const opened = await queueCancelGate(tap(`rqc|${rid(2)}`), async () => true, 2000, GRANT_QUEUE_IDS);
  assert.equal(opened.data.custom_id, `rqm|${rid(2)}`);

  const applied = await queueTap(tap(`rqa|${rid(1)}`), env);
  assert.match(String(applied.message?.content), /Applied/);
  assert.deepEqual(applied.message?.components, []);
  assert.equal(first.status, "applied");
  assert.equal(w.discord.inChannel("C-done").length, 1);

  const cancelled = await queueTap(tap(`rqm|${rid(2)}`, modal), env);
  assert.match(String(cancelled.message?.content), /Cancelled.*wrong player/);
  assert.equal(second.status, "cancelled");
  const queued = w.discord.messages.get(String(second.queue_message_id))!;
  assert.deepEqual(buttons(queued), []);
  assert.match(w.discord.inChannel("C-log").at(-1)!.content, new RegExp(`<@${ADMIN}> cancelled <@${ME}>'s use of \\*\\*Steroid\\*\\*.*wrong player`));
  assert.match(w.only("C-track").content, /Steroid: 1 used, 1 left/, "the cancelled use gives the item back");
  assert.equal(w.discord.inChannel("C-done").length, 1);

  const again = await queueTap(tap(`rqa|${rid(2)}`), env);
  assert.match(String(again.reply), /already cancelled/);
});

test("a cancelled pick is logged and leaves the tracker; no admins' channel means no queue post", async () => {
  const w = world({ cfg: { ...CFG, queueChannelId: undefined } });
  await w.publish();
  const pickId = await w.pick();
  w.tables.redemptions[0].status = "cancelled";
  await afterPickCancelled({ leagueId: LEAGUE, redemptionId: pickId, by: "site-user" }, w.deps);
  assert.match(w.discord.inChannel("C-log").at(-1)!.content, /An admin cancelled/);
  assert.match(w.only("C-track").content, /Nobody has picked yet/);
  await w.use(1, pickId);
  assert.equal(w.discord.inChannel("C-queue").length, 0);
});

// ---------- taking down ----------

test("unpublishing removes the info and tracker posts; so does deleting, from the ids read before", async () => {
  const w = world();
  await w.publish();
  assert.ok((await unpublishEvent(w.db, { eventId: EVENT })).ok);
  await afterEventChanged({ leagueId: LEAGUE, eventId: EVENT }, w.deps);
  assert.equal(w.discord.messages.size, 0);
  assert.deepEqual(w.tables.redemption_events[0].info_message_ids, { info: [], tracker: [] });

  await w.publish();
  const posts = await redemptionPostDb(LEAGUE, w.client).posts(EVENT);
  w.tables.redemption_events.length = 0;
  await afterEventDeleted({ leagueId: LEAGUE, posts }, w.deps);
  assert.equal(w.discord.messages.size, 0);
});

/** A published event's post ids, its row then deleted: what the site has in hand for afterEventDeleted. */
async function deleted(w: ReturnType<typeof world>) {
  await w.publish();
  const posts = await redemptionPostDb(LEAGUE, w.client).posts(EVENT);
  assert.ok(posts.info.length && posts.tracker.length);
  w.tables.redemption_events.length = 0;
  return posts;
}

/** The ids written down as still to remove. */
const kept = (w: ReturnType<typeof world>) => {
  const l = w.held.settings.redemptionLeftovers as Leftovers | undefined;
  return l && { info: l.info.map((p) => p.id), tracker: l.tracker.map((p) => p.id) };
};
const gaveUp = (w: ReturnType<typeof world>) => w.logs.filter((l) => /gave up on a deleted event's posts, delete by hand/.test(l));
const deletes = (w: ReturnType<typeof world>) => w.discord.calls.filter((c) => c.method === "DELETE").length;

test("a post Discord won't let the bot delete is given up on at once, and said once", async () => {
  const w = world();
  const posts = await deleted(w);
  w.discord.down.deletes = 403;
  await afterEventDeleted({ leagueId: LEAGUE, posts }, w.deps);
  assert.equal(w.held.settings.redemptionLeftovers, undefined);
  assert.equal(gaveUp(w).length, 1);
  assert.match(gaveUp(w)[0], new RegExp(`info ${posts.info[0]}, tracker ${posts.tracker[0]}`));
  const tried = deletes(w);
  await removeLeftoverPosts(LEAGUE, w.deps);
  assert.deepEqual([deletes(w), gaveUp(w).length], [tried, 1], "not tried or said again");
});

test("one already gone is just forgotten", async () => {
  const w = world();
  const posts = await deleted(w);
  w.discord.down.deletes = 404;
  await afterEventDeleted({ leagueId: LEAGUE, posts }, w.deps);
  assert.deepEqual([w.held.settings.redemptionLeftovers, gaveUp(w)], [undefined, []]);
});

test("a post that keeps failing is given up on after 20 tries", async () => {
  const w = world();
  const posts = await deleted(w);
  w.discord.down.deletes = 500;
  await afterEventDeleted({ leagueId: LEAGUE, posts }, w.deps);
  for (let n = 2; n < 20; n++) await removeLeftoverPosts(LEAGUE, w.deps);
  assert.deepEqual([kept(w), gaveUp(w)], [posts, []], "19 tries");
  await removeLeftoverPosts(LEAGUE, w.deps);
  assert.deepEqual([kept(w), gaveUp(w).length], [undefined, 1]);
});

test("a post that still fails three days after it was first written down is given up on", async () => {
  const w = world();
  const posts = await deleted(w);
  let now = NOW.getTime();
  w.deps.now = () => new Date(now);
  w.discord.down.deletes = 500;
  await afterEventDeleted({ leagueId: LEAGUE, posts }, w.deps);
  now += 3 * 86_400_000 - 60_000;
  await removeLeftoverPosts(LEAGUE, w.deps);
  assert.deepEqual([kept(w), gaveUp(w)], [posts, []]);
  now += 60_000;
  await removeLeftoverPosts(LEAGUE, w.deps);
  assert.deepEqual([kept(w), gaveUp(w).length], [undefined, 1]);
});

test("a league with no redemption channels any more keeps the list three days, then leaves it to the admins", async () => {
  const w = world();
  const posts = await deleted(w);
  let now = NOW.getTime();
  w.deps.now = () => new Date(now);
  w.deps.channels = async () => null;
  await afterEventDeleted({ leagueId: LEAGUE, posts }, w.deps);
  now += 3 * 86_400_000 - 60_000;
  await removeLeftoverPosts(LEAGUE, w.deps);
  assert.deepEqual([kept(w), gaveUp(w)], [posts, []]);
  now += 60_000;
  await removeLeftoverPosts(LEAGUE, w.deps);
  await removeLeftoverPosts(LEAGUE, w.deps);
  assert.deepEqual([kept(w), gaveUp(w).length], [undefined, 1]);
});

test("a deleted event's posts that can't be removed are written down, and /redemptionupdate takes them down later", async () => {
  const w = world();
  const posts = await deleted(w);
  w.discord.down.on = true;
  await afterEventDeleted({ leagueId: LEAGUE, posts }, w.deps);
  assert.deepEqual(kept(w), posts);
  assert.match((await refreshLiveEvents(LEAGUE, w.deps)).problems.join(), /posts of deleted events: 2 posts are still up/);
  assert.deepEqual(kept(w), posts, "kept until they come down");
  w.discord.down.on = false;
  assert.deepEqual((await refreshLiveEvents(LEAGUE, w.deps)).problems, []);
  assert.deepEqual([w.discord.messages.size, w.held.settings.redemptionLeftovers], [0, undefined]);
});

test("a posting lock that can't be checked leaves the deleted event's posts written down", async () => {
  const w = world();
  const posts = await deleted(w);
  await afterEventDeleted({ leagueId: LEAGUE, posts }, { ...w.deps, serial: async () => { throw new Error(LOCK_UNREAD); } });
  assert.deepEqual([w.discord.messages.size, kept(w)], [2, posts]);
  await removeLeftoverPosts(LEAGUE, w.deps);
  assert.deepEqual([w.discord.messages.size, w.held.settings.redemptionLeftovers], [0, undefined]);
});

test("posts that can be neither removed nor written down are logged by id", async () => {
  const w = world();
  const posts = await deleted(w);
  w.held.down = true;
  w.discord.down.on = true;
  await afterEventDeleted({ leagueId: LEAGUE, posts }, w.deps);
  assert.match(w.logs.join("\n"), new RegExp(`delete by hand what is left of these posts: info ${posts.info[0]}, tracker ${posts.tracker[0]}`));
  // and with only the list unreadable, the ids in hand are still taken down
  w.discord.down.on = false;
  await afterEventDeleted({ leagueId: LEAGUE, posts }, w.deps);
  assert.equal(w.discord.messages.size, 0);
});

test("a draft isn't deleted when the ids of its posts can't be read", async () => {
  const w = world();
  await w.publish();
  assert.ok((await unpublishEvent(w.db, { eventId: EVENT })).ok);
  const unposted: unknown[] = [];
  const saved = await redemptionPostDb(LEAGUE, w.client).posts(EVENT);
  await assert.rejects(deleteAndUnpost(w.db, { posts: async () => { throw new Error("timeout"); } }, EVENT, (p) => unposted.push(p)), /timeout/);
  assert.deepEqual([w.tables.redemption_events.length, unposted], [1, []]);
  assert.ok((await deleteAndUnpost(w.db, redemptionPostDb(LEAGUE, w.client), EVENT, (p) => unposted.push(p))).ok);
  assert.deepEqual([w.tables.redemption_events.length, unposted], [0, [saved]]);
});

// ---------- long trackers ----------

test("splitMessages keeps every message within the limit, long lines cut at a space", () => {
  assert.deepEqual(splitMessages(["a", "b"]), ["a\nb"]);
  const parts = splitMessages(["x".repeat(30), "word ".repeat(30).trim(), "y".repeat(120)], 50);
  assert.ok(parts.every((p) => p.length <= 50 && p.length > 0));
  assert.equal(parts.join("").replace(/\s/g, "").length, 30 + 4 * 30 + 120);
});

test("the tracker splits over 2,000 characters, is edited in place, and drops the posts it no longer needs", async () => {
  const w = world();
  await w.publish();
  const members = Array.from({ length: 80 }, (_, n) => `2000000000000000${String(n).padStart(2, "0")}`);
  w.tables.redemptions.push(...members.map((m, n) => ({ id: uuid(1000 + n), league_id: LEAGUE, event_id: EVENT, discord_user_id: m, option_id: OPTION_B, status: "active", redeemed_at: NOW.toISOString(), log_message_id: null })));
  await afterEventChanged({ leagueId: LEAGUE, eventId: EVENT }, w.deps);
  const posts = w.discord.inChannel("C-track");
  assert.ok(posts.length > 1);
  assert.ok(posts.every((p) => p.content.length <= 2000 && p.allowed_mentions.parse.length === 0));
  const all = posts.map((p) => p.content).join("\n");
  assert.ok(members.every((m) => all.includes(`<@${m}>`)));
  const ids = posts.map((p) => p.id);
  await afterEventChanged({ leagueId: LEAGUE, eventId: EVENT }, w.deps);
  assert.deepEqual(w.discord.inChannel("C-track").map((p) => p.id), ids);
  w.tables.redemptions.splice(1);
  await afterEventChanged({ leagueId: LEAGUE, eventId: EVENT }, w.deps);
  assert.equal(w.only("C-track").id, ids[0]);
});

// ---------- the admins' queue: nothing waits its turn, and what was lost is posted ----------

test("the log line and the queue post don't wait for the posting lock", async () => {
  const w = world();
  await w.publish();
  const pickId = await w.pick();
  let release = () => {};
  const held = new Promise<void>((r) => { release = r; });
  w.tables.redemption_uses.push(grantRow(1, pickId));
  const run = afterGrantUse({ leagueId: LEAGUE, messageId: `grant:${rid(1)}` }, { ...w.deps, serial: async (_l, work) => { await held; return work(); } });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(w.discord.inChannel("C-queue").length, 1);
  assert.match(w.discord.inChannel("C-log").at(-1)!.content, /used \*\*Steroid\*\*/);
  assert.match(w.only("C-track").content, /Steroid: 0 used, 2 left/, "the tracker takes its turn");
  release();
  await run;
  assert.match(w.only("C-track").content, /Steroid: 1 used, 1 left/);
});

test("/redemptionupdate posts each missing queue post once, flagged ones too, and skips uses that have one", async () => {
  const w = world();
  await w.publish();
  const pickId = await w.pick();
  const had = await w.use(1, pickId);
  const before = had.queue_message_id;
  w.tables.redemption_uses.push(
    grantRow(2, pickId), // its post was lost
    grantRow(3, pickId, { needs_review: true, review_note: "check this one" }),
    grantRow(4, pickId, { status: "applied", applied_by: ADMIN, applied_at: NOW.toISOString() }),
    grantRow(5, pickId, { status: "cancelled" }),
  );
  assert.match(await redemptionUpdateCmd(LEAGUE, { by: ADMIN }, w.update), /Admins' queue: posted 2 missing posts\./);
  const posts = w.discord.inChannel("C-queue");
  assert.equal(posts.length, 3);
  const of = (n: number) => w.tables.redemption_uses.find((u) => u.message_id === `grant:${rid(n)}`)!;
  assert.equal(of(1).queue_message_id, before);
  assert.deepEqual(buttons(w.discord.messages.get(String(of(2).queue_message_id))!), [`rqa|${rid(2)}`, `rqc|${rid(2)}`]);
  const flagged = w.discord.messages.get(String(of(3).queue_message_id))!;
  assert.match(flagged.content, /Needs an admin check first/);
  assert.deepEqual(buttons(flagged), []);
  assert.deepEqual([of(4).queue_message_id, of(5).queue_message_id], [null, null]);

  assert.match(await redemptionUpdateCmd(LEAGUE, { by: ADMIN }, w.update), /posted 0/);
  assert.equal(w.discord.inChannel("C-queue").length, 3);
});

// ---------- runs that overlap ----------

const saved = (w: ReturnType<typeof world>) => w.tables.redemption_events[0].info_message_ids as { info: string[]; tracker: string[] };

test("saving one list of post ids never writes over the other, even at the same moment", async () => {
  const w = world();
  const posts = redemptionPostDb(LEAGUE, w.client);
  assert.deepEqual(await Promise.all([posts.savePosts(EVENT, "info", ["1"], []), posts.savePosts(EVENT, "tracker", ["2"], [])]), [true, true]);
  assert.deepEqual(saved(w), { info: ["1"], tracker: ["2"] });
  await Promise.all([posts.savePosts(EVENT, "tracker", ["3"], ["2"]), posts.savePosts(EVENT, "info", ["4"], ["1"])]);
  assert.deepEqual(saved(w), { info: ["4"], tracker: ["3"] });
  // a list another run has saved since is not written over
  assert.equal(await posts.savePosts(EVENT, "info", ["5"], ["1"]), false);
  assert.deepEqual(saved(w), { info: ["4"], tracker: ["3"] });
});

test("two runs posting the same event at once leave one post of each, and it is the saved one", async () => {
  const w = world({ events: [eventRow({ published_at: NOW.toISOString() })] });
  await Promise.all([postEvent(LEAGUE, EVENT, w.deps), postEvent(LEAGUE, EVENT, w.deps)]);
  assert.deepEqual(saved(w), { info: [w.only("C-info").id], tracker: [w.only("C-track").id] });
  // both found deleted by hand
  w.discord.messages.clear();
  await Promise.all([postEvent(LEAGUE, EVENT, w.deps), postEvent(LEAGUE, EVENT, w.deps)]);
  assert.deepEqual(saved(w), { info: [w.only("C-info").id], tracker: [w.only("C-track").id] });
});

// ---------- the category ----------

test("/redemptionchannels keeps using a renamed category and never makes a second one", async () => {
  const s = setup(SERVER);
  await s.run();
  const cfg = () => s.lg.settings.redemption as RedemptionChannels;
  const categoryId = cfg().categoryId!;
  s.discord.chans.find((c) => c.id === categoryId)!.name = "🎁 Holiday";
  let mark = s.discord.mark();
  assert.match(await s.run(), /already there/);
  assert.equal(s.discord.calls.slice(mark).filter((c) => c.method === "POST").length, 0);

  s.discord.chans.splice(s.discord.chans.findIndex((c) => c.id === cfg().logChannelId), 1);
  mark = s.discord.mark();
  await s.run();
  const made = s.discord.calls.slice(mark).filter((c) => c.method === "POST");
  assert.deepEqual(made.map((c) => [c.body!.name, c.body!.parent_id]), [["redemption-log", categoryId]]);
  assert.equal(cfg().categoryId, categoryId);

  // the category itself deleted: its channels are still there, so none is made until a channel is missing
  s.discord.chans.splice(s.discord.chans.findIndex((c) => c.id === categoryId), 1);
  mark = s.discord.mark();
  await s.run();
  assert.equal(s.discord.calls.slice(mark).filter((c) => c.method === "POST").length, 0);
  assert.equal(cfg().categoryId, undefined);
});

// ---------- pictures Discord doesn't answer about ----------

test("an unanswered upload that did arrive is found and kept, not posted again", async () => {
  const w = world();
  w.discord.down.unanswered = "arrived";
  await w.publish();
  const info = w.only("C-info");
  assert.deepEqual(info.files, ["redemption.png"]);
  assert.deepEqual(saved(w).info, [info.id]);
});

test("an unanswered upload that didn't arrive goes out as text; one that can't be looked for is left", async () => {
  const w = world();
  w.discord.down.unanswered = "lost";
  await w.publish();
  assert.deepEqual(w.only("C-info").files, []);
  assert.match(w.only("C-info").content, /2 × Steroid/);

  const v = world();
  v.discord.down.unanswered = "arrived";
  v.discord.down.reading = true;
  await v.publish();
  assert.equal(v.discord.inChannel("C-info").length, 1, "no words beside a picture that may be there");
  assert.match(v.logs.join("\n"), /couldn't tell whether the picture arrived/);
});

test("Discord failing for the moment on an edit leaves the picture there is", async () => {
  const w = world();
  await w.publish();
  const info = w.only("C-info");
  for (const status of [500, 429, 0 as number]) {
    w.discord.down.edits = status || 503;
    const reply = await redemptionUpdateCmd(LEAGUE, { by: ADMIN }, w.update);
    assert.match(reply, /left as it was/);
    assert.deepEqual(w.only("C-info"), info);
    assert.doesNotMatch(reply, /up to date/);
  }
});

test("pictures are sent through dcWithFiles: no answer is status 0, with no resend of its own", async () => {
  const realFetch = globalThis.fetch, token = process.env.DISCORD_BOT_TOKEN, error = console.error;
  let sends = 0;
  process.env.DISCORD_BOT_TOKEN = "test-token";
  globalThis.fetch = (async () => { sends++; throw new Error("timed out"); }) as typeof fetch;
  console.error = () => {};
  try {
    const r = await realPostDeps().dc("POST", "/channels/1/messages", { content: "x" }, [{ data: Buffer.alloc(1), filename: "redemption.png", contentType: "image/png" }]);
    assert.deepEqual([r.ok, r.status, sends], [false, 0, 1]);
  } finally {
    globalThis.fetch = realFetch;
    console.error = error;
    if (token === undefined) delete process.env.DISCORD_BOT_TOKEN;
    else process.env.DISCORD_BOT_TOKEN = token;
  }
});

// ---------- exact numbers, and redrawing the posts of uses already made ----------

const boost = (over: Row = {}): Row => ({
  details: { players: [{ id: "77", name: "Alex Example", position: "HB" }], choice: "athletic" },
  before_snapshot: { at: "use", players: { "77": { dev: 1, r: { SPD: 94, ACC: 95, AGI: 86, COD: 89, JMP: 91 }, wt: 223 } } }, ...over,
});
const FIRST = "SPD +1 (94 → 95), ACC +1 (95 → 96)", SECOND = "SPD +1 (95 → 96), ACC +1 (96 → 97)", PLAIN = "Steroid: +1 SPD, ACC, AGI, COD, JMP";
const at = (s: number) => new Date(NOW.getTime() + s * 1000).toISOString();

async function twoSteroids() {
  const w = world();
  await w.publish();
  const pickId = await w.pick();
  const first = await w.use(1, pickId, boost({ used_at: at(1) }));
  const second = await w.use(2, pickId, boost({ used_at: at(2) }));
  const post = (id: unknown) => w.discord.messages.get(String(id))!;
  return { w, pickId, first, second, post, deps: { ...w.deps, pause: async () => {} } };
}
const applyRow = (r: Row, s = 10) => Object.assign(r, { status: "applied", applied_by: ADMIN, applied_at: at(s), verify_state: "waiting" });
const cancelRow = (r: Row, s = 10) => Object.assign(r, { status: "cancelled", applied_by: ADMIN, applied_at: at(s), review_note: "cancelled" });

test("the queue, log and completed posts give the exact edits, the second Steroid on top of the first", async () => {
  const { w, first, second, post } = await twoSteroids();
  assert.ok(post(first.queue_message_id).content.includes(FIRST));
  assert.ok(post(second.queue_message_id).content.includes(SECOND));
  assert.ok(w.discord.inChannel("C-log").at(-1)!.content.includes(SECOND));
  // the Applied button's redraw of the tapped post keeps the numbers too
  const tapDeps: TapDeps = { ...w.tapDeps, done: () => {}, others: () => redemptionPostDb(LEAGUE, w.client).others() };
  const tapped = await queueTap(tap(`rqa|${rid(1)}`), grantQueueEnv(tapDeps, async () => true));
  assert.ok(String(tapped.message?.content).includes(FIRST));
  Object.assign(first, { verify_state: "waiting" });
  applyRow(second);
  await afterGrantApplied({ leagueId: LEAGUE, messageId: String(second.message_id) }, w.deps);
  assert.ok(w.only("C-done").content.includes(SECOND));
});

// a store use of the same player, with its post in the store's queue channel
const STORE_ID = `site:${rid(50)}`;
const storeUse = (over: Row = {}): Row => ({
  league_id: LEAGUE, message_id: STORE_ID, discord_user_id: ME, item_key: "steroid", raw_name: "Steroid", carried: false, source: "site", status: "pending",
  needs_review: false, review_note: null, queue_message_id: "store-post", completed_message_id: null, used_at: at(0), verify_state: null, ...boost(), ...over,
});
function storeSide(w: ReturnType<typeof world>) {
  const drawn: string[] = [];
  const deps: QueueMsgDeps = {
    channelId: async () => "C-store", cancelReady: async () => true, post: async () => ({ ok: false, status: 0 }), remove: async () => {}, saveId: async () => "saved", log: () => {},
    row: async (_l, id) => { const r = w.tables.store_uses.find((x) => x.message_id === id); return r ? rowOf(r) : null; },
    view: async (_l, row) => viewOf(row, { others: await redemptionPostDb(LEAGUE, w.client).others() }),
    edit: async (_c, _id, body) => { drawn.push(body.content); return { ok: true, status: 200 }; },
  };
  return { drawn, draw: (id: string) => refreshQueueMessage(LEAGUE, id, deps) };
}

test("a redeemed cancel redraws the later waiting posts on the player, redeemed and store, after the tracker", async () => {
  const { w, first, second, post } = await twoSteroids();
  const store = storeSide(w);
  w.tables.store_uses.push(storeUse({ used_at: at(3) }));
  await store.draw(STORE_ID);
  assert.match(store.drawn.at(-1)!, /SPD \+1 \(96 → 97\)/);
  const mark = w.discord.mark();
  cancelRow(first);
  await afterGrantCancelled({ leagueId: LEAGUE, messageId: String(first.message_id) }, { ...w.deps, storePost: (_l, id) => store.draw(id) });
  assert.ok(post(second.queue_message_id).content.includes(FIRST));
  assert.match(store.drawn.at(-1)!, /SPD \+1 \(95 → 96\)/);
  const edits = w.discord.calls.slice(mark).filter((c) => c.method === "PATCH").map((c) => c.path);
  assert.ok(edits.findIndex((p) => p.startsWith("/channels/C-track")) < edits.findIndex((p) => p.endsWith(String(second.queue_message_id))), edits.join());
});

test("cancelling an OTA redraws later boosts too, and a redraw that fails doesn't stop the cancel", async () => {
  const w = world();
  await w.publish();
  const pickId = await w.pick(ME, OPTION_B);
  const speedOta = { kind: "points", points: 7, perAttribute: null, maxPlayers: 2, attributes: ["SPD"], positions: null, seasonCap: false };
  const ota = await w.use(1, pickId, boost({ used_at: at(1), option_item_id: ITEM_OTA, grant_key: "ota_xl", item_key: "ota_xl", raw_name: "OTA-XL",
    details: { players: [{ id: "77", name: "Alex Example", position: "HB" }], add: { "77": { SPD: 2 } }, effect: speedOta } }));
  const steroid = await w.use(2, pickId, boost({ used_at: at(2) }));
  const post = () => w.discord.messages.get(String(steroid.queue_message_id))!.content;
  assert.match(post(), /SPD \+1 \(96 → 97\)/);
  w.tables.store_uses.push(storeUse({ used_at: at(3) }));
  cancelRow(ota);
  await afterGrantCancelled({ leagueId: LEAGUE, messageId: String(ota.message_id) }, { ...w.deps, storePost: async () => { throw new Error("store is down"); } });
  assert.ok(post().includes(FIRST));
  assert.match(w.discord.inChannel("C-log").at(-1)!.content, /cancelled/);
  assert.ok(w.logs.some((l) => l.includes("store is down")));
});

/** The redraw after a store use changed, over the fake world. */
const storeChanged = (w: ReturnType<typeof world>, row: Row) => redrawStoreOthers(LEAGUE, rowOf(row), {
  uses: () => redemptionPostDb(LEAGUE, w.client).others(), grant: (id) => refreshGrantPost(LEAGUE, id, w.deps), store: async () => assert.fail("no other store use"), log: (m) => w.logs.push(m),
});

test("a store use applied, left cancelling or cancelled redraws the redeemed posts on the player", async () => {
  const w = world();
  await w.publish();
  const pickId = await w.pick();
  w.tables.store_uses.push(storeUse());
  const use = await w.use(1, pickId, boost({ used_at: at(1) }));
  const post = () => w.discord.messages.get(String(use.queue_message_id))!.content;
  const store = w.tables.store_uses[0];
  assert.ok(post().includes(SECOND));
  // its cancel wasn't confirmed: nothing certain goes on top of it until an admin settles it
  Object.assign(store, { status: "cancelling", needs_review: true });
  await storeChanged(w, store);
  assert.ok(post().includes(PLAIN));
  // settled by hand as cancelled
  cancelRow(store);
  await storeChanged(w, store);
  assert.ok(post().includes(FIRST));
});

test("applying a later use first leaves the earlier one's post without numbers, store posts too", async () => {
  const { w, first, second, post } = await twoSteroids();
  const store = storeSide(w);
  w.tables.store_uses.push(storeUse({ used_at: at(0) }));
  await store.draw(STORE_ID);
  assert.match(store.drawn.at(-1)!, /SPD \+1 \(94 → 95\)/);
  applyRow(second);
  await afterGrantApplied({ leagueId: LEAGUE, messageId: String(second.message_id) }, { ...w.deps, storePost: (_l, id) => store.draw(id) });
  assert.ok(post(first.queue_message_id).content.includes(PLAIN));
  assert.ok(store.drawn.at(-1)!.includes(PLAIN));
});

test("a store use applied first leaves an earlier redeemed post without numbers", async () => {
  const w = world();
  await w.publish();
  const pickId = await w.pick();
  const use = await w.use(1, pickId, boost({ used_at: at(1) }));
  w.tables.store_uses.push(storeUse({ used_at: at(2) }));
  applyRow(w.tables.store_uses[0]);
  await storeChanged(w, w.tables.store_uses[0]);
  assert.ok(w.discord.messages.get(String(use.queue_message_id))!.content.includes(PLAIN));
});

test("store posts are redrawn after a redeemed use changes even when the redemption channels can't be read, and a failure is only logged", async () => {
  for (const channels of [async () => null, async (): Promise<never> => { throw new Error("settings unreadable"); }]) {
    const w = world();
    await w.publish();
    const pickId = await w.pick();
    const use = await w.use(1, pickId, boost({ used_at: at(1) }));
    const store = storeSide(w);
    w.tables.store_uses.push(storeUse({ used_at: at(2) }));
    await store.draw(STORE_ID);
    assert.match(store.drawn.at(-1)!, /SPD \+1 \(95 → 96\)/);
    cancelRow(use);
    await afterGrantCancelled({ leagueId: LEAGUE, messageId: String(use.message_id) }, { ...w.deps, channels, storePost: (_l, id) => store.draw(id) });
    assert.match(store.drawn.at(-1)!, /SPD \+1 \(94 → 95\)/);
    await afterGrantCancelled({ leagueId: LEAGUE, messageId: String(use.message_id) }, { ...w.deps, channels, storePost: async () => { throw new Error("store is down"); } });
    assert.ok(w.logs.some((l) => l.includes("store is down")));
  }
});

test("another use's post is drawn again when its use is applied while the edit goes out, and no new post is made", async () => {
  const { w, first, second, post } = await twoSteroids();
  const third = await w.use(3, String(first.redemption_id), boost({ used_at: at(3) }));
  cancelRow(third);
  let tapped = false;
  const dc: PostDeps["dc"] = async (method, path, body, files) => {
    const r = await w.deps.dc(method, path, body, files);
    if (method === "PATCH" && path.endsWith(String(second.queue_message_id)) && !tapped) { tapped = true; applyRow(second, 11); }
    return r;
  };
  const mark = w.discord.mark();
  await refreshGrantPost(LEAGUE, String(second.message_id), { ...w.deps, dc });
  assert.match(post(second.queue_message_id).content, /Applied/);
  second.queue_message_id = null;
  await refreshGrantPost(LEAGUE, String(second.message_id), w.deps);
  assert.ok(!w.discord.calls.slice(mark).some((c) => c.method === "POST"));
});

/** Both posts of an applied use and the second's queue post, worded as before this change. */
async function oldPosts() {
  const all = await twoSteroids();
  const { w, first, second, post } = all;
  applyRow(first);
  await afterGrantApplied({ leagueId: LEAGUE, messageId: String(first.message_id) }, w.deps);
  const completed = String(first.completed_message_id);
  for (const id of [first.queue_message_id, second.queue_message_id, completed]) post(id).content = `old ${PLAIN}`;
  return { ...all, completed };
}
const redraw = (deps: PostDeps, dc?: PostDeps["dc"], deadline = NOW.getTime() + 1000) => redrawUsePosts(LEAGUE, { deadline }, dc ? { ...deps, dc } : deps);
const none = { edited: 0, same: 0, gone: 0, left: 0, failed: 0, limited: false, stops: [], incomplete: false, problems: [] };

test("/redemptionupdate redraw edits the posts already there, goes on past one that fails and posts nothing new", async () => {
  const { w, first, second, post, deps, completed } = await oldPosts();
  const logBefore = w.discord.inChannel("C-log").map((m) => m.content);
  const broken = `/channels/C-queue/messages/${first.queue_message_id}`;
  const dc: PostDeps["dc"] = async (method, path, body, files) => (method === "PATCH" && path === broken ? { ok: false, status: 500, data: {} } : deps.dc(method, path, body, files));
  const update: UpdateDeps = { ...w.update, redraw: (l, o) => redrawUsePosts(l, o, { ...deps, dc }) };
  const mark = w.discord.mark();
  const answer = await redemptionUpdateCmd(LEAGUE, { by: ADMIN, redraw: true }, update);
  assert.match(answer, /redrew 2, 0 already up to date\. Left to run again: 1 \(1 failed\)\.\nRun \/redemptionupdate redraw:True again/);
  assert.ok(post(second.queue_message_id).content.includes(SECOND));
  assert.ok(post(completed).content.includes(FIRST));
  assert.equal(post(first.queue_message_id).content, `old ${PLAIN}`);
  assert.ok(!w.discord.calls.slice(mark).some((c) => c.method === "POST" || c.path.startsWith("/channels/C-log")));
  assert.deepEqual(w.discord.inChannel("C-log").map((m) => m.content), logBefore);
  assert.ok(w.logs.some((l) => l.includes("Discord said 500")));
});

test("a redraw skips posts that already say it, stops a channel Discord limits and starts nothing after its time", async () => {
  const { w, first, second, post, deps } = await twoSteroids();
  // Discord gives the post back as it is, so it isn't edited again
  const dc: PostDeps["dc"] = async (method, path, body, files) => {
    const m = w.discord.messages.get(path.split("/").at(-1)!);
    if (method === "GET" && m) return { ok: true, status: 200, data: { content: m.content, components: m.components } };
    return deps.dc(method, path, body, files);
  };
  assert.deepEqual(await redraw(deps, dc), { ...none, same: 2 });

  post(first.queue_message_id).content = "old";
  post(second.queue_message_id).content = "old";
  const limited: PostDeps["dc"] = async (method, path, body, files) => (method === "PATCH" ? { ok: false, status: 400, data: { code: 30046 } } : dc(method, path, body, files));
  assert.deepEqual(await redraw(deps, limited), { ...none, left: 2, limited: true });
  assert.deepEqual(await redraw(deps, dc, NOW.getTime()), { ...none, left: 2 });
  assert.equal(post(first.queue_message_id).content, "old");

  // the other uses can't be read: the post is left as it is, never worded without them
  const unread = await redraw({ ...deps, db: () => ({ ...deps.db(LEAGUE), others: async () => { throw new Error("database down"); } }) }, dc);
  assert.deepEqual([unread!.edited, unread!.failed], [0, 2]);
  assert.equal(post(first.queue_message_id).content, "old");

  assert.deepEqual([(await redraw(deps, dc))!.edited, post(second.queue_message_id).content.includes(SECOND)], [2, true]);
  assert.equal(await redraw({ ...deps, channels: async () => null }), null);
});

test("a redraw never edits blind: no history, a gone channel and a hand-deleted post are each said", async () => {
  const { w, deps } = await oldPosts();
  const answers = (status: number, code?: number): PostDeps["dc"] => async (method, path, body, files) =>
    (method === "GET" && path.startsWith("/channels/C-queue/messages/") ? { ok: false, status, data: code ? { code } : {} } : deps.dc(method, path, body, files));
  const run = async (dc: PostDeps["dc"]) => {
    const mark = w.discord.mark();
    const r = (await redraw(deps, dc))!;
    assert.ok(!w.discord.calls.slice(mark).some((c) => c.method === "PATCH" && c.path.startsWith("/channels/C-queue")), "no blind edit");
    return r;
  };
  const noHistory = await run(answers(403, 50013));
  assert.deepEqual([noHistory.left, noHistory.edited, noHistory.failed], [2, 1, 0]);
  assert.deepEqual(noHistory.stops, ["The bot can't read <#C-queue> history (it needs Read Message History there), so its posts weren't redrawn."]);
  const goneChannel = await run(answers(404, 10003));
  assert.deepEqual([goneChannel.left, goneChannel.gone], [2, 0]);
  assert.match(goneChannel.stops.join(), /<#C-queue> is gone.*redemptionchannels/);
  const deleted = await run(answers(404, 10008));
  assert.deepEqual([deleted.gone, deleted.left, deleted.failed], [2, 0, 0]);
  const unknown = await run(answers(404));
  assert.deepEqual([unknown.gone, unknown.failed], [0, 2]);
  // reading works and editing doesn't: the channel stops there too, after one try
  let edits = 0;
  const noEdit = (await redraw(deps, async (method, path, body, files) => {
    if (method === "PATCH" && path.startsWith("/channels/C-queue/")) { edits++; return { ok: false, status: 403, data: { code: 50013 } }; }
    return deps.dc(method, path, body, files);
  }))!;
  assert.deepEqual([edits, noEdit.left, noEdit.failed], [1, 2, 0]);
  assert.deepEqual(noEdit.stops, noHistory.stops);
});

test("a use that changes while its post is edited is drawn again", async () => {
  const { second, post, deps } = await twoSteroids();
  let applied = false;
  const dc: PostDeps["dc"] = async (method, path, body, files) => {
    const r = await deps.dc(method, path, body, files);
    if (method === "PATCH" && path.endsWith(String(second.queue_message_id)) && !applied) { applied = true; cancelRow(second); }
    return r;
  };
  assert.equal((await redraw(deps, dc))!.edited, 2);
  assert.match(post(second.queue_message_id).content, /Cancelled/);
});

test("a redraw that couldn't look at everything says so, and the counts come before the warnings", async () => {
  const { w, deps } = await oldPosts();
  const broken = (over: Partial<ReturnType<PostDeps["db"]>>): PostDeps => ({ ...deps, db: () => ({ ...deps.db(LEAGUE), ...over }) });
  const down = async (): Promise<never> => { throw new Error("database down"); };
  for (const part of [{ events: down }, { posted: down }]) assert.equal((await redraw(broken(part)))!.incomplete, true);
  const use = await redraw(broken({ use: down }));
  assert.deepEqual([use!.failed, use!.incomplete], [2, true]);

  const live = { channels: true, posted: [], queued: 0, problems: Array.from({ length: 10 }, (_, i) => `problem ${i} ${"x".repeat(300)}`) };
  const answer = await redemptionUpdateCmd(LEAGUE, { by: ADMIN, redraw: true }, { ...w.update, live: async () => live, redraw: (l, o) => redrawUsePosts(l, o, broken({ posted: down })) });
  assert.ok(answer.length <= 1990);
  assert.match(answer, /Use posts: redrew 0[^]*The redraw was incomplete: run \/redemptionupdate redraw:True again\.[^]*⚠️ problem 0/);
});

/** An OTA of Alex's awareness: saved with the rating it saw, which counts an earlier one still waiting. */
const otaUse = (points: number, from: number, s: number): Row => boost({
  used_at: at(s), option_item_id: ITEM_OTA, grant_key: "ota_xl", item_key: "ota_xl", raw_name: "OTA-XL",
  details: { players: [{ id: "77", name: "Alex Example", position: "HB" }], add: { "77": { AWR: points } }, from: { "77": { AWR: from } }, effect: { kind: "points", points: 7, perAttribute: null, maxPlayers: 2, attributes: ["AWR"], positions: null, seasonCap: false } },
  before_snapshot: { at: "use", players: { "77": { dev: 1, r: { AWR: 78 } } } },
});

test("/redemptionupdate redraw and a cancel draw OTA posts again with exact numbers", async () => {
  const w = world();
  await w.publish();
  const pickId = await w.pick(ME, OPTION_B);
  const first = await w.use(1, pickId, otaUse(4, 78, 1));
  const second = await w.use(2, pickId, otaUse(3, 82, 2));
  const post = (r: Row) => w.discord.messages.get(String(r.queue_message_id))!;
  assert.ok(post(first).content.includes("AWR +4 (78 → 82)"));
  assert.ok(post(second).content.includes("AWR +3 (82 → 85)"));
  post(first).content = "old";
  post(second).content = "old";
  await redraw({ ...w.deps, pause: async () => {} });
  assert.ok(post(first).content.includes("AWR +4 (78 → 82)"));
  assert.ok(post(second).content.includes("AWR +3 (82 → 85)"));
  cancelRow(first);
  await afterGrantCancelled({ leagueId: LEAGUE, messageId: String(first.message_id) }, w.deps);
  assert.ok(post(second).content.includes("AWR +3 (78 → 81)"));
});

// ---------- who hasn't redeemed, on the tracker ----------

const manager = (abbr: string, user: string, discordId: string | null, matched = true) => ({ user, teams: [{ abbr, name: `${abbr} Testers` }], discordId, matched });
const MANAGERS = [manager("AAA", "first_user", ME), manager("BBB", "Second", "100000000000000002"), manager("CCC", "Third", null)];

test("the tracker lists who hasn't redeemed under the picks, by team and gamertag without tags, and a pick takes them off", async () => {
  const w = world();
  w.deps.managers = async () => MANAGERS;
  await w.publish();
  assert.match(w.only("C-track").content, /Nobody has picked yet\.\n\n\*\*Not redeemed yet \(3\):\*\* AAA first\\_user · BBB Second · CCC Third$/);
  await w.pick();
  const tracker = w.only("C-track");
  assert.match(tracker.content, /• <@100000000000000001> · \*\*Option A\*\*[^\n]*\n\n\*\*Not redeemed yet \(2\):\*\* BBB Second · CCC Third$/);
  assert.doesNotMatch(tracker.content, /100000000000000002/);
  assert.deepEqual(tracker.allowed_mentions, { parse: [] });
});

test("the tracker says so when everyone has redeemed, and when picking has closed", async () => {
  const w = world();
  w.deps.managers = async () => [MANAGERS[0]];
  await w.publish();
  await w.pick();
  assert.match(w.only("C-track").content, /\*\*Not redeemed yet \(0\):\*\* every manager has redeemed\./);
  w.deps.managers = async () => MANAGERS;
  w.deps.now = () => new Date("2027-01-09T00:00:00.000Z");
  await redemptionUpdateCmd(LEAGUE, { by: ADMIN }, w.update);
  assert.match(w.only("C-track").content, /\*\*Not redeemed \(2\), picking has closed:\*\* BBB Second · CCC Third/);
});

for (const [how, managers] of [["fail", async () => { throw new Error("no league data"); }], ["never answer", () => new Promise<never>(() => {})]] as const) {
  test(`when the managers ${how}, the rest of the tracker still posts and /redemptionupdate still redraws`, async () => {
    const w = world();
    w.deps.managers = managers;
    w.deps.managersMs = 20;
    await w.publish();
    await w.pick();
    const tracker = w.only("C-track").content;
    assert.match(tracker, /who has redeemed \(1\)/);
    assert.match(tracker, /Steroid: 0 used, 2 left/);
    assert.match(tracker, /\*\*Not redeemed yet:\*\* couldn't be checked just now\./);
    assert.match(w.logs.join("\n"), /couldn't list who hasn't redeemed/);
    assert.match(await redemptionUpdateCmd(LEAGUE, { by: ADMIN }, w.update), /up to date/);
  });
}

test("the real posting reads the managers from the league data and the members' linked accounts", async () => {
  const data = smallLeague();
  data.teams[3].user = "";
  const s = discordWorld({ data });
  s.settings().redemption = { ...CFG, guildId: s.guild };
  s.db.tables.redemption_events = [eventRow({ league_id: s.id, published_at: NOW.toISOString() })];
  s.db.tables.redemptions = [];
  s.db.tables.redemption_uses = [];
  s.db.tables.league_members = [{ league_id: s.id, user_id: "u1" }];
  s.db.tables.ea_connections = [{ id: 1, user_id: "u1", persona_name: "User1" }];
  s.db.users.push({ id: "u1", app_metadata: { discord_id: ME } });
  await postEvent(s.id, EVENT, { ...realPostDeps(), serial: (_l, work) => work(), draw: async () => undefined, now: () => NOW });
  const tracker = s.discord.sent("POST", /C-track\/messages/)[0].body.content as string;
  // user1 is the only one with a site account here
  assert.match(tracker, /\*\*Not redeemed yet \(1\):\*\* CAR user1\nCan't check: LA, PIT$/);
});

test("a team that can't be checked is listed on its own line of the tracker, not as not redeemed", async () => {
  const w = world();
  w.deps.managers = async () => [...MANAGERS, manager("DDD", "Fourth", null, false), manager("EEE", "Fifth", null, false)];
  await w.publish();
  assert.match(w.only("C-track").content, /\*\*Not redeemed yet \(3\):\*\* AAA first\\_user · BBB Second · CCC Third\nCan't check: DDD, EEE$/);
  w.deps.managers = async () => [MANAGERS[0], manager("DDD", "Fourth", null, false)];
  await w.pick();
  assert.match(w.only("C-track").content, /\*\*Not redeemed yet \(0\):\*\* everyone who could be checked has redeemed\.\nCan't check: DDD$/);
});

for (const [how, managers] of [["fail", async () => { throw new Error("no league data"); }], ["never answer", () => new Promise<never>(() => {})]] as const) {
  test(`the redraw for a passed date posts, but isn't done, when the managers ${how}`, async () => {
    const w = world();
    await w.publish();
    w.deps.managers = managers;
    w.deps.managersMs = 20;
    w.deps.now = () => new Date("2027-01-09T00:00:00.000Z");
    assert.equal(await postDatePassed(LEAGUE, EVENT, w.deps), false);
    assert.match(w.only("C-track").content, /\*\*Not redeemed:\*\* couldn't be checked just now\./);
    w.deps.managers = async () => MANAGERS;
    assert.equal(await postDatePassed(LEAGUE, EVENT, w.deps), true);
    assert.match(w.only("C-track").content, /picking has closed/);
  });
}
