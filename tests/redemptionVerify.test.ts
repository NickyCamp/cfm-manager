// Holiday redemptions, phase 5: the check of applied redeemed uses against Madden, and the posts after the close and use-by dates. The cron (redemptions/cron.ts) runs
// with the real database adapters over a small in-memory client, a fake Discord and made-up league data. No network, no database; every id
// and name is made up.
import { test } from "node:test";
import assert from "node:assert/strict";
import { isDeepStrictEqual } from "node:util";
import type { RedemptionPictureOptions } from "../src/lib/discord/redemptionInfoImage";
import { postEvent, readChannels, type PostDeps } from "../src/lib/discord/redemptionTracker";
import { RATING_KEYS } from "../src/lib/league/ratings";
import type { Player } from "../src/lib/league/types";
import { redemptionCron, type CronDeps } from "../src/lib/redemptions/cron";
import { grantQueueDb, redemptionPostDb } from "../src/lib/redemptions/db";
import { afterGrantUse } from "../src/lib/redemptions/hooks";
import type { Leftovers } from "../src/lib/redemptions/types";
import { grantApplyDeps, type GrantQueueDeps } from "../src/lib/redemptions/queue";
import { DEFAULT_SEASON_STARTS } from "../src/lib/store/items";
import { applyUse } from "../src/lib/store/queue";
import { snapOf, VERIFY_CODES, type PlayerSnap } from "../src/lib/store/verify";

const LEAGUE = "league-a", OTHER = "league-b";
const ME = "100000000000000001";
const ADMIN = "100000000000000009";
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const EVENT = uuid(1), OPTION = uuid(2), PICK = uuid(3), ITEM = uuid(4);
const rid = (n: number) => `abcdef0123456789${String(n).padStart(4, "0")}`;
const APPLIED = "2026-12-24T12:00:00.000Z";
const SYNC = "2026-12-25T06:00:00.000Z";
const NOW = "2026-12-25T12:00:00.000Z";
const USE_BY = "2027-01-15T05:00:00.000Z";

type Row = Record<string, unknown>;

/** Supabase's query builder, as far as these reads and writes use it, over rows in memory. */
function fakeClient(tables: Record<string, Row[]>, writes: string[]) {
  const from = (table: string) => {
    const rows = (tables[table] ??= []);
    const tests: ((r: Row) => boolean)[] = [];
    let change: Row | null = null, window: [number, number] | null = null;
    const sorts: { col: string; asc: boolean }[] = [];
    const run = () => {
      let hit = rows.filter((r) => tests.every((t) => t(r)));
      if (change) { if (hit.length) writes.push(table); hit.forEach((r) => Object.assign(r, structuredClone(change!))); }
      for (const s of [...sorts].reverse()) hit = [...hit].sort((a, b) => String(a[s.col] ?? "").localeCompare(String(b[s.col] ?? "")) * (s.asc ? 1 : -1));
      if (window) hit = hit.slice(window[0], window[1] + 1);
      return { data: structuredClone(hit), count: hit.length, error: null };
    };
    const q = {
      select: () => q,
      update: (patch: Row) => { change = patch; return q; },
      eq: (col: string, v: unknown) => { tests.push((r) => (r[col] && typeof r[col] === "object" ? isDeepStrictEqual(r[col], JSON.parse(String(v))) : r[col] === v)); return q; },
      is: (col: string, v: unknown) => { tests.push((r) => (r[col] ?? null) === v); return q; },
      in: (col: string, list: unknown[]) => { tests.push((r) => list.includes(r[col])); return q; },
      not: (col: string) => { tests.push((r) => r[col] != null); return q; },
      lte: (col: string, v: string) => { tests.push((r) => r[col] != null && String(r[col]) <= v); return q; },
      order: (col: string, o?: { ascending?: boolean }) => { sorts.push({ col, asc: o?.ascending !== false }); return q; },
      range: (a: number, b: number) => { window = [a, b]; return q; },
      limit: (n: number) => { window = [0, n - 1]; return q; },
      maybeSingle: async () => { const r = run(); return { data: r.data[0] ?? null, error: r.error }; },
      then: (done: (x: ReturnType<typeof run>) => unknown) => Promise.resolve(run()).then(done),
    };
    return q;
  };
  return () => ({ from }) as never;
}

