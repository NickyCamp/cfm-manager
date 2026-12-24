// Holiday redemptions, phase 2: using a redeemed item and the admins' queue. The real database adapters (grantUseDb, grantQueueDb,
// siteDb) run against a small in-memory client, so their tables and filters are tested too; only the member lock is swapped for one in
// memory. No network, no database; all ids are made up.
import { test } from "node:test";
import assert from "node:assert/strict";
import { grantQueueDb, grantUseDb } from "../src/lib/redemptions/db";
import { checkGrantUse, devStepKey, grantPlayers, grantUseKeys } from "../src/lib/redemptions/grantCheck";
import { holdings } from "../src/lib/redemptions/holdings";
import { grantViewOf } from "../src/lib/redemptions/queue";
import { parseGrantUse, siteGrantQueue, type GrantQueueSiteDeps } from "../src/lib/redemptions/site";
import { redeemedUses } from "../src/lib/redemptions/limitUses";
import { loadMemberUses, loadQueueLists } from "../src/lib/store/queueDb";
import { DEV_STEP_KEY, MINI_OR_BULK_KEY } from "../src/lib/redemptions/specials";
import { DEFAULT_REDEMPTION_CATALOG } from "../src/lib/redemptions/inventory";
import { DEFAULT_CATALOG } from "../src/lib/store/catalogDoc/defaults";
import { useGrant, type GrantUseDb, type UseGrantInput } from "../src/lib/redemptions/use";
import { buyItem, consumeItem, type Deps, type StoreDb } from "../src/lib/store/actions";
import { applyPending, checkUse, type PlayerInfo } from "../src/lib/store/eligibility";
import { verifyUse } from "../src/lib/store/verify";
import { DEFAULT_SEASON_STARTS, ITEM_BY_KEY } from "../src/lib/store/items";
import { planDev } from "../src/lib/store/plan";
import { siteDb } from "../src/lib/store/siteDb";
import { trackerStarts } from "../src/lib/store/site";
import type { UbHeld, UbItem } from "../src/lib/store/catalog";
import type { UbPort } from "../src/lib/store/ub";

const LEAGUE = "league-a";
const ME = "100000000000000001";
const ADMIN = "100000000000000009";
const STARTS = DEFAULT_SEASON_STARTS; // season 3 began 2026-11-15
const NOW = new Date("2026-12-01T12:00:00.000Z");
const NO_SEASONS: string[] = []; // a league with no season calendar
/** An inventory whose admin has added limits and rating caps (the store's): the built-in one has none. */
const LIMITED = {
  ...DEFAULT_REDEMPTION_CATALOG, limits: DEFAULT_CATALOG.limits,
  items: DEFAULT_REDEMPTION_CATALOG.items.map((i) => DEFAULT_CATALOG.items.find((s) => s.key === i.key) ?? i),
};
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const EVENT = uuid(1), OPTION = uuid(2), PICK = uuid(3);

type Row = Record<string, unknown>;

/** Supabase's query builder, as far as these reads and writes use it, over rows in memory. Reads of a table in `down` fail. */
function fakeClient(tables: Record<string, Row[]>, down: Set<string> = new Set()) {
  const from = (table: string) => {
    const rows = (tables[table] ??= []);
    const tests: ((r: Row) => boolean)[] = [];
    let change: Row | null = null, added: Row | null = null, window: [number, number] | null = null;
    const sorts: { col: string; asc: boolean }[] = [];
    let cols: string[] | null = null;
    /** Only the columns asked for, so one a read forgets is missed here too (nested selects are handed back whole). */
    const picked = (r: Row): Row => (cols ? Object.fromEntries(cols.filter((c) => c in r).map((c) => [c, r[c]])) : r);
    const run = () => {
      if (down.has(table) && !added && !change) return { data: null, count: null, error: { code: "57014", message: "canceling statement due to statement timeout" } };
      if (added) {
        if (rows.some((r) => r.league_id === added!.league_id && r.message_id === added!.message_id)) return { data: null, count: null, error: { code: "23505", message: "duplicate" } };
        rows.push({ needs_review: false, review_note: null, ...structuredClone(added) }); // the columns' defaults
        return { data: null, count: null, error: null };
      }
      let hit = rows.filter((r) => tests.every((t) => t(r)));
      if (change) hit.forEach((r) => Object.assign(r, change));
      for (const s of [...sorts].reverse()) hit = [...hit].sort((a, b) => String(a[s.col] ?? "").localeCompare(String(b[s.col] ?? "")) * (s.asc ? 1 : -1));
      if (window) hit = hit.slice(window[0], window[1] + 1);
      return { data: structuredClone(hit.map(picked)), count: hit.length, error: null };
    };
    const q = {
      select: (list?: string) => { if (list && !list.includes("(")) cols = list.split(",").map((c) => c.trim()); return q; },
      insert: (row: Row) => { added = row; return q; },
      update: (patch: Row) => { change = patch; return q; },
      delete: () => q,
      eq: (col: string, v: unknown) => { tests.push((r) => r[col] === v); return q; },
      neq: (col: string, v: unknown) => { tests.push((r) => r[col] !== v); return q; },
      is: (col: string, v: unknown) => { tests.push((r) => (r[col] ?? null) === v); return q; },
      in: (col: string, list: unknown[]) => { tests.push((r) => list.includes(r[col])); return q; },
      not: (col: string, _op: string, list: string) => { const out = list.slice(1, -1).split(","); tests.push((r) => !out.includes(String(r[col]))); return q; },
      like: (col: string, v: string) => { tests.push((r) => String(r[col] ?? "").startsWith(v.replace(/%$/, ""))); return q; },
      gte: (col: string, v: string) => { tests.push((r) => String(r[col] ?? "") >= v); return q; },
      gt: (col: string, v: string) => { tests.push((r) => String(r[col] ?? "") > v); return q; },
      order: (col: string, o?: { ascending?: boolean }) => { sorts.push({ col, asc: o?.ascending !== false }); return q; },
      range: (a: number, b: number) => { window = [a, b]; return q; },
      limit: (n: number) => { window = [0, n - 1]; return q; },
      maybeSingle: async () => { const r = run(); return { data: r.data?.[0] ?? null, error: r.error }; },
      then: (done: (x: ReturnType<typeof run>) => unknown) => Promise.resolve(run()).then(done),
    };
    return q;
  };
  return () => ({ from }) as never;
}

