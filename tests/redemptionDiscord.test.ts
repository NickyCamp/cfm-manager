// Holiday redemptions, phase 3: /redemptionchannels, /redemptionupdate and the posts that follow what happens on the site. The real
// database adapters (redemptionDb, redemptionPostDb, grantQueueDb) run against a small in-memory client, and Discord is a fake that keeps
// its channels and messages. No network, no database; every id and name is made up.
import { test } from "node:test";
import assert from "node:assert/strict";
import { NOT_ADMIN } from "../src/lib/discord/admin";
import { redemptionChannelsCmd, type SetupDeps } from "../src/lib/discord/redemptionChannels";
import { grantQueueEnv, redemptionEventChoices, redemptionUpdateCmd, type TapDeps, type UpdateDeps } from "../src/lib/discord/redemptionCommands";
import { channelsOf, GRANT_QUEUE_IDS, postEvent, refreshLiveEvents, splitMessages, type PostDeps } from "../src/lib/discord/redemptionTracker";
import { queueCancelGate, queueTap } from "../src/lib/discord/storeQueue";
import { COMMANDS } from "../src/lib/discord/commands";
import type { LinkedLeague } from "../src/lib/discord/links";
import type { ComponentInteraction } from "../src/lib/discord/marketButtons";
import { publishAndPost, redeem, unpublishEvent } from "../src/lib/redemptions/actions";
import { grantQueueDb, redemptionDb, redemptionPostDb } from "../src/lib/redemptions/db";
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
      eq: (col: string, v: unknown) => { tests.push((r) => r[col] === v); return q; },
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
  count_limits: false, apply_rating_caps: false, published_at: null, info_message_ids: null,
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
  const down = { on: false, uploads: false };
  const reply = (status: number, data: Row = {}) => ({ ok: status < 300, status, data });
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
    const m = /^\/channels\/([^/]+)\/messages(?:\/([^/]+))?$/.exec(path);
    if (m) {
      const [, channel, id] = m;
      if (files?.length && down.uploads) return reply(403, { code: 50013 });
      const sent = files?.map((f) => f.filename);
      if (method === "POST") { const made = String(++next); messages.set(made, { ...(b as Omit<Msg, "channel" | "files">), channel, files: sent ?? [] }); return reply(200, { id: made }); }
      if (messages.get(id)?.channel !== channel) return reply(404);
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
  const drawn: { title: string; storeOn: boolean; leagueName: string }[] = [];
  const picture = { broken: false };
  const cfg = o.cfg === undefined ? CFG : o.cfg;
  const deps: PostDeps = {
    channels: async () => (cfg ? { slug: "test", name: "Test League", cfg } : null),
    draw: async (event, opts) => {
      if (picture.broken) return undefined;
      drawn.push({ title: event.title, ...opts });
      return { data: Buffer.alloc(2000), filename: "redemption.png", contentType: "image/png" };
    },
    db: () => redemptionPostDb(LEAGUE, client),
    dc: discord.dc as PostDeps["dc"],
    storeOn: async () => true,
    serial: (_l, work) => work(),
    base: "https://example.test",
    now: () => NOW,
    log: (m) => logs.push(m),
  };
  const db = redemptionDb(LEAGUE, client);
  const update: UpdateDeps = { db: async () => db, live: (l) => refreshLiveEvents(l, deps), now: () => NOW };
  const publish = () => publishAndPost(db, NOW, { eventId: EVENT, by: ADMIN }, (eventId) => postEvent(LEAGUE, eventId, deps));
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
  return { tables, client, discord, deps, db, logs, drawn, picture, update, publish, pick, use, tapDeps, only };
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

test("/redemptionchannels makes the category and four read-only channels once, adopts #admin-redemptions untouched and posts nothing", async () => {
  const s = setup(SERVER);
  const first = await s.run();
  const made = s.discord.calls.filter((c) => c.method === "POST");
  assert.deepEqual(made.map((c) => c.body!.name), ["Redemption", "redemption-info", "redemption-log", "redemption-tracker", "redemption-completed"]);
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

test("the two commands are registered with short descriptions", () => {
  for (const name of ["redemptionchannels", "redemptionupdate"]) {
    const c = COMMANDS.find((x) => x.name === name) as { description: string; options?: { description: string; autocomplete?: boolean }[] };
    assert.ok(c.description.startsWith("Admins:") && c.description.length <= 100, c.description);
    for (const o of c.options ?? []) assert.ok(o.description.length <= 100 && o.autocomplete, o.description);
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
  assert.equal(info.content, "🎁 **Holiday Redemption**\nPick on the site: <https://example.test/l/test/redeem>");
  assert.deepEqual(info.files, ["redemption.png"]);
  assert.deepEqual(w.drawn, [{ title: "Holiday Redemption", storeOn: true, leagueName: "Test League" }]);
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
  assert.match(await redemptionUpdateCmd(LEAGUE, { eventId: EVENT, by: ADMIN }, w.update), /Published[\s\S]*\/redemptionchannels/);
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
  assert.match(words.content, /doesn't count toward the store's season limits/);
  assert.match(words.content, /Pick on the site: <https:\/\/example\.test\/l\/test\/redeem>/);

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