type Msg = { channel: string; content: string };
function fakeDiscord() {
  const messages = new Map<string, Msg>();
  const calls: { method: string; path: string }[] = [];
  const down = { on: false };
  let next = 7000000000000;
  const dc = async (method: string, path: string, body?: unknown) => {
    calls.push({ method, path });
    const reply = (status: number, data: unknown = {}) => ({ ok: status < 300, status, data: data as Row });
    if (down.on) return reply(500);
    const m = /^\/channels\/([^/]+)\/messages(?:\/([^/?]+))?$/.exec(path);
    if (!m) return reply(200, { id: "bot" });
    const [, channel, id] = m;
    if (method === "POST") { const made = String(++next); messages.set(made, { channel, content: String((body as Row).content) }); return reply(200, { id: made }); }
    if (!messages.has(id)) return reply(404);
    if (method === "DELETE") messages.delete(id);
    else messages.set(id, { channel, content: String((body as Row).content) });
    return reply(200);
  };
  const inChannel = (channel: string) => [...messages.values()].filter((x) => x.channel === channel).map((x) => x.content);
  return { dc, calls, inChannel, down };
}

/** A synced player: ratings by code, dev trait and weight. */
function player(id: number, codes: Record<string, number>, o: { dev?: number; weight?: number } = {}): Player {
  const ratings = RATING_KEYS.map(() => 50);
  for (const [code, v] of Object.entries(codes)) ratings[RATING_KEYS.indexOf(VERIFY_CODES[code] as (typeof RATING_KEYS)[number])] = v;
  return { id, dev: o.dev ?? 0, ratings, weight: o.weight ?? 0 } as unknown as Player;
}
const before = (p: Player): { at: "use"; players: Record<string, PlayerSnap> } => ({ at: "use", players: { [String(p.id)]: snapOf(p) } });
const who = [{ id: "1", name: "Alex Example", position: "WR" }];

const grantRow = (n: number, over: Row = {}): Row => ({
  league_id: LEAGUE, message_id: `grant:${rid(n)}`, event_id: EVENT, redemption_id: PICK, option_item_id: ITEM, discord_user_id: ME,
  grant_key: "steroid", item_key: "steroid", raw_name: "Steroid", qty: 1, carried: false, used_at: APPLIED, source: "site",
  details: { players: who, choice: "thp" }, status: "applied", needs_review: false, review_note: null, applied_by: ADMIN, applied_at: APPLIED,
  queue_message_id: null, completed_message_id: null, log_message_id: null, before_snapshot: before(player(1, { THP: 80 })),
  verify_state: "waiting", verify_checks: 0, verify_sync_at: null, verified_at: null, verify_note: null, ...over,
});

const eventRow = (over: Row = {}): Row => ({
  league_id: LEAGUE, id: EVENT, title: "Holiday", opens_at: "2026-12-20T05:00:00.000Z", closes_at: "2026-12-23T05:00:00.000Z", use_by: USE_BY,
  published_at: "2026-12-19T00:00:00.000Z", info_message_ids: null,
  redemption_options: [{ id: OPTION, position: 1, label: "Option A", redemption_option_items: [{ id: ITEM, position: 1, grant_key: "steroid", label: "Steroid", qty: 3, special: null }] }],
  ...over,
});

