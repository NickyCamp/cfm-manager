// Holiday redemptions, phase 4: /redeem in Discord. The real port (redemptions/discordPort.ts) runs, with the real pick and use work, the
// real database adapters and the real posting code, against a small in-memory client and a fake Discord; only the member lock is swapped
// for one in memory. No network, no database; every id and name is made up.
import { test } from "node:test";
import assert from "node:assert/strict";
import { isDeepStrictEqual } from "node:util";
import { isRedeemTap, redeemAutocomplete, redeemCmd, redeemTap, type RedeemEnv } from "../src/lib/discord/redeemCommands";
import { COMMANDS } from "../src/lib/discord/commands";
import { helpReply, TIPS } from "../src/lib/discord/help";
import type { Interaction } from "../src/lib/discord/handlers";
import type { ComponentInteraction } from "../src/lib/discord/marketButtons";
import type { PostDeps } from "../src/lib/discord/redemptionTracker";
import { grantUseDb, redemptionDb, redemptionPostDb } from "../src/lib/redemptions/db";
import { redeemPort } from "../src/lib/redemptions/discordPort";
import { afterGrantUse, afterPick } from "../src/lib/redemptions/hooks";
import { whoMayRedeemInDiscord } from "../src/lib/redemptions/site";
import type { SeasonNow } from "../src/lib/redemptions/wheel";
import { DEFAULT_REDEMPTION_CATALOG } from "../src/lib/redemptions/inventory";
import { DEV_STEP_KEY, MINI_OR_BULK_KEY } from "../src/lib/redemptions/specials";
import { DEFAULT_CATALOG } from "../src/lib/store/catalogDoc/defaults";
import { effectSnapshot, type PlayerInfo } from "../src/lib/store/eligibility";
import { DEFAULT_SEASON_STARTS } from "../src/lib/store/items";
import { LINK_HELP } from "../src/lib/store/site";

const LEAGUE = "league-a", SLUG = "tst";
const GUILD = "900000000000000001";
const ME = "100000000000000001", OTHER = "100000000000000002", STRANGER = "100000000000000003", UNLINKED = "100000000000000004";
const NOW = new Date("2026-12-24T12:00:00.000Z");
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const [OPEN, DRAFT, CLOSED, PICKED, UPCOMING] = [1, 2, 3, 4, 5].map(uuid);

type Row = Record<string, unknown>;

// ---------- the database ----------

/** Supabase's query builder, as far as these reads and writes use it, over rows in memory. */
function fakeClient(tables: Record<string, Row[]>) {
  let ids = 500;
  const from = (table: string) => {
    const rows = (tables[table] ??= []);
    const tests: ((r: Row) => boolean)[] = [];
    let change: Row | null = null, added: Row | null = null, window: [number, number] | null = null;
    const sorts: { col: string; asc: boolean }[] = [];
    let cols: string[] | null = null;
    /** Only the columns asked for, so one a read forgets is missed here too (nested selects are handed back whole). */
    const picked = (r: Row): Row => (cols ? Object.fromEntries(cols.filter((c) => c in r).map((c) => [c, r[c]])) : r);
    const run = () => {
      if (added) {
        const clash = table === "redemptions"
          ? rows.some((r) => r.event_id === added!.event_id && r.discord_user_id === added!.discord_user_id && r.status === "active")
          : rows.some((r) => r.message_id != null && r.message_id === added!.message_id);
        if (clash) return { data: null, count: null, error: { code: "23505", message: "duplicate" } };
        const defaults = table === "redemptions"
          ? { id: uuid(++ids), status: "active", redeemed_at: NOW.toISOString(), log_message_id: null }
          : { needs_review: false, review_note: null, applied_by: null, applied_at: null, queue_message_id: null, completed_message_id: null, log_message_id: null, verify_state: null };
        rows.push({ ...defaults, ...structuredClone(added) });
        return { data: null, count: null, error: null };
      }
      let hit = rows.filter((r) => tests.every((t) => t(r)));
      if (change) hit.forEach((r) => Object.assign(r, structuredClone(change!)));
      for (const s of [...sorts].reverse()) hit = [...hit].sort((a, b) => String(a[s.col] ?? "").localeCompare(String(b[s.col] ?? "")) * (s.asc ? 1 : -1));
      if (window) hit = hit.slice(window[0], window[1] + 1);
      return { data: structuredClone(hit.map(picked)), count: hit.length, error: null };
    };
    const q = {
      select: (list?: string) => { if (list && !list.includes("(")) cols = list.split(",").map((c) => c.trim()); return q; },
      insert: (row: Row) => { added = row; return q; },
      update: (patch: Row) => { change = patch; return q; },
      eq: (col: string, v: unknown) => { tests.push((r) => (r[col] && typeof r[col] === "object" ? isDeepStrictEqual(r[col], JSON.parse(String(v))) : r[col] === v)); return q; },
      neq: (col: string, v: unknown) => { tests.push((r) => r[col] !== v); return q; },
      is: (col: string, v: unknown) => { tests.push((r) => (r[col] ?? null) === v); return q; },
      in: (col: string, list: unknown[]) => { tests.push((r) => list.includes(r[col])); return q; },
      not: (col: string, op: string, v: unknown) => {
        if (op === "is") tests.push((r) => (r[col] ?? null) !== v);
        else tests.push((r) => !String(v).slice(1, -1).split(",").includes(String(r[col])));
        return q;
      },
      gt: (col: string, v: string) => { tests.push((r) => String(r[col] ?? "") > v); return q; },
      order: (col: string, o?: { ascending?: boolean }) => { sorts.push({ col, asc: o?.ascending !== false }); return q; },
      range: (a: number, b: number) => { window = [a, b]; return q; },
      maybeSingle: async () => { const r = run(); return { data: r.data?.[0] ?? null, error: r.error }; },
      then: (done: (x: ReturnType<typeof run>) => unknown) => Promise.resolve(run()).then(done),
    };
    return q;
  };
  return () => ({ from }) as never;
}