// ---------- the world: one league, one event, one pick ----------

const ITEMS_HELD = [
  { id: uuid(10), grant_key: "ota_xl", label: "OTA-XL", qty: 3 },
  { id: uuid(11), grant_key: "steroid", label: "Steroid", qty: 2 },
  { id: uuid(12), grant_key: DEV_STEP_KEY, label: "Dev Increase", qty: 9 },
  { id: uuid(13), grant_key: MINI_OR_BULK_KEY, label: "Mini Steroid / Special Bulk", qty: 3 },
  { id: uuid(14), grant_key: "special:custom", label: "+1 Kick Power", qty: 1 },
  { id: uuid(15), grant_key: "amnesty", label: "Amnesty", qty: 1 },
];
const [OTA_XL, STEROID, DEV, MINI, CUSTOM, AMNESTY] = ITEMS_HELD.map((i) => i.id);

const player = (id: number, pos: string, dev: number, ratings: Record<string, number> = {}): PlayerInfo => ({ id, name: `Player ${id}`, pos, dev, ratings });
const ROSTER = [
  player(1, "WR", 0, { AWR: 88, CAT: 80 }), player(2, "LT", 0), player(3, "QB", 0), player(4, "WR", 1), player(5, "RG", 1), player(6, "QB", 1),
  player(7, "HB", 2), player(8, "C", 2), player(9, "QB", 2), player(10, "CB", 3),
];
const roster = () => new Map(ROSTER.map((p) => [p.id, p] as const));

/** `limited`: the league's admin has added limits and caps (LIMITED). */
function world(o: { useBy?: string | null; limited?: boolean; otaXl?: number } = {}) {
  const tables: Record<string, Row[]> = {
    redemption_events: [{
      id: EVENT, league_id: LEAGUE, title: "Holiday", opens_at: "2026-11-20T00:00:00.000Z", closes_at: "2026-11-25T00:00:00.000Z",
      use_by: o.useBy === undefined ? "2026-12-31T00:00:00.000Z" : o.useBy,
      published_at: "2026-11-19T00:00:00.000Z",
      redemption_options: [{ id: OPTION, position: 1, label: "Option A", redemption_option_items: ITEMS_HELD.map((i, n) => ({ ...i, ...(i.id === OTA_XL && o.otaXl ? { qty: o.otaXl } : {}), position: n + 1, special: null })) }],
    }],
    redemptions: [{ id: PICK, league_id: LEAGUE, event_id: EVENT, discord_user_id: ME, option_id: OPTION, status: "active", redeemed_at: "2026-11-21T00:00:00.000Z" }],
    redemption_uses: [], store_uses: [],
  };
  const down = new Set<string>();
  const client = fakeClient(tables, down);
  const locks = new Set<string>();
  const lock = async (id: string) => { if (locks.has(id)) return "busy" as const; locks.add(id); return "ok" as const; };
  const unlock = async (id: string) => { locks.delete(id); };
  const db: GrantUseDb = { ...grantUseDb(LEAGUE, client), lock, unlock };
  const store: StoreDb = { ...siteDb(LEAGUE, client), purchases: async () => [], lock, unlock };
  let n = 100;
  /** The member uses an item, as the route does after it has found the team. */
  const use = (optionItemId: string, req: Partial<UseGrantInput> & { players: UseGrantInput["players"] }, at = NOW, starts: string[] = STARTS) =>
    useGrant(db, () => at, { discordId: ME, eventId: EVENT, optionItemId, requestId: uuid(++n), roster: roster(), team: "AAA", starts, ...(o.limited ? { catalog: LIMITED } : {}), ...req });

  // UnbelievaBoat with a few of each item, for the store's side
  const items: UbItem[] = ["steroid", "bulking", "ns", "sss", "amnesty", "ota"].map((k) => ({ id: `ub-${k}`, name: ITEM_BY_KEY.get(k)!.label, price: ITEM_BY_KEY.get(k)!.price }));
  const inv: UbHeld[] = items.map((i) => ({ itemId: i.id, name: i.name, quantity: 5 }));
  const ub: UbPort = {
    storeItems: async () => items, inventory: async () => structuredClone(inv), balance: async () => 1_000_000, adjust: async () => 900_000,
    addItem: async (_u, id, q) => { inv.find((i) => i.itemId === id)!.quantity += q; },
    removeItem: async (_u, id, q) => { inv.find((i) => i.itemId === id)!.quantity -= q; },
  };
  const deps: Deps = { ub, db: store, starts: STARTS, now: () => NOW };
  /** The same member uses a store item on the site. */
  const storeUse = (key: string, playerId: number, choice?: string) =>
    consumeItem(deps, { discordId: ME, ubItemId: `ub-${key}`, requestId: uuid(++n), roster: roster(), players: [{ id: playerId }], choice });
  /** Takes what UnbelievaBoat holds of an item away, so buying it isn't stopped by holding it. */
  const holdsNone = (key: string) => { inv.find((i) => i.itemId === `ub-${key}`)!.quantity = 0; };
  return { tables, client, down, db, store, deps, use, storeUse, holdsNone, uses: () => tables.redemption_uses };
}

const on = (id: number) => ({ players: [{ id }] });
const bad = (r: { ok: boolean; error?: string }, want: RegExp) => { assert.equal(r.ok, false, "expected a refusal"); assert.match(r.error!, want); };