/** A league WITHOUT the store tracker (no season starts saved), unless a test gives it some. */
function world(o: { uses?: Row[]; events?: Row[]; players?: Player[]; starts?: string[] | null } = {}) {
  const tables: Record<string, Row[]> = {
    leagues: [{ id: LEAGUE, slug: "test", last_synced_at: SYNC, starts: o.starts ?? null }, { id: OTHER, slug: "other", last_synced_at: SYNC, starts: null }],
    redemption_events: o.events ?? [],
    redemptions: [{ id: PICK, league_id: LEAGUE, event_id: EVENT, discord_user_id: ME, option_id: OPTION, status: "active", redeemed_at: "2026-12-21T00:00:00.000Z", log_message_id: "L" }],
    redemption_uses: o.uses ?? [], store_uses: [],
  };
  const writes: string[] = [], logs: string[] = [], dataReads: string[] = [];
  const client = fakeClient(tables, writes);
  const discord = fakeDiscord();
  const clock = { now: NOW };
  const players = { list: o.players ?? [], fail: new Set<string>() };
  /** What each info picture drawn was told. */
  const drawn: RedemptionPictureOptions[] = [];
  const posts: PostDeps = {
    leftovers: async () => ({ info: [], tracker: [] }),
    channels: async (leagueId) => ({ slug: leagueId === LEAGUE ? "test" : "other", name: "Test League", cfg: { guildId: "g", infoChannelId: "C-info", logChannelId: "C-log", trackerChannelId: "C-track", completedChannelId: "C-done", queueChannelId: "C-queue" } }),
    draw: async (_event, o) => { drawn.push(o); return { data: Buffer.alloc(10), filename: "redemption.png", contentType: "image/png" }; },
    db: (leagueId) => redemptionPostDb(leagueId, client),
    dc: discord.dc as PostDeps["dc"],
    serial: (_l, work) => work(),
    base: "https://example.test",
    now: () => new Date(clock.now),
    log: (m) => logs.push(m),
  };
  const deps: CronDeps = {
    client,
    data: async (slug) => { dataReads.push(slug); if (players.fail.has(slug)) throw new Error("no file"); return { players: players.list, pulledAt: SYNC }; },
    posts,
    now: () => new Date(clock.now),
    log: (m) => logs.push(m),
  };
  const run = () => redemptionCron({}, deps);
  const uses = () => tables.redemption_uses;
  return { tables, client, discord, posts, deps, run, uses, writes, logs, dataReads, clock, players, drawn };
}

test("the cron tries a deleted event's posts again, in the leagues that have some written down", async () => {
  const x = world();
  const post = (id: string) => ({ id, since: new Date(x.deps.now()).toISOString(), tries: 0 });
  const held: Record<string, Leftovers> = { [LEAGUE]: { info: [post("9001")], tracker: [post("9002")] } };
  x.tables.leagues[0]["settings->redemptionLeftovers"] = held[LEAGUE];
  x.posts.leftovers = async (leagueId, change) => (change ? (held[leagueId] = change(held[leagueId])) : held[leagueId]);
  await x.run();
  assert.deepEqual(x.discord.calls.filter((c) => c.method === "DELETE").map((c) => c.path), ["/channels/C-info/messages/9001", "/channels/C-track/messages/9002"]);
  assert.deepEqual(held, { [LEAGUE]: { info: [], tracker: [] } });
});

// ---------- the check against Madden ----------

const otaXl = () => grantRow(1, {
  grant_key: "ota_xl", item_key: "ota_xl", raw_name: "OTA-XL", details: { players: who, add: { "1": { AWR: 7 } }, from: { "1": { AWR: 88 } } },
  before_snapshot: before(player(1, { AWR: 88 })),
});

test("with no season calendar there was no season cap: an OTA-XL is checked up to 99", async () => {
  // past what season 3 would cap at (91): 88 + 7 = 95
  const short = world({ uses: [otaXl()], players: [player(1, { AWR: 91 })] });
  await short.run();
  assert.equal(short.uses()[0].verify_state, "waiting", "91 is only the cap: the 95 the item gives isn't there");
  assert.match(String(short.uses()[0].verify_note), /expected at least 95/);

  const shown = world({ uses: [otaXl()], players: [player(1, { AWR: 95 })] });
  const said = await shown.run();
  assert.equal(shown.uses()[0].verify_state, "confirmed");
  assert.equal(shown.uses()[0].verify_sync_at, SYNC);
  assert.match(said["test redemptions"], /Checked 1 applied redeemed use against Madden/);
});