// ---------- the world ----------

const ITEMS_HELD = [
  { id: uuid(20), grant_key: "ota_xl", label: "OTA-XL", qty: 3 },
  { id: uuid(21), grant_key: "steroid", label: "Steroid", qty: 2 },
  { id: uuid(22), grant_key: DEV_STEP_KEY, label: "Dev Increase", qty: 2 },
  { id: uuid(23), grant_key: MINI_OR_BULK_KEY, label: "Mini Steroid / Special Bulk", qty: 3 },
  { id: uuid(24), grant_key: "special:custom", label: "+1 Kick Power", qty: 1 },
];
const [OTA_XL, STEROID, DEV, MINI, CUSTOM] = ITEMS_HELD.map((i) => i.id);

const player = (id: number, name: string, pos: string, dev: number, ratings: Record<string, number> = {}): PlayerInfo => ({ id, name, pos, dev, ratings });
const ROSTER = [player(1, "Alex Example", "QB", 2, { AWR: 70, MCV: 40 }), player(2, "Sam Sample", "WR", 0, { AWR: 60, MCV: 50 }), player(3, "Max Factor", "CB", 3, { AWR: 90, MCV: 90 })];

const optionRows = (base: number) => [
  { id: uuid(base), position: 1, label: "Option A", redemption_option_items: ITEMS_HELD.map((i, n) => ({ ...i, id: base === 100 ? i.id : uuid(base * 10 + n), position: n + 1, special: null })) },
  { id: uuid(base + 1), position: 2, label: "Option B", redemption_option_items: [{ id: uuid(base * 10 + 9), position: 1, grant_key: "amnesty", label: "Amnesty", qty: 1, special: null }] },
];
const eventRow = (id: string, title: string, base: number, over: Row = {}): Row => ({
  id, league_id: LEAGUE, title, opens_at: "2026-12-20T00:00:00.000Z", closes_at: "2026-12-30T00:00:00.000Z", use_by: "2027-01-15T00:00:00.000Z",
  published_at: "2026-12-19T00:00:00.000Z", info_message_ids: null, redemption_options: optionRows(base), ...over,
});
const A = uuid(100), B = uuid(101);

/** An inventory whose admin has added limits and rating caps (the store's): the built-in one has none. */
const LIMITED = {
  ...DEFAULT_REDEMPTION_CATALOG, limits: DEFAULT_CATALOG.limits,
  items: DEFAULT_REDEMPTION_CATALOG.items.map((i) => DEFAULT_CATALOG.items.find((s) => s.key === i.key) ?? i),
};

/** `starts`: the league's season calendar; left out, it has none. `limited`: its redemption inventory is LIMITED. */
function world(o: { useBy?: string | null; starts?: string[]; picked?: boolean; events?: Row[]; limited?: boolean; /** Where the league stands, read fresh. */ league?: { season: SeasonNow | null } } = {}) {
  const tables: Record<string, Row[]> = {
    redemption_events: o.events ?? [eventRow(OPEN, "Holiday", 100, { use_by: o.useBy === undefined ? "2027-01-15T00:00:00.000Z" : o.useBy })],
    redemptions: [], redemption_uses: [], store_uses: [],
  };
  if (o.picked) tables.redemptions.push({ id: uuid(900), league_id: LEAGUE, event_id: OPEN, discord_user_id: ME, option_id: A, status: "active", redeemed_at: "2026-12-21T00:00:00.000Z", log_message_id: null });
  const client = fakeClient(tables);

  const messages: { channel: string; id: string; content: string }[] = [];
  let next = 7000000000000;
  const postDeps: PostDeps = {
    leftovers: async () => ({ info: [], tracker: [] }),
    channels: async () => ({ slug: SLUG, name: "Test League", cfg: { guildId: GUILD, infoChannelId: "C-info", logChannelId: "C-log", trackerChannelId: "C-track", completedChannelId: "C-done", queueChannelId: "C-queue" } }),
    db: () => redemptionPostDb(LEAGUE, client),
    dc: async (method, path, body) => {
      const m = /^\/channels\/([^/]+)\/messages(?:\/([^/]+))?$/.exec(path);
      if (m && method === "POST") { const id = String(++next); messages.push({ channel: m[1], id, content: String((body as Row).content) }); return { ok: true, status: 200, data: { id } }; }
      if (m && method === "PATCH") messages.find((x) => x.id === m[2])!.content = String((body as Row).content);
      return { ok: true, status: 200, data: {} };
    },
    draw: async () => undefined,
    serial: (_l, work) => work(),
    base: "https://site.test",
    now: () => NOW,
    log: (m) => { throw new Error(m); },
  };
  const inChannel = (c: string) => messages.filter((m) => m.channel === c).map((m) => m.content);

  const locks = new Set<string>();
  /** Makes the next writes go wrong the ways the site's own messages cover. */
  const fails = { lock: false, addUse: false, addPick: false, inventory: false };
  const roster = structuredClone(ROSTER);
  const lock = async (id: string) => {
    if (fails.lock) throw new Error("the database is down");
    if (locks.has(id)) return "busy" as const;
    locks.add(id);
    return "ok" as const;
  };
  const unlock = async (id: string) => { locks.delete(id); };
  const posts: Promise<void>[] = [];
  const hooks = { picks: 0, uses: 0 };
  let now = NOW;
  const users: Record<string, string> = { [ME]: "user-1", [OTHER]: "user-2", [STRANGER]: "user-3" };
  const port = redeemPort({
    client,
    member: (slug, discordId) => whoMayRedeemInDiscord(slug, discordId, { leagueId: async () => LEAGUE, isMember: async (_l, u) => u !== "user-3", userFor: async (d) => users[d] ?? null }),
    team: async (_slug, _league, userId) => (userId === "user-1" ? { team: { id: 5, abbr: "TST", name: "Testers" }, players: roster } : { team: null, players: [] }),
    db: () => {
      const db = redemptionDb(LEAGUE, client);
      return { ...db, lock, unlock, addRedemption: async (r) => (fails.addPick ? "changed" : db.addRedemption(r)) };
    },
    useDb: () => {
      const db = grantUseDb(LEAGUE, client);
      return { ...db, lock, unlock, addUse: async (r) => (fails.addUse ? "changed" : db.addUse(r)) };
    },
    seasonStarts: async () => o.starts ?? [],
    catalog: async () => (fails.inventory ? null : o.limited ? LIMITED : DEFAULT_REDEMPTION_CATALOG),
    leagueData: async () => null,
    season: async () => o.league?.season ?? null,
    now: () => now,
    picked: (e) => { hooks.picks++; posts.push(afterPick(e, postDeps)); },
    used: (e) => { hooks.uses++; posts.push(afterGrantUse(e, postDeps)); },
  });
  let n = 0;
  const batch = ++batches; // request ids differ between tests (the taps already seen are remembered per server instance)
  const env: RedeemEnv = { port, newId: () => `abcdef0123456789abcdef${String(batch).padStart(5, "0")}${String(++n).padStart(5, "0")}`, slugFor: async () => SLUG, now: () => now, base: "https://site.test" };
  return {
    tables, env, hooks, locks, fails, roster, inChannel,
    uses: () => tables.redemption_uses,
    picks: () => tables.redemptions,
    later: (iso: string) => { now = new Date(iso); },
    settle: () => Promise.all(posts),
  };
}
let batches = 0;