// ---------- the redemption inventory's own caps ----------

test("by default there are no limits or rating caps: an option granting 2 Steroids lets a member use both in one season", async () => {
  const w = world();
  for (let i = 0; i < 2; i++) assert.ok((await w.use(STEROID, { ...on(1), choice: "thp" })).ok);
  assert.ok((await w.use(MINI, { ...on(1), units: { mini: 2, bulk: 1 } })).ok);
  // past season 3's 91, and more than 4 on one rating with a plain OTA's rules gone
  assert.ok((await w.use(OTA_XL, { players: [{ id: 1, add: { AWR: 7 } }] })).ok);
  // 99 is still the highest there is (88 + 7 = 95 waiting)
  bad(await w.use(OTA_XL, { players: [{ id: 1, add: { AWR: 5 } }] }), /highest rating there is \(99\)/);
  const nine = { players: [{ id: 1, add: { AWR: 7 } }] };
  const ctx = { roster: roster(), pending: [], uses: [], starts: STARTS, now: NOW };
  assert.ok(checkGrantUse("ota", "OTA", 1, nine, ctx).ok, "no cap per rating and no season cap on the OTA either");
});

test("limits and rating caps apply once an admin adds them", async () => {
  const w = world({ limited: true });
  bad(await w.use(OTA_XL, { players: [{ id: 1, add: { AWR: 7 } }] }), /AWR \(Player 1 \(WR\)\): 88 \+ 7 = 95 is over season 3's cap of 91\./);
  assert.ok((await w.use(STEROID, { ...on(1), choice: "thp" })).ok);
  bad(await w.use(STEROID, { ...on(1), choice: "thp" }), /You've already used 1 of 1 Steroid this season \(season 3\)\./);
  assert.equal(w.uses().length, 1);
  assert.match(String(w.uses()[0].message_id), /^grant:/);
  assert.ok(!("counts_limits" in w.uses()[0]) && !("rating_capped" in w.uses()[0]), "the unused columns are left alone");
});

test("a league with no season calendar has no season limits or season caps; a cycle limit still applies", async () => {
  const w = world({ limited: true });
  assert.ok((await w.use(OTA_XL, { players: [{ id: 1, add: { AWR: 7 } }] }, NOW, NO_SEASONS)).ok);
  for (let i = 0; i < 2; i++) assert.ok((await w.use(STEROID, { ...on(1), choice: "athletic" }, NOW, NO_SEASONS)).ok);
  // the only ceiling left is 99, waiting points included (88 + 7 = 95)
  bad(await w.use(OTA_XL, { players: [{ id: 1, add: { AWR: 5 } }] }, NOW, NO_SEASONS), /highest rating there is \(99\)/);
  const used = [{ discordUserId: ME, itemKey: "amnesty", rawName: "Amnesty", qty: 1, carried: false, usedAt: NOW.toISOString() }];
  const again = checkGrantUse("amnesty", "Amnesty", 1, { players: [{ id: 1 }] }, { roster: roster(), pending: [], uses: used, starts: NO_SEASONS, now: NOW, catalog: LIMITED });
  assert.ok(!again.ok && again.code === "limit" && /already used an amnesty this Madden cycle/.test(again.errors[0]));
});

test("the store is on only with a linked server and the tracker's channels and season starts", () => {
  const settings = { discord: { guildId: "g1" }, storeTracker: { guildId: "g1", auditChannelId: "a", trackerChannelId: "t", seasonStarts: STARTS } };
  assert.deepEqual(trackerStarts(settings), STARTS);
  assert.equal(trackerStarts({ ...settings, storeTracker: { ...settings.storeTracker, off: true } }), null);
  assert.equal(trackerStarts({ ...settings, discord: { guildId: "g2" } }), null);
  assert.equal(trackerStarts({}), null);
});

// ---------- counted separately ----------

test("redeemed uses never count toward store limits, and store uses never count toward redemption limits", async () => {
  const w = world({ limited: true });
  assert.ok((await w.use(STEROID, { ...on(1), choice: "thp" })).ok);
  assert.ok((await w.storeUse("steroid", 1, "thp")).ok, "the store's own season limit is untouched");
  // each still holds to its own
  bad(await w.use(STEROID, { ...on(1), choice: "thp" }), /You've already used 1 of 1 Steroid this season/);
  bad(await w.storeUse("steroid", 1, "thp"), /You've already used 1 of 1 Steroid this season/);
  assert.equal((await w.store.uses(ME)).length, 1);
  assert.equal((await w.db.limitUses(ME)).length, 1);
});

test("a redeemed amnesty doesn't stop buying one", async () => {
  const w = world();
  assert.ok((await w.use(AMNESTY, on(1))).ok);
  w.holdsNone("amnesty");
  assert.ok((await buyItem(w.deps, { discordId: ME, itemKey: "amnesty", requestId: uuid(900) })).ok);
});

test("a redeemed Steroid and a Mini Steroid share a limit; a Special Bulk is the season's Bulking Diet", async () => {
  const w = world({ limited: true });
  assert.ok((await w.use(STEROID, { ...on(1), choice: "thp" })).ok);
  bad(await w.use(MINI, { ...on(1), units: { mini: 1, bulk: 0 } }), /You've already used 1 of 1 Steroid/);
  assert.ok((await w.use(MINI, { ...on(1), units: { mini: 0, bulk: 1 } })).ok);
  bad(await w.use(MINI, { ...on(2), units: { mini: 0, bulk: 1 } }), /1 of 1 Bulking Diet/);
  // several at once can't pass it
  bad(await world({ limited: true }).use(MINI, { ...on(1), units: { mini: 2, bulk: 0 } }), /Only 1 of 1 Steroid left this season \(season 3\), and this would use 2\./);
});

test("the limit is the one set in the redemption inventory", async () => {
  const two = { ...LIMITED, limits: LIMITED.limits.map((l) => (l.keys.includes("steroid") ? { ...l, limit: 2 } : l)) };
  const w = world();
  for (let i = 0; i < 2; i++) assert.ok((await w.use(STEROID, { ...on(1), choice: "thp", catalog: two })).ok);
  assert.ok((await w.storeUse("steroid", 1, "thp")).ok);
  bad(await w.storeUse("steroid", 1, "thp"), /1 of 1 Steroid/); // the store's stays at one
});

// ---------- the Dev Increase ----------

test("a Dev Increase is one step for the player's trait and position: N, S and SS, quarterbacks and linemen included", async () => {
  const want: [number, string][] = [[1, "ns"], [2, "ns_ol"], [3, "ns"], [4, "sss"], [5, "sss_ol"], [6, "sss"], [7, "ssxf"], [8, "ssxf_ol"], [9, "ssxf_qb"]];
  const w = world();
  for (const [id, key] of want) {
    const r = await w.use(DEV, on(id));
    assert.ok(r.ok, `player ${id}: ${r.ok ? "" : r.error}`);
    assert.equal(r.itemKey, key);
  }
  assert.equal(devStepKey(ROSTER[9]), null);
  bad(await w.use(DEV, on(10)), /already has a dev upgrade|already X-Factor|used all/);
  bad(await world().use(DEV, on(10)), /already X-Factor/);
  bad(await world().use(DEV, on(99)), /isn't on your team/);
  const [row] = w.uses();
  assert.deepEqual([row.grant_key, row.item_key, row.raw_name, row.qty], [DEV_STEP_KEY, "ns", "Dev Increase", 1]);
});

test("a waiting dev step blocks a second one on that player, across both tables", async () => {
  // redeemed then redeemed
  const a = world();
  assert.ok((await a.use(DEV, on(1))).ok);
  bad(await a.use(DEV, on(1)), /Player 1 \(WR\) already has a dev upgrade waiting/);
  // redeemed then store: neither the same step nor the next one
  bad(await a.storeUse("ns", 1), /already has a dev upgrade waiting/);
  bad(await a.storeUse("sss", 1), /already has a dev upgrade waiting/);
  assert.equal(a.tables.store_uses.length, 0);
  // store then redeemed
  const b = world();
  assert.ok((await b.storeUse("ns", 1)).ok);
  bad(await b.use(DEV, on(1)), /already has a dev upgrade waiting/);
  assert.ok((await b.use(DEV, on(3))).ok, "another player is fine");
  // the store's own two steps on one player still chain, as before
  assert.ok((await b.storeUse("sss", 1)).ok);
  // the picker and the archetype planner leave him out
  const pending = await a.store.pending(ME);
  assert.ok(!grantPlayers(DEV_STEP_KEY, ROSTER, pending).some((p) => p.id === 1));
  assert.match(planDev({ player: { ...ROSTER[0], dev: 1, grantDevWaiting: true }, to: 2 }).blockers[0], /waiting for an admin/);
});

// ---------- Mini Steroid / Special Bulk, custom ----------

test("Mini Steroid / Special Bulk: three at once on one player is one use", async () => {
  const w = world();
  bad(await w.use(MINI, { players: [{ id: 1 }, { id: 2 }], units: { mini: 1, bulk: 1 } }), /goes on one player/);
  bad(await w.use(MINI, { ...on(1), units: { mini: 3, bulk: 1 } }), /You have 3 left/);
  bad(await w.use(MINI, { ...on(1), units: { mini: 0, bulk: 0 } }), /how many/);
  bad(await w.use(MINI, { ...on(1), units: { mini: -1, bulk: 2 } }), /how many/);
  const r = await w.use(MINI, { ...on(1), units: { mini: 2, bulk: 1 } });
  assert.ok(r.ok);
  assert.equal(w.uses().length, 1);
  assert.equal(w.uses()[0].qty, 3);
  bad(await w.use(MINI, { ...on(2), units: { mini: 1, bulk: 0 } }), /used all/);
  const view = grantViewOf((await grantQueueDb(LEAGUE, w.client).get(r.messageId))!);
  assert.equal(view.item, "Mini Steroid / Special Bulk");
  assert.equal(view.players[0].todo, "2 × Mini Steroid: +2 ACC, +2 AGI, +2 COD, +2 JMP; 1 × Special Bulk: +10 lbs, +2 STR");
});

test("a custom grant takes the member's note, with or without a player", async () => {
  const w = world();
  bad(await w.use(CUSTOM, on(1)), /needs a note/);
  const r = await w.use(CUSTOM, { players: [], note: " for my kicker " });
  assert.ok(r.ok && r.details.note === "for my kicker");
  const view = grantViewOf((await grantQueueDb(LEAGUE, w.client).get(r.messageId))!);
  assert.deepEqual([view.item, view.note, view.players], ["+1 Kick Power", "for my kicker", []]);
});

// ---------- when a use is refused ----------

test("after the use-by date nothing new can be used; a repeat, a busy member and someone else's pick are refused", async () => {
  const w = world({ useBy: "2026-12-01T12:00:00.000Z" });
  bad(await w.use(STEROID, { ...on(1), choice: "thp" }), /expired/);
  assert.equal(w.uses().length, 0);
  assert.ok((await w.use(STEROID, { ...on(1), choice: "thp" }, new Date("2026-12-01T11:59:00Z"))).ok);

  const x = world();
  const once = { ...on(1), choice: "thp", requestId: uuid(777) };
  assert.ok((await x.use(STEROID, once)).ok);
  bad(await x.use(STEROID, once), /already sent/);
  bad(await x.use(STEROID, { ...on(1), choice: "thp", discordId: "100000000000000002" }), /don't hold/);
  await x.db.lock(ME, "another");
  bad(await x.use(STEROID, { ...on(1), choice: "thp" }), /still going through/);
  assert.equal(x.uses().length, 1);
});

// ---------- the admins' queue ----------

const queueDeps = (w: ReturnType<typeof world>, done: string[] = []): GrantQueueSiteDeps => ({
  leagueId: async (slug) => slug,
  userId: async () => "user-a",
  isAdmin: async (leagueId, userId) => userId === `user-${leagueId.slice(-1)}`,
  discordId: async () => ADMIN,
  db: (leagueId) => grantQueueDb(leagueId, w.client),
  done: (what) => { done.push(what); },
});
const left = (w: ReturnType<typeof world>) => holdings(
  { id: PICK, status: "active" }, ITEMS_HELD.map((i) => ({ id: i.id, grantKey: i.grant_key, label: i.label, qty: i.qty, special: null })),
  w.uses().map((u) => ({ redemptionId: String(u.redemption_id), optionItemId: String(u.option_item_id), qty: Number(u.qty), status: u.status as "pending" })), null, NOW,
).find((h) => h.optionItemId === STEROID)!.left;

test("admin Cancel frees the item; Applied keeps it spent; a handled use can't be handled again", async () => {
  const w = world({ limited: true });
  const done: string[] = [];
  const requestId = uuid(600);
  assert.ok((await w.use(STEROID, { ...on(1), choice: "thp", requestId })).ok);
  assert.equal(left(w), 1);
  const cancel = () => siteGrantQueue(LEAGUE, { action: "cancel", requestId, reason: "wrong player" }, queueDeps(w, done));
  assert.equal((await cancel()).status, 200);
  assert.equal(left(w), 2);
  assert.deepEqual([w.uses()[0].status, w.uses()[0].applied_by, w.uses()[0].review_note], ["cancelled", ADMIN, "cancelled: wrong player"]);
  assert.equal((await cancel()).status, 409);
  // and it no longer counts toward the limit
  const again = uuid(601);
  assert.ok((await w.use(STEROID, { ...on(1), choice: "thp", requestId: again })).ok);
  const apply = () => siteGrantQueue(LEAGUE, { action: "apply", requestId: again }, queueDeps(w, done));
  assert.equal((await apply()).status, 200);
  assert.equal(w.uses()[1].status, "applied");
  assert.equal((await apply()).status, 409);
  assert.equal((await siteGrantQueue(LEAGUE, { action: "cancel", requestId: again }, queueDeps(w))).status, 409);
  assert.equal(left(w), 1);
  assert.deepEqual(done, ["cancelled", "applied"]);
});

test("another league's admin can't apply or cancel", async () => {
  const w = world();
  const requestId = uuid(600);
  assert.ok((await w.use(STEROID, { ...on(1), choice: "thp", requestId })).ok);
  const done: string[] = [];
  const other = { ...queueDeps(w, done), userId: async () => "user-b" };
  for (const action of ["apply", "cancel"]) {
    // on this league's page: not their league
    assert.equal((await siteGrantQueue(LEAGUE, { action, requestId }, other)).status, 403);
    // on their own league's page, with this league's request id: not there
    assert.equal((await siteGrantQueue("league-b", { action, requestId }, other)).status, 404);
  }
  assert.equal(w.uses()[0].status, "pending");
  assert.deepEqual(done, []);
  assert.equal(await grantQueueDb("league-b", w.client).cancel(`grant:${requestId}`, ADMIN, NOW.toISOString(), "cancelled"), false);
});

// ---------- a failed read of the redeemed uses ----------

test("redemption_uses can't be read: buying goes on, and a store use is refused because what waits for an admin isn't known", async () => {
  const w = world();
  w.down.add("redemption_uses");
  w.holdsNone("amnesty");
  for (const [n, itemKey] of ["ota", "amnesty"].entries()) assert.ok((await buyItem(w.deps, { discordId: ME, itemKey, requestId: uuid(901 + n) })).ok);
  assert.deepEqual(w.tables.store_purchases.map((p) => p.item_key), ["ota", "amnesty"]);
  const used = await w.storeUse("steroid", 1, "thp");
  assert.ok(!used.ok && used.code === "unavailable");
  assert.equal(w.tables.store_uses.length, 0);
});

// ---------- applied, not synced yet ----------

test("a redeemed dev step applied since the last sync counts: the next one is the following step", async () => {
  const w = world();
  const requestId = uuid(600);
  const before = { at: "use" as const, players: { "1": { dev: 0, r: {} } } };
  const synced = "2026-12-01T00:00:00.000Z";
  assert.ok((await w.use(DEV, { ...on(1), requestId, before, syncedAt: synced })).ok);
  assert.equal((await siteGrantQueue(LEAGUE, { action: "apply", requestId }, queueDeps(w))).status, 200);
  const [row] = w.uses();
  assert.equal(row.verify_state, "waiting");
  row.applied_at = "2026-12-01T13:00:00.000Z";

  // the data still says Normal: the admin has done N->S, so this one is S->SS
  const applied = await w.db.applied(ME, synced);
  assert.deepEqual(grantPlayers(DEV_STEP_KEY, ROSTER, [], applied).find((p) => p.id === 1)!.dev, 1);
  const next = await w.use(DEV, { ...on(1), syncedAt: synced });
  assert.ok(next.ok);
  assert.equal(next.itemKey, "sss");
  // and that one now waits, so there's no third
  bad(await w.use(DEV, { ...on(1), syncedAt: synced }), /already has a dev upgrade waiting/);
  w.uses().pop();

  // a sync after it was applied, or the check settled: the league data is the truth again
  const later = await w.use(DEV, { ...on(1), syncedAt: "2026-12-02T00:00:00.000Z" });
  assert.ok(later.ok);
  assert.equal(later.itemKey, "ns");
  w.uses().pop();
  row.verify_state = "confirmed";
  assert.deepEqual(await w.db.applied(ME, synced), []);
  row.verify_state = "waiting";

  // the store's own checks count it too: he is a Star already, so the store's Normal -> Star is refused
  assert.ok(!(await w.storeUse("ns", 1)).ok);
});

// ---------- the check the page runs ----------

test("the page's check is the server's: an item with nothing left is refused", () => {
  const ctx = { roster: roster(), pending: [], uses: [], starts: STARTS, now: NOW };
  const r = checkGrantUse("steroid", "Steroid", 0, { players: [{ id: 1 }], choice: "thp" }, ctx);
  assert.ok(!r.ok && /used all/.test(r.errors[0]));
});

test("applied uses: both tables, applied after the sync and not confirmed (any other check state), oldest first; a UB store use isn't the site's", async () => {
  const w = world();
  const row = (table: string, id: string, appliedAt: string, verify: string | null, extra: Row = {}) => w.tables[table].push({
    league_id: LEAGUE, message_id: id, discord_user_id: ME, item_key: table === "store_uses" ? "ota" : "ns", status: "applied", applied_at: appliedAt,
    verify_state: verify, source: "site", details: { players: [{ id: "1", name: "Player 1", position: "WR" }], tag: id }, ...extra,
  });
  const synced = "2026-12-01T00:00:00.000Z";
  row("store_uses", "site:a", "2026-12-01T05:00:00.000Z", "waiting");
  row("redemption_uses", "grant:b", "2026-12-01T03:00:00.000Z", "cant_check");
  row("store_uses", "site:c", "2026-12-01T06:00:00.000Z", "confirmed");
  row("store_uses", "site:d", "2026-11-30T23:00:00.000Z", "waiting"); // before the sync: the data shows it
  row("store_uses", "ub:e", "2026-12-01T07:00:00.000Z", "waiting", { source: "ub" });
  const tags = (l: { details: unknown }[]) => l.map((u) => (u.details as { tag: string }).tag);
  assert.deepEqual(tags(await w.store.applied(ME, synced)), ["grant:b", "site:a"]);
  // data of unknown age: only the ones still being checked
  assert.deepEqual(tags(await w.store.applied(ME, null)).sort(), ["site:a", "site:d"]);
  // a table that can't be read stops the check, never reads as none
  w.down.add("redemption_uses");
  await assert.rejects(w.store.applied(ME, synced));
});

test("a redeemed use flagged for an admin (never seen in Madden) can be marked resolved, once, by another admin", async () => {
  const w = world();
  const requestId = uuid(700), done: string[] = [];
  assert.ok((await w.use(STEROID, { ...on(1), requestId, choice: "thp" })).ok);
  assert.equal((await siteGrantQueue(LEAGUE, { action: "apply", requestId }, queueDeps(w, done))).status, 200);
  const resolve = () => siteGrantQueue(LEAGUE, { action: "resolve", requestId, note: "checked in Madden" }, queueDeps(w, done));
  // not flagged: nothing to resolve
  assert.equal((await resolve()).status, 409);
  const [row] = w.uses();
  Object.assign(row, { needs_review: true, verify_state: "not_matched" });
  const both = await Promise.all([resolve(), resolve()]);
  assert.deepEqual(both.map((r) => r.status).sort(), [200, 409]);
  assert.equal(row.needs_review, false);
  assert.match(String(row.review_note), /resolved by .*: checked in Madden/);
  assert.equal(row.status, "applied", "the use itself stays as it is");
  assert.ok(done.includes("resolved"));
  // the member can't resolve their own
  Object.assign(row, { needs_review: true });
  const own = { ...queueDeps(w, done), discordId: async () => ME };
  assert.equal((await siteGrantQueue(LEAGUE, { action: "resolve", requestId }, own)).status, 400);
});

// ---------- an OTA-XL used as an OL-OTA-XL ----------

/** The roster with ratings on a receiver and two linemen. */
const rated = () => new Map([...roster(), [1, player(1, "WR", 0, { AWR: 60, CAT: 60 })], [2, player(2, "LT", 0, { AWR: 60, PBK: 70 })], [5, player(5, "RG", 1, { AWR: 60, RBK: 70 })]]);
const points = (id: number, add: Record<string, number>) => ({ id, add });
const asOl = (...players: { id: number; add: Record<string, number> }[]) => ({ roster: rated(), as: "ol_ota_xl", players });
const without = (change: { enabled: boolean } | { archived: boolean }) => ({ ...DEFAULT_REDEMPTION_CATALOG, items: DEFAULT_REDEMPTION_CATALOG.items.map((i) => (i.key === "ol_ota_xl" ? { ...i, ...change } : i)) });

test("an OTA-XL used as an OL-OTA-XL: 12 points on linemen, split over two, off the OTA-XL pool", async () => {
  const w = world();
  const requestId = uuid(800);
  const r = await w.use(OTA_XL, { ...asOl(points(2, { PBK: 9 }), points(5, { RBK: 3 })), requestId });
  assert.ok(r.ok, r.ok ? "" : r.error);
  assert.equal(r.itemKey, "ol_ota_xl");
  const [row] = w.uses();
  assert.deepEqual([row.grant_key, row.item_key, row.raw_name, row.qty], ["ota_xl", "ol_ota_xl", "OTA-XL", 1]);
  assert.deepEqual((row.details as { add: unknown }).add, { "2": { PBK: 9 }, "5": { RBK: 3 } });
  const view = grantViewOf((await grantQueueDb(LEAGUE, w.client).get(r.messageId))!);
  assert.equal(view.item, "OL-OTA-XL (from OTA-XL)");
  assert.deepEqual(view.players.map((p) => p.todo), ["PBK +9 (70 → 79)", "RBK +3 (70 → 73)"]);
  bad(await w.use(OTA_XL, asOl(points(2, { PBK: 13 }))), /OL-OTA-XL gives 12 points; 13 were added/);
});

test("an OL-OTA-XL from an OTA-XL goes only on offensive linemen", async () => {
  const w = world();
  bad(await w.use(OTA_XL, asOl(points(1, { AWR: 5 }))), /plays WR: OL-OTA-XL is only for offensive linemen/);
  bad(await w.use(OTA_XL, asOl(points(2, { PBK: 5 }), points(1, { AWR: 5 }))), /only for offensive linemen/);
  assert.equal(w.uses().length, 0);
});

test("one pool: 6 OTA-XL can be 5 regular and 1 OL-OTA-XL, and a 7th of either is refused", async () => {
  const w = world({ otaXl: 6 });
  for (let i = 0; i < 5; i++) assert.ok((await w.use(OTA_XL, { roster: rated(), players: [points(1, { AWR: 1 })] })).ok);
  assert.ok((await w.use(OTA_XL, asOl(points(2, { PBK: 12 })))).ok);
  bad(await w.use(OTA_XL, { roster: rated(), players: [points(1, { AWR: 1 })] }), /used all of your OTA-XL/);
  bad(await w.use(OTA_XL, asOl(points(2, { PBK: 1 }))), /used all of your OTA-XL/);
  assert.deepEqual(w.uses().map((u) => u.item_key), ["ota_xl", "ota_xl", "ota_xl", "ota_xl", "ota_xl", "ol_ota_xl"]);
});

test("`as` left out or not a known choice is a plain OTA-XL: 7 points, any position", async () => {
  for (const as of [undefined, "", "ota_xl", "ol_ota", "nonsense", "__proto__"]) {
    const w = world();
    const r = await w.use(OTA_XL, { roster: rated(), players: [points(1, { AWR: 7 })], as });
    assert.ok(r.ok, `${as}: ${r.ok ? "" : r.error}`);
    assert.equal(r.itemKey, "ota_xl");
    bad(await w.use(OTA_XL, { roster: rated(), players: [points(2, { PBK: 12 })], as }), /OTA-XL gives 7 points; 12 were added/);
    const view = grantViewOf((await grantQueueDb(LEAGUE, w.client).get(r.messageId))!);
    assert.equal(view.item, "OTA-XL");
  }
});

test("no OL-OTA-XL when the redemption inventory has it off or deleted, or for another item", async () => {
  for (const catalog of [without({ enabled: false }), without({ archived: true })]) {
    const w = world();
    assert.deepEqual(grantUseKeys("ota_xl", catalog), ["ota_xl"]);
    bad(await w.use(OTA_XL, { ...asOl(points(2, { PBK: 12 })), catalog }), /OTA-XL can't be used as OL-OTA-XL/);
    assert.ok((await w.use(OTA_XL, { roster: rated(), players: [points(2, { PBK: 7 })], catalog })).ok, "plain still works");
  }
  assert.deepEqual(grantUseKeys("ota_xl"), ["ota_xl", "ol_ota_xl"]);
  assert.deepEqual(grantUseKeys("ota"), ["ota"]);
  const w = world();
  bad(await w.use(STEROID, { ...on(1), choice: "thp", as: "ol_ota_xl" }), /Steroid can't be used as OL-OTA-XL/);
  bad(await w.use(DEV, { ...on(1), as: "ol_ota_xl" }), /can't be used as/);
});

test("a limit on OL-OTA-XL counts the uses made as one, from either grant", async () => {
  const limited = { ...DEFAULT_REDEMPTION_CATALOG, limits: [{ id: "l-ol", keys: ["ol_ota_xl"], limit: 1, label: "OL-OTA-XL", scope: "season" as const, counts: "uses" as const }] };
  const w = world();
  assert.ok((await w.use(OTA_XL, { ...asOl(points(2, { PBK: 5 })), catalog: limited })).ok);
  const r = await w.use(OTA_XL, { ...asOl(points(5, { RBK: 5 })), catalog: limited });
  assert.ok(!r.ok && r.code === "limit");
  assert.ok((await w.use(OTA_XL, { roster: rated(), players: [points(1, { AWR: 5 })], catalog: limited })).ok, "a plain one is under no limit");
});

const limitOn = (keys: string[], limit: number) => ({ ...DEFAULT_REDEMPTION_CATALOG, limits: [{ id: "l-xl", keys, limit, label: "OTA-XL", scope: "season" as const, counts: "uses" as const }] });
const plainXl = () => ({ roster: rated(), players: [points(1, { AWR: 1 })] });

test("a limit on OTA-XL is the whole pool's: it counts uses made as OL-OTA-XL and stops the next one of either kind", async () => {
  for (const keys of [["ota_xl"], ["ota", "ota_xl"]]) {
    const catalog = limitOn(keys, 1), w = world();
    assert.ok((await w.use(OTA_XL, { ...asOl(points(2, { PBK: 5 })), catalog })).ok);
    for (const next of [plainXl(), asOl(points(5, { RBK: 5 }))]) {
      const r = await w.use(OTA_XL, { ...next, catalog });
      assert.ok(!r.ok && r.code === "limit", `${keys}: ${r.ok ? "used" : r.error}`);
      assert.match(r.error, /1 of 1 OTA-XL/i);
    }
    assert.equal(w.uses().length, 1);
  }
  // a group naming both counts an OL-OTA-XL use once
  const two = limitOn(["ota_xl", "ol_ota_xl"], 2), w = world();
  assert.ok((await w.use(OTA_XL, { ...asOl(points(2, { PBK: 5 })), catalog: two })).ok);
  assert.ok((await w.use(OTA_XL, { ...plainXl(), catalog: two })).ok);
  bad(await w.use(OTA_XL, { ...plainXl(), catalog: two }), /2 of 2 OTA-XL/i);
  const rows = [{ discord_user_id: ME, grant_key: "ota_xl", item_key: "ol_ota_xl", raw_name: "OTA-XL", qty: 1, used_at: NOW.toISOString(), details: null }];
  assert.deepEqual(redeemedUses(rows).map((u) => [u.itemKey, u.aka]), [["ol_ota_xl", "ota_xl"]]);
});

test("an inventory that couldn't be read offers no choice: a use as OL-OTA-XL waits, a plain one goes on", async () => {
  const w = world();
  const r = await w.use(OTA_XL, { ...asOl(points(2, { PBK: 12 })), catalogUnread: true });
  assert.ok(!r.ok && r.code === "unavailable");
  assert.equal(r.error, "Couldn't read this league's redemption items; try again in a minute.");
  assert.equal(w.uses().length, 0);
  assert.ok((await w.use(OTA_XL, { roster: rated(), players: [points(2, { PBK: 7 })], catalogUnread: true })).ok);
  assert.ok((await w.use(OTA_XL, { roster: rated(), players: [points(2, { PBK: 7 })], as: "ota_xl", catalogUnread: true })).ok);
  assert.ok((await w.use(STEROID, { ...on(1), choice: "thp", catalogUnread: true })).ok);
});

test("the queue's label goes by the grant the use came off, whatever the items are called now, on every read", async () => {
  const w = world();
  const requestId = uuid(830);
  assert.ok((await w.use(OTA_XL, { ...asOl(points(2, { PBK: 12 })), requestId })).ok);
  const renamed = { ...DEFAULT_REDEMPTION_CATALOG, items: DEFAULT_REDEMPTION_CATALOG.items.map((i) => (i.key === "ota_xl" ? { ...i, label: "Holiday Boost" } : i)) };
  const rows = [
    (await grantQueueDb(LEAGUE, w.client).get(`grant:${requestId}`))!,
    (await loadQueueLists(LEAGUE, w.client, "redemption_uses")).pending[0],
    (await loadMemberUses(LEAGUE, ME, 5, w.client, "redemption_uses"))[0],
  ];
  for (const row of rows) {
    assert.equal(row.grantKey, "ota_xl");
    assert.equal(grantViewOf(row, { catalog: renamed }).item, "OL-OTA-XL (from OTA-XL)");
  }
});

test("the picker offers whoever either choice takes, then only the chosen one's", () => {
  const all = ROSTER.map((p) => p.id), line = [2, 5, 8];
  const ids = (l: PlayerInfo[]) => l.map((p) => p.id);
  const pick = (as?: string, catalog = DEFAULT_REDEMPTION_CATALOG) => ids(grantPlayers("ota_xl", ROSTER, [], [], catalog, as));
  assert.deepEqual(pick(), all);
  assert.deepEqual(pick("ota_xl"), all);
  assert.deepEqual(pick("ol_ota_xl"), line);
  assert.deepEqual(pick("ol_ota_xl", without({ enabled: false })), all, "a choice that isn't offered changes nothing");
  // an admin who keeps linemen off the plain one still sees them offered for the OL one
  const noLine = { ...DEFAULT_REDEMPTION_CATALOG, items: DEFAULT_REDEMPTION_CATALOG.items.map((i) => (i.key === "ota_xl" && i.effect.kind === "points" ? { ...i, effect: { ...i.effect, positions: ["WR"] } } : i)) };
  assert.deepEqual(pick(undefined, noLine), [1, 2, 4, 5, 8]);
  assert.deepEqual(pick("ota_xl", noLine), [1, 4]);
});

test("a waiting or applied OL-OTA-XL redemption use counts on the player and is checked against Madden", async () => {
  const w = world();
  const requestId = uuid(810);
  const before = { at: "use" as const, players: { "2": { dev: 0, r: { PBK: 70 } } } };
  assert.ok((await w.use(OTA_XL, { ...asOl(points(2, { PBK: 12 })), requestId, before })).ok);
  const pending = await w.store.pending(ME);
  assert.deepEqual(pending.map((u) => [u.itemKey, u.grant]), [["ol_ota_xl", true]]);
  assert.equal(applyPending(rated().get(2)!, pending).ratings.PBK, 82);
  // the next one stacks on it
  const next = await w.use(OTA_XL, asOl(points(2, { PBK: 12 })));
  assert.ok(next.ok);
  assert.deepEqual(next.details.from, { "2": { PBK: 82 } });
  // and the two waiting count toward 99: 94 + 6 is one over, well inside the 12 points
  bad(await w.use(OTA_XL, asOl(points(2, { PBK: 6 }))), /^PBK \(Player 2 \(LT\)\): 94 \+ 6 = 100 is over the highest rating there is \(99\)\.$/);
  const row = (await grantQueueDb(LEAGUE, w.client).get(`grant:${requestId}`))!;
  const seen = (PBK: number) => verifyUse(row.itemKey, row.details, row.before, 99, { "2": { dev: 0, r: { PBK } } }, [], DEFAULT_REDEMPTION_CATALOG).state;
  assert.equal(seen(82), "confirmed");
  assert.equal(seen(77), "not_matched");
});

test("the store's OTAs are as they were: an OTA-XL gives 7, and only the store's own OL-OTA-XL gives 12", () => {
  const req = { players: [points(2, { PBK: 12 })] };
  const xl = checkUse("ota_xl", 3, req, rated(), {}, DEFAULT_CATALOG);
  assert.ok(!xl.ok && /OTA-XL gives 7 points; 12 were added/.test(xl.errors.join(" ")));
  assert.ok(checkUse("ol_ota_xl", 3, req, rated(), {}, DEFAULT_CATALOG).ok);
});

test("the site's route keeps `as`, and drops one that isn't text", () => {
  const form = (as: unknown) => parseGrantUse({ eventId: EVENT, optionItemId: OTA_XL, requestId: uuid(820), players: [points(2, { PBK: 12 })], as });
  assert.equal(form("ol_ota_xl")?.as, "ol_ota_xl");
  for (const as of [undefined, null, 7, ["ol_ota_xl"]]) assert.equal(form(as)?.as, undefined);
});