test("with a season calendar an OTA-XL is confirmed at the season's cap", async () => {
  const w = world({ uses: [otaXl()], players: [player(1, { AWR: 91 })], starts: DEFAULT_SEASON_STARTS });
  await w.run();
  assert.equal(w.uses()[0].verify_state, "confirmed");
});

const miniBulk = (units: { mini: number; bulk: number }, was: Player) => grantRow(2, {
  grant_key: "special:mini_or_bulk", item_key: "special:mini_or_bulk", raw_name: "Mini Steroid / Special Bulk", qty: units.mini + units.bulk,
  details: { players: who, units }, before_snapshot: before(was),
});
const athlete = (n: number, o: Record<string, number> = {}, weight = 220) => player(1, { ACC: n, AGI: n, COD: n, JMP: n, STR: 70, ...o }, { weight });
const checked = async (use: Row, now: Player) => {
  const w = world({ uses: [use], players: [now] });
  await w.run();
  return w.uses()[0];
};

test("Mini Steroid x3 is confirmed by +3 on ACC, AGI, COD and JMP, and not by less", async () => {
  const was = athlete(80);
  assert.equal((await checked(miniBulk({ mini: 3, bulk: 0 }, was), athlete(83))).verify_state, "confirmed");
  const short = await checked(miniBulk({ mini: 3, bulk: 0 }, was), athlete(83, { COD: 82 }));
  assert.equal(short.verify_state, "waiting");
  assert.match(String(short.verify_note), /COD is 82, expected at least 83/);
});

test("Special Bulk: +2 STR each and +10 lbs each; the weight only counts when both readings have one", async () => {
  const was = athlete(80);
  assert.equal((await checked(miniBulk({ mini: 0, bulk: 2 }, was), athlete(80, { STR: 74 }, 240))).verify_state, "confirmed");
  assert.match(String((await checked(miniBulk({ mini: 0, bulk: 2 }, was), athlete(80, { STR: 74 }, 230))).verify_note), /weight is 230 lbs, expected at least 240/);
  assert.equal((await checked(miniBulk({ mini: 0, bulk: 1 }, was), athlete(80, { STR: 71 }, 230))).verify_state, "waiting");
  const noWeight = athlete(80, {}, 0);
  assert.equal(snapOf(noWeight).wt, undefined);
  assert.equal((await checked(miniBulk({ mini: 0, bulk: 1 }, noWeight), athlete(80, { STR: 72 }, 230))).verify_state, "confirmed");
});

test("a Dev Increase is confirmed when the dev trait moved up", async () => {
  const use = () => grantRow(3, { grant_key: "dev_step", item_key: "sss", raw_name: "Dev Increase", details: { players: who }, before_snapshot: before(player(1, {}, { dev: 1 })) });
  assert.equal((await checked(use(), player(1, {}, { dev: 2 }))).verify_state, "confirmed");
  assert.equal((await checked(use(), player(1, {}, { dev: 1 }))).verify_state, "waiting");
});

test("Applied from the queue: a Mini Steroid waits to be checked, an Amnesty and a custom item can't be", async () => {
  const pending = (n: number, item_key: string) => grantRow(n, { item_key, status: "pending", applied_by: null, applied_at: null, verify_state: null });
  const w = world({ uses: [pending(1, "special:mini_or_bulk"), pending(2, "amnesty"), pending(3, "special:custom")] });
  const deps: GrantQueueDeps = { db: grantQueueDb(LEAGUE, w.client), now: () => new Date(APPLIED) };
  for (const n of [1, 2, 3]) assert.ok((await applyUse(grantApplyDeps(deps), { requestId: rid(n), by: ADMIN })).ok);
  assert.deepEqual(w.uses().map((u) => u.verify_state), ["waiting", "cant_check", "cant_check"]);
});