// ---------- Discord's side ----------

type O = { name: string; value?: string | number; focused?: boolean };
const slash = (sub: string, options: O[] = [], user = ME): Interaction => ({
  type: 2, id: "1", application_id: "2", token: "t", guild_id: GUILD, member: { user: { id: user, username: "member" } },
  data: { name: "redeem", options: [{ type: 1, name: sub, options: options.map((x) => ({ type: 3, ...x })) }] },
} as unknown as Interaction);
type Sent = { content?: string; embeds?: unknown[]; components?: unknown[]; flags?: number; allowed_mentions?: { parse: string[] } };
const tap = (customId: string, shown?: Sent, user = ME): ComponentInteraction => ({
  type: 3, id: "1", application_id: "2", token: "t", guild_id: GUILD, member: { user: { id: user, username: "member" } },
  data: { custom_id: customId }, message: { embeds: structuredClone(shown?.embeds) },
} as unknown as ComponentInteraction);
const buttons = (m: Sent) => (m.components ?? []).flatMap((r) => (r as { components: { custom_id: string; label: string }[] }).components);
const press = (w: ReturnType<typeof world>, shown: Sent, label: string, user = ME) => {
  const b = buttons(shown).find((x) => x.label === label)!;
  assert.ok(b, `a ${label} button`);
  assert.ok(b.custom_id.length <= 100 && isRedeemTap(b.custom_id), b.custom_id);
  return redeemTap(tap(b.custom_id, shown, user), w.env);
};
const run = (w: ReturnType<typeof world>, sub: string, options: O[] = [], user = ME) => redeemCmd(slash(sub, options, user), SLUG, w.env);
const box = (w: ReturnType<typeof world>, sub: string, options: O[], user = ME) => redeemAutocomplete(slash(sub, options, user), SLUG, w.env, "server");
const askUse = (w: ReturnType<typeof world>, item: string, opts: O[] = []) => run(w, "use", [{ name: "item", value: item }, ...opts]);
/** A refusal: the words, and no Confirm to tap. */
const refused = (m: Sent, want: RegExp) => { assert.match(m.content!, want); assert.equal(buttons(m).length, 0, "no buttons"); };

// ---------- pick ----------

const manyEvents = () => [
  eventRow(OPEN, "Open One", 100),
  eventRow(DRAFT, "Secret Draft", 200, { published_at: null }),
  eventRow(CLOSED, "Closed One", 300, { closes_at: "2026-12-23T00:00:00.000Z" }),
  eventRow(PICKED, "Picked One", 400),
  eventRow(UPCOMING, "Later One", 500, { opens_at: "2026-12-29T00:00:00.000Z" }),
];
const pickedToo = (w: ReturnType<typeof world>) => w.picks().push({ id: uuid(901), league_id: LEAGUE, event_id: PICKED, discord_user_id: ME, option_id: uuid(400), status: "active", redeemed_at: "2026-12-21T00:00:00.000Z" });

test("/redeem pick's box offers only published, open events the member hasn't picked from: never a draft", async () => {
  const w = world({ events: manyEvents() });
  pickedToo(w);
  assert.deepEqual(await box(w, "pick", [{ name: "event", value: "", focused: true }]), [{ name: "Open One", value: OPEN }]);
  assert.deepEqual(await box(w, "pick", [{ name: "event", value: "secret", focused: true }]), []);
  // someone who hasn't picked there gets that one too, and still no draft
  assert.deepEqual((await box(w, "pick", [{ name: "event", value: "", focused: true }], OTHER)).map((c) => c.name).sort(), ["Open One", "Picked One"]);
  for (const user of [STRANGER, UNLINKED]) assert.deepEqual(await box(w, "pick", [{ name: "event", value: "", focused: true }], user), []);
  // outside the league's own server there is nothing
  assert.deepEqual(await redeemAutocomplete(slash("pick", [{ name: "event", value: "", focused: true }]), SLUG, w.env, "user"), []);
});

test("/redeem pick refuses closed, not yet open, already picked and non-members; a draft reads like an event that isn't there", async () => {
  const w = world({ events: manyEvents() });
  pickedToo(w);
  const ask = (id: string, user = ME) => run(w, "pick", [{ name: "event", value: id }], user);
  refused(await ask(CLOSED), /Picking has closed\./);
  refused(await ask(UPCOMING), /Picking hasn't opened yet\./);
  refused(await ask(PICKED), /You already picked \*\*Option A\*\* for \*\*Picked One\*\*/);
  const draft = await ask(DRAFT), nothing = await ask(uuid(77));
  assert.equal(draft.content, nothing.content);
  assert.doesNotMatch(draft.content!, /Secret/);
  refused(await ask(OPEN, STRANGER), /Only members of this league can redeem/);
  assert.equal((await ask(OPEN, UNLINKED)).content, LINK_HELP);
});

test("pick, then Confirm: recorded once however often it is tapped, logged and put on the tracker", async () => {
  const w = world();
  const options = await run(w, "pick", [{ name: "event", value: OPEN }]);
  assert.equal(options.flags, 64);
  assert.deepEqual(options.allowed_mentions, { parse: [] });
  assert.deepEqual(buttons(options).map((b) => b.label), ["Option A", "Option B"]);
  assert.match(JSON.stringify(options.embeds), /3 × OTA-XL[\s\S]*1 × Amnesty/);
  assert.equal(w.picks().length, 0);

  const sure = (await press(w, options, "Option A")).message!;
  assert.match(sure.content!, /This is final — confirm\?/);
  assert.deepEqual(buttons(sure).map((b) => b.label), ["Confirm", "Back"]);
  const back = (await press(w, sure, "Back")).message!;
  assert.deepEqual(buttons(back).map((b) => b.label), ["Option A", "Option B"]);
  assert.equal(w.picks().length, 0, "nothing is recorded before Confirm");

  const [first, second] = await Promise.all([press(w, sure, "Confirm"), press(w, sure, "Confirm")]);
  assert.match(first.message!.content!, /✅ You picked \*\*Option A\*\* for \*\*Holiday\*\*/);
  assert.deepEqual(first.message!.components, []);
  assert.match(second.reply!, /already sent/);
  assert.equal(second.message, undefined);
  await w.settle();
  assert.equal(w.picks().length, 1);
  assert.equal(w.picks()[0].option_id, A);
  assert.equal(w.hooks.picks, 1);
  assert.equal(w.inChannel("C-log").length, 1);
  assert.match(w.inChannel("C-log")[0], new RegExp(`<@${ME}> picked \\*\\*Option A\\*\\* in \\*\\*Holiday\\*\\*`));
  assert.match(w.inChannel("C-track")[0], /Holiday[\s\S]*Option A/);

  // an old button for the other option, tapped afterwards, changes nothing
  refused((await press(w, options, "Option B")).message!, /You already picked \*\*Option A\*\*/);
  assert.equal(w.picks().length, 1);
});

test("another member can't tap the buttons, and a Confirm tapped after picking closed records nothing", async () => {
  const w = world();
  const options = await run(w, "pick", [{ name: "event", value: OPEN }]);
  const sure = (await press(w, options, "Option A")).message!;
  for (const [shown, label] of [[options, "Option A"], [sure, "Confirm"], [sure, "Back"]] as const) {
    const r = await press(w, shown, label, OTHER);
    assert.match(r.reply!, /aren't yours/);
    assert.equal(r.message, undefined);
  }
  assert.equal(w.picks().length, 0);
  w.later("2026-12-30T00:00:00.000Z");
  assert.match((await press(w, sure, "Confirm")).message!.content!, /❌ Picking has closed\./);
  assert.equal(w.picks().length, 0);
  assert.equal(w.hooks.picks, 0);
});

// ---------- use ----------

test("/redeem use boxes: held items with what's left, and your own players only", async () => {
  const w = world({ picked: true });
  const items = await box(w, "use", [{ name: "item", value: "", focused: true }]);
  assert.deepEqual(items[0], { name: "OTA-XL · 3 left · Holiday", value: OTA_XL });
  assert.equal(items.length, 5);
  const who = async (item: string, name = "player", extra: O[] = []) => (await box(w, "use", [{ name: "item", value: item }, ...extra, { name, value: "", focused: true }])).map((c) => c.value);
  assert.deepEqual(await who(OTA_XL), ["1", "2", "3"]);
  assert.deepEqual(await who(DEV), ["1", "2"], "an X-Factor has no step left");
  assert.deepEqual(await who(OTA_XL, "player2", [{ name: "player", value: "1" }]), ["2", "3"]);
  assert.deepEqual(await box(w, "use", [{ name: "item", value: "", focused: true }], OTHER), [], "no pick, nothing held");
});

test("an OTA-XL with ratings: the confirmation shows from and to, Confirm queues one pending use and the hook posts it", async () => {
  const w = world({ picked: true });
  const sure = await askUse(w, OTA_XL, [{ name: "player", value: "2" }, { name: "ratings", value: "awr 4, mcv 3" }]);
  assert.match(sure.content!, /Use \*\*OTA-XL\*\* on \*\*Sam Sample\*\* \(WR, TST\)\?/);
  assert.match(sure.content!, /\*\*Sam Sample\*\*: AWR 60 → 64 \(\+4\), MCV 50 → 53 \(\+3\)/);
  assert.match(sure.content!, /2 of 3 would be left/);
  assert.doesNotMatch(sure.content!, /season limits|rating caps/, "no store, nothing to say about it");
  assert.deepEqual(buttons(sure).map((b) => b.label), ["Confirm", "Cancel"]);
  assert.equal(w.uses().length, 0);

  assert.match((await press(w, sure, "Confirm", OTHER)).reply!, /aren't yours/);
  assert.equal(w.uses().length, 0);

  const [first, second] = await Promise.all([press(w, sure, "Confirm"), press(w, sure, "Confirm")]);
  assert.match(first.message!.content!, /✅ Used \*\*OTA-XL\*\* on \*\*Sam Sample\*\* \(WR\)/);
  assert.deepEqual([first.message!.components, first.message!.embeds], [[], []]);
  assert.match(second.reply!, /already sent/);
  await w.settle();
  assert.equal(w.uses().length, 1);
  const u = w.uses()[0];
  assert.deepEqual([u.status, u.item_key, u.option_item_id, u.event_id, u.discord_user_id, u.qty], ["pending", "ota_xl", OTA_XL, OPEN, ME, 1]);
  assert.match(String(u.message_id), /^grant:abcdef/);
  assert.deepEqual((u.details as { add: unknown }).add, { "2": { AWR: 4, MCV: 3 } });
  assert.deepEqual((u.details as { effect: unknown }).effect, effectSnapshot("ota_xl", DEFAULT_REDEMPTION_CATALOG), "a redeemed use keeps what the item did");
  assert.equal(w.hooks.uses, 1);
  assert.equal(w.inChannel("C-queue").length, 1);
  assert.equal(w.inChannel("C-log").length, 1);
  assert.match(w.inChannel("C-track")[0], /OTA-XL: 1 used, 2 left/);
});

test("an OTA-XL shared with a second player sends both sets of points", async () => {
  const w = world({ picked: true });
  const sure = await askUse(w, OTA_XL, [{ name: "player", value: "2" }, { name: "ratings", value: "AWR+4" }, { name: "player2", value: "1" }, { name: "ratings2", value: "mcv 3" }]);
  assert.match(sure.content!, /\*\*Alex Example\*\*: MCV 40 → 43 \(\+3\)/);
  await press(w, sure, "Confirm");
  assert.deepEqual((w.uses()[0].details as { add: unknown }).add, { "2": { AWR: 4 }, "1": { MCV: 3 } });
});

test("a Dev Increase says which step it is; Cancel queues nothing", async () => {
  const w = world({ picked: true });
  const sure = await askUse(w, DEV, [{ name: "player", value: "2" }]);
  assert.match(sure.content!, /It will: Dev: Normal → Star\./);
  const cancelled = (await press(w, sure, "Cancel")).message!;
  assert.match(cancelled.content!, /Cancelled/);
  assert.deepEqual([cancelled.components, cancelled.embeds], [[], []]);
  assert.equal(w.uses().length, 0);
  await press(w, sure, "Confirm");
  assert.equal(w.uses()[0].item_key, "ns");
  refused(await askUse(w, DEV, [{ name: "player", value: "2" }]), /already has a dev upgrade waiting/);
  refused(await askUse(w, DEV, [{ name: "player", value: "3" }]), /already X-Factor/);
});

test("a Dev Increase that would now be another step is refused on Confirm; the success reply names the step", async () => {
  const w = world({ picked: true });
  const sure = await askUse(w, DEV, [{ name: "player", value: "2" }]);
  assert.match(sure.content!, /Dev: Normal → Star/);
  w.roster[1].dev = 1; // a sync showed him as a Star before Confirm was tapped
  const r = (await press(w, sure, "Confirm")).message!;
  assert.equal(r.content, "❌ Sam Sample's dev changed since you checked: it would now be Star → Superstar. Run /redeem use again.");
  assert.deepEqual(r.components, []);
  assert.equal(w.uses().length, 0);
  assert.equal(w.hooks.uses, 0);

  const again = await askUse(w, DEV, [{ name: "player", value: "2" }]);
  assert.match((await press(w, again, "Confirm")).message!.content!, /✅ Used \*\*Dev Increase\*\* on \*\*Sam Sample\*\* \(WR\): Dev: Star → Superstar\./);
  assert.deepEqual(w.uses().map((u) => u.item_key), ["sss"]);
});

test("a dev step an admin applied between the check and Confirm changes the step too", async () => {
  const w = world({ picked: true });
  const sure = await askUse(w, DEV, [{ name: "player", value: "2" }]);
  w.uses().push({
    league_id: LEAGUE, message_id: "grant:ffff0000ffff0000", event_id: OPEN, redemption_id: uuid(900), option_item_id: DEV, discord_user_id: ME, item_key: "ns", qty: 1,
    status: "applied", verify_state: "waiting", applied_at: NOW.toISOString(), used_at: NOW.toISOString(), details: { players: [{ id: "2", name: "Sam Sample", position: "WR" }] },
  });
  assert.match((await press(w, sure, "Confirm")).message!.content!, /dev changed since you checked: it would now be Star → Superstar/);
  assert.equal(w.uses().length, 1, "only the applied one");
});

test("after a pick or a use the boxes show it at once", async () => {
  const w = world();
  const items = () => box(w, "use", [{ name: "item", value: "", focused: true }]);
  assert.deepEqual(await items(), []);
  assert.equal((await box(w, "pick", [{ name: "event", value: "", focused: true }])).length, 1);
  const options = await run(w, "pick", [{ name: "event", value: OPEN }]);
  await press(w, (await press(w, options, "Option A")).message!, "Confirm");
  assert.equal((await items()).length, 5);
  assert.deepEqual(await box(w, "pick", [{ name: "event", value: "", focused: true }]), []);
  const held = (await items()).find((c) => c.name.startsWith("Steroid"))!;
  assert.equal(held.name, "Steroid · 2 left · Holiday");
  await press(w, await askUse(w, held.value, [{ name: "player", value: "1" }, { name: "choice", value: "thp" }]), "Confirm");
  assert.equal((await items()).find((c) => c.value === held.value)!.name, "Steroid · 1 left · Holiday");
});

test("the site's 'reload the page' messages are said in Discord's words", async () => {
  const w = world({ picked: true });
  const confirm = async () => (await press(w, await askUse(w, STEROID, [{ name: "player", value: "1" }, { name: "choice", value: "thp" }]), "Confirm")).message!.content!;
  w.fails.lock = true;
  assert.equal(await confirm(), "❌ Something went wrong. Check `/redeem mine` before you try again: it may have gone through.");
  w.fails.lock = false;
  w.fails.addUse = true;
  assert.equal(await confirm(), "❌ Your pick changed. Check `/redeem mine`, then try again.");

  const p = world();
  const options = await run(p, "pick", [{ name: "event", value: OPEN }]);
  const sure = (await press(p, options, "Option A")).message!;
  p.fails.addPick = true;
  assert.equal((await press(p, sure, "Confirm")).message!.content, "❌ The options changed. Run /redeem pick again.");
});

test("Mini / Bulk: more than you hold is refused; within it, one use spends both counts", async () => {
  const w = world({ picked: true });
  refused(await askUse(w, MINI, [{ name: "player", value: "1" }, { name: "mini", value: 2 }, { name: "bulk", value: 2 }]), /❌ You have 3 left, and that is 4\./);
  refused(await askUse(w, MINI, [{ name: "player", value: "1" }]), /Say how many to use/);
  const sure = await askUse(w, MINI, [{ name: "player", value: "1" }, { name: "mini", value: 2 }, { name: "bulk", value: 1 }]);
  assert.match(sure.content!, /2 × Mini Steroid: \+2 ACC[\s\S]*1 × Special Bulk: \+10 lbs, \+2 STR/);
  assert.match(sure.content!, /0 of 3 would be left/);
  await press(w, sure, "Confirm");
  assert.equal(w.uses().length, 1);
  assert.equal(w.uses()[0].qty, 3);
  assert.deepEqual((w.uses()[0].details as { units: unknown }).units, { mini: 2, bulk: 1 });
  refused(await askUse(w, MINI, [{ name: "player", value: "1" }, { name: "mini", value: 1 }]), /You've used all of your/);
});

test("a custom grant needs a note, which reaches the queue; it may be about no player", async () => {
  const w = world({ picked: true });
  refused(await askUse(w, CUSTOM), /needs a note for the admin/);
  refused(await askUse(w, CUSTOM, [{ name: "player", value: "1" }]), /needs a note for the admin/);
  const sure = await askUse(w, CUSTOM, [{ name: "note", value: "Kick power for my punter, ref 1 2 thp 3.4" }]);
  assert.match(sure.content!, /Your note is below/);
  assert.match(JSON.stringify(sure.embeds), /Kick power for my punter/);
  await press(w, sure, "Confirm");
  assert.deepEqual(w.uses().map((u) => [u.item_key, (u.details as { note: string }).note]), [["special:custom", "Kick power for my punter, ref 1 2 thp 3.4"]]);
});

test("the Steroid needs its choice; inputs an item doesn't use, and other people's players, are refused", async () => {
  const w = world({ picked: true });
  refused(await askUse(w, STEROID, [{ name: "player", value: "1" }]), /Pick what the Steroid does/);
  refused(await askUse(w, STEROID, [{ name: "player", value: "99" }, { name: "choice", value: "thp" }]), /player on your own team/);
  refused(await askUse(w, STEROID, [{ name: "player", value: "1" }, { name: "choice", value: "thp" }, { name: "note", value: "x" }]), /doesn't take a note/);
  refused(await askUse(w, STEROID, [{ name: "player", value: "1" }, { name: "ratings", value: "AWR+1" }]), /doesn't take ratings/);
  refused(await askUse(w, STEROID, [{ name: "player", value: "1" }, { name: "mini", value: 1 }]), /doesn't take `mini:`/);
  refused(await askUse(w, OTA_XL, [{ name: "player", value: "1" }, { name: "choice", value: "thp" }]), /doesn't take a choice/);
  refused(await askUse(w, OTA_XL, [{ name: "player", value: "1" }]), /needs the ratings/);
  refused(await askUse(w, uuid(888), [{ name: "player", value: "1" }]), /Pick an item you hold/);
  const sure = await askUse(w, STEROID, [{ name: "player", value: "1" }, { name: "choice", value: "thp" }]);
  assert.match(sure.content!, /It will: \+1 Throw Power\./);
  await press(w, sure, "Confirm");
  assert.equal((w.uses()[0].details as { choice: string }).choice, "thp");
});

test("after use_by nothing new is used: not offered, not confirmable, and a Confirm shown before it is refused", async () => {
  const w = world({ picked: true, useBy: "2026-12-31T00:00:00.000Z" });
  const sure = await askUse(w, STEROID, [{ name: "player", value: "1" }, { name: "choice", value: "thp" }]);
  assert.match(sure.content!, /expire <t:\d+:f>/);
  w.later("2026-12-31T00:00:00.000Z");
  refused(await askUse(w, STEROID, [{ name: "player", value: "1" }, { name: "choice", value: "thp" }]), /expired, so nothing new can be used/);
  assert.match((await press(w, sure, "Confirm")).message!.content!, /❌ Your items from Holiday expired/);
  assert.equal(w.uses().length, 0);
  assert.equal(w.hooks.uses, 0);
  const gone = (await run(w, "mine")).content!;
  assert.match(gone, /Expired <t:\d+:f>/);
  assert.match(gone, /\d used, \d expired/);
});

test("a busy lock leaves the confirmation to be tapped again", async () => {
  const w = world({ picked: true });
  const sure = await askUse(w, DEV, [{ name: "player", value: "2" }]);
  w.locks.add(ME);
  const busy = await press(w, sure, "Confirm");
  assert.match(busy.reply!, /still going through/);
  assert.equal(busy.message, undefined);
  w.locks.clear();
  assert.match((await press(w, sure, "Confirm")).message!.content!, /✅ Used/);
  assert.equal(w.uses().length, 1);
});

test("with a season calendar the redemption inventory's limits and rating caps apply", async () => {
  const w = world({ picked: true, starts: DEFAULT_SEASON_STARTS, limited: true });
  const sure = await askUse(w, STEROID, [{ name: "player", value: "1" }, { name: "choice", value: "thp" }]);
  assert.doesNotMatch(sure.content!, /store/i);
  await press(w, sure, "Confirm");
  refused(await askUse(w, STEROID, [{ name: "player", value: "1" }, { name: "choice", value: "thp" }]), /❌ You've already used 1 of 1 Steroid/);
  refused(await askUse(w, OTA_XL, [{ name: "player", value: "3" }, { name: "ratings", value: "AWR+7" }]), /❌ .*cap of \d+/);
  assert.equal((await askUse(w, OTA_XL, [{ name: "player", value: "2" }, { name: "ratings", value: "AWR+7" }])).components?.length, 1);
});

test("no team: nothing to use an item on", async () => {
  const w = world();
  w.picks().push({ id: uuid(902), league_id: LEAGUE, event_id: OPEN, discord_user_id: OTHER, option_id: B, status: "active", redeemed_at: "2026-12-21T00:00:00.000Z" });
  const [item] = await box(w, "use", [{ name: "item", value: "", focused: true }], OTHER);
  refused(await run(w, "use", [{ name: "item", value: item.value }, { name: "player", value: "1" }], OTHER), /You don't run a team/);
});

// ---------- mine, the command and /help ----------

test("/redeem mine lists the pick, used and left, use-by and what waits for an admin; drafts are never in it", async () => {
  const w = world({ events: manyEvents() });
  w.picks().push({ id: uuid(900), league_id: LEAGUE, event_id: OPEN, discord_user_id: ME, option_id: A, status: "active", redeemed_at: "2026-12-21T00:00:00.000Z" });
  const sure = await askUse(w, STEROID, [{ name: "player", value: "1" }, { name: "choice", value: "thp" }]);
  await press(w, sure, "Confirm");
  const m = await run(w, "mine");
  assert.equal(m.flags, 64);
  assert.match(m.content!, /\*\*Open One\*\* · you picked \*\*Option A\*\*/);
  assert.match(m.content!, /• Steroid: 1 used, 1 left/);
  assert.match(m.content!, /• OTA-XL: 0 used, 3 left/);
  assert.match(m.content!, /Use by <t:\d+:f>\./);
  assert.match(m.content!, /⏳ Waiting for an admin: Steroid on Alex Example \(QB\)/);
  assert.match(m.content!, /\*\*Picked One\*\*: you haven't picked yet/);
  assert.match(m.content!, /\*\*Later One\*\*: picking opens/);
  assert.doesNotMatch(m.content!, /Secret|Closed One/);
  assert.ok(m.content!.length <= 2000);
});

test("/redeem is registered within Discord's limits and /help lists it for members", () => {
  type C = { name: string; description: string; required?: boolean; options?: C[] };
  const cmd = (COMMANDS as unknown as C[]).find((c) => c.name === "redeem")!;
  assert.deepEqual(cmd.options!.map((o) => o.name), ["pick", "use", "mine"]);
  for (const sub of cmd.options!) {
    const opts = sub.options ?? [];
    assert.ok([cmd, sub, ...opts].every((o) => o.description.length <= 100));
    assert.ok(opts.every((o, n) => !o.required || opts.slice(0, n).every((x) => x.required)), "required options come first");
  }
  assert.ok(TIPS.redeem.length <= 1024);
  const overview = helpReply({}).embeds![0];
  assert.match(overview.fields!.find((f) => f.name.includes("redemptions"))!.value, /\/redeem/);
  for (const id of ["sb|1", "su|1", "rqa|x", "rqc|x", "rqm|x"]) assert.ok(!isRedeemTap(id), id);
});

// ---------- an OTA-XL used as an OL-OTA-XL ----------

const withLine = (w: ReturnType<typeof world>) => w.roster.push(player(4, "Big Guy", "LT", 1, { PBK: 70 }), player(5, "Other Guard", "RG", 0, { RBK: 60 }));
const olArgs: O[] = [{ name: "as", value: "ol_ota_xl" }, { name: "player", value: "4" }, { name: "ratings", value: "PBK+9" }, { name: "player2", value: "5" }, { name: "ratings2", value: "RBK+3" }];

test("/redeem use as OL-OTA-XL: 12 points over two linemen, one off the OTA-XL pool, shown as such everywhere", async () => {
  const w = world({ picked: true });
  withLine(w);
  const sure = await askUse(w, OTA_XL, olArgs);
  assert.match(sure.content!, /Use \*\*OTA-XL\*\* as \*\*OL-OTA-XL\*\* on \*\*Big Guy\*\* \(LT, TST\) and \*\*Other Guard\*\*/);
  assert.match(sure.content!, /PBK 70 → 79 \(\+9\)/);
  assert.match(sure.content!, /2 of 3 would be left/);
  assert.doesNotMatch(sure.content!, /instead/);
  const done = (await press(w, sure, "Confirm")).message!;
  assert.match(done.content!, /✅ Used \*\*OTA-XL\*\* as \*\*OL-OTA-XL\*\* on \*\*Big Guy\*\* \(LT\)/);
  await w.settle();
  const [u] = w.uses();
  assert.deepEqual([u.grant_key, u.item_key, u.raw_name], ["ota_xl", "ol_ota_xl", "OTA-XL"]);
  assert.match(w.inChannel("C-queue")[0], /\*\*OL-OTA-XL \(from OTA-XL\)\*\*/);
  assert.match(w.inChannel("C-log")[0], /used \*\*OL-OTA-XL \(from OTA-XL\)\*\*/);
  assert.match(w.inChannel("C-track")[0], /OTA-XL: 1 used, 2 left/);
  assert.match((await run(w, "mine")).content!, /Waiting for an admin: OL-OTA-XL \(from OTA-XL\) on Big Guy/);
});

test("/redeem use: a non-lineman is refused as OL-OTA-XL, a plain OTA-XL says how to get the other, and other items take no `as`", async () => {
  const w = world({ picked: true });
  withLine(w);
  refused(await askUse(w, OTA_XL, [{ name: "as", value: "ol_ota_xl" }, { name: "player", value: "2" }, { name: "ratings", value: "AWR+4" }]), /OL-OTA-XL is only for offensive linemen/);
  const plainUse = await askUse(w, OTA_XL, [{ name: "player", value: "4" }, { name: "ratings", value: "PBK+7" }]);
  assert.match(plainUse.content!, /Use \*\*OTA-XL\*\* on \*\*Big Guy\*\*/);
  assert.match(plainUse.content!, /For an OL-OTA-XL instead \(12 points, offensive linemen only\), run \/redeem use again with `as:`\./);
  refused(await askUse(w, OTA_XL, [{ name: "player", value: "4" }, { name: "ratings", value: "PBK+12" }]), /OTA-XL gives 7 points[\s\S]*with `as:`/);
  refused(await askUse(w, STEROID, [{ name: "as", value: "ol_ota_xl" }, { name: "player", value: "1" }, { name: "choice", value: "thp" }]), /\*\*Steroid\*\* can't be used as OL-OTA-XL\. Run it again without `as:`\./);
  assert.equal(w.uses().length, 0);
});

test("/redeem use while the inventory can't be read: no OL-OTA-XL, at the question or at Confirm; a plain OTA-XL goes on", async () => {
  const w = world({ picked: true });
  withLine(w);
  const sure = await askUse(w, OTA_XL, olArgs);
  w.fails.inventory = true;
  const unread = "Couldn't read this league's redemption items; try again in a minute.";
  refused(await askUse(w, OTA_XL, olArgs), /Couldn't read this league's redemption items/);
  const tapped = await press(w, sure, "Confirm");
  assert.equal(tapped.reply, unread);
  assert.equal(tapped.message, undefined, "the confirmation stays");
  assert.equal(w.uses().length, 0);
  await press(w, await askUse(w, OTA_XL, [{ name: "player", value: "2" }, { name: "ratings", value: "AWR+4" }]), "Confirm");
  assert.deepEqual(w.uses().map((u) => u.item_key), ["ota_xl"]);
  // readable again: the same button goes through
  w.fails.inventory = false;
  assert.match((await press(w, sure, "Confirm")).message!.content!, /✅ Used/);
  assert.deepEqual(w.uses().map((u) => u.item_key), ["ota_xl", "ol_ota_xl"]);
});

test("/redeem use's player boxes follow `as`, and the option is registered", async () => {
  const w = world({ picked: true });
  withLine(w);
  const who = async (extra: O[], name = "player") => (await box(w, "use", [{ name: "item", value: OTA_XL }, ...extra, { name, value: "", focused: true }])).map((c) => c.value);
  assert.deepEqual(await who([]), ["1", "2", "3", "4", "5"]);
  assert.deepEqual(await who([{ name: "as", value: "ota_xl" }]), ["1", "2", "3", "4", "5"]);
  assert.deepEqual(await who([{ name: "as", value: "ol_ota_xl" }]), ["4", "5"]);
  assert.deepEqual(await who([{ name: "as", value: "ol_ota_xl" }, { name: "player", value: "4" }], "player2"), ["5"]);
  type C = { name: string; options?: C[]; choices?: { value: string }[] };
  const use = (COMMANDS as unknown as C[]).find((c) => c.name === "redeem")!.options!.find((o) => o.name === "use")!;
  assert.deepEqual(use.options!.find((o) => o.name === "as")!.choices!.map((c) => c.value), ["ota_xl", "ol_ota_xl"]);
});

// ---------- a deadline that is an advance ----------

test("an advance deadline: the words say it, and pick and use go by the league data read fresh", async () => {
  const words = "the advance after the Super Bowl";
  const mid = { year: 2027, stage: 1, week: 3, pulledAt: "2026-12-24T06:00:00.000Z" };
  const league: { season: SeasonNow | null } = { season: mid };
  const w = world({ league, events: [eventRow(OPEN, "Holiday", 100, { closes_at: "9999-01-01T00:00:00.000Z", use_by: null, use_by_super_bowl: true, use_by_season: 2027 })] });
  const options = await run(w, "pick", [{ name: "event", value: OPEN }]);
  assert.ok(options.content!.includes(`Picking closes and unused items expire at ${words}.`), options.content);
  assert.ok((await run(w, "mine")).content!.includes(`Picking closes at ${words}`));

  const sure = (await press(w, options, "Option A")).message!;
  league.season = null;
  assert.match((await press(w, sure, "Confirm")).reply!, /Nothing was picked/);
  assert.equal(w.picks().length, 0);
  league.season = mid;
  assert.match((await press(w, sure, "Confirm")).message!.content!, /You picked/);
  assert.ok((await run(w, "mine")).content!.includes(`Use by ${words}.`));

  const theirs = (await press(w, await run(w, "pick", [{ name: "event", value: OPEN }], OTHER), "Option A", OTHER)).message!;
  // the Super Bowl advance is synced; the cron hasn't stamped it
  league.season = { year: 2027, stage: 2, week: 0, pulledAt: "2026-12-24T11:00:00.000Z" };
  assert.match((await press(w, theirs, "Confirm", OTHER)).message!.content!, /Picking has closed/);
  assert.equal(w.picks().length, 1);
});

test("an advance deadline: a use before it goes through, and one after it is refused", async () => {
  const league: { season: SeasonNow | null } = { season: { year: 2027, stage: 1, week: 3, pulledAt: "2026-12-24T06:00:00.000Z" } };
  const w = world({ league, picked: true, events: [eventRow(OPEN, "Holiday", 100, { closes_at: "9999-01-01T00:00:00.000Z", use_by: null, use_by_super_bowl: true, use_by_season: 2027 })] });
  const confirm = async (item: string) => {
    const sure = await askUse(w, item, [{ name: "player", value: "1" }, { name: "choice", value: "thp" }]);
    return buttons(sure).length ? (await press(w, sure, "Confirm")).message!.content! : sure.content!;
  };
  assert.match(await confirm(STEROID), /It's recorded for an admin/);
  assert.equal(w.uses().length, 1);
  league.season = { year: 2027, stage: 2, week: 0, pulledAt: "2026-12-24T11:00:00.000Z" };
  assert.match(await confirm(STEROID), /expired|use-by|don't hold|pick an item/i);
  assert.equal(w.uses().length, 1);
});