test("not seen after 3 syncs: flagged on the row and in the admins' channel, and both posts are edited", async () => {
  const w = world({ uses: [grantRow(1, { status: "pending", applied_by: null, applied_at: null, verify_state: null })], events: [eventRow()], players: [player(1, { THP: 80 })] });
  // the member's use is posted, then applied
  await afterGrantUse({ leagueId: LEAGUE, messageId: `grant:${rid(1)}` }, w.posts);
  assert.ok((await applyUse(grantApplyDeps({ db: grantQueueDb(LEAGUE, w.client), now: () => new Date(APPLIED) }), { requestId: rid(1), by: ADMIN })).ok);
  Object.assign(w.uses()[0], { before_snapshot: before(player(1, { THP: 80 })), verify_state: "waiting" });

  for (const [n, sync] of ["2026-12-25T06:00:00.000Z", "2026-12-26T06:00:00.000Z", "2026-12-27T06:00:00.000Z"].entries()) {
    w.tables.leagues[0].last_synced_at = sync;
    w.deps.data = async () => ({ players: [player(1, { THP: 80 })], pulledAt: sync });
    w.clock.now = sync.replace("T06", "T12");
    await w.run();
    assert.equal(w.uses()[0].verify_checks, n + 1);
    assert.equal(w.uses()[0].verify_state, n < 2 ? "waiting" : "not_matched");
    assert.equal(w.uses()[0].needs_review, n === 2);
  }
  assert.match(String(w.uses()[0].review_note), /THP is 80, expected at least 81/);
  const queue = w.discord.inChannel("C-queue");
  assert.equal(queue.length, 2, "the use's post (edited in place) and the flag");
  assert.match(queue[0], /✅ \*\*Applied\*\*[\s\S]*Not seen in Madden after 3 syncs/);
  assert.match(queue[1], /isn't showing in Madden/);
  assert.match(queue[1], new RegExp(rid(1)));
  assert.match(w.discord.inChannel("C-done").join(), /Not seen in Madden after 3 syncs/);

  // settled: nothing more is read or said
  const calls = w.discord.calls.length;
  await w.run();
  assert.equal(w.discord.calls.length, calls);
});

test("each league is checked on its own, and one whose data can't be read doesn't stop the next", async () => {
  const w = world({ uses: [grantRow(1), grantRow(2, { league_id: OTHER })], players: [player(1, { THP: 81 })] });
  w.players.fail.add("test");
  await w.run();
  assert.deepEqual(w.uses().map((u) => u.verify_state), ["waiting", "confirmed"]);
  assert.deepEqual(w.dataReads.sort(), ["other", "test"]);
});

test("with nothing waiting and no date passed, no league data is read and nothing is posted or written", async () => {
  const w = world({ uses: [grantRow(1, { verify_state: "confirmed" })], events: [eventRow({ closes_at: "2026-12-30T05:00:00.000Z" })] });
  assert.deepEqual(await w.run(), {});
  assert.deepEqual([w.dataReads.length, w.discord.calls.length, w.writes.length, w.logs.length], [0, 0, 0, 0]);
});

// ---------- uses stacked on one player ----------

const LATER = "2026-12-24T13:00:00.000Z";
const mini = (n: number, was: Player, over: Row = {}) => grantRow(n, {
  grant_key: "special:mini_or_bulk", item_key: "special:mini_or_bulk", raw_name: "Mini Steroid / Special Bulk",
  details: { players: who, units: { mini: 1, bulk: 0 } }, before_snapshot: before(was), used_at: n === 1 ? APPLIED : LATER, ...over,
});
/** The uses after one run against the player as synced. */
const stacked = async (uses: Row[], now: Player) => {
  const w = world({ uses, players: [now] });
  await w.run();
  return w;
};
const states = (w: ReturnType<typeof world>) => w.uses().map((u) => u.verify_state);

test("two Mini uses on one player: applying only one in Madden confirms only one", async () => {
  const was = athlete(80);
  const one = await stacked([mini(1, was), mini(2, was)], athlete(81));
  assert.deepEqual(states(one), ["confirmed", "waiting"]);
  assert.match(String(one.uses()[1].verify_note), /ACC is 81, expected at least 82 \(was 80, \+1 from earlier items, \+1\)/);
  // the next syncs still don't show it: the first one stays counted although it is settled
  for (const sync of ["2026-12-26T06:00:00.000Z", "2026-12-27T06:00:00.000Z"]) {
    one.tables.leagues[0].last_synced_at = sync;
    one.deps.data = async () => ({ players: [athlete(81)], pulledAt: sync });
    one.clock.now = sync.replace("T06", "T12");
    await one.run();
  }
  assert.deepEqual(states(one), ["confirmed", "not_matched"]);

  assert.deepEqual(states(await stacked([mini(1, was), mini(2, was)], athlete(82))), ["confirmed", "confirmed"]);
});

test("a use stacks on an earlier one that is still waiting for an admin, not on a cancelled one", async () => {
  const was = athlete(80);
  const unapplied = { status: "pending", applied_by: null, applied_at: null, verify_state: null };
  assert.equal((await stacked([mini(1, was, unapplied), mini(2, was)], athlete(81))).uses()[1].verify_state, "waiting");
  assert.equal((await stacked([mini(1, was, { ...unapplied, status: "cancelled" }), mini(2, was)], athlete(81))).uses()[1].verify_state, "confirmed");
  // another member's use on the same player isn't counted
  assert.equal((await stacked([mini(1, was, { ...unapplied, discord_user_id: ADMIN }), mini(2, was)], athlete(81))).uses()[1].verify_state, "confirmed");
});

test("a rise the later use's own before already holds isn't counted twice", async () => {
  // the first was synced (81 is in the second's before), confirmed or not yet looked at
  const second = () => mini(2, athlete(81));
  const seen = mini(1, athlete(80), { verify_state: "confirmed", verify_sync_at: "2026-12-24T12:30:00.000Z" });
  assert.equal((await stacked([seen, second()], athlete(82))).uses()[1].verify_state, "confirmed");
  assert.equal((await stacked([mini(1, athlete(80)), second()], athlete(82))).uses()[1].verify_state, "confirmed");
  assert.equal((await stacked([seen, second()], athlete(81))).uses()[1].verify_state, "waiting");
});

test("an earlier use that was flagged, or can't be checked, doesn't flag the later correct ones", async () => {
  const was = athlete(80);
  for (const verify_state of ["not_matched", "cant_check"]) {
    assert.equal((await stacked([mini(1, was, { verify_state }), mini(2, was)], athlete(81))).uses()[1].verify_state, "confirmed", verify_state);
  }
  // flagged in the same run as the later one is checked: three Minis that never arrived, then one that did (applied first)
  const lost = mini(1, was, { details: { players: who, units: { mini: 3, bulk: 0 } }, verify_checks: 2, applied_at: "2026-12-24T15:00:00.000Z" });
  const done = mini(2, was, { verify_checks: 2, applied_at: "2026-12-24T14:00:00.000Z" });
  assert.deepEqual(states(await stacked([done, lost], athlete(81))), ["confirmed", "not_matched"]);
});

test("a Steroid, a Mini Steroid and two Special Bulks stack across kinds and on the weight", async () => {
  const was = athlete(80);
  const steroid = grantRow(1, { details: { players: who, choice: "athletic" }, before_snapshot: before(was) });
  assert.equal((await stacked([steroid, mini(2, was)], athlete(81))).uses()[1].verify_state, "waiting");
  const bulk = (n: number) => mini(n, was, { details: { players: who, units: { mini: 0, bulk: 1 } } });
  const half = await stacked([bulk(1), bulk(2)], athlete(80, { STR: 74 }, 230));
  assert.deepEqual(states(half), ["confirmed", "waiting"]);
  assert.match(String(half.uses()[1].verify_note), /weight is 230 lbs, expected at least 240/);
  assert.deepEqual(states(await stacked([bulk(1), bulk(2)], athlete(80, { STR: 74 }, 240))), ["confirmed", "confirmed"]);
});

// ---------- the close of picking and the use-by date ----------

const saved = (w: ReturnType<typeof world>) => w.tables.redemption_events[0].info_message_ids as { info: string[]; tracker: string[]; closedFor?: string; expiredFor?: string };
const CLOSES = "2026-12-23T05:00:00.000Z";

test("once picking closes the posts are redrawn without the pick line, once for that date", async () => {
  const w = world({ events: [eventRow()] });
  w.clock.now = "2026-12-22T12:00:00.000Z";
  await postEvent(LEAGUE, EVENT, w.posts);
  assert.match(w.discord.inChannel("C-info")[0], /redeem pick/);
  const ids = structuredClone(saved(w));
  assert.deepEqual(await w.run(), {}, "still open");

  w.clock.now = "2026-12-23T05:10:00.000Z";
  const calls = w.discord.calls.length;
  const said = await w.run();
  assert.match(said["redemption dates"], /1 event past/);
  assert.deepEqual(w.discord.calls.slice(calls).map((c) => c.method), ["PATCH", "PATCH"], "the info and tracker posts, edited once each");
  assert.deepEqual(w.drawn.at(-1), { leagueName: "Test League", closed: true });
  assert.match(w.discord.inChannel("C-info")[0], /Picking has closed/);
  assert.doesNotMatch(w.discord.inChannel("C-info")[0], /redeem pick|expired/);
  assert.deepEqual(saved(w), { ...ids, closedFor: CLOSES });

  const after = w.discord.calls.length, writes = w.writes.length;
  assert.deepEqual(await w.run(), {});
  assert.deepEqual([w.discord.calls.length, w.writes.length], [after, writes], "the second run does nothing");

  // the admin moves the close: it runs again when the new one passes, and a league that can't be read is tried again
  w.tables.redemption_events[0].closes_at = "2026-12-28T05:00:00.000Z";
  assert.deepEqual(await w.run(), {});
  w.clock.now = "2026-12-28T06:00:00.000Z";
  const channels = w.posts.channels;
  w.posts.channels = async () => { throw new Error("couldn't read the league"); };
  await w.run();
  assert.equal(saved(w).closedFor, CLOSES);
  w.posts.channels = channels;
  await w.run();
  assert.equal(saved(w).closedFor, "2026-12-28T05:00:00.000Z");
  assert.equal(saved(w).expiredFor, undefined);
});

test("past the use-by date the posts show the leftovers as expired, once", async () => {
  const w = world({ events: [eventRow()], uses: [grantRow(1, { status: "pending", verify_state: null })] });
  await postEvent(LEAGUE, EVENT, w.posts);
  assert.match(w.discord.inChannel("C-track")[0], /Steroid: 1 used, 2 left/);
  const ids = structuredClone(saved(w));

  w.clock.now = "2027-01-15T06:00:00.000Z";
  const said = await w.run();
  assert.match(said["redemption dates"], /1 event past/);
  assert.match(w.discord.inChannel("C-track")[0], /use-by date has passed[\s\S]*Steroid: 1 used, 2 expired/);
  assert.match(w.discord.inChannel("C-info")[0], /unused items have expired/);
  assert.doesNotMatch(w.discord.inChannel("C-info")[0], /redeem pick/);
  assert.deepEqual(w.drawn.at(-1), { leagueName: "Test League", closed: true, expired: true });
  assert.deepEqual(saved(w), { ...ids, closedFor: CLOSES, expiredFor: USE_BY }, "the same posts, edited");
  assert.equal(w.uses()[0].status, "pending", "a use made in time still waits for the admin");

  const calls = w.discord.calls.length, writes = w.writes.length;
  assert.deepEqual(await w.run(), {});
  assert.deepEqual([w.discord.calls.length, w.writes.length], [calls, writes], "the second run does nothing");

  // a later change to the posts keeps the record
  await postEvent(LEAGUE, EVENT, w.posts);
  assert.equal(saved(w).expiredFor, USE_BY);

  // the admin moves the date: it runs again when the new one passes
  w.tables.redemption_events[0].use_by = "2027-02-01T05:00:00.000Z";
  assert.deepEqual(await w.run(), {});
  w.clock.now = "2027-02-01T06:00:00.000Z";
  await w.run();
  assert.equal(saved(w).expiredFor, "2027-02-01T05:00:00.000Z");
});

test("an expiry that can't be posted is tried again for a day, then left; an event never posted gets no new posts", async () => {
  const w = world({ events: [eventRow()] });
  await postEvent(LEAGUE, EVENT, w.posts);
  w.discord.down.on = true;
  w.clock.now = "2027-01-15T06:00:00.000Z";
  await w.run();
  assert.equal(saved(w).expiredFor, undefined);
  w.clock.now = "2027-01-16T06:00:00.000Z";
  await w.run();
  assert.equal(saved(w).expiredFor, USE_BY);

  const unposted = world({ events: [eventRow()] });
  unposted.clock.now = "2027-01-15T06:00:00.000Z";
  await unposted.run();
  assert.equal(unposted.discord.calls.length, 0);
  assert.equal(saved(unposted).expiredFor, USE_BY);
});

test("a league that can't be read isn't taken for one without channels: the expiry is tried again", async () => {
  const w = world({ events: [eventRow()] });
  await postEvent(LEAGUE, EVENT, w.posts);
  const channels = w.posts.channels;
  const failing = () => {
    const q = { select: () => q, eq: () => q, limit: () => q, maybeSingle: async () => ({ data: null, error: { message: "statement timeout" } }) };
    return { from: () => q } as never;
  };
  w.posts.channels = () => readChannels(failing(), "league-unread");
  w.clock.now = "2027-01-15T06:00:00.000Z";
  await w.run();
  assert.equal(saved(w).expiredFor, undefined);
  assert.match(w.logs.join(), /couldn't read the league: statement timeout/);

  w.posts.channels = channels;
  await w.run();
  assert.equal(saved(w).expiredFor, USE_BY);
  assert.match(w.discord.inChannel("C-info")[0], /unused items have expired/);

  // a league that is read and has no channels is done at once
  const bare = world({ events: [eventRow()] });
  await postEvent(LEAGUE, EVENT, bare.posts);
  const none = () => {
    const q = { select: () => q, eq: () => q, limit: () => q, maybeSingle: async () => ({ data: { id: "league-bare", slug: "test", name: "Test", settings: {} }, error: null }) };
    return { from: () => q } as never;
  };
  bare.posts.channels = () => readChannels(none(), "league-bare");
  bare.clock.now = "2027-01-15T06:00:00.000Z";
  await bare.run();
  assert.equal(saved(bare).expiredFor, USE_BY);
});

test("an info post redrawn after picking closed, before the use-by date, asks for no pick", async () => {
  const w = world({ events: [eventRow()] });
  await postEvent(LEAGUE, EVENT, w.posts);
  assert.deepEqual(w.drawn.at(-1), { leagueName: "Test League", closed: true });
  assert.match(w.discord.inChannel("C-info")[0], /Picking has closed\.\nSee your items on the site/);
  assert.doesNotMatch(w.discord.inChannel("C-info")[0], /redeem pick/);
});

test("a check that leaves the use's own line as it was still draws the other waiting posts on the player again", async () => {
  const w = world({
    uses: [
      grantRow(8, { verify_checks: 1, verify_sync_at: "2026-12-24T18:00:00.000Z" }),
      grantRow(9, { status: "pending", applied_by: null, applied_at: null, verify_state: null, queue_message_id: "7000000000001" }),
    ],
    players: [player(1, { THP: 80 })],
  });
  await w.run();
  assert.deepEqual([w.uses()[0].verify_state, w.uses()[0].verify_checks], ["waiting", 2]);
  assert.deepEqual(w.discord.calls.filter((c) => c.method === "PATCH").map((c) => c.path), ["/channels/C-queue/messages/7000000000001"]);
});
