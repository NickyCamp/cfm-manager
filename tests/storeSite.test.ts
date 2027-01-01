// The site's store: who an item can be used on, the limits, matching UnbelievaBoat's store, and buying/using with a fake UnbelievaBoat
// and a fake database (refund on failure, permission errors, double taps). Pure checks: no network, no database; all ids are made up.
import { test } from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_SEASON_STARTS, ITEM_BY_KEY } from "../src/lib/store/items";
import { applyPending, checkUse, effectSnapshot, eligiblePlayers, kindOfUse, type PendingUse, type PlayerInfo } from "../src/lib/store/eligibility";
import { buyBlock, buyRoom, limitRows, limitErrorForUse } from "../src/lib/store/limits";
import { clampQty, MAX_UNITS } from "../src/lib/store/quantity";
import { siteHeld } from "../src/lib/store/siteHeld";
import { siteDb } from "../src/lib/store/siteDb";
import { catalogFor, discordBuy, loadReview, siteBuy, type BuyPorts, type Setup } from "../src/lib/store/site";
import { resolveDb } from "../src/lib/store/siteDb";
import type { PurchaseNotice } from "../src/lib/store/announce";
import { purchaseForUse } from "../src/lib/refunds/rules";
import { DEFAULT_CATALOG } from "../src/lib/store/catalogDoc/defaults";
import type { Catalog, CatalogItem, CatalogLimit } from "../src/lib/store/catalogDoc/types";
import { heldRows, isCarriedName, storeItemFor, type UbHeld, type UbItem } from "../src/lib/store/catalog";
import { buyItem, httpStatus, isRequestId, oneAtATime, StoreUnavailable, consumeItem, refundItem, type Deps, type PurchaseRow, type StoreDb, type UseRow } from "../src/lib/store/actions";
import { refundableOf, refundViews, REFUND_NOT_DONE, type SitePurchase } from "../src/lib/store/refund";
import { purchasesFromRows } from "../src/lib/store/db";
import { buildReport } from "../src/lib/store/report";
import { resolveReview, stillInProgress, type ResolveDeps } from "../src/lib/store/resolve";
import { refundText } from "../src/lib/store/announce";
import { acquireLock, LOCK_MS, type LockStore } from "../src/lib/store/locks";
import { isSameOriginJson } from "../src/lib/store/csrf";
import { cleanAdd } from "../src/lib/store/eligibility";
import { PERMISSION_TEXT, UbError, makeUbPort, ubMessage, ubRequest, type UbPort } from "../src/lib/store/ub";
import type { StoredPurchase, StoredUse } from "../src/lib/store/report";

const ME = "100000000000000001";
const STARTS = DEFAULT_SEASON_STARTS; // season 3 began 2026-11-15
const NOW = new Date("2026-12-01T12:00:00.000Z"); // season 3
const RID = "11111111-2222-3333-4444-555555555555";

const player = (id: number, pos: string, dev: number, ratings: Record<string, number> = {}): PlayerInfo => ({ id, name: `Player ${id}`, pos, dev, ratings });
const roster = (...ps: PlayerInfo[]) => new Map(ps.map((p) => [p.id, p] as const));
const use = (key: string, at: string, qty = 1): StoredUse => ({ discordUserId: ME, itemKey: key, rawName: key, qty, carried: false, usedAt: at });
const bought = (key: string, at: string): StoredPurchase => ({ discordUserId: ME, itemKey: key, rawName: key, qty: 1, amount: ITEM_BY_KEY.get(key)!.price, priceMismatch: false, boughtAt: at });

// ---------- eligibility ----------

test("dev upgrades need the right dev trait and position group", () => {
  const ok = (key: string, p: PlayerInfo) => checkUse(key, 3, { players: [{ id: p.id }] }, roster(p)).ok;
  assert.equal(ok("ns", player(1, "WR", 0)), true);
  assert.equal(ok("ns", player(1, "WR", 1)), false, "N->S needs Normal");
  assert.equal(ok("ns", player(1, "LT", 0)), false, "the non-OL version is not for linemen");
  assert.equal(ok("ns_ol", player(1, "LT", 0)), true);
  assert.equal(ok("ns_ol", player(1, "WR", 0)), false, "the OL version is only for linemen");
  assert.equal(ok("sss", player(1, "CB", 1)), true);
  assert.equal(ok("sss", player(1, "CB", 0)), false);
  assert.equal(ok("sss_ol", player(1, "RG", 1)), true);
  assert.equal(ok("ssxf", player(1, "HB", 2)), true);
  assert.equal(ok("ssxf", player(1, "QB", 2)), false, "SS->XF (non-QB) is not for quarterbacks");
  assert.equal(ok("ssxf_qb", player(1, "QB", 2)), true);
  assert.equal(ok("ssxf_qb", player(1, "HB", 2)), false, "SS->XF (QB) is only for quarterbacks");
  assert.equal(ok("ssxf_ol", player(1, "C", 2)), true);
  assert.equal(ok("ssxf_ol", player(1, "C", 3)), false, "X-Factor can't go higher");
  const bad = checkUse("sss", 3, { players: [{ id: 1 }] }, roster(player(1, "CB", 0)));
  assert.ok(!bad.ok && /Normal/.test(bad.errors[0]) && /Superstar|Star/.test(bad.errors[0]));
});

test("a dev upgrade goes on one player on the member's own team", () => {
  const r = roster(player(1, "WR", 0), player(2, "WR", 0));
  assert.equal(checkUse("ns", 3, { players: [] }, r).ok, false);
  assert.equal(checkUse("ns", 3, { players: [{ id: 1 }, { id: 2 }] }, r).ok, false);
  const other = checkUse("ns", 3, { players: [{ id: 99 }] }, r);
  assert.ok(!other.ok && /isn't on your team/.test(other.errors[0]));
});

test("eligiblePlayers lists who each item can go on", () => {
  const all = [player(1, "WR", 0), player(2, "LT", 0), player(3, "QB", 2), player(4, "HB", 2), player(5, "RT", 1)];
  assert.deepEqual(eligiblePlayers("ns", all).map((p) => p.id), [1]);
  assert.deepEqual(eligiblePlayers("ns_ol", all).map((p) => p.id), [2]);
  assert.deepEqual(eligiblePlayers("ssxf_qb", all).map((p) => p.id), [3]);
  assert.deepEqual(eligiblePlayers("ssxf", all).map((p) => p.id), [4]);
  assert.deepEqual(eligiblePlayers("sss_ol", all).map((p) => p.id), [5]);
  assert.deepEqual(eligiblePlayers("ol_ota", all).map((p) => p.id), [2, 5]);
  assert.equal(eligiblePlayers("ota", all).length, 5);
  assert.equal(eligiblePlayers("not_an_item", all).length, 0);
});

test("OTA: points, per-attribute cap, season cap, two players, linemen only", () => {
  const wr = player(1, "WR", 0, { AWR: 80, CAT: 84, SRR: 70 });
  const r = roster(wr, player(2, "WR", 0, { AWR: 70, CAT: 70 }), player(3, "LT", 0, { PBK: 80, RBK: 80 }));
  const ok = (key: string, season: number, add: Record<string, number>, id = 1) => checkUse(key, season, { players: [{ id, add }] }, r);
  assert.equal(ok("ota", 3, { AWR: 4, SRR: 3 }).ok, true, "7 points, +4 at most per attribute");
  const over = ok("ota", 3, { AWR: 5 });
  assert.ok(!over.ok && over.errors.some((e) => /\+4 limit/.test(e)));
  assert.equal(ok("ota_xl", 3, { SRR: 7 }).ok, true, "XL has no per-attribute cap");
  const tooMany = ok("ota", 3, { AWR: 4, SRR: 4 });
  assert.ok(!tooMany.ok && tooMany.errors.some((e) => /7 points/.test(e)));
  assert.equal(ok("ota", 3, { CAT: 4 }).ok, true, "84 + 4 = 88 is under season 3's cap of 91");
  const capS1 = ok("ota", 1, { CAT: 3 }); // 84 + 3 = 87 > 85
  assert.ok(!capS1.ok && capS1.errors.some((e) => /cap of 85/.test(e)));
  const split = checkUse("ota", 3, { players: [{ id: 1, add: { AWR: 3 } }, { id: 2, add: { CAT: 4 } }] }, r);
  assert.equal(split.ok, true);
  if (split.ok) assert.deepEqual(split.details.add, { "1": { AWR: 3 }, "2": { CAT: 4 } });
  assert.equal(checkUse("ota", 3, { players: [{ id: 1, add: { AWR: 1 } }, { id: 2, add: { AWR: 1 } }, { id: 3, add: { PBK: 1 } }] }, r).ok, false, "three players");
  const banned = ok("ota", 3, { SPD: 2 } as Record<string, number>);
  assert.ok(!banned.ok && banned.errors.some((e) => /can't be raised/.test(e)));
  assert.equal(ok("ota", 3, {}).ok, false, "no points");
  assert.equal(ok("ota", 3, { AWR: 1.5 }).ok, false, "whole points only");
  assert.equal(ok("ota", 3, { AWR: Number.NaN }).ok, false);
  // OL-OTA
  assert.equal(ok("ol_ota", 3, { PBK: 6, RBK: 6 }, 3).ok, true, "12 points, +6 at most each");
  assert.equal(ok("ol_ota", 3, { PBK: 7 }, 3).ok, false);
  assert.equal(ok("ol_ota_xl", 3, { PBK: 11 }, 3).ok, true);
  const notOl = ok("ol_ota", 3, { AWR: 2 });
  assert.ok(!notOl.ok && notOl.errors.some((e) => /only for offensive linemen/.test(e)));
});

test("an OTA on a player with no ratings in the league data is refused", () => {
  const r = roster(player(1, "WR", 0, {}));
  const res = checkUse("ota", 3, { players: [{ id: 1, add: { AWR: 2 } }] }, r);
  assert.ok(!res.ok && res.errors.some((e) => /rating is missing/.test(e)));
});

test("waiting uses count: a second OTA can't push past the cap, a second N->S can't go on the same player", () => {
  const p = player(1, "WR", 0, { AWR: 89 });
  const pending: PendingUse[] = [
    { itemKey: "ota", details: { players: [{ id: "1", name: "Player 1", position: "WR" }], add: { "1": { AWR: 2 } } } },
    { itemKey: "ns", details: { players: [{ id: "1", name: "Player 1", position: "WR" }] } },
    { itemKey: "ota", details: { players: [{ id: "2", name: "Someone else", position: "WR" }], add: { "2": { AWR: 3 } } } },
  ];
  const adj = applyPending(p, pending);
  assert.equal(adj.ratings.AWR, 91);
  assert.equal(adj.dev, 1);
  assert.equal(p.ratings.AWR, 89, "the original is untouched");
  assert.equal(checkUse("ota", 3, { players: [{ id: 1, add: { AWR: 1 } }] }, roster(adj)).ok, false, "91 + 1 is over season 3's cap of 91");
  assert.equal(checkUse("ns", 3, { players: [{ id: 1 }] }, roster(adj)).ok, false, "he is Star now");
  assert.equal(checkUse("sss", 3, { players: [{ id: 1 }] }, roster(adj)).ok, true);
});

test("Steroid needs a choice; customization needs a note; Bulking Diet and Amnesty need only a player", () => {
  const r = roster(player(1, "QB", 1));
  assert.equal(checkUse("steroid", 3, { players: [{ id: 1 }] }, r).ok, false);
  assert.equal(checkUse("steroid", 3, { players: [{ id: 1 }], choice: "nope" }, r).ok, false);
  const s = checkUse("steroid", 3, { players: [{ id: 1 }], choice: "thp" }, r);
  assert.ok(s.ok && s.details.choice === "thp");
  assert.equal(checkUse("bulking", 3, { players: [{ id: 1 }] }, r).ok, true);
  assert.equal(checkUse("amnesty", 3, { players: [{ id: 1 }] }, r).ok, true);
  assert.equal(checkUse("amnesty", 3, { players: [] }, r).ok, false);
  assert.equal(checkUse("throwing_motion", 3, { players: [{ id: 1 }] }, r).ok, false);
  assert.equal(checkUse("throwing_motion", 3, { players: [{ id: 1 }], note: "   " }, r).ok, false);
  const n = checkUse("throwing_motion", 3, { players: [{ id: 1 }], note: " Side arm " }, r);
  assert.ok(n.ok && n.details.note === "Side arm");
  assert.equal(checkUse("long_snapper", 3, { players: [{ id: 1 }], note: "x".repeat(301) }, r).ok, false);
  assert.equal(checkUse("rookie_name", 3, { players: [{ id: 1 }], note: "New Name" }, r).ok, true);
  assert.equal(kindOfUse("something_else"), null);
  assert.equal(checkUse("something_else", 3, { players: [{ id: 1 }] }, r).ok, false);
});

// ---------- limits ----------

test("limit rows count uses this season; the dev cap is the season number and N->S doesn't count", () => {
  const uses = [use("sss", "2026-11-20T12:00:00Z"), use("ssxf_qb", "2026-11-21T12:00:00Z"), use("ns", "2026-11-22T12:00:00Z"), use("bulking", "2026-10-10T12:00:00Z"), use("amnesty", "2026-09-01T12:00:00Z")];
  const { season, rows } = limitRows(STARTS, NOW, uses);
  assert.equal(season, 3);
  const dev = rows.find((r) => r.keys.includes("sss"))!;
  assert.deepEqual([dev.used, dev.limit], [2, 3]);
  const bulk = rows.find((r) => r.keys[0] === "bulking")!;
  assert.deepEqual([bulk.used, bulk.limit], [0, 1], "the bulking diet was used in season 2");
  const am = rows.find((r) => r.scope === "cycle")!;
  assert.deepEqual([am.used, am.limit], [1, 1]);
});

test("a use is refused over a season limit, allowed under it", () => {
  const u = [use("bulking", "2026-11-20T12:00:00Z")];
  assert.match(limitErrorForUse(STARTS, NOW, u, "bulking") || "", /already used 1 of 1 Bulking Diet/);
  assert.equal(limitErrorForUse(STARTS, NOW, [], "bulking"), null);
  assert.equal(limitErrorForUse(STARTS, NOW, u, "steroid"), null, "separate limits");
  const three = [use("sss", "2026-11-20T12:00:00Z"), use("ssxf", "2026-11-21T12:00:00Z"), use("ssxf_ol", "2026-11-22T12:00:00Z")];
  assert.match(limitErrorForUse(STARTS, NOW, three, "sss_ol") || "", /3 of 3 SS\/XF dev upgrades/);
  assert.equal(limitErrorForUse(STARTS, NOW, three, "ns"), null, "N->S is not limited");
  assert.equal(limitErrorForUse(STARTS, NOW, three, "ota"), null, "OTAs are not limited");
});

test("amnesty is one per Madden cycle, whatever the season", () => {
  assert.match(limitErrorForUse(STARTS, NOW, [use("amnesty", "2026-08-20T12:00:00Z")], "amnesty") || "", /this Madden cycle/);
  assert.equal(limitErrorForUse(STARTS, NOW, [], "amnesty"), null);
});

test("on a season's start day a use goes to the previous season while it has room", () => {
  const dayOne = new Date("2026-11-15T14:00:00.000Z"); // season 3's first day
  // season 2 used its steroid already: it goes to season 3 where the steroid is still free
  assert.equal(limitErrorForUse(STARTS, dayOne, [use("steroid", "2026-10-10T12:00:00Z")], "steroid"), null);
  // season 2 used none: the new one counts for season 2; then a second one has room in neither
  const first = [use("steroid", dayOne.toISOString())];
  assert.equal(limitErrorForUse(STARTS, dayOne, first, "steroid"), null, "the first went to season 2, so season 3 is free");
  const both = [use("steroid", dayOne.toISOString()), use("steroid", "2026-11-15T15:00:00Z")];
  assert.match(limitErrorForUse(STARTS, new Date("2026-11-15T16:00:00Z"), both, "steroid") || "", /already used/);
  assert.match(limitErrorForUse(STARTS, new Date("2026-08-01T00:00:00Z"), [], "bulking") || "", /No season has started/);
});

test("buying: holding is fine, except a second amnesty", () => {
  assert.equal(buyBlock("bulking", [bought("bulking", "2026-11-20T12:00:00Z")], [], 1), null);
  assert.equal(buyBlock("amnesty", [], [], 0), null);
  assert.match(buyBlock("amnesty", [bought("amnesty", "2026-10-01T12:00:00Z")], [], 1) || "", /one amnesty per Madden cycle/);
  assert.match(buyBlock("amnesty", [], [use("amnesty", "2026-10-01T12:00:00Z")], 0) || "", /used/);
  assert.match(buyBlock("amnesty", [], [], 1) || "", /inventory/);
});

// ---------- matching UnbelievaBoat's store ----------

test("our catalog is matched to UnbelievaBoat's store by name", () => {
  const items: UbItem[] = [
    { id: "a1", name: "Extra OTA (3 Max Per Season)", price: 15000 },
    { id: "a2", name: "OTA", price: 15000 },
    { id: "a3", name: "OTA-XL", price: 18000 },
    { id: "a4", name: "S->SS Dev Upgrade (OL)", price: 30000 },
    { id: "a5", name: "100% Amnesty", price: 85000 },
    { id: "a6", name: "Some other thing", price: 5 },
  ];
  assert.equal(storeItemFor("ota", items)?.id, "a2", "the old Extra OTA is never the one bought");
  assert.equal(storeItemFor("ota_xl", items)?.id, "a3");
  assert.equal(storeItemFor("sss_ol", items)?.id, "a4");
  assert.equal(storeItemFor("sss", items), undefined);
  assert.equal(storeItemFor("amnesty", items)?.id, "a5");
  assert.equal(storeItemFor("nope", items), undefined);
  const held = heldRows([{ itemId: "a1", name: "Extra OTA (3 Max Per Season)", quantity: 2 }, { itemId: "a6", name: "Some other thing", quantity: 1 }, { itemId: "a2", name: "OTA", quantity: 0 }]);
  assert.equal(held.length, 1, "unknown items and empty stacks are left out");
  assert.deepEqual([held[0].key, held[0].carried, held[0].qty], ["ota", true, 2]);
  assert.equal(isCarriedName("OTA"), false);
});

// ---------- the UnbelievaBoat client ----------

const reply = (status: number, body: unknown = {}) => new Response(status === 204 ? null : JSON.stringify(body), { status });

test("a 429 is retried after retry_after, 403 is a permission error, a timeout is ambiguous", async () => {
  const waits: number[] = [];
  let calls = 0;
  const fetchFn = (async () => (++calls === 1 ? reply(429, { message: "slow down", retry_after: 1500 }) : reply(200, { cash: 5 }))) as unknown as typeof fetch;
  const j = await ubRequest("/x", {}, { fetchFn, token: "t", sleep: async (ms) => { waits.push(ms); } });
  assert.equal(j.cash, 5);
  assert.deepEqual(waits, [1500]);

  const denied = (async () => reply(403, { message: "Missing Access" })) as unknown as typeof fetch;
  await assert.rejects(ubRequest("/x", {}, { fetchFn: denied, token: "t" }), (e: unknown) => e instanceof UbError && e.kind === "permission" && ubMessage(e) === PERMISSION_TEXT);

  const timeout = (async () => { throw new Error("timed out"); }) as unknown as typeof fetch;
  await assert.rejects(ubRequest("/x", {}, { fetchFn: timeout, token: "t" }), (e: unknown) => e instanceof UbError && e.kind === "network" && e.ambiguous);

  const boom = (async () => reply(500, { message: "oops" })) as unknown as typeof fetch;
  await assert.rejects(ubRequest("/x", {}, { fetchFn: boom, token: "t" }), (e: unknown) => e instanceof UbError && e.kind === "server" && e.ambiguous);

  const always429 = (async () => reply(429, { retry_after: 100 })) as unknown as typeof fetch;
  await assert.rejects(ubRequest("/x", {}, { fetchFn: always429, token: "t", sleep: async () => {} }), (e: unknown) => e instanceof UbError && e.kind === "rate");
  const tooLong = (async () => reply(429, { retry_after: 60000 })) as unknown as typeof fetch;
  await assert.rejects(ubRequest("/x", {}, { fetchFn: tooLong, token: "t", sleep: async () => {} }), (e: unknown) => e instanceof UbError && e.kind === "rate");
});

test("the UnbelievaBoat port sends the documented requests", async () => {
  const seen: { url: string; method: string; body: string }[] = [];
  const fetchFn = (async (url: string, init: RequestInit) => {
    seen.push({ url: String(url), method: String(init.method || "GET"), body: String(init.body || "") });
    if (/\/items\?/.test(String(url))) return reply(200, { page: 1, total_pages: 2, items: [{ id: "i1", name: "OTA", price: "15000" }] });
    if (/\/inventory\?/.test(String(url))) return reply(200, { page: 1, total_pages: 1, items: [{ item_id: "i1", name: "OTA", quantity: 2 }] });
    if (init.method === "PATCH") return reply(200, { cash: 900, bank: 0 });
    if (init.method === "DELETE") return reply(204);
    return reply(200, { cash: 1000, bank: 7 });
  }) as unknown as typeof fetch;
  const ub = makeUbPort({ guildId: "G1", field: "cash" }, { fetchFn, token: "t", sleep: async () => {} });
  assert.equal(await ub.balance(ME), 1000);
  assert.equal(await ub.adjust(ME, -100, "CFM store: OTA"), 900);
  assert.deepEqual(await ub.inventory(ME), [{ itemId: "i1", name: "OTA", quantity: 2 }]);
  await ub.addItem(ME, "i1", 1);
  await ub.removeItem(ME, "i1", 1);
  const items = await ub.storeItems();
  assert.equal(items.length, 2, "two pages were read");
  assert.equal(items[0].price, 15000);
  const by = (m: string, re: RegExp) => seen.find((s) => s.method === m && re.test(s.url))!;
  assert.deepEqual(JSON.parse(by("PATCH", /users/).body), { cash: -100, reason: "CFM store: OTA" });
  assert.deepEqual(JSON.parse(by("POST", /inventory$/).body), { item_id: "i1", quantity: 1 });
  assert.match(by("DELETE", /inventory\/i1/).url, /inventory\/i1\?quantity=1$/);
  assert.match(seen[0].url, /guilds\/G1\/users\/\d+$/);
});

// ---------- buying and using with fakes ----------

type Fault = (op: string, n: number) => Error | undefined;
class FakeUb implements UbPort {
  log: string[] = [];
  counts = new Map<string, number>();
  inv: UbHeld[];
  constructor(public cash: number, public items: UbItem[], inv: UbHeld[], public fault: Fault = () => undefined) { this.inv = inv.map((i) => ({ ...i })); }
  private step(op: string) { const n = (this.counts.get(op) || 0) + 1; this.counts.set(op, n); this.log.push(op); const e = this.fault(op, n); if (e) throw e; }
  staleBalance: number | undefined;
  async balance() { this.step("balance"); return this.staleBalance ?? this.cash; }
  async adjust(_id: string, delta: number, reason: string) { this.log.push(`reason:${reason}`); this.step(`adjust${delta < 0 ? "-" : "+"}`); this.cash += delta; return this.cash; }
  async storeItems() { this.step("storeItems"); return this.items; }
  async inventory() { this.step("inventory"); return this.inv.map((i) => ({ ...i })); }
  /** How many an add really puts in (left out: as many as asked for). */
  adds: number | undefined;
  async addItem(_id: string, itemId: string, qty = 1) { this.step("addItem"); this.log.push(`add:${qty}`); const n = this.adds ?? qty; const h = this.inv.find((i) => i.itemId === itemId); if (h) h.quantity += n; else if (n) this.inv.push({ itemId, name: this.items.find((i) => i.id === itemId)!.name, quantity: n }); }
  async removeItem(_id: string, itemId: string, qty: number) { this.step("removeItem"); const h = this.inv.find((i) => i.itemId === itemId); if (h) h.quantity -= qty; }
}
/** An in-memory lock table with the same rules as store_locks: one row per member, taken over once it has expired. */
class MemLocks implements LockStore {
  rows = new Map<string, { request: string; expires: number }>();
  async clearExpired(key: string, now: Date) { const r = this.rows.get(key); if (r && r.expires < now.getTime()) this.rows.delete(key); }
  async insert(key: string, request: string, expiresAt: Date) { if (this.rows.has(key)) return "taken" as const; this.rows.set(key, { request, expires: expiresAt.getTime() }); return "ok" as const; }
  async remove(key: string, request: string) { if (this.rows.get(key)?.request === request) this.rows.delete(key); }
}
class FakeDb implements StoreDb {
  purchaseRows: PurchaseRow[] = [];
  useRows: UseRow[] = [];
  flags: { kind: string; id: string; note: string }[] = [];
  locks = new MemLocks();
  down = false;
  noLocks = false;
  dropFails = false;
  constructor(public history: { purchases?: StoredPurchase[]; uses?: StoredUse[]; pending?: PendingUse[]; applied?: PendingUse[] } = {}) {}
  private check() { if (this.down) throw new StoreUnavailable("The store isn't ready yet (a database update hasn't been applied). Tell an admin."); }
  async purchases() { this.check(); return this.history.purchases || []; }
  async uses() { this.check(); return this.history.uses || []; }
  async pending() { this.check(); return this.history.pending || []; }
  async applied(): Promise<PendingUse[]> { this.check(); return this.history.applied || []; }
  async addPurchase(row: PurchaseRow) { this.check(); if (this.purchaseRows.some((r) => r.messageId === row.messageId)) return "duplicate" as const; this.purchaseRows.push(row); return "ok" as const; }
  async addUse(row: UseRow) { this.check(); if (this.useRows.some((r) => r.messageId === row.messageId)) return "duplicate" as const; this.useRows.push(row); return "ok" as const; }
  async exists(kind: "purchase" | "use", id: string) { return (kind === "purchase" ? this.purchaseRows : this.useRows).some((r) => r.messageId === id); }
  async drop(kind: "purchase" | "use", id: string) {
    if (this.dropFails) return false;
    if (kind === "purchase") this.purchaseRows = this.purchaseRows.filter((r) => r.messageId !== id); else this.useRows = this.useRows.filter((r) => r.messageId !== id);
    return true;
  }
  async blocked(_id?: string, except?: string) { this.check(); this.blockedCalls.push(except ?? ""); return this.purchaseRows.some((r) => r.needsReview && r.messageId !== except) || this.useRows.some((r) => r.needsReview); }
  blockedCalls: string[] = [];
  /** Runs once, right after the first claim (another request of the member's slipping in under an expired lock). */
  afterClaim: (() => void) | null = null;
  private rowOf(kind: "purchase" | "use", id: string) { return (kind === "purchase" ? this.purchaseRows : this.useRows).find((r) => r.messageId === id); }
  async flag(kind: "purchase" | "use", id: string, note: string) {
    this.flags.push({ kind, id, note });
    const r = this.rowOf(kind, id);
    if (r) { r.needsReview = true; r.reviewNote = note; }
    return true;
  }
  async clearFlag(kind: "purchase" | "use", id: string) { const r = this.rowOf(kind, id); if (r) { r.needsReview = false; r.reviewNote = null; } return true; }
  /** One write, like siteDb's upsert: every row, or none. */
  splits: PurchaseRow[][] = [];
  splitFails = false;
  async splitPurchase(rows: PurchaseRow[]) {
    if (this.splitFails) return false;
    this.splits.push(rows.map((r) => ({ ...r })));
    for (const row of rows) { const i = this.purchaseRows.findIndex((r) => r.messageId === row.messageId); if (i < 0) this.purchaseRows.push({ ...row }); else this.purchaseRows[i] = { ...row }; }
    return true;
  }
  // ---- refunds (migration 0020): the refund state of a purchase row lives beside it, like its columns ----
  refunds = new Map<string, { state: "refunding" | "refunded"; ref: string; amount?: number; at?: string }>();
  noRefundColumns = false;
  releaseFails = false;
  finishFails = false;
  /** What sitePurchases answers instead of the table (an older read, for the race between two requests). */
  staleSite: SitePurchase[] | null = null;
  async sitePurchases() {
    this.check();
    if (this.noRefundColumns) throw new StoreUnavailable("The store isn't ready yet (a database update hasn't been applied). Tell an admin.");
    if (this.staleSite) return this.staleSite.map((r) => ({ ...r }));
    return this.purchaseRows.filter((r) => r.messageId.startsWith("site:")).map((r): SitePurchase => ({
      messageId: r.messageId, itemKey: r.itemKey, qty: r.qty, amount: r.amount, boughtAt: r.boughtAt, needsReview: r.needsReview, reviewNote: r.reviewNote,
      refundState: this.refunds.get(r.messageId)?.state ?? null, refundRequestId: this.refunds.get(r.messageId)?.ref ?? null,
    }));
  }
  async claimRefund(id: string, ref: string, note: string, previous: string | null) {
    const row = this.purchaseRows.find((r) => r.messageId === id);
    if (!row || row.needsReview || row.reviewNote !== previous || this.refunds.has(id) || [...this.refunds.values()].some((v) => v.ref === ref)) return false;
    this.refunds.set(id, { state: "refunding", ref });
    row.needsReview = true; row.reviewNote = previous ? `${note} (earlier note: ${previous})` : note;
    const hook = this.afterClaim; this.afterClaim = null; hook?.();
    return true;
  }
  async releaseRefund(id: string, ref: string, previous: string | null) {
    const row = this.purchaseRows.find((r) => r.messageId === id), c = this.refunds.get(id);
    if (this.releaseFails || !row || !c || c.state !== "refunding" || c.ref !== ref) return false;
    this.refunds.delete(id); row.needsReview = false; row.reviewNote = previous;
    return true;
  }
  async finishRefund(id: string, ref: string, amount: number, at: string) {
    const row = this.purchaseRows.find((r) => r.messageId === id), c = this.refunds.get(id);
    if (this.finishFails || !row || !c || c.state !== "refunding" || c.ref !== ref) return false;
    this.refunds.set(id, { state: "refunded", ref, amount, at }); row.needsReview = false; row.reviewNote = null;
    return true;
  }
  async lock(discordId: string, requestId: string) {
    if (this.noLocks) throw new StoreUnavailable("The store isn't ready yet (a database update hasn't been applied). Tell an admin.");
    return acquireLock(this.locks, discordId, requestId, new Date());
  }
  async unlock(discordId: string, requestId: string) { await this.locks.remove(discordId, requestId); }
}

const STORE: UbItem[] = [
  { id: "u-ota", name: "OTA", price: 15000 },
  { id: "u-bulk", name: "Bulking Diet Plan", price: 6000 },
  { id: "u-am", name: "100% Amnesty Clause", price: 85000 },
  { id: "u-ns", name: "N->S Dev Upgrade", price: 25000 },
];
const deps = (ub: FakeUb, db: FakeDb, extra: Partial<Deps> = {}): Deps => ({ ub, db, starts: STARTS, now: () => NOW, ...extra });
const buyReq = (itemKey: string, requestId = RID) => ({ discordId: ME, itemKey, requestId });

test("buy: charges, adds to the inventory, records the purchase, marks the chart", async () => {
  const ub = new FakeUb(20000, STORE, []), db = new FakeDb();
  const marks: string[] = [];
  const r = await buyItem(deps(ub, db, { recorded: (k, at) => { marks.push(`${k}@${at}`); } }), buyReq("ota"));
  assert.ok(r.ok);
  assert.equal(ub.cash, 5000);
  assert.deepEqual(ub.inv.map((i) => [i.itemId, i.quantity]), [["u-ota", 1]]);
  assert.equal(db.purchaseRows.length, 1);
  assert.deepEqual({ ...db.purchaseRows[0] }, { messageId: `site:${RID}`, discordUserId: ME, itemKey: "ota", rawName: "OTA", qty: 1, amount: 15000, boughtAt: NOW.toISOString(), needsReview: false, reviewNote: null });
  assert.deepEqual(marks, [`purchase@${NOW.toISOString()}`]);
  const reasons = ub.log.filter((l) => l.startsWith("reason:"));
  assert.deepEqual(reasons, ["reason:CFM store: OTA"], "the reason is not 'buy item (...)', so the audit-log reader doesn't count it twice");
  // order: nothing is charged before the checks pass; the charge comes before the item
  assert.ok(ub.log.indexOf("adjust-") < ub.log.indexOf("addItem"));
});

test("buy: not enough Tickets, nothing moves", async () => {
  const ub = new FakeUb(14999, STORE, []), db = new FakeDb();
  const r = await buyItem(deps(ub, db), buyReq("ota"));
  assert.ok(!r.ok && r.code === "funds" && /15,000/.test(r.error));
  assert.equal(ub.cash, 14999);
  assert.equal(db.purchaseRows.length, 0);
  assert.ok(!ub.log.includes("adjust-"));
});

test("buy: no inventory permission means no charge and a clear message", async () => {
  const denied: Fault = (op) => (op === "inventory" ? new UbError(403, "permission", "Missing Access") : undefined);
  const ub = new FakeUb(50000, STORE, [], denied), db = new FakeDb();
  const r = await buyItem(deps(ub, db), buyReq("ota"));
  assert.ok(!r.ok && r.code === "permission" && r.error === PERMISSION_TEXT);
  assert.equal(ub.cash, 50000);
  assert.ok(!ub.log.includes("adjust-"));
  assert.equal(httpStatus("permission"), 503);
  // the same when the store listing is refused
  const ub2 = new FakeUb(50000, STORE, [], (op) => (op === "storeItems" ? new UbError(401, "permission", "") : undefined));
  const r2 = await buyItem(deps(ub2, new FakeDb()), buyReq("ota"));
  assert.ok(!r2.ok && r2.code === "permission");
  assert.equal(ub2.cash, 50000);
});

test("buy: adding the item fails, so the Tickets are refunded and no purchase is recorded", async () => {
  const ub = new FakeUb(20000, STORE, [], (op) => (op === "addItem" ? new UbError(400, "client", "bad item") : undefined)), db = new FakeDb();
  const r = await buyItem(deps(ub, db), buyReq("ota"));
  assert.ok(!r.ok && /given back/.test(r.error));
  assert.equal(ub.cash, 20000, "refunded");
  assert.equal(db.purchaseRows.length, 0);
  assert.deepEqual(ub.log.filter((l) => l.startsWith("adjust")), ["adjust-", "adjust+"]);
});

test("buy: adding the item is refused for permission after the charge: refunded, with the permission message", async () => {
  const ub = new FakeUb(20000, STORE, [], (op) => (op === "addItem" ? new UbError(403, "permission", "") : undefined));
  const r = await buyItem(deps(ub, new FakeDb()), buyReq("ota"));
  assert.ok(!r.ok && r.code === "permission" && r.error.startsWith(PERMISSION_TEXT) && /given back/.test(r.error));
  assert.equal(ub.cash, 20000);
});

test("buy: the refund is refused too: the row is kept and flagged, the member is told not to retry", async () => {
  const logs: string[] = [];
  const ub = new FakeUb(20000, STORE, [], (op) => (op === "addItem" ? new UbError(400, "client", "x") : op === "adjust+" ? new UbError(400, "client", "y") : undefined));
  const db = new FakeDb();
  const r = await buyItem(deps(ub, db, { log: (m) => logs.push(m) }), buyReq("ota"));
  assert.ok(!r.ok && r.code === "refund_failed" && r.needsAdmin && /needs an admin/i.test(r.error) && r.error.includes(RID));
  assert.equal(db.purchaseRows.length, 1, "the record is kept");
  assert.equal(db.flags.length, 1);
  assert.ok(logs.some((l) => /NEEDS AN ADMIN/.test(l) && l.includes(RID)));
  // sending it again with the same request id finds the row: no second charge
  const again = await buyItem(deps(ub, db), buyReq("ota"));
  assert.ok(!again.ok && again.code === "needs_admin" && again.needsAdmin, "a flagged row stops everything of the member's, the same request id included");
  assert.equal(ub.cash, 5000);
});

test("buy: a refund that times out is never sent twice (no double refund)", async () => {
  // adding is refused; the refund lands but its answer is lost: the balance shows it, so it is done once
  const ub = new FakeUb(20000, STORE, [], (op) => (op === "addItem" ? new UbError(400, "client", "x") : undefined));
  const orig = ub.adjust.bind(ub);
  ub.adjust = async (id, d, why) => { const out = await orig(id, d, why); if (d > 0) throw new UbError(0, "network", "timeout"); return out; };
  const db = new FakeDb();
  const r = await buyItem(deps(ub, db), buyReq("ota"));
  assert.ok(!r.ok && r.code === "ub" && /given back/.test(r.error));
  assert.equal(ub.cash, 20000, "refunded exactly once");
  assert.equal(ub.counts.get("adjust+"), 1);
  assert.equal(db.purchaseRows.length, 0);
  // a refund that times out and isn't visible in the balance is unknown: not repeated, row kept and flagged
  const ub2 = new FakeUb(20000, STORE, [], (op) => (op === "addItem" ? new UbError(400, "client", "x") : op === "adjust+" ? new UbError(500, "server", "y") : undefined));
  const db2 = new FakeDb();
  const r2 = await buyItem(deps(ub2, db2), buyReq("ota"));
  assert.ok(!r2.ok && r2.code === "unconfirmed" && r2.needsAdmin);
  assert.equal(ub2.counts.get("adjust+"), 1, "no second refund attempt");
  assert.equal(db2.purchaseRows.length, 1);
  assert.equal(db2.flags.length, 1);
});

test("buy: a charge that comes back negative is refunded and refused", async () => {
  const ub = new FakeUb(10000, STORE, []);
  ub.staleBalance = 20000; // the check saw 20,000; something else spent Tickets before the charge
  const db = new FakeDb();
  const r = await buyItem(deps(ub, db), buyReq("ota"));
  assert.ok(!r.ok && r.code === "funds" && /given back/.test(r.error));
  assert.equal(ub.cash, 10000);
  assert.ok(!ub.log.includes("addItem"));
  assert.equal(db.purchaseRows.length, 0);
  // and when that refund can't be confirmed it is flagged, not guessed
  const ub2 = new FakeUb(10000, STORE, [], (op) => (op === "adjust+" ? new UbError(400, "client", "no") : undefined));
  ub2.staleBalance = 20000;
  const db2 = new FakeDb();
  const r2 = await buyItem(deps(ub2, db2), buyReq("ota"));
  assert.ok(!r2.ok && r2.code === "refund_failed" && r2.needsAdmin);
  assert.equal(db2.purchaseRows.length, 1);
  assert.equal(db2.flags.length, 1);
});

test("buy: a timeout adding the item that did go through counts as bought", async () => {
  const ub = new FakeUb(20000, STORE, []);
  const origAdd = ub.addItem.bind(ub);
  ub.addItem = async (id, itemId) => { try { await origAdd(id, itemId); } catch { /* it went through, the answer was lost */ } throw new UbError(0, "network", "timeout"); };
  const db = new FakeDb();
  const r = await buyItem(deps(ub, db), buyReq("ota"));
  assert.ok(r.ok);
  assert.equal(ub.cash, 5000, "no refund");
  assert.equal(db.purchaseRows.length, 1);
});

test("buy: a timeout on the charge counts only when the balance is exactly before minus the price", async () => {
  const ub1 = new FakeUb(20000, STORE, []);
  const orig = ub1.adjust.bind(ub1);
  ub1.adjust = async (id, d, why) => { await orig(id, d, why).catch(() => undefined); throw new UbError(0, "network", "timeout"); };
  const r1 = await buyItem(deps(ub1, new FakeDb()), buyReq("ota"));
  assert.ok(r1.ok, "the balance dropped by exactly the price, so the charge counts");
  assert.equal(ub1.inv.length, 1);
});

test("buy: unknown outcomes keep the record, flag it, and never refund or retry", async () => {
  // the charge timed out and the balance didn't move: still unknown (the request may be in flight)
  const ub = new FakeUb(20000, STORE, [], (op) => (op === "adjust-" ? new UbError(0, "network", "timeout") : undefined));
  const db = new FakeDb();
  const r = await buyItem(deps(ub, db), buyReq("ota"));
  assert.ok(!r.ok && r.code === "unconfirmed" && r.needsAdmin && r.error.includes(RID));
  assert.equal(db.purchaseRows.length, 1);
  assert.equal(db.flags.length, 1);
  assert.equal(ub.counts.get("adjust-"), 1);
  assert.ok(!ub.log.includes("adjust+") && !ub.log.includes("addItem"));
  assert.equal(httpStatus(r.code), 502);
  // the balance can't be read after the timeout
  const ub2 = new FakeUb(20000, STORE, [], (op, n) => (op === "adjust-" ? new UbError(0, "network", "timeout") : op === "balance" && n >= 2 ? new UbError(0, "network", "down") : undefined));
  const db2 = new FakeDb();
  const r2 = await buyItem(deps(ub2, db2), buyReq("ota"));
  assert.ok(!r2.ok && r2.code === "unconfirmed");
  assert.equal(db2.purchaseRows.length, 1);
  assert.match(db2.flags[0].note, /unreadable/);
  // the charge landed, adding timed out and the inventory can't be read: no refund
  const ub3 = new FakeUb(20000, STORE, [], (op, n) => (op === "addItem" ? new UbError(0, "network", "timeout") : op === "inventory" && n >= 2 ? new UbError(0, "network", "down") : undefined));
  const db3 = new FakeDb();
  const r3 = await buyItem(deps(ub3, db3), buyReq("ota"));
  assert.ok(!r3.ok && r3.code === "unconfirmed" && r3.needsAdmin);
  assert.equal(ub3.cash, 5000, "the Tickets are not given back on a guess");
  assert.ok(!ub3.log.includes("adjust+"));
  assert.equal(db3.purchaseRows.length, 1);
  assert.equal(db3.flags.length, 1);
  // and a repeat with the same request id is refused, not a second charge
  const again = await buyItem(deps(ub3, db3), buyReq("ota"));
  assert.ok(!again.ok && again.code === "needs_admin");
  assert.equal(ub3.counts.get("adjust-"), 1);
});

test("buy: a row that can't be removed after a clean refusal is flagged instead", async () => {
  const ub = new FakeUb(20000, STORE, [], (op) => (op === "adjust-" ? new UbError(400, "client", "no") : undefined));
  const db = new FakeDb();
  db.dropFails = true;
  const r = await buyItem(deps(ub, db), buyReq("ota"));
  assert.ok(!r.ok);
  assert.equal(db.purchaseRows.length, 1);
  assert.match(db.flags[0].note, /couldn't be removed/);
});

test("buy: tapping twice with the same request id charges once", async () => {
  const ub = new FakeUb(100000, STORE, []), db = new FakeDb();
  const [a, b] = await Promise.all([buyItem(deps(ub, db), buyReq("ota")), buyItem(deps(ub, db), buyReq("ota"))]);
  assert.equal([a, b].filter((x) => x.ok).length, 1);
  const dup = [a, b].find((x) => !x.ok)!;
  assert.ok(!dup.ok && dup.code === "duplicate");
  assert.equal(ub.cash, 85000);
  assert.equal(ub.inv[0].quantity, 1);
  assert.equal(db.purchaseRows.length, 1);
  assert.equal(httpStatus("duplicate"), 409);
});

test("buy: a second amnesty is refused, a held non-limited item can be bought again", async () => {
  const ub = new FakeUb(200000, STORE, [{ itemId: "u-am", name: "100% Amnesty Clause", quantity: 1 }, { itemId: "u-bulk", name: "Bulking Diet Plan", quantity: 1 }]);
  const am = await buyItem(deps(ub, new FakeDb()), buyReq("amnesty"));
  assert.ok(!am.ok && am.code === "limit");
  assert.equal(ub.cash, 200000);
  const used = await buyItem(deps(new FakeUb(200000, STORE, []), new FakeDb({ uses: [use("amnesty", "2026-09-01T12:00:00Z")] })), buyReq("amnesty"));
  assert.ok(!used.ok && used.code === "limit");
  const bulk = await buyItem(deps(ub, new FakeDb()), buyReq("bulking"));
  assert.ok(bulk.ok, "holding one is fine");
  assert.equal(ub.inv.find((i) => i.itemId === "u-bulk")!.quantity, 2);
});

test("buy: an item missing from UnbelievaBoat's store, a made-up item, a bad request id, a database that isn't ready", async () => {
  const ub = new FakeUb(100000, STORE, []);
  const r = await buyItem(deps(ub, new FakeDb()), buyReq("steroid"));
  assert.ok(!r.ok && r.code === "not_in_store");
  assert.ok(!(await buyItem(deps(ub, new FakeDb()), buyReq("nope"))).ok);
  const bad = await buyItem(deps(ub, new FakeDb()), buyReq("ota", "x"));
  assert.ok(!bad.ok && bad.code === "bad");
  const down = new FakeDb(); down.down = true;
  const r3 = await buyItem(deps(ub, down), buyReq("ota"));
  assert.ok(!r3.ok && r3.code === "unavailable");
  assert.equal(ub.cash, 100000);
});

test("buy: a chart-marking failure doesn't undo the purchase", async () => {
  const logs: string[] = [];
  const r = await buyItem(deps(new FakeUb(100000, STORE, []), new FakeDb(), { recorded: () => { throw new Error("settings busy"); }, log: (m) => logs.push(m) }), buyReq("ota"));
  assert.ok(r.ok);
  assert.ok(logs.some((l) => /redraw/.test(l)));
});

const OTA_HELD: UbHeld[] = [{ itemId: "u-ota", name: "OTA", quantity: 1 }];
const useReq = (over: Record<string, unknown> = {}) => ({
  discordId: ME, ubItemId: "u-ota", requestId: RID, players: [{ id: 1, add: { AWR: 3, SRR: 4 } }], roster: roster(player(1, "WR", 0, { AWR: 80, SRR: 70 }), player(2, "WR", 0, { AWR: 60 })),
  ...over,
}) as Parameters<typeof consumeItem>[1];

test("use: takes the item, records a pending use with the details, marks the chart", async () => {
  const ub = new FakeUb(0, STORE, OTA_HELD), db = new FakeDb();
  const marks: string[] = [];
  const r = await consumeItem(deps(ub, db, { recorded: (k) => { marks.push(k); } }), useReq());
  assert.ok(r.ok);
  assert.equal(ub.inv[0].quantity, 0);
  assert.equal(db.useRows.length, 1);
  const row = db.useRows[0];
  assert.deepEqual([row.messageId, row.itemKey, row.rawName, row.qty, row.status, row.carried, row.usedAt], [`site:${RID}`, "ota", "OTA", 1, "pending", false, NOW.toISOString()]);
  assert.deepEqual(row.details, { players: [{ id: "1", name: "Player 1", position: "WR" }], add: { "1": { AWR: 3, SRR: 4 } }, from: { "1": { AWR: 80, SRR: 70 } }, effect: effectSnapshot("ota") });
  assert.deepEqual(marks, ["use"]);
});

test("use: one OTA shared by two players is one use with each player's own points (what the calculator and /store use send)", async () => {
  const ub = new FakeUb(0, STORE, OTA_HELD), db = new FakeDb();
  const two = { players: [{ id: 1, add: { AWR: 4 } }, { id: 2, add: { AWR: 3 } }] };
  const r = await consumeItem(deps(ub, db), useReq(two));
  assert.ok(r.ok, r.ok ? "" : r.error);
  assert.equal(ub.inv[0].quantity, 0, "one item taken");
  assert.equal(db.useRows.length, 1, "one use row");
  assert.deepEqual(db.useRows[0].details, { players: [{ id: "1", name: "Player 1", position: "WR" }, { id: "2", name: "Player 2", position: "WR" }], add: { "1": { AWR: 4 }, "2": { AWR: 3 } }, from: { "1": { AWR: 80 }, "2": { AWR: 60 } }, effect: effectSnapshot("ota") });
  // each player has their own +4: 4 + 4 is 8 points, over the OTA's 7, but +5 on one is over the limit on its own
  const over = await consumeItem(deps(new FakeUb(0, STORE, OTA_HELD), new FakeDb()), useReq({ players: [{ id: 1, add: { AWR: 4 } }, { id: 2, add: { AWR: 4 } }], requestId: "abcdef0123456789abcdef0123456789" }));
  assert.ok(!over.ok && over.errors?.some((e) => /8 were added/.test(e)));
  // a third player is refused
  const three = await consumeItem(deps(new FakeUb(0, STORE, OTA_HELD), new FakeDb()), useReq({ players: [{ id: 1, add: { AWR: 1 } }, { id: 2, add: { AWR: 1 } }, { id: 1, add: { TAK: 1 } }] }));
  assert.ok(!three.ok);
  // a waiting use of the second player counts toward their cap
  const pending: PendingUse[] = [{ itemKey: "ota", details: { players: [{ id: "2", name: "Player 2", position: "WR" }], add: { "2": { AWR: 29 } } } }];
  const capped = await consumeItem(deps(new FakeUb(0, STORE, OTA_HELD), new FakeDb({ pending })), useReq({ players: [{ id: 1, add: { AWR: 4 } }, { id: 2, add: { AWR: 3 } }] }));
  assert.ok(!capped.ok && capped.errors?.some((e) => /89 \+ 3 = 92 is over season 3's cap of 91/.test(e)));
});

test("use: an item you don't hold, or a player who isn't on your team, changes nothing", async () => {
  const ub = new FakeUb(0, STORE, OTA_HELD), db = new FakeDb();
  const notHeld = await consumeItem(deps(ub, db), useReq({ ubItemId: "u-bulk" }));
  assert.ok(!notHeld.ok && notHeld.code === "not_held");
  const elsewhere = await consumeItem(deps(ub, db), useReq({ players: [{ id: 77, add: { AWR: 3 } }] }));
  assert.ok(!elsewhere.ok && elsewhere.code === "invalid" && /isn't on your team/.test(elsewhere.error));
  const empty = await consumeItem(deps(new FakeUb(0, STORE, [{ itemId: "u-ota", name: "OTA", quantity: 0 }]), db), useReq());
  assert.ok(!empty.ok && empty.code === "not_held");
  assert.equal(ub.inv[0].quantity, 1);
  assert.equal(db.useRows.length, 0);
});

test("use: the item's rules are checked before anything is taken", async () => {
  const ub = new FakeUb(0, STORE, OTA_HELD), db = new FakeDb();
  const r = await consumeItem(deps(ub, db), useReq({ players: [{ id: 1, add: { AWR: 5 } }] }));
  assert.ok(!r.ok && r.code === "invalid" && r.errors?.some((e) => /\+4 limit/.test(e)));
  assert.equal(ub.inv[0].quantity, 1);
  assert.equal(db.useRows.length, 0);
  assert.ok(!ub.log.includes("removeItem"));
});

test("use: a waiting OTA on the same attribute counts toward the season cap", async () => {
  const ub = new FakeUb(0, STORE, OTA_HELD);
  const pending: PendingUse[] = [{ itemKey: "ota", details: { players: [{ id: "1", name: "Player 1", position: "WR" }], add: { "1": { AWR: 4 } } } }];
  // 85 + 4 waiting = 89; 3 more is 92, over season 3's cap of 91 (on his own, 85 + 3 = 88 would be fine)
  const r = await consumeItem(deps(ub, new FakeDb({ pending })), useReq({ roster: roster(player(1, "WR", 0, { AWR: 85 })), players: [{ id: 1, add: { AWR: 3 } }] }));
  assert.ok(!r.ok && r.code === "invalid" && /89 \+ 3 = 92 is over season 3's cap of 91/.test(r.error));
  const alone = await consumeItem(deps(new FakeUb(0, STORE, OTA_HELD), new FakeDb()), useReq({ roster: roster(player(1, "WR", 0, { AWR: 85 })), players: [{ id: 1, add: { AWR: 3 } }] }));
  assert.ok(alone.ok);
  assert.equal(ub.inv[0].quantity, 1);
});

test("use: an OTA an admin applied that no sync shows yet counts toward the cap too", async () => {
  // +4 applied in Madden after the last sync: 85 with it is 89 in Madden, so +3 more is 92, over season 3's cap of 91
  const applied: PendingUse[] = [{ itemKey: "ota", details: { players: [{ id: "1", name: "Player 1", position: "WR" }], add: { "1": { AWR: 4 } } } }];
  const useSmall = () => useReq({ roster: roster(player(1, "WR", 0, { AWR: 81 })), players: [{ id: 1, add: { AWR: 4 } }] });
  const useBig = () => useReq({ roster: roster(player(1, "WR", 0, { AWR: 85 })), players: [{ id: 1, add: { AWR: 3 } }] });
  const r = await consumeItem(deps(new FakeUb(0, STORE, OTA_HELD), new FakeDb({ applied })), useBig());
  assert.ok(!r.ok && r.code === "invalid" && /89 \+ 3 = 92 is over season 3's cap of 91/.test(r.error), "an applied +4 the data doesn't show is counted");
  assert.ok((await consumeItem(deps(new FakeUb(0, STORE, OTA_HELD), new FakeDb()), useBig())).ok, "without it, 85 + 3 is fine");
  assert.ok((await consumeItem(deps(new FakeUb(0, STORE, OTA_HELD), new FakeDb({ applied })), useSmall())).ok, "81 + 4 applied + 4 = 89 is under the cap");
});

test("use: the syncedAt of the roster reaches the applied-uses read", async () => {
  const db = new FakeDb(), seen: (string | null)[] = [];
  db.applied = (async (...a: unknown[]) => { seen.push((a[1] as string | null) ?? null); return []; }) as FakeDb["applied"];
  assert.ok((await consumeItem(deps(new FakeUb(0, STORE, OTA_HELD), db), { ...useReq(), syncedAt: "2026-12-01T00:00:00.000Z" })).ok);
  assert.deepEqual(seen, ["2026-12-01T00:00:00.000Z"]);
});

test("use: a season limit stops it", async () => {
  const held: UbHeld[] = [{ itemId: "u-bulk", name: "Bulking Diet Plan", quantity: 2 }];
  const ub = new FakeUb(0, STORE, held), db = new FakeDb({ uses: [use("bulking", "2026-11-20T12:00:00Z")] });
  const r = await consumeItem(deps(ub, db), useReq({ ubItemId: "u-bulk", players: [{ id: 1 }] }));
  assert.ok(!r.ok && r.code === "limit");
  assert.equal(ub.inv[0].quantity, 2);
  assert.equal(db.useRows.length, 0);
});

test("use: if the inventory can't be updated, nothing is recorded", async () => {
  const ub = new FakeUb(0, STORE, OTA_HELD, (op) => (op === "removeItem" ? new UbError(400, "client", "nope") : undefined)), db = new FakeDb();
  const r = await consumeItem(deps(ub, db), useReq());
  assert.ok(!r.ok);
  assert.equal(db.useRows.length, 0);
  assert.equal(ub.inv[0].quantity, 1);
  const denied = new FakeUb(0, STORE, OTA_HELD, (op) => (op === "removeItem" ? new UbError(403, "permission", "") : undefined));
  const r2 = await consumeItem(deps(denied, new FakeDb()), useReq());
  assert.ok(!r2.ok && r2.code === "permission" && r2.error === PERMISSION_TEXT);
});

test("use: a timeout removing the item that did go through still counts", async () => {
  const ub = new FakeUb(0, STORE, OTA_HELD);
  const orig = ub.removeItem.bind(ub);
  ub.removeItem = async (id, itemId, qty) => { await orig(id, itemId, qty); throw new UbError(0, "network", "timeout"); };
  const db = new FakeDb();
  const r = await consumeItem(deps(ub, db), useReq());
  assert.ok(r.ok);
  assert.equal(db.useRows.length, 1);
});

test("use: tapping twice with the same request id uses it once", async () => {
  const ub = new FakeUb(0, STORE, [{ itemId: "u-ota", name: "OTA", quantity: 3 }]), db = new FakeDb();
  const [a, b] = await Promise.all([consumeItem(deps(ub, db), useReq()), consumeItem(deps(ub, db), useReq())]);
  assert.equal([a, b].filter((x) => x.ok).length, 1);
  assert.equal(ub.inv[0].quantity, 2);
  assert.equal(db.useRows.length, 1);
});

test("use: an old Extra OTA is recorded as carried; the use flow says so when its table isn't ready", async () => {
  const ub = new FakeUb(0, STORE, [{ itemId: "x1", name: "Extra OTA (3 Max Per Season)", quantity: 1 }]), db = new FakeDb();
  const r = await consumeItem(deps(ub, db), useReq({ ubItemId: "x1" }));
  assert.ok(r.ok);
  assert.deepEqual([db.useRows[0].itemKey, db.useRows[0].carried], ["ota", true]);
  const down = new FakeDb(); down.down = true;
  const ub2 = new FakeUb(0, STORE, OTA_HELD);
  const r2 = await consumeItem(deps(ub2, down), useReq());
  assert.ok(!r2.ok && r2.code === "unavailable");
  assert.equal(ub2.inv[0].quantity, 1);
});

test("use: unknown outcomes keep the row and flag it", async () => {
  const ub = new FakeUb(0, STORE, OTA_HELD, (op, n) => (op === "removeItem" ? new UbError(0, "network", "timeout") : op === "inventory" && n >= 2 ? new UbError(0, "network", "down") : undefined));
  const db = new FakeDb();
  const r = await consumeItem(deps(ub, db), useReq());
  assert.ok(!r.ok && r.code === "unconfirmed" && r.needsAdmin && r.error.includes(RID));
  assert.equal(db.useRows.length, 1);
  assert.equal(db.flags.length, 1);
  const again = await consumeItem(deps(ub, db), useReq());
  assert.ok(!again.ok && again.code === "needs_admin");
  assert.equal(ub.counts.get("removeItem"), 1);
});

test("use: more than one taken from the inventory is flagged", async () => {
  const ub = new FakeUb(0, STORE, [{ itemId: "u-ota", name: "OTA", quantity: 3 }]);
  ub.removeItem = async (_id, itemId) => { ub.inv.find((i) => i.itemId === itemId)!.quantity -= 3; };
  const db = new FakeDb();
  const r = await consumeItem(deps(ub, db), useReq());
  assert.ok(r.ok);
  assert.equal(db.useRows.length, 1);
  assert.match(db.flags[0].note, /held 3 before and 0 after/);
});

test("OTA attribute codes are normalized, so a waiting {awr: 4} counts", async () => {
  assert.deepEqual(cleanAdd({ awr: 4, " AWR ": 2, srr: 1, pbk: 0 }), { AWR: 6, SRR: 1 });
  assert.ok(Number.isNaN(cleanAdd({ awr: "x" as unknown as number }).AWR));
  const r = checkUse("ota", 3, { players: [{ id: 1, add: { awr: 4 } }] }, roster(player(1, "WR", 0, { AWR: 80 })));
  assert.ok(r.ok);
  if (r.ok) assert.deepEqual(r.details.add, { "1": { AWR: 4 } });
  // old rows may hold lower-case codes
  const pend: PendingUse[] = [{ itemKey: "ota", details: { players: [{ id: "1", name: "P", position: "WR" }], add: { "1": { awr: 4 } } } }];
  assert.equal(applyPending(player(1, "WR", 0, { AWR: 80 }), pend).ratings.AWR, 84);
  // through the flow: the first use stores AWR 4, and the second one sees it
  const ub = new FakeUb(0, STORE, [{ itemId: "u-ota", name: "OTA", quantity: 2 }]), db = new FakeDb();
  const rost = roster(player(1, "WR", 0, { AWR: 88 }));
  const first = await consumeItem(deps(ub, db), useReq({ roster: rost, players: [{ id: 1, add: { awr: 3 } }] }));
  assert.ok(first.ok);
  assert.deepEqual(db.useRows[0].details.add, { "1": { AWR: 3 } });
  db.history.pending = db.useRows.map((u) => ({ itemKey: u.itemKey, details: u.details }));
  const second = await consumeItem(deps(ub, db), useReq({ requestId: "99999999-2222-3333-4444-555555555555", roster: rost, players: [{ id: 1, add: { AWR: 1 } }] }));
  assert.ok(!second.ok && /91 \+ 1 = 92 is over season 3's cap of 91/.test(second.error), "88 + 3 waiting + 1 is over the cap");
});

test("a buy that is cut off after the charge leaves a flagged row; a confirmed one is unflagged", async () => {
  const db = new FakeDb();
  const ub = new FakeUb(20000, STORE, []);
  const seen: { review: boolean; note: string | null; cash: number }[] = [];
  const peek = () => seen.push({ review: db.purchaseRows[0]?.needsReview, note: db.purchaseRows[0]?.reviewNote, cash: ub.cash });
  const charge = ub.adjust.bind(ub), add = ub.addItem.bind(ub);
  ub.adjust = async (id, d, why) => { const out = await charge(id, d, why); peek(); return out; }; // right after the Tickets were taken
  ub.addItem = async (id, itemId) => { peek(); return add(id, itemId); };               // right before the item is added
  const r = await buyItem(deps(ub, db), buyReq("ota"));
  assert.ok(r.ok);
  for (const s of seen) { assert.equal(s.review, true, "flagged while in progress"); assert.equal(s.note, `request in progress (${RID})`); }
  assert.equal(seen.length, 2);
  assert.deepEqual([db.purchaseRows[0].needsReview, db.purchaseRows[0].reviewNote], [false, null], "cleared once confirmed");
  // a function that never gets to confirm (the process is killed while adding): the row is still flagged
  const db2 = new FakeDb(), ub2 = new FakeUb(20000, STORE, []);
  ub2.addItem = () => new Promise(() => { /* never answers: the function is cut off */ });
  void buyItem(deps(ub2, db2), { ...buyReq("ota"), discordId: "200000000000000009" }); // another member: this one's queue is stuck for good
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(ub2.cash, 5000);
  assert.deepEqual([db2.purchaseRows[0].needsReview, db2.purchaseRows[0].reviewNote], [true, `request in progress (${RID})`]);
});

test("a use that is cut off after the row is written leaves a flagged row; a confirmed one is unflagged", async () => {
  const db = new FakeDb(), ub = new FakeUb(0, STORE, OTA_HELD);
  const remove = ub.removeItem.bind(ub);
  let during: { review: boolean; note: string | null } | undefined;
  ub.removeItem = async (id, itemId, qty) => { during = { review: db.useRows[0].needsReview, note: db.useRows[0].reviewNote }; return remove(id, itemId, qty); };
  const r = await consumeItem(deps(ub, db), useReq());
  assert.ok(r.ok);
  assert.deepEqual(during, { review: true, note: `request in progress (${RID})` });
  assert.deepEqual([db.useRows[0].needsReview, db.useRows[0].reviewNote], [false, null]);
  const db2 = new FakeDb(), ub2 = new FakeUb(0, STORE, OTA_HELD);
  ub2.removeItem = () => new Promise(() => { /* cut off */ });
  void consumeItem(deps(ub2, db2), useReq({ discordId: "200000000000000009" }));
  await new Promise((r) => setTimeout(r, 30));
  assert.deepEqual([db2.useRows[0].needsReview, db2.useRows[0].reviewNote], [true, `request in progress (${RID})`]);
  // a clean refusal drops the row (nothing to look at); a use that took more than one stays flagged with the real reason
  const db3 = new FakeDb(), ub3 = new FakeUb(0, STORE, OTA_HELD, (op) => (op === "removeItem" ? new UbError(400, "client", "no") : undefined));
  assert.ok(!(await consumeItem(deps(ub3, db3), useReq())).ok);
  assert.equal(db3.useRows.length, 0);
});

test("the lock outlasts the routes' 60 s limit", () => {
  assert.ok(LOCK_MS > 60_000);
});

test("locks: a second request is refused while the first holds it, and an expired lock is taken over", async () => {
  const store = new MemLocks();
  const t0 = new Date("2026-12-01T12:00:00Z");
  assert.equal(await acquireLock(store, ME, "a", t0), "ok");
  assert.equal(await acquireLock(store, ME, "b", new Date(t0.getTime() + 1000)), "busy");
  assert.equal(await acquireLock(store, "someone-else", "c", t0), "ok", "other members aren't held up");
  assert.equal(await acquireLock(store, ME, "d", new Date(t0.getTime() + LOCK_MS + 1)), "ok", "expired: taken over");
  await store.remove(ME, "a"); // the old owner letting go late must not free the new owner's lock
  assert.equal(await acquireLock(store, ME, "e", new Date(t0.getTime() + LOCK_MS + 2)), "busy");
});

test("buy and use: refused while the member's lock is held, released afterwards, and unavailable without the lock table", async () => {
  const ub = new FakeUb(100000, STORE, OTA_HELD), db = new FakeDb();
  await db.lock(ME, "other-request");
  const busy = await buyItem(deps(ub, db), buyReq("ota"));
  assert.ok(!busy.ok && busy.code === "busy");
  const busyUse = await consumeItem(deps(ub, db), useReq());
  assert.ok(!busyUse.ok && busyUse.code === "busy");
  assert.equal(httpStatus("busy"), 409);
  assert.equal(ub.log.length, 0, "nothing was read or moved");
  await db.unlock(ME, "other-request");
  assert.ok((await buyItem(deps(ub, db), buyReq("ota"))).ok);
  assert.equal(db.locks.rows.size, 0, "released after a success");
  const failing = await buyItem(deps(ub, db), buyReq("nope"));
  assert.ok(!failing.ok);
  const refused = await buyItem(deps(new FakeUb(1, STORE, []), db), buyReq("ota", "aaaaaaaa-2222-3333-4444-555555555555"));
  assert.ok(!refused.ok);
  assert.equal(db.locks.rows.size, 0, "released after a failure too");
  const noTable = new FakeDb(); noTable.noLocks = true;
  const ub2 = new FakeUb(100000, STORE, []);
  const r = await buyItem(deps(ub2, noTable), buyReq("ota"));
  assert.ok(!r.ok && r.code === "unavailable");
  assert.equal(ub2.log.length, 0);
});

test("csrf: only JSON posted from the site's own origin is accepted", () => {
  const h = (o: Record<string, string>) => ({ get: (n: string) => o[n.toLowerCase()] ?? null });
  const ok = { "content-type": "application/json", origin: "https://league.example.com", host: "league.example.com" };
  assert.equal(isSameOriginJson(h(ok)), true);
  assert.equal(isSameOriginJson(h({ ...ok, "content-type": "application/json; charset=utf-8" })), true);
  assert.equal(isSameOriginJson(h({ ...ok, "content-type": "text/plain" })), false);
  assert.equal(isSameOriginJson(h({ ...ok, origin: "https://evil.example.net" })), false);
  assert.equal(isSameOriginJson(h({ "content-type": "application/json", host: "league.example.com" })), false, "no Origin header");
  assert.equal(isSameOriginJson(h({ ...ok, origin: "not a url" })), false);
  assert.equal(isSameOriginJson(h({ ...ok, host: "other.example.com" }), "https://league.example.com"), true, "APP_URL's host counts");
  assert.equal(isSameOriginJson(h({ ...ok, origin: "https://league.example.com.evil.net" })), false);
});

test("inventory rows are matched by item id, not by the name on the row", async () => {
  const fetchFn = (async (url: string) => {
    if (/\/inventory\?/.test(String(url))) return reply(200, { page: 1, total_pages: 1, items: [{ item_id: "u-ota", quantity: 2 }, { item_id: "u-bulk", name: "", quantity: 1 }, { name: "no id", quantity: 1 }] });
    return reply(200, { cash: "1000", bank: 0 });
  }) as unknown as typeof fetch;
  const ub = makeUbPort({ guildId: "G1", field: "cash" }, { fetchFn, token: "t", sleep: async () => {} });
  const inv = await ub.inventory(ME);
  assert.deepEqual(inv.map((i) => [i.itemId, i.quantity]), [["u-ota", 2], ["u-bulk", 1]], "rows without a name are kept; rows without an id are not");
  assert.equal(await ub.balance(ME), 1000, "a whole-number string is fine");
  const held = heldRows(inv, STORE);
  assert.deepEqual(held.map((h) => [h.key, h.name, h.qty]), [["ota", "OTA", 2], ["bulking", "Bulking Diet Plan", 1]]);
  assert.equal(heldRows(inv).length, 0, "with no store list the names are all there is");
  // the flows use the store's names too
  const flowUb = new FakeUb(0, STORE, [{ itemId: "u-ota", name: "", quantity: 1 }]);
  const db = new FakeDb();
  const r = await consumeItem(deps(flowUb, db), useReq());
  assert.ok(r.ok);
  assert.equal(db.useRows[0].rawName, "OTA");
  const am = new FakeUb(200000, STORE, [{ itemId: "u-am", name: "", quantity: 1 }]);
  const blocked = await buyItem(deps(am, new FakeDb()), buyReq("amnesty"));
  assert.ok(!blocked.ok && blocked.code === "limit", "a held amnesty is seen even without a name on the row");
});

test("a balance that isn't a number is an error, never NaN", async () => {
  const bad = (async () => reply(200, { cash: null, bank: 3 })) as unknown as typeof fetch;
  const ub = makeUbPort({ guildId: "G1", field: "cash" }, { fetchFn: bad, token: "t" });
  await assert.rejects(ub.balance(ME), /couldn't read/);
  const odd = (async () => reply(200, { cash: "12.5" })) as unknown as typeof fetch;
  await assert.rejects(makeUbPort({ guildId: "G1", field: "cash" }, { fetchFn: odd, token: "t" }).balance(ME));
});

test("one at a time per member", async () => {
  const order: string[] = [];
  const slow = (name: string, ms: number) => oneAtATime("k", async () => { order.push(`${name}-start`); await new Promise((r) => setTimeout(r, ms)); order.push(`${name}-end`); });
  await Promise.all([slow("a", 20), slow("b", 1)]);
  assert.deepEqual(order, ["a-start", "a-end", "b-start", "b-end"]);
});

// ---------- a request waiting for an admin stops the member's next ones ----------

const RID2 = "99999999-2222-3333-4444-555555555555";
const flaggedRow = (kind: "purchase" | "use"): PurchaseRow & UseRow => ({ messageId: `site:${RID2}`, discordUserId: ME, itemKey: "ota", rawName: "OTA", qty: 1, amount: 15000, carried: false, boughtAt: NOW.toISOString(), usedAt: NOW.toISOString(), details: { players: [] }, status: "pending", needsReview: true, reviewNote: `${kind} stuck` });

test("a member with a purchase or use marked for review can't buy or use until it is resolved; nothing moves in UnbelievaBoat", async () => {
  const spendReq = useReq; // (not named use*: the hooks lint rule reads that as a hook called in a loop)
  for (const kind of ["purchase", "use"] as const) {
    const ub = new FakeUb(50000, STORE, OTA_HELD), db = new FakeDb();
    if (kind === "purchase") db.purchaseRows.push(flaggedRow(kind)); else db.useRows.push(flaggedRow(kind));
    const buy = await buyItem(deps(ub, db), buyReq("ota"));
    assert.ok(!buy.ok && buy.code === "needs_admin" && buy.needsAdmin === true && /needs an admin before you can buy or use again/.test(buy.error), kind);
    const used = await consumeItem(deps(ub, db), spendReq());
    assert.ok(!used.ok && used.code === "needs_admin" && used.needsAdmin === true, kind);
    assert.equal(httpStatus("needs_admin"), 409);
    assert.deepEqual(ub.log.filter((l) => /adjust|addItem|removeItem|balance|inventory|storeItems/.test(l)), [], "no UnbelievaBoat call at all, not even a read");
    assert.equal(ub.cash, 50000);
    assert.equal(db.useRows.length + db.purchaseRows.length, 1, "no new row");
    // resolved: the member can go on
    const row = (kind === "purchase" ? db.purchaseRows : db.useRows)[0];
    row.needsReview = false; row.reviewNote = "resolved by an admin";
    assert.ok((await buyItem(deps(ub, db), buyReq("ota"))).ok);
  }
});

test("the guard looks inside the lock: a held lock still answers 'busy' first, and an unreadable table stops the request", async () => {
  const ub = new FakeUb(50000, STORE, []), db = new FakeDb();
  db.purchaseRows.push(flaggedRow("purchase"));
  assert.equal(await db.lock(ME, "other"), "ok");
  const busy = await buyItem(deps(ub, db), buyReq("ota"));
  assert.ok(!busy.ok && busy.code === "busy");
  const down = new FakeDb(); down.down = true;
  const r = await buyItem(deps(new FakeUb(50000, STORE, []), down), buyReq("ota"));
  assert.ok(!r.ok && r.code === "unavailable");
});

// ---------- refunds (Nick, 2026-12-16) ----------

const price = (key: string) => ITEM_BY_KEY.get(key)?.price ?? 1;
let seq = 0;
/** A purchase made by the new store, as the database holds it. */
const site = (key: string, at: string, o: Partial<SitePurchase> = {}): SitePurchase => ({ messageId: `site:00000000-0000-0000-0000-${String(++seq).padStart(12, "0")}`, itemKey: key, qty: 1, amount: price(key), boughtAt: at, needsReview: false, reviewNote: null, refundState: null, refundRequestId: null, ...o });
const held1 = (key: string, qty = 1, carried = false) => ({ itemId: `u-${key}`, name: key, qty, key, carried });
/** Seeds purchase rows into the fake database (the new store's own: message ids start with "site:"). */
function seed(db: FakeDb, ...ps: SitePurchase[]) {
  for (const p of ps) {
    db.purchaseRows.push({ messageId: p.messageId, discordUserId: ME, itemKey: p.itemKey, rawName: p.itemKey, qty: p.qty, amount: p.amount, boughtAt: p.boughtAt, needsReview: p.needsReview, reviewNote: p.reviewNote });
    if (p.refundState) db.refunds.set(p.messageId, { state: p.refundState, ref: p.refundRequestId ?? `site:seed-${p.messageId}` });
  }
}
const REF = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeee1", REF2 = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeee2";
/** `amount`: the Tickets the member was shown (the catalog price unless a test says otherwise). */
const rReq = (itemKey: string, requestId = REF, expectAmount = price(itemKey)) => ({ discordId: ME, itemKey, requestId, expectAmount });
const STORE_X: UbItem[] = [...STORE, { id: "u-xota", name: "Extra OTA (3 Max Per Season)", price: 15000 }];

test("refundable count: the smaller of what is held and the new-store purchases not refunded or used; uses count against new first", () => {
  const T1 = "2026-11-20T12:00:00Z", T2 = "2026-11-25T12:00:00Z";
  const one = [site("ota", T1)];
  // a new-store purchase that is still held
  assert.equal(refundableOf("ota", [held1("ota", 1)], one, []).count, 1);
  // old and new mixed: 3 held, only 1 was bought here
  assert.equal(refundableOf("ota", [held1("ota", 3)], one, []).count, 1, "never more than were bought in the new store");
  // two bought here but only one held (the other was used or given away): held limits it
  assert.equal(refundableOf("ota", [held1("ota", 1)], [site("ota", T1), site("ota", T2)], []).count, 1);
  // a use after the first purchase is counted against the new purchases first: 1 held (old or new, who knows), 1 bought, 1 used -> none
  assert.equal(refundableOf("ota", [held1("ota", 1)], one, [use("ota", "2026-11-22T12:00:00Z")]).count, 0, "a use is taken from the new purchase first, so the one still held may be an old one");
  assert.equal(refundableOf("ota", [held1("ota", 2)], [site("ota", T1), site("ota", T2)], [use("ota", "2026-11-26T12:00:00Z")]).count, 1);
  // a use made BEFORE the first new-store purchase was of an old item
  assert.equal(refundableOf("ota", [held1("ota", 1)], one, [use("ota", "2026-11-10T12:00:00Z")]).count, 1);
  // a use of another item doesn't count
  assert.equal(refundableOf("ota", [held1("ota", 1)], one, [use("ota_xl", "2026-11-22T12:00:00Z")]).count, 1);
  // already refunded or being refunded: gone
  assert.equal(refundableOf("ota", [held1("ota", 1)], [site("ota", T1, { refundState: "refunded" })], []).count, 0);
  assert.equal(refundableOf("ota", [held1("ota", 2)], [site("ota", T1, { refundState: "refunded" }), site("ota", T2)], []).count, 1);
  assert.equal(refundableOf("ota", [held1("ota", 2)], [site("ota", T1, { refundState: "refunding", needsReview: true }), site("ota", T2)], []).count, 1, "an unfinished refund counts as gone");
  // a refunded first purchase still sets the start of the uses that count
  assert.equal(refundableOf("ota", [held1("ota", 1)], [site("ota", T1, { refundState: "refunded" }), site("ota", T2)], [use("ota", "2026-11-21T12:00:00Z")]).count, 0);
  // nothing held, or nothing bought in the new store
  assert.equal(refundableOf("ota", [], one, []).count, 0);
  assert.equal(refundableOf("ota", [held1("ota", 2)], [], []).count, 0, "old store items are an admin's");
  assert.equal(refundableOf("ota", [held1("ota", 1)], [site("steroid", T1)], []).count, 0, "another item's purchase");
});

test("refundable: the old Extra OTA rows are old items, never counted; purchases waiting for review don't count", () => {
  const T1 = "2026-11-20T12:00:00Z";
  assert.equal(refundableOf("ota", [held1("ota", 1, true)], [site("ota", T1)], []).count, 0, "only an Extra OTA is held");
  assert.equal(refundableOf("ota", [held1("ota", 2, true), held1("ota", 1)], [site("ota", T1)], []).count, 1);
  assert.equal(refundableOf("ota", [held1("ota", 1)], [site("ota", T1, { needsReview: true })], []).count, 0, "not confirmed");
  assert.equal(refundableOf("ota", [held1("ota", 2)], [site("ota", T1, { needsReview: true }), site("ota", "2026-11-21T12:00:00Z")], []).count, 1);
  assert.equal(refundableOf("ota", [held1("ota", 1)], [site("ota", T1, { qty: 2, amount: 30000 })], []).count, 0, "a line of two units is left to an admin");
  assert.equal(refundableOf("ota", [held1("ota", 1)], [site("ota", T1, { amount: 0 })], []).count, 0);
  assert.deepEqual(refundViews([held1("ota", 1, true)], [site("ota", T1)], []), []);
});

test("refundable: the most recent unrefunded purchase is the one, at the price it actually cost", () => {
  const old = site("ota", "2026-11-20T12:00:00Z", { amount: 12000 }), recent = site("ota", "2026-11-28T12:00:00Z", { amount: 14000 }), refunded = site("ota", "2026-11-30T12:00:00Z", { refundState: "refunded", amount: 99 });
  const r = refundableOf("ota", [held1("ota", 2)], [old, refunded, recent], []);
  assert.equal(r.purchase?.messageId, recent.messageId);
  assert.equal(r.purchase?.amount, 14000, "not today's catalog price of 15,000");
  assert.deepEqual(refundViews([held1("ota", 2), held1("steroid", 1)], [old, recent], []), [{ key: "ota", label: "OTA", count: 2, price: 14000 }]);
});

test("refund: item removed first, then the Tickets, at the purchase's stored price; the row is marked refunded", async () => {
  const ub = new FakeUb(1000, STORE, [{ itemId: "u-ota", name: "OTA", quantity: 1 }]), db = new FakeDb();
  const p = site("ota", "2026-11-20T12:00:00Z", { amount: 12000 });
  seed(db, p);
  const marks: string[] = [];
  const logs: string[] = [];
  const r = await refundItem(deps(ub, db, { recorded: (k, at) => { marks.push(`${k}@${at}`); }, log: (m) => logs.push(m) }), rReq("ota", REF, 12000));
  assert.ok(r.ok && r.price === 12000 && r.key === "ota" && r.boughtAt === p.boughtAt);
  assert.equal(ub.cash, 13000);
  assert.deepEqual(ub.inv.map((i) => [i.itemId, i.quantity]), [["u-ota", 0]]);
  // the order: the inventory is changed and read back before any Tickets move
  const ops = ub.log.filter((l) => l === "removeItem" || l === "adjust+" || l === "inventory");
  assert.ok(ub.log.indexOf("removeItem") < ub.log.indexOf("adjust+"));
  assert.equal(ops.slice(ops.indexOf("removeItem"), ops.indexOf("adjust+")).filter((l) => l === "inventory").length, 1, "the inventory is read back between the two");
  assert.deepEqual(ub.log.filter((l) => l.startsWith("reason:")), ["reason:CFM store: refund OTA"]);
  assert.deepEqual(db.refunds.get(p.messageId), { state: "refunded", ref: `site:${REF}`, amount: 12000, at: NOW.toISOString() });
  assert.equal(db.purchaseRows[0].needsReview, false, "the flag is cleared");
  assert.deepEqual(marks, [`purchase@${p.boughtAt}`], "the chart of the purchase's season redraws");
  assert.ok(logs.some((l) => l.includes(REF)));
  // refunded: nothing is left to refund, and the same request again is refused as a repeat
  const again = await refundItem(deps(ub, db), rReq("ota", REF2));
  assert.ok(!again.ok && again.code === "not_refundable");
  assert.equal(httpStatus("not_refundable"), 409);
});

test("refund after a buy here: the row the buy wrote is the one refunded", async () => {
  const ub = new FakeUb(20000, STORE, []), db = new FakeDb();
  assert.ok((await buyItem(deps(ub, db), buyReq("ota"))).ok);
  assert.equal(ub.cash, 5000);
  const r = await refundItem(deps(ub, db), rReq("ota"));
  assert.ok(r.ok && r.price === 15000);
  assert.equal(ub.cash, 20000);
  assert.equal(ub.inv[0].quantity, 0);
  assert.equal(db.refunds.get(`site:${RID}`)?.state, "refunded");
});

test("refund: an item bought in UnbelievaBoat's own store (no new-store purchase) is never refunded", async () => {
  const ub = new FakeUb(1000, STORE, [{ itemId: "u-ota", name: "OTA", quantity: 2 }]), db = new FakeDb();
  // the tracker's rows (Discord message ids) are old-store purchases: not the new store's
  db.purchaseRows.push({ messageId: "9000000000000001", discordUserId: ME, itemKey: "ota", rawName: "OTA", qty: 1, amount: 15000, boughtAt: "2026-11-20T12:00:00Z", needsReview: false, reviewNote: null });
  const r = await refundItem(deps(ub, db), rReq("ota"));
  assert.ok(!r.ok && r.code === "not_refundable" && /UnbelievaBoat's own store|bought in the new store/.test(r.error));
  assert.ok(!ub.log.includes("removeItem") && !ub.log.includes("adjust+"));
  assert.equal(ub.cash, 1000);
  assert.equal(db.refunds.size, 0);
});

test("refund: old and new mixed, a use since counts against the new purchase: nothing is given for what may be an old item", async () => {
  const ub = new FakeUb(1000, STORE, [{ itemId: "u-ota", name: "OTA", quantity: 1 }]), db = new FakeDb(); // bought one here, used one, holds one (which one?)
  seed(db, site("ota", "2026-11-20T12:00:00Z"));
  db.history.uses = [use("ota", "2026-11-25T12:00:00Z")];
  const r = await refundItem(deps(ub, db), rReq("ota"));
  assert.ok(!r.ok && r.code === "not_refundable");
  assert.ok(!ub.log.includes("removeItem") && !ub.log.includes("adjust+"));
});

test("refund: an Extra OTA row is never taken; the new store's OTA is", async () => {
  const inv = [{ itemId: "u-xota", name: "Extra OTA (3 Max Per Season)", quantity: 2 }];
  const only = new FakeUb(1000, STORE_X, inv), db0 = new FakeDb();
  seed(db0, site("ota", "2026-11-20T12:00:00Z"));
  const r0 = await refundItem(deps(only, db0), rReq("ota"));
  assert.ok(!r0.ok && r0.code === "not_refundable", "only Extra OTAs are held");
  assert.ok(!only.log.includes("removeItem"));
  const both = new FakeUb(1000, STORE_X, [...inv, { itemId: "u-ota", name: "OTA", quantity: 1 }]), db1 = new FakeDb();
  seed(db1, site("ota", "2026-11-20T12:00:00Z"));
  const r1 = await refundItem(deps(both, db1), rReq("ota"));
  assert.ok(r1.ok);
  assert.deepEqual(both.inv.map((i) => [i.itemId, i.quantity]), [["u-xota", 2], ["u-ota", 0]], "the Extra OTA rows are untouched");
});

test("refund: two taps with the same request id refund once, even when two units are held", async () => {
  const ub = new FakeUb(0, STORE, [{ itemId: "u-ota", name: "OTA", quantity: 2 }]), db = new FakeDb();
  seed(db, site("ota", "2026-11-20T12:00:00Z"), site("ota", "2026-11-21T12:00:00Z"));
  const [a, b] = await Promise.all([refundItem(deps(ub, db), rReq("ota")), refundItem(deps(ub, db), rReq("ota"))]);
  assert.equal([a, b].filter((x) => x.ok).length, 1);
  const dup = [a, b].find((x) => !x.ok)!;
  assert.ok(!dup.ok && dup.code === "duplicate");
  assert.equal(ub.cash, 15000);
  assert.equal(ub.inv[0].quantity, 1);
  assert.equal(ub.counts.get("removeItem"), 1);
  assert.equal(ub.counts.get("adjust+"), 1);
});

test("refund: two taps with different request ids on the only unit: one refund", async () => {
  const ub = new FakeUb(0, STORE, [{ itemId: "u-ota", name: "OTA", quantity: 1 }]), db = new FakeDb();
  seed(db, site("ota", "2026-11-20T12:00:00Z"));
  const [a, b] = await Promise.all([refundItem(deps(ub, db), rReq("ota", REF)), refundItem(deps(ub, db), rReq("ota", REF2))]);
  assert.equal([a, b].filter((x) => x.ok).length, 1);
  assert.equal(ub.cash, 15000, "paid once");
  assert.equal(ub.counts.get("removeItem"), 1);
});

test("refund: a request that read the purchase before another refunded it loses the claim and moves nothing", async () => {
  const ub = new FakeUb(0, STORE, [{ itemId: "u-ota", name: "OTA", quantity: 1 }]), db = new FakeDb();
  const p = site("ota", "2026-11-20T12:00:00Z");
  seed(db, p);
  db.staleSite = [p]; // what a second instance read just before the first one claimed it
  db.refunds.set(p.messageId, { state: "refunding", ref: "site:other" }); // the first instance's claim
  const r = await refundItem(deps(ub, db), rReq("ota"));
  assert.ok(!r.ok && r.code === "not_refundable");
  assert.ok(!ub.log.includes("removeItem") && !ub.log.includes("adjust+"));
  assert.equal(ub.cash, 0);
});

test("refund: the item removal is refused: the claim is released, nothing is credited, and it can be tried again", async () => {
  const ub = new FakeUb(1000, STORE, [{ itemId: "u-ota", name: "OTA", quantity: 1 }], (op, n) => (op === "removeItem" && n === 1 ? new UbError(400, "client", "no") : undefined)), db = new FakeDb();
  const p = site("ota", "2026-11-20T12:00:00Z");
  seed(db, p);
  const r = await refundItem(deps(ub, db), rReq("ota"));
  assert.ok(!r.ok && r.code === "ub" && !r.needsAdmin);
  assert.equal(ub.cash, 1000);
  assert.ok(!ub.log.includes("adjust+"));
  assert.equal(db.refunds.size, 0, "the claim is given back");
  assert.equal(db.purchaseRows[0].needsReview, false);
  assert.equal(db.flags.length, 0);
  const retry = await refundItem(deps(ub, db), rReq("ota", REF2));
  assert.ok(retry.ok, "nothing was stuck");
  // no permission: the same, with the permission message
  const denied = new FakeUb(1000, STORE, [{ itemId: "u-ota", name: "OTA", quantity: 1 }], (op) => (op === "removeItem" ? new UbError(403, "permission", "") : undefined)), db2 = new FakeDb();
  seed(db2, site("ota", "2026-11-20T12:00:00Z"));
  const d = await refundItem(deps(denied, db2), rReq("ota"));
  assert.ok(!d.ok && d.code === "permission" && d.error === PERMISSION_TEXT);
  assert.equal(db2.refunds.size, 0);
  // the claim can't be given back: flagged for an admin
  const ub3 = new FakeUb(1000, STORE, [{ itemId: "u-ota", name: "OTA", quantity: 1 }], (op) => (op === "removeItem" ? new UbError(400, "client", "no") : undefined)), db3 = new FakeDb();
  db3.releaseFails = true;
  seed(db3, site("ota", "2026-11-20T12:00:00Z"));
  const f = await refundItem(deps(ub3, db3), rReq("ota"));
  assert.ok(!f.ok && f.needsAdmin);
  assert.match(db3.flags[0].note, /claim couldn't be released/);
  assert.equal(ub3.cash, 1000);
});

test("refund: item removed but the credit is unknown or refused: flagged 'item removed, N Tickets not confirmed', never retried", async () => {
  const mk = (fault: Fault) => ({ ub: new FakeUb(1000, STORE, [{ itemId: "u-ota", name: "OTA", quantity: 1 }], fault), db: new FakeDb() });
  // a timeout, and the balance shows nothing moved
  const a = mk((op) => (op === "adjust+" ? new UbError(0, "network", "timeout") : undefined));
  seed(a.db, site("ota", "2026-11-20T12:00:00Z"));
  const ra = await refundItem(deps(a.ub, a.db), rReq("ota"));
  assert.ok(!ra.ok && ra.code === "unconfirmed" && ra.needsAdmin && ra.error.includes(REF));
  assert.equal(a.ub.counts.get("adjust+"), 1, "never retried");
  assert.equal(a.db.flags.length, 1);
  assert.match(a.db.flags[0].note, /item removed, 15000 Tickets not confirmed: balance was 1000 before and 1000 after/);
  assert.equal(a.db.refunds.get(a.db.purchaseRows[0].messageId)?.state, "refunding", "the claim stays");
  assert.equal(a.db.purchaseRows[0].needsReview, true);
  // the member is blocked until an admin resolves it, so it can't be tried again
  const blockedAgain = await refundItem(deps(a.ub, a.db), rReq("ota", REF2));
  assert.ok(!blockedAgain.ok && blockedAgain.code === "needs_admin");
  // the balance can't be read after the timeout
  const b = mk((op, n) => (op === "adjust+" ? new UbError(500, "server", "x") : op === "balance" && n >= 2 ? new UbError(0, "network", "down") : undefined));
  seed(b.db, site("ota", "2026-11-20T12:00:00Z"));
  const rb = await refundItem(deps(b.ub, b.db), rReq("ota"));
  assert.ok(!rb.ok && rb.code === "unconfirmed");
  assert.match(b.db.flags[0].note, /unreadable/);
  // refused outright
  const c = mk((op) => (op === "adjust+" ? new UbError(400, "client", "nope") : undefined));
  seed(c.db, site("ota", "2026-11-20T12:00:00Z"));
  const rc = await refundItem(deps(c.ub, c.db), rReq("ota"));
  assert.ok(!rc.ok && rc.code === "refund_failed" && rc.needsAdmin);
  assert.match(c.db.flags[0].note, /item removed, 15000 Tickets not given back/);
  assert.equal(c.ub.counts.get("adjust+"), 1);
  // a timeout that did land: the balance shows exactly before plus the price, so it counts
  const d = mk(() => undefined);
  const orig = d.ub.adjust.bind(d.ub);
  d.ub.adjust = async (id, delta, why) => { await orig(id, delta, why); throw new UbError(0, "network", "timeout"); };
  seed(d.db, site("ota", "2026-11-20T12:00:00Z"));
  const rd = await refundItem(deps(d.ub, d.db), rReq("ota"));
  assert.ok(rd.ok && d.ub.cash === 16000);
  assert.equal(d.ub.counts.get("adjust+"), 1, "sent once, never twice");
});

test("refund: the removal count is wrong or unknown: flagged and no Tickets are credited", async () => {
  const mk = (qty: number) => ({ ub: new FakeUb(1000, STORE, [{ itemId: "u-ota", name: "OTA", quantity: qty }]), db: new FakeDb() });
  // UnbelievaBoat ignored quantity=1 and took everything
  const all = mk(3);
  all.ub.removeItem = async (_id, itemId) => { all.ub.log.push("removeItem"); all.ub.inv.find((i) => i.itemId === itemId)!.quantity = 0; };
  seed(all.db, site("ota", "2026-11-20T12:00:00Z"));
  const r1 = await refundItem(deps(all.ub, all.db), rReq("ota"));
  assert.ok(!r1.ok && r1.code === "unconfirmed" && r1.needsAdmin);
  assert.match(all.db.flags[0].note, /held 3 before, 0 after; no Tickets were given back/);
  assert.ok(!all.ub.log.includes("adjust+"));
  assert.equal(all.ub.cash, 1000);
  // it answered but removed nothing
  const none = mk(1);
  none.ub.removeItem = async () => { none.ub.log.push("removeItem"); };
  seed(none.db, site("ota", "2026-11-20T12:00:00Z"));
  const r2 = await refundItem(deps(none.ub, none.db), rReq("ota"));
  assert.ok(!r2.ok && r2.code === "unconfirmed");
  assert.match(none.db.flags[0].note, /held 1 before, 1 after/);
  assert.ok(!none.ub.log.includes("adjust+"));
  // the inventory can't be read back
  const blind = new FakeUb(1000, STORE, [{ itemId: "u-ota", name: "OTA", quantity: 1 }], (op, n) => (op === "inventory" && n >= 2 ? new UbError(0, "network", "down") : undefined)), dbb = new FakeDb();
  seed(dbb, site("ota", "2026-11-20T12:00:00Z"));
  const r3 = await refundItem(deps(blind, dbb), rReq("ota"));
  assert.ok(!r3.ok && r3.code === "unconfirmed" && r3.needsAdmin);
  assert.match(dbb.flags[0].note, /unreadable/);
  assert.ok(!blind.log.includes("adjust+"));
  // a removal that timed out and did not land: flagged, no credit, no second removal
  const lost = new FakeUb(1000, STORE, [{ itemId: "u-ota", name: "OTA", quantity: 1 }], (op) => (op === "removeItem" ? new UbError(0, "network", "timeout") : undefined)), dbl = new FakeDb();
  seed(dbl, site("ota", "2026-11-20T12:00:00Z"));
  const r4 = await refundItem(deps(lost, dbl), rReq("ota"));
  assert.ok(!r4.ok && r4.code === "unconfirmed" && r4.needsAdmin);
  assert.match(dbl.flags[0].note, /wasn't confirmed/);
  assert.equal(lost.counts.get("removeItem"), 1);
  assert.ok(!lost.log.includes("adjust+"));
  // a removal that timed out but did land counts, and the Tickets follow
  const landed = new FakeUb(1000, STORE, [{ itemId: "u-ota", name: "OTA", quantity: 1 }]), dbk = new FakeDb();
  const rm = landed.removeItem.bind(landed);
  landed.removeItem = async (id, itemId, qty) => { await rm(id, itemId, qty); throw new UbError(0, "network", "timeout"); };
  seed(dbk, site("ota", "2026-11-20T12:00:00Z"));
  const r5 = await refundItem(deps(landed, dbk), rReq("ota"));
  assert.ok(r5.ok);
  assert.equal(landed.cash, 16000);
});

test("refund: an earlier request waiting for an admin blocks refunds too", async () => {
  const ub = new FakeUb(1000, STORE, [{ itemId: "u-ota", name: "OTA", quantity: 1 }]), db = new FakeDb();
  seed(db, site("ota", "2026-11-20T12:00:00Z"));
  db.useRows.push({ messageId: "site:stuck", discordUserId: ME, itemKey: "steroid", rawName: "Steroid", qty: 1, carried: false, usedAt: "2026-11-21T12:00:00Z", details: { players: [] }, status: "pending", needsReview: true, reviewNote: "x" });
  const r = await refundItem(deps(ub, db), rReq("ota"));
  assert.ok(!r.ok && r.code === "needs_admin" && r.needsAdmin);
  assert.ok(!ub.log.includes("removeItem") && !ub.log.includes("adjust+") && db.refunds.size === 0);
});

test("refund: before migration 0020 nothing moves and nothing is offered", async () => {
  const ub = new FakeUb(1000, STORE, [{ itemId: "u-ota", name: "OTA", quantity: 1 }]), db = new FakeDb();
  seed(db, site("ota", "2026-11-20T12:00:00Z"));
  db.noRefundColumns = true;
  const r = await refundItem(deps(ub, db), rReq("ota"));
  assert.ok(!r.ok && r.code === "unavailable");
  assert.ok(!ub.log.includes("removeItem") && !ub.log.includes("adjust+"));
  assert.equal(ub.cash, 1000);
  assert.equal(db.refunds.size, 0);
  // a purchase made meanwhile still works (the buy flow doesn't need the refund columns)
  assert.ok((await buyItem(deps(new FakeUb(20000, STORE, []), db), buyReq("ota"))).ok);
});

test("refund: the request has to be well formed, the item real, and the lock free", async () => {
  const ub = new FakeUb(1000, STORE, [{ itemId: "u-ota", name: "OTA", quantity: 1 }]), db = new FakeDb();
  seed(db, site("ota", "2026-11-20T12:00:00Z"));
  for (const bad of [rReq("nope"), rReq("ota", "short"), { ...rReq("ota"), discordId: "" }]) {
    const r = await refundItem(deps(ub, db), bad);
    assert.ok(!r.ok && r.code === "bad");
  }
  assert.ok(!ub.log.includes("removeItem"));
  db.noLocks = true;
  const r = await refundItem(deps(ub, db), rReq("ota"));
  assert.ok(!r.ok && r.code === "unavailable", "no lock table, no refund");
  db.noLocks = false;
  await db.lock(ME, "someone-else");
  const busy = await refundItem(deps(ub, db), rReq("ota"));
  assert.ok(!busy.ok && busy.code === "busy");
  assert.ok(!ub.log.includes("removeItem"));
});

test("refund: the purchase is marked refunded but the save fails: flagged, the member still has their Tickets", async () => {
  const ub = new FakeUb(1000, STORE, [{ itemId: "u-ota", name: "OTA", quantity: 1 }]), db = new FakeDb();
  db.finishFails = true;
  seed(db, site("ota", "2026-11-20T12:00:00Z"));
  const r = await refundItem(deps(ub, db), rReq("ota"));
  assert.ok(r.ok, "the member was paid back");
  assert.equal(ub.cash, 16000);
  assert.match(db.flags[0].note, /couldn't be marked refunded/);
});

test("refunded purchases are not bought or held: the tracker's read leaves them out", () => {
  const row = (id: string, key: string, state: string | null) => ({ discord_user_id: ME, item_key: key, raw_name: key, qty: 1, amount: price(key), price_mismatch: false, bought_at: "2026-11-20T12:00:00Z", refund_state: state, message_id: id });
  const rows = [row("a", "steroid", null), row("b", "steroid", "refunded"), row("c", "ota", "refunding"), row("d", "ota", null)];
  const kept = purchasesFromRows(rows);
  assert.deepEqual(kept.map((p) => p.itemKey), ["steroid", "ota"]);
  assert.equal(purchasesFromRows([{ ...row("e", "ota", null), refund_state: undefined }]).length, 1, "before migration 0020 there is no column: everything counts");
  const members = [{ discordId: ME, name: "Member", teamAbbr: "TST" }];
  const withAll = buildReport(3, STARTS, purchasesFromRows(rows.map((r) => ({ ...r, refund_state: null }))), members, []);
  const without = buildReport(3, STARTS, kept, members, []);
  assert.equal(withAll.rows[0].counts.steroid, 2);
  assert.equal(without.rows[0].counts.steroid, 1, "a refunded steroid isn't bought");
  assert.equal(without.rows[0].counts.ota, 1, "an OTA whose refund is waiting for an admin isn't bought either");
  assert.equal(without.rows[0].tickets, price("steroid") + price("ota"));
  assert.deepEqual(without.rows[0].held, { steroid: 1, ota: 1 });
  assert.equal(without.purchaseCount, 2);
  // the amnesty check reads the same purchases: a refunded amnesty can be bought again
  assert.equal(buyBlock("amnesty", purchasesFromRows([row("f", "amnesty", "refunded")]), [], 0), null);
  assert.match(buyBlock("amnesty", purchasesFromRows([row("g", "amnesty", null)]), [], 0) || "", /one amnesty per Madden cycle/);
});

test("a refund that started less than two minutes ago is still in progress, whatever the purchase's age", () => {
  const started = "2026-12-01T12:00:00.000Z";
  const note = `request in progress (${REF}), refund started ${started}`;
  assert.equal(stillInProgress({ at: "2026-11-01T00:00:00.000Z", note }, new Date("2026-12-01T12:01:00.000Z")), true);
  assert.equal(stillInProgress({ at: "2026-11-01T00:00:00.000Z", note }, new Date("2026-12-01T12:03:00.000Z")), false);
  assert.equal(stillInProgress({ at: "2026-11-01T00:00:00.000Z", note: `refund (request ${REF}): item removed, 15000 Tickets not confirmed` }, new Date("2026-12-01T12:00:10.000Z")), false);
});

test("the refund announcement says who got what back, and pings nobody", () => {
  assert.equal(refundText({ leagueId: "l", discordId: ME, itemKey: "ota", price: 15000, at: NOW.toISOString() }), `↩️ <@${ME}> refunded **OTA** for 15,000 Tickets.\n-# 7 rating points, up to +4 each`);
});

// ---------- review fixes: stale confirm, flagged purchases, the lock, notes ----------

test("refund: the confirmation's amount is compared with what the server would refund; a different one refuses and moves nothing", async () => {
  const mk = () => ({ ub: new FakeUb(1000, STORE, [{ itemId: "u-ota", name: "OTA", quantity: 2 }]), db: new FakeDb() });
  const a = mk();
  seed(a.db, site("ota", "2026-11-20T12:00:00Z", { amount: 12000 }), site("ota", "2026-11-28T12:00:00Z", { amount: 14000 }));
  // the member saw 12,000 (or a made-up number): the most recent purchase now would give 14,000
  for (const shown of [12000, 15000, 1]) {
    const r = await refundItem(deps(a.ub, a.db), rReq("ota", REF, shown));
    assert.ok(!r.ok && r.code === "not_refundable" && /14,000/.test(r.error) && /Reload and try again/.test(r.error), String(shown));
  }
  assert.ok(!a.ub.log.includes("removeItem") && !a.ub.log.includes("adjust+"));
  assert.equal(a.ub.cash, 1000);
  assert.equal(a.db.refunds.size, 0, "no claim was made");
  // the right amount goes through, and pays exactly that
  const ok = await refundItem(deps(a.ub, a.db), rReq("ota", REF, 14000));
  assert.ok(ok.ok && ok.price === 14000);
  assert.equal(a.ub.cash, 15000);
  // the amount has to be a positive whole number
  const b = mk();
  seed(b.db, site("ota", "2026-11-20T12:00:00Z"));
  for (const bad of [0, -5, 1.5, Number.NaN, "15000" as unknown as number]) {
    const r = await refundItem(deps(b.ub, b.db), { ...rReq("ota"), expectAmount: bad });
    assert.ok(!r.ok && r.code === "bad");
  }
  assert.ok(!b.ub.log.includes("removeItem"));
});

test("refundable: a purchase that was ever flagged (note not empty) is the admin's, never counted or refunded by the member", () => {
  const T1 = "2026-11-20T12:00:00Z", T2 = "2026-11-25T12:00:00Z";
  const flagged = site("ota", T1, { reviewNote: "resolved by 2 at 2026-11-21T00:00:00.000Z: charge checked" });
  assert.equal(refundableOf("ota", [held1("ota", 1)], [flagged], []).count, 0);
  assert.equal(refundableOf("ota", [held1("ota", 2)], [flagged, site("ota", T2)], []).purchase?.messageId !== flagged.messageId, true);
  assert.equal(refundableOf("ota", [held1("ota", 2)], [flagged, site("ota", T2)], []).count, 1, "only the clean one can be refunded");
  // the flagged one is treated like an old item: a use after the clean one's purchase counts against it
  assert.equal(refundableOf("ota", [held1("ota", 1)], [flagged, site("ota", T2)], [use("ota", "2026-11-26T12:00:00Z")]).count, 0);
  assert.deepEqual(refundViews([held1("ota", 1)], [flagged], []), []);
  // a refund an admin marked "not refunded" leaves a note too, but the purchase is refundable again
  const redo = site("ota", T1, { reviewNote: `${REFUND_NOT_DONE}, resolved by 2 at 2026-11-21T00:00:00.000Z` });
  assert.equal(refundableOf("ota", [held1("ota", 1)], [redo], []).count, 1);
});

test("refund: a flagged-then-resolved purchase is refused for the member", async () => {
  const ub = new FakeUb(1000, STORE, [{ itemId: "u-ota", name: "OTA", quantity: 1 }]), db = new FakeDb();
  seed(db, site("ota", "2026-11-20T12:00:00Z", { reviewNote: "resolved by 2 at 2026-11-21T00:00:00.000Z" }));
  const r = await refundItem(deps(ub, db), rReq("ota"));
  assert.ok(!r.ok && r.code === "not_refundable");
  assert.ok(!ub.log.includes("removeItem") && !ub.log.includes("adjust+") && db.refunds.size === 0);
});

test("refund: an earlier note is kept in the claim, in a flag, and put back when the claim is released", async () => {
  const note = `${REFUND_NOT_DONE}, resolved by 2 at 2026-11-21T00:00:00.000Z`;
  const refused = new FakeUb(1000, STORE, [{ itemId: "u-ota", name: "OTA", quantity: 1 }], (op) => (op === "removeItem" ? new UbError(400, "client", "no") : undefined)), db = new FakeDb();
  seed(db, site("ota", "2026-11-20T12:00:00Z", { reviewNote: note }));
  const r = await refundItem(deps(refused, db), rReq("ota"));
  assert.ok(!r.ok && !r.needsAdmin);
  assert.equal(db.purchaseRows[0].reviewNote, note, "released: the note is as it was");
  assert.equal(db.purchaseRows[0].needsReview, false);
  // a flag on that purchase keeps it too
  const lost = new FakeUb(1000, STORE, [{ itemId: "u-ota", name: "OTA", quantity: 1 }], (op) => (op === "adjust+" ? new UbError(400, "client", "no") : undefined)), db2 = new FakeDb();
  seed(db2, site("ota", "2026-11-20T12:00:00Z", { reviewNote: note }));
  await refundItem(deps(lost, db2), rReq("ota"));
  assert.match(db2.flags[0].note, new RegExp(`earlier note: ${note.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
});

test("refund: the member lock outlasts the longest route, and the member's other requests are checked again right after the claim", async () => {
  assert.ok(LOCK_MS >= 600_000 + 30_000, "longer than the Discord interactions route's 600 s");
  const ub = new FakeUb(1000, STORE, [{ itemId: "u-ota", name: "OTA", quantity: 1 }]), db = new FakeDb();
  const p = site("ota", "2026-11-20T12:00:00Z", { reviewNote: null });
  seed(db, p);
  // another request of the member's got flagged while this one was starting (a lock that ran out under it)
  db.afterClaim = () => { db.useRows.push({ messageId: "site:other", discordUserId: ME, itemKey: "steroid", rawName: "Steroid", qty: 1, carried: false, usedAt: NOW.toISOString(), details: { players: [] }, status: "pending", needsReview: true, reviewNote: "x" }); };
  const r = await refundItem(deps(ub, db), rReq("ota"));
  assert.ok(!r.ok && r.code === "needs_admin" && r.needsAdmin);
  assert.deepEqual(db.blockedCalls, ["", p.messageId], "checked before the claim, and again without this row after it");
  assert.ok(!ub.log.includes("removeItem") && !ub.log.includes("adjust+"));
  assert.equal(db.refunds.size, 0, "the claim was given back");
  assert.equal(db.purchaseRows[0].needsReview, false);
  assert.equal(ub.cash, 1000);
  // and when the claim can't be given back, it is flagged for an admin
  const db2 = new FakeDb();
  seed(db2, site("ota", "2026-11-20T12:00:00Z"));
  db2.releaseFails = true;
  db2.afterClaim = () => { db2.useRows.push({ messageId: "site:other", discordUserId: ME, itemKey: "steroid", rawName: "Steroid", qty: 1, carried: false, usedAt: NOW.toISOString(), details: { players: [] }, status: "pending", needsReview: true, reviewNote: "x" }); };
  const ub2 = new FakeUb(1000, STORE, [{ itemId: "u-ota", name: "OTA", quantity: 1 }]);
  const r2 = await refundItem(deps(ub2, db2), rReq("ota"));
  assert.ok(!r2.ok && r2.needsAdmin);
  assert.match(db2.flags[0].note, /another request of the member's is waiting/);
  assert.ok(!ub2.log.includes("removeItem"));
});

// ---------- buying several at once ----------

const many = (itemKey: string, quantity: number, requestId = RID) => ({ ...buyReq(itemKey, requestId), quantity });
const NO_ADMIN = (db: FakeDb) => db.purchaseRows.every((r) => !r.needsReview && r.reviewNote === null);
const moves = (ub: FakeUb) => ub.log.filter((l) => l === "adjust-" || l === "adjust+" || l === "addItem");
/** A league's catalog with a limit of its own on OTAs bought. */
const limited = (limit: number, o: Partial<CatalogLimit> = {}): Catalog => ({ ...DEFAULT_CATALOG, limits: [...DEFAULT_CATALOG.limits, { id: "l_ota", label: "OTA", keys: ["ota"], scope: "season", counts: "purchases", limit, ...o }] });
const siteCatalog = (o: Partial<CatalogItem> = {}): Catalog => ({ ...DEFAULT_CATALOG, items: [...DEFAULT_CATALOG.items, { key: "c_camp", label: "Camp", group: DEFAULT_CATALOG.groups[0].key, price: 1_000, enabled: true, archived: false, order: 99, holding: "site", builtin: false, refundable: true, effect: { kind: "manual", text: "Camp", note: false }, ...o }] });

test("several: one charge of all, one add of all, one row until confirmed, then one row each", async () => {
  const ub = new FakeUb(50_000, STORE, []), db = new FakeDb();
  let pending: PurchaseRow[] = [];
  const add = ub.addItem.bind(ub);
  ub.addItem = async (id, itemId, qty) => { pending = db.purchaseRows.map((r) => ({ ...r })); await add(id, itemId, qty); };
  const marks: string[] = [];
  const r = await buyItem(deps(ub, db, { recorded: (k) => { marks.push(k); } }), many("ota", 3));
  assert.ok(r.ok && r.price === 45_000 && r.qty === 3 && r.balance === 5_000);
  assert.deepEqual(moves(ub), ["adjust-", "addItem"], "no per-unit calls");
  assert.ok(ub.log.includes("add:3") && ub.log.includes("reason:CFM store: 3 x OTA"));
  assert.deepEqual(ub.inv.map((i) => i.quantity), [3]);
  assert.deepEqual(pending.map((p) => [p.messageId, p.qty, p.amount, p.needsReview]), [[`site:${RID}`, 3, 45_000, true]], "while it is going through: one flagged row");
  assert.equal(db.splits.length, 1, "split in one write");
  assert.deepEqual(db.purchaseRows.map((p) => [p.messageId, p.qty, p.amount]), [[`site:${RID}`, 1, 15_000], [`site:${RID}--2`, 1, 15_000], [`site:${RID}--3`, 1, 15_000]]);
  assert.ok(NO_ADMIN(db));
  assert.ok(db.purchaseRows.every((p) => isRequestId(p.messageId.slice("site:".length))), "each row's id is one the admins' list can resolve");
  assert.deepEqual(marks, ["purchase"], "recorded once");
});

test("several: one is bought exactly as before", async () => {
  const ub = new FakeUb(20_000, STORE, []), db = new FakeDb();
  const r = await buyItem(deps(ub, db), many("ota", 1));
  assert.deepEqual(r, { ok: true, item: "OTA", price: 15_000, balance: 5_000 });
  assert.equal(db.splits.length, 0);
  assert.equal(ub.counts.get("inventory"), 1, "a successful add of one isn't read back");
  assert.ok(ub.log.includes("reason:CFM store: OTA"));
});

test("several: the same request sent twice buys once, whatever the second one asks for", async () => {
  const ub = new FakeUb(100_000, STORE, []), db = new FakeDb();
  const [a, b] = await Promise.all([buyItem(deps(ub, db), many("ota", 3)), buyItem(deps(ub, db), many("ota", 3))]);
  assert.equal([a, b].filter((x) => x.ok).length, 1);
  for (const quantity of [1, 2]) {
    const again = await buyItem(deps(ub, db), many("ota", quantity));
    assert.ok(!again.ok && again.code === "duplicate");
  }
  assert.equal(ub.cash, 55_000);
  assert.equal(db.purchaseRows.length, 3);
  // no request can name a later unit's row, so none can write over it
  const named = await buyItem(deps(ub, db), many("ota", 1, `${RID}--2`));
  assert.ok(!named.ok && named.code === "bad");
  assert.equal(db.purchaseRows.length, 3);
});

test("several: a quantity that isn't a whole number of 1 or more, too big, on a planned upgrade, or with no way to split", async () => {
  const ub = new FakeUb(10_000_000, STORE, []), db = new FakeDb();
  for (const quantity of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, "2" as unknown as number]) {
    const r = await buyItem(deps(ub, db), many("ota", quantity));
    assert.ok(!r.ok && r.code === "bad", String(quantity));
  }
  const big = await buyItem(deps(ub, db), many("ota", MAX_UNITS + 1));
  assert.ok(!big.ok && big.code === "limit" && /1,000/.test(big.error));
  const planned = await buyItem(deps(ub, db), { ...many("ota", 2), expect: { add: {}, weight: 0 } });
  assert.ok(!planned.ok && planned.code === "bad");
  const long = await buyItem(deps(ub, db), many("ota", 2, "a".repeat(55)));
  assert.ok(!long.ok && long.code === "bad", "its later rows' ids would be too long");
  const old = new FakeDb() as StoreDb & FakeDb;
  old.splitPurchase = undefined as never;
  const none = await buyItem(deps(ub, old), many("ota", 2));
  assert.ok(!none.ok && none.code === "unavailable");
  assert.deepEqual(moves(ub), []);
  assert.equal(db.purchaseRows.length + old.purchaseRows.length, 0);
});

test("several: the price, the sale or the room changed since the picker was shown", async () => {
  const ub = new FakeUb(100_000, STORE, []), db = new FakeDb();
  const price = await buyItem(deps(ub, db), { ...many("ota", 3), expectPrice: 12_000 });
  assert.ok(!price.ok && price.code === "price_changed");
  const offSale: Catalog = { ...DEFAULT_CATALOG, items: DEFAULT_CATALOG.items.map((i) => (i.key === "ota" ? { ...i, enabled: false } : i)) };
  const off = await buyItem(deps(ub, db, { catalog: offSale }), many("ota", 3));
  assert.ok(!off.ok && /no longer sold/.test(off.error));
  // room for 4 when the picker was shown; two were bought since
  const since = new FakeDb({ purchases: [bought("ota", "2026-11-20T12:00:00Z"), bought("ota", "2026-11-21T12:00:00Z")] });
  const room = await buyItem(deps(ub, since, { catalog: limited(4) }), many("ota", 4));
  assert.ok(!room.ok && room.code === "room");
  assert.equal(room.error, "You can buy 2 more this season (the ota limit is 4 per season). Nothing was bought.");
  assert.deepEqual(moves(ub), []);
  assert.equal(db.purchaseRows.length + since.purchaseRows.length, 0);
  assert.ok((await buyItem(deps(ub, since, { catalog: limited(4) }), many("ota", 2))).ok, "what fits is bought");
});

test("several: more than the limit, more than the Tickets, or both: nothing is bought, and it says how many fit", async () => {
  const cases: [number, number, number, string, string][] = [
    // Tickets, limit, asked, code, message
    [100_000, 2, 3, "room", "You can buy 2 more this season (the ota limit is 2 per season). Nothing was bought."],
    [32_000, 9, 3, "funds", "3 x OTA cost 45,000 Tickets and you have 32,000: you can buy 2. Nothing was bought."],
    [32_000, 1, 3, "room", "You can buy 1 more this season (the ota limit is 1 per season). Nothing was bought."],
    [16_000, 2, 3, "funds", "3 x OTA cost 45,000 Tickets and you have 16,000: you can buy 1. Nothing was bought."],
    [10_000, 2, 3, "funds", "OTA costs 15,000 Tickets and you have 10,000."],
    [100_000, 0, 3, "room", "Only one ota per season, and you've already bought one."],
  ];
  for (const [cash, limit, asked, code, message] of cases) {
    const ub = new FakeUb(cash, STORE, []);
    const db = new FakeDb(limit ? {} : { purchases: [bought("ota", "2026-11-20T12:00:00Z")] });
    const r = await buyItem(deps(ub, db, { catalog: limited(limit || 1) }), many("ota", asked));
    assert.ok(!r.ok, message);
    assert.deepEqual([r.code, r.error], [code, message]);
    assert.deepEqual(moves(ub), []);
    assert.equal(db.purchaseRows.length, 0);
    assert.equal(ub.cash, cash);
  }
});

test("several: a limit counting both counts what is held, and each one bought counts for the next", async () => {
  const both = limited(4, { counts: "both" });
  const ub = new FakeUb(200_000, STORE, [{ itemId: "u-ota", name: "OTA", quantity: 2 }]), db = new FakeDb();
  const r = await buyItem(deps(ub, db, { catalog: both }), many("ota", 3));
  assert.ok(!r.ok && r.error.startsWith("You can buy 2 more this season"), !r.ok ? r.error : "");
  assert.deepEqual(moves(ub), []);
  assert.ok((await buyItem(deps(ub, db, { catalog: both }), many("ota", 2))).ok);
  // 1 held and 2 used before: used and held count together, and so does each new one
  const used = new FakeDb({ uses: [use("ota", "2026-11-20T12:00:00Z", 2)] });
  assert.equal(buyRoom("ota", [], used.history.uses!, { ota: 1 }, both, { starts: STARTS, now: NOW }, 5).room, 1);
  // the built-in amnesty: one a cycle, so never two
  const am = await buyItem(deps(new FakeUb(500_000, STORE, []), new FakeDb()), many("amnesty", 2));
  assert.ok(!am.ok && am.error === "You can buy 1 more this Madden cycle (the amnesty limit is 1 per Madden cycle). Nothing was bought.", !am.ok ? am.error : "");
});

test("several: a buy near a season's start has both seasons' room, as single buys in a row would", () => {
  const when = { starts: STARTS, now: new Date("2026-11-15T14:00:00.000Z") }; // season 3's start day
  assert.equal(buyRoom("ota", [], [], 0, limited(2), when, 10).room, 4, "two for season 2, two for season 3");
  assert.equal(buyRoom("ota", [bought("ota", "2026-10-01T12:00:00Z")], [], 0, limited(2), when, 10).room, 3);
  assert.equal(buyRoom("ota", [], [], 0, limited(2), { starts: STARTS, now: new Date("2026-11-20T12:00:00.000Z") }, 10).room, 2, "the start day is over");
  assert.equal(buyBlock("ota", [], [], 0, limited(2), when, 4), null);
  assert.ok(buyBlock("ota", [], [], 0, limited(2), when, 5));
});

test("several: the balance changed between the check and the charge: all of it is given back, or flagged", async () => {
  const ub = new FakeUb(20_000, STORE, []), db = new FakeDb();
  ub.staleBalance = 50_000;
  const r = await buyItem(deps(ub, db), many("ota", 3));
  assert.ok(!r.ok && r.code === "funds" && /your 45,000 Tickets were given back/.test(r.error));
  assert.equal(ub.cash, 20_000);
  assert.equal(db.purchaseRows.length, 0);
  assert.ok(!ub.log.includes("addItem"));
  const bad = new FakeUb(20_000, STORE, [], (op) => (op === "adjust+" ? new UbError(500, "server", "x") : undefined)), db2 = new FakeDb();
  bad.staleBalance = 50_000;
  const r2 = await buyItem(deps(bad, db2), many("ota", 3));
  assert.ok(!r2.ok && r2.needsAdmin);
  assert.deepEqual(db2.purchaseRows.map((p) => [p.qty, p.amount, p.needsReview]), [[3, 45_000, true]]);
});

test("several: a refused charge moves nothing; a lost one counts only at exactly the balance less all of them", async () => {
  const refused = new FakeUb(50_000, STORE, [], (op) => (op === "adjust-" ? new UbError(400, "client", "no") : undefined)), db = new FakeDb();
  const r = await buyItem(deps(refused, db), many("ota", 3));
  assert.ok(!r.ok && !r.needsAdmin);
  assert.equal(db.purchaseRows.length, 0);
  // what the balance reads after the lost answer: 50,000 before, 45,000 to pay
  for (const [after, ok] of [[5_000, true], [35_000, false], [50_000, false], [null, false]] as const) {
    const ub = new FakeUb(50_000, STORE, []), d = new FakeDb();
    let lost = false;
    ub.adjust = async () => { lost = true; if (after != null) ub.cash = after; throw new UbError(0, "network", "timeout"); };
    const balance = ub.balance.bind(ub);
    ub.balance = async () => { if (lost && after == null) throw new UbError(0, "network", "down"); return balance(); };
    const got = await buyItem(deps(ub, d), many("ota", 3));
    assert.equal(got.ok, ok, String(after));
    if (ok) assert.equal(d.purchaseRows.length, 3);
    else {
      assert.ok(!got.ok && got.code === "unconfirmed" && got.needsAdmin);
      assert.deepEqual(d.purchaseRows.map((p) => [p.qty, p.needsReview]), [[3, true]]);
      assert.match(d.flags[0].note, /charge of 45000/);
      assert.ok(!ub.log.includes("addItem"));
    }
  }
});

test("several: a refused add gives all the Tickets back, or flags", async () => {
  const ub = new FakeUb(50_000, STORE, [], (op) => (op === "addItem" ? new UbError(400, "client", "bad item") : undefined)), db = new FakeDb();
  const r = await buyItem(deps(ub, db), many("ota", 3));
  assert.ok(!r.ok && /given back/.test(r.error));
  assert.equal(ub.cash, 50_000);
  assert.equal(db.purchaseRows.length, 0);
  assert.ok(ub.log.includes("reason:CFM store: refund, 3 x OTA wasn't added"));
  const no = new FakeUb(50_000, STORE, [], (op) => (op === "addItem" || op === "adjust+" ? new UbError(400, "client", "no") : undefined)), db2 = new FakeDb();
  const r2 = await buyItem(deps(no, db2), many("ota", 3));
  assert.ok(!r2.ok && r2.code === "refund_failed" && r2.needsAdmin);
  assert.deepEqual(db2.purchaseRows.map((p) => [p.qty, p.amount, p.needsReview]), [[3, 45_000, true]]);
  assert.match(db2.flags[0].note, /45000 Tickets were taken, adding 3 x OTA was refused/);
});

test("several: only an inventory with exactly that many more counts the add, after a lost answer and after a success", async () => {
  for (const lost of [true, false]) {
    // how many really arrive; null: the inventory can't be read
    for (const arrive of [3, 0, 1, 2, 4, null]) {
      const ub = new FakeUb(50_000, STORE, [{ itemId: "u-ota", name: "OTA", quantity: 2 }], (op, n) => (arrive == null && op === "inventory" && n > 1 ? new UbError(0, "network", "down") : undefined));
      ub.adds = arrive ?? 3;
      const add = ub.addItem.bind(ub);
      if (lost) ub.addItem = async (id, itemId, qty) => { await add(id, itemId, qty); throw new UbError(0, "network", "timeout"); };
      const db = new FakeDb(), what = `${lost ? "lost" : "success"} ${arrive}`;
      const r = await buyItem(deps(ub, db), many("ota", 3));
      assert.equal(r.ok, arrive === 3, what);
      assert.equal(ub.cash, 5_000, "never credited on a guess: " + what);
      assert.ok(!ub.log.includes("adjust+"), what);
      if (arrive === 3) { assert.equal(db.purchaseRows.length, 3); continue; }
      assert.ok(!r.ok && r.code === "unconfirmed" && r.needsAdmin, what);
      assert.deepEqual(db.purchaseRows.map((p) => [p.qty, p.needsReview]), [[3, true]], what);
      assert.match(db.flags[0].note, new RegExp(`adding 3 x OTA wasn't confirmed: held 2 before, ${arrive == null ? "unreadable" : 2 + arrive} after`), what);
      // the flag stops everything of theirs, refunds included
      const next = await buyItem(deps(ub, db), many("ota", 1, "99999999-2222-3333-4444-555555555555"));
      assert.ok(!next.ok && next.code === "needs_admin", what);
    }
  }
});

/** Makes the next `times` unit splits fail, by saying no or by throwing; returns how many were tried. */
const failSplits = (db: FakeDb, times: number, how: "false" | "throws" = "false") => {
  const real = db.splitPurchase.bind(db), tries = { n: 0 };
  db.splitPurchase = async (rows) => {
    if (++tries.n > times) return real(rows);
    if (how === "throws") throw new Error("connection reset");
    return false;
  };
  return tries;
};
const SPLIT_NOTE = (total: number, qty: number, name: string) => `done: ${total} Tickets taken and ${qty} x ${name} given, but the purchase couldn't be split; mark resolved, don't remove`;

/** The store's rows as the admins' "Mark resolved" (the real resolveReview and resolveDb) and the tracker read them. */
function adminSide(db: FakeDb) {
  const table = db.purchaseRows.map((r): Record<string, unknown> => ({
    league_id: "league-1", message_id: r.messageId, discord_user_id: r.discordUserId, item_key: r.itemKey, raw_name: r.rawName, qty: r.qty, amount: r.amount,
    price_mismatch: false, bought_at: r.boughtAt, needs_review: r.needsReview, review_note: r.reviewNote, refund_state: null,
  }));
  const client = (() => ({ from: () => {
    const filters: [string, unknown][] = [];
    let change: Record<string, unknown> | null = null;
    const hit = () => table.filter((r) => filters.every(([c, v]) => (r[c] ?? null) === v));
    const q = {
      select: () => q, update: (c: Record<string, unknown>) => { change = c; return q; },
      eq: (c: string, v: unknown) => { filters.push([c, v]); return q; }, is: (c: string, v: unknown) => { filters.push([c, v]); return q; },
      maybeSingle: async () => ({ data: hit()[0] ?? null, error: null }),
      then: (done: (v: unknown) => unknown) => { const rows = hit(); for (const r of rows) Object.assign(r, change); return Promise.resolve({ data: rows, error: null }).then(done); },
    };
    return q;
  } })) as unknown as Parameters<typeof resolveDb>[1];
  const admin: ResolveDeps = { userId: "admin-user", isAdmin: async () => true, discordId: async () => "999", whoLabel: async () => "an admin", db: resolveDb("league-1", client), now: () => new Date(NOW.getTime() + 1_000) };
  /** Writes what the admin did back into the store's own rows. */
  const sync = () => {
    for (const t of table) {
      const r = db.purchaseRows.find((x) => x.messageId === t.message_id)!;
      r.needsReview = t.needs_review as boolean; r.reviewNote = t.review_note as string | null;
      if (t.refund_state === "refunded") db.refunds.set(r.messageId, { state: "refunded", ref: "", amount: 0 });
    }
  };
  return { admin, sync, counted: () => purchasesFromRows(table) };
}

test("several: a split that fails twice flags the one row with what to do, and tells the admins; the buy still went through", async () => {
  for (const how of ["false", "throws"] as const) {
    const logs: string[] = [], alerts: { kind: string; requestId: string; note: string }[] = [];
    const ub = new FakeUb(50_000, STORE, []), db = new FakeDb();
    const tries = failSplits(db, 99, how);
    const r = await buyItem(deps(ub, db, { log: (m) => logs.push(m), flagged: (f) => alerts.push(f) }), many("ota", 3));
    assert.ok(r.ok && r.qty === 3, `${how}: the items are theirs`);
    assert.equal(tries.n, 2, `${how}: tried once more, no more`);
    assert.deepEqual(db.purchaseRows.map((p) => [p.qty, p.amount, p.needsReview, p.reviewNote]), [[3, 45_000, true, SPLIT_NOTE(45_000, 3, "OTA")]], how);
    assert.deepEqual(alerts.map((a) => [a.kind, a.requestId, a.note]), [["purchase", RID, SPLIT_NOTE(45_000, 3, "OTA")]], how);
    assert.equal(stillInProgress({ at: NOW.toISOString(), note: db.purchaseRows[0].reviewNote }, NOW), false, `${how}: not shown as still going through`);
    assert.equal(logs.some((l) => /connection reset/.test(l)), how === "throws", `${how}: the cause is logged`);
    const blocked = await refundItem(deps(ub, db), rReq("ota"));
    assert.ok(!blocked.ok && blocked.code === "needs_admin", how);
  }
});

test("several: a split that fails once and then works leaves one row each and no flag", async () => {
  for (const how of ["false", "throws"] as const) {
    const alerts: unknown[] = [];
    const ub = new FakeUb(50_000, STORE, []), db = new FakeDb();
    const tries = failSplits(db, 1, how);
    const r = await buyItem(deps(ub, db, { flagged: (f) => alerts.push(f) }), many("ota", 3));
    assert.ok(r.ok, how);
    assert.equal(tries.n, 2, how);
    assert.deepEqual(db.purchaseRows.map((p) => [p.qty, p.amount, p.needsReview]), [[1, 15_000, false], [1, 15_000, false], [1, 15_000, false]], how);
    assert.ok(NO_ADMIN(db) && !alerts.length && !db.flags.length, how);
  }
});

test("several: the flagged row resolved by an admin counts all three and isn't the member's to refund; removed, it counts none", async () => {
  for (const outcome of [undefined, "removed"] as const) {
    const ub = new FakeUb(50_000, STORE, []), db = new FakeDb();
    failSplits(db, 2);
    await buyItem(deps(ub, db), many("ota", 3));
    const a = adminSide(db);
    const res = await resolveReview(a.admin, { kind: "purchase", requestId: RID, ...(outcome ? { outcome } : {}) });
    assert.equal(res.status, 200, String(res.body.error));
    a.sync();
    assert.equal(buyRoom("ota", a.counted(), [], 0, limited(5), { starts: STARTS, now: NOW }, 10).room, outcome ? 5 : 2, `${outcome}: what the limit has left`);
    const back = await refundItem(deps(ub, db), rReq("ota"));
    assert.ok(!back.ok && back.code === "not_refundable", String(outcome));
    assert.equal(ub.cash, 5_000);
  }
});

test("several, held on the site: a flagged purchase is held by nobody until an admin resolves it, then all of it (none when removed)", async () => {
  const catalog = siteCatalog();
  for (const outcome of [undefined, "removed"] as const) {
    const ub = new FakeUb(10_000, [], []), db = new FakeDb();
    failSplits(db, 2);
    const r = await buyItem(deps(ub, db, { catalog }), many("c_camp", 4));
    assert.ok(r.ok);
    assert.deepEqual(db.purchaseRows.map((p) => [p.qty, p.reviewNote]), [[4, SPLIT_NOTE(4_000, 4, "Camp")]]);
    const held = async () => siteHeld(await db.sitePurchases(), [], catalog).map((h) => h.qty);
    assert.deepEqual(await held(), []);
    const a = adminSide(db);
    assert.equal((await resolveReview(a.admin, { kind: "purchase", requestId: RID, ...(outcome ? { outcome } : {}) })).status, 200);
    a.sync();
    assert.deepEqual(await held(), outcome ? [] : [4], String(outcome));
  }
});

test("several, held on the site: one charge, one row each, each held and counted", async () => {
  const catalog = siteCatalog();
  const ub = new FakeUb(10_000, [], []), db = new FakeDb();
  const r = await buyItem(deps(ub, db, { catalog }), many("c_camp", 4));
  assert.ok(r.ok && r.price === 4_000 && r.qty === 4);
  assert.deepEqual(moves(ub), ["adjust-"]);
  assert.deepEqual(db.purchaseRows.map((p) => [p.qty, p.amount]), [[1, 1_000], [1, 1_000], [1, 1_000], [1, 1_000]]);
  assert.ok(NO_ADMIN(db));
  assert.equal(siteHeld(await db.sitePurchases(), [], catalog)[0].qty, 4);
  // refunded one at a time
  for (let i = 0; i < 4; i++) {
    const back = await refundItem(deps(ub, db, { catalog }), { discordId: ME, itemKey: "c_camp", requestId: `bbbbbbbb-2222-3333-4444-00000000000${i}`, expectAmount: 1_000 });
    assert.ok(back.ok, back.ok ? "" : back.error);
  }
  assert.equal(ub.cash, 10_000);
  assert.deepEqual(siteHeld(await db.sitePurchases(), [], catalog), []);
  // too few Tickets, and a price that changes after the row is written: nothing is charged
  const poor = await buyItem(deps(new FakeUb(2_500, [], []), new FakeDb(), { catalog }), many("c_camp", 3));
  assert.ok(!poor.ok && poor.error === "3 x Camp cost 3,000 Tickets and you have 2,500: you can buy 2. Nothing was bought.", !poor.ok ? poor.error : "");
  for (const [now, code] of [[siteCatalog({ price: 2_000 }), "price_changed"], [siteCatalog({ enabled: false }), "limit"]] as const) {
    const u = new FakeUb(10_000, [], []), d = new FakeDb();
    const got = await buyItem(deps(u, d, { catalog, reload: async () => now }), many("c_camp", 3));
    assert.ok(!got.ok && got.code === code);
    assert.equal(d.purchaseRows.length, 0);
    assert.deepEqual(moves(u), []);
  }
  // a lost charge: exactly all three less
  const lostUb = new FakeUb(10_000, [], []), lostDb = new FakeDb();
  lostUb.adjust = async () => { lostUb.cash = 7_000; throw new UbError(0, "network", "timeout"); };
  assert.ok((await buyItem(deps(lostUb, lostDb, { catalog }), many("c_camp", 3))).ok);
  assert.equal(lostDb.purchaseRows.length, 3);
});

test("several: each unit is refunded on its own, newest purchase first, at what it cost", async () => {
  const ub = new FakeUb(100_000, STORE, []), db = new FakeDb();
  assert.ok((await buyItem(deps(ub, db), many("ota", 3))).ok);
  // a later single buy, at a new price
  const dearer: Catalog = { ...DEFAULT_CATALOG, items: DEFAULT_CATALOG.items.map((i) => (i.key === "ota" ? { ...i, price: 18_000 } : i)) };
  const later = new Date(NOW.getTime() + 60_000);
  assert.ok((await buyItem(deps(ub, db, { catalog: dearer, now: () => later }), buyReq("ota", "99999999-2222-3333-4444-555555555555"))).ok);
  assert.equal(ub.cash, 37_000);
  assert.deepEqual(refundViews([held1("ota", 4)], await db.sitePurchases(), []), [{ key: "ota", label: "OTA", count: 4, price: 18_000 }]);
  const paid: number[] = [];
  for (const [i, amount] of [18_000, 15_000, 15_000, 15_000].entries()) {
    const r = await refundItem(deps(ub, db, { catalog: dearer }), rReq("ota", `cccccccc-2222-3333-4444-00000000000${i}`, amount));
    assert.ok(r.ok, r.ok ? "" : r.error);
    paid.push(r.price);
  }
  assert.deepEqual(paid, [18_000, 15_000, 15_000, 15_000]);
  assert.equal(ub.cash, 100_000);
  assert.equal(ub.inv[0].quantity, 0);
  const none = await refundItem(deps(ub, db), rReq("ota"));
  assert.ok(!none.ok && none.code === "not_refundable");
});

test("several: after one is used, the others are refunded and no more; a used one is paid back by its own unit", async () => {
  const ub = new FakeUb(45_000, STORE, []), db = new FakeDb();
  assert.ok((await buyItem(deps(ub, db), many("ota", 3))).ok);
  ub.inv[0].quantity = 2;
  db.history.uses = [use("ota", "2026-12-01T13:00:00.000Z")];
  for (let i = 0; i < 2; i++) assert.ok((await refundItem(deps(ub, db), rReq("ota", `dddddddd-2222-3333-4444-00000000000${i}`))).ok);
  assert.equal(ub.cash, 30_000);
  ub.inv[0].quantity = 5; // others from UnbelievaBoat's own store
  const third = await refundItem(deps(ub, db), rReq("ota"));
  assert.ok(!third.ok && third.code === "not_refundable");
  // the applied use's refund (lib/refunds) finds the one unit that paid for it
  const paidBy = purchaseForUse({ itemKey: "ota", usedAt: "2026-12-01T13:00:00.000Z" }, db.history.uses, await db.sitePurchases());
  assert.equal(paidBy?.amount, 15_000);
  assert.equal(paidBy?.qty, 1);
});

test("the store page's rows say how many can be bought, and why when a limit is what stops it", () => {
  const base = { held: [], items: STORE, invOk: true, purchases: [], usesList: [], balance: 100_000, buyReady: true, needsAccess: false, blocked: false, starts: STARTS, now: NOW, catalogOk: true };
  const row = (o: Partial<Parameters<typeof catalogFor>[0]> = {}) => catalogFor({ ...base, ...o }).find((r) => r.key === "ota")!;
  assert.deepEqual([row().most, row().mostWhy], [6, undefined]);
  const two = row({ catalog: limited(2) });
  assert.deepEqual([two.most, two.mostWhy], [2, "You can buy 2 more this season (the ota limit is 2 per season)."]);
  assert.deepEqual([row({ catalog: limited(9), balance: 31_000 }).most, row({ catalog: limited(9), balance: 31_000 }).mostWhy], [2, undefined]);
  assert.equal(row({ balance: null }).most, MAX_UNITS);
  assert.deepEqual([row({ balance: 100 }).blocked, row({ balance: 100 }).most], ["Not enough Tickets", undefined]);
  assert.equal(row({ catalog: limited(1), purchases: [bought("ota", "2026-11-20T12:00:00Z")] }).blocked, "Only one ota per season, and you've already bought one.");
});

test("the picker holds a whole number from 1 to what fits", () => {
  assert.deepEqual(["", "0", "-2", "1", "2.9", "3", "9", "abc"].map((v) => clampQty(v, 3)), [1, 1, 1, 1, 2, 3, 3, 1]);
});

test("the admins' list says how many a stuck purchase of several is", async () => {
  let selected = "";
  const row = (qty: number) => ({ message_id: `site:${RID}`, discord_user_id: ME, item_key: "ota", raw_name: "OTA", qty, bought_at: "2026-11-20T12:00:00Z", review_note: "x", refund_state: null, refund_request_id: null });
  const client = (data: unknown[]) => (() => ({ from: (table: string) => {
    const chain: Record<string, unknown> = new Proxy({}, { get: (_t, k) => {
      if (k === "then") return (ok: (v: unknown) => void) => ok({ data: table === "store_purchases" ? data : [], error: null });
      return (...args: string[]) => { if (k === "select" && table === "store_purchases") selected = args[0]; return chain; };
    } });
    return chain;
  } })) as unknown as Parameters<typeof loadReview>[2];
  const setup = { lg: { id: "league-1", slug: "lg", settings: {} }, cfg: {}, starts: [] } as unknown as Setup;
  assert.equal((await loadReview(setup, null, client([row(3)])))![0].item, "3 x OTA");
  assert.match(selected, /\bqty\b/);
  assert.equal((await loadReview(setup, null, client([row(1)])))![0].item, "OTA");
});

test("a unit split is one upsert of every row, on the purchase's own key", async () => {
  const calls: { rows: Record<string, unknown>[]; options: unknown }[] = [];
  let error: { message: string } | null = null;
  const client = (() => ({ from: (table: string) => ({ upsert: async (rows: Record<string, unknown>[], options: unknown) => { assert.equal(table, "store_purchases"); calls.push({ rows, options }); return { error }; } }) })) as unknown as Parameters<typeof siteDb>[1];
  const unit = (messageId: string): PurchaseRow => ({ messageId, discordUserId: ME, itemKey: "ota", rawName: "OTA", qty: 1, amount: 15_000, boughtAt: NOW.toISOString(), needsReview: false, reviewNote: null });
  const db = siteDb("league-1", client);
  assert.equal(await db.splitPurchase!([unit("site:a"), unit("site:a--2")]), true);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].options, { onConflict: "league_id,message_id" });
  assert.deepEqual(calls[0].rows.map((r) => [r.league_id, r.message_id, r.qty, r.amount, r.needs_review, r.review_note]), [["league-1", "site:a", 1, 15_000, false, null], ["league-1", "site:a--2", 1, 15_000, false, null]]);
  error = { message: "down" };
  const real = console.error;
  console.error = () => {};
  try { assert.equal(await db.splitPurchase!([unit("site:a")]), false); } finally { console.error = real; }
});

test("a free item with the balance below zero is refused, one or several, as before", async () => {
  const catalog = siteCatalog({ price: 0 });
  for (const quantity of [1, 2]) {
    const ub = new FakeUb(-5, [], []), db = new FakeDb();
    const r = await buyItem(deps(ub, db, { catalog }), many("c_camp", quantity));
    assert.ok(!r.ok && r.code === "funds");
    assert.deepEqual(moves(ub), [], "refused before the charge");
    assert.equal(db.purchaseRows.length, 0);
  }
  assert.ok((await buyItem(deps(new FakeUb(0, [], []), new FakeDb(), { catalog }), many("c_camp", 3))).ok);
});

test("several: the read after an answered add is tried once more when it fails, and the failure is logged", async () => {
  // n 1 is the read before the charge, n 2 the first read after the add
  const down = (from: number, to: number): Fault => (op, n) => (op === "inventory" && n >= from && n <= to ? new UbError(500, "server", "gateway timed out") : undefined);
  const logs: string[] = [];
  const ub = new FakeUb(50_000, STORE, [], down(2, 2)), db = new FakeDb();
  const r = await buyItem(deps(ub, db, { log: (m) => logs.push(m) }), many("ota", 3));
  assert.ok(r.ok, r.ok ? "" : r.error);
  assert.equal(ub.counts.get("inventory"), 3);
  assert.ok(NO_ADMIN(db) && db.purchaseRows.length === 3);
  assert.ok(logs.some((l) => /couldn't read the inventory after adding/.test(l) && /gateway timed out/.test(l) && l.includes(RID)));
  // both fail: flagged, nothing given back
  const both = new FakeUb(50_000, STORE, [], down(2, 9)), flagged = new FakeDb();
  const no = await buyItem(deps(both, flagged), many("ota", 3));
  assert.ok(!no.ok && no.code === "unconfirmed");
  assert.equal(both.counts.get("inventory"), 3, "one more try, no more");
  assert.match(flagged.flags[0].note, /unreadable after/);
  assert.equal(both.cash, 5_000);
  // an add that got no answer is not read twice: it may still be landing
  const unsure = new FakeUb(50_000, STORE, [], (op, n) => (op === "addItem" ? new UbError(0, "network", "timeout") : down(2, 2)(op, n)));
  const lost = await buyItem(deps(unsure, new FakeDb()), many("ota", 3));
  assert.ok(!lost.ok && lost.code === "unconfirmed");
  assert.equal(unsure.counts.get("inventory"), 2);
});

test("several: a limit that has no room refuses several with its own code, so the page lets the quantity change", async () => {
  const ub = new FakeUb(100_000, STORE, []);
  const some = await buyItem(deps(ub, new FakeDb(), { catalog: limited(2) }), many("ota", 3));
  assert.ok(!some.ok && some.code === "room" && httpStatus(some.code) === 409);
  const full = new FakeDb({ purchases: [bought("ota", "2026-11-20T12:00:00Z")] });
  const none = await buyItem(deps(ub, full, { catalog: limited(1) }), many("ota", 2));
  assert.ok(!none.ok && none.code === "room");
  const one = await buyItem(deps(ub, full, { catalog: limited(1) }), many("ota", 1));
  assert.ok(!one.ok && one.code === "limit", "one is refused as before");
});

test("several: room over two seasons isn't called \"this season\"", () => {
  const when = { starts: STARTS, now: new Date("2026-11-15T14:00:00.000Z") }; // season 3's start day: 2 for season 2 and 2 for season 3
  assert.equal(buyRoom("ota", [], [], 0, limited(2), when, 10).block, "You can buy 4 more (the ota limit is 2 per season).");
  // what is left is all in one season: said as before
  assert.equal(buyRoom("ota", [bought("ota", "2026-10-01T12:00:00Z"), bought("ota", "2026-10-02T12:00:00Z")], [], 0, limited(2), when, 10).block, "You can buy 2 more this season (the ota limit is 2 per season).");
  assert.equal(buyRoom("ota", [], [], 0, limited(2), { starts: STARTS, now: NOW }, 10).block, "You can buy 2 more this season (the ota limit is 2 per season).");
});

// ---------- the quantity gets from each route to the buy, and into its one notice ----------

/** The buy routes over fakes: what was announced, and the buy itself. */
function routes() {
  const ub = new FakeUb(50_000, STORE, []), db = new FakeDb(), notices: PurchaseNotice[] = [], waiting: Promise<unknown>[] = [];
  const setup = { lg: { id: "league-1", slug: "lg", settings: {} }, cfg: {}, starts: STARTS } as unknown as Setup;
  const ports: BuyPorts = {
    who: async () => ({ ok: true, setup, userId: "user-1", discordId: ME }),
    catalog: async () => ({ ok: true, catalog: DEFAULT_CATALOG, version: 0 }) as unknown as Awaited<ReturnType<BuyPorts["catalog"]>>,
    deps: () => deps(ub, db),
    announce: async (n) => { notices.push(n); return true; },
    after: (work) => { waiting.push(work()); },
  };
  return { ub, db, setup, ports, notices, done: () => Promise.all(waiting) };
}

test("the site's buy and /store buy both pass the quantity on, and post one notice of all of it", async () => {
  for (const via of ["site", "discord"] as const) {
    const t = routes();
    const reply = via === "site"
      ? await siteBuy("lg", { itemKey: "ota", requestId: RID, price: 15_000, quantity: 3 }, t.ports)
      : await discordBuy({ setup: t.setup, userId: "user-1", discordId: ME, team: null, players: [] }, "ota", RID, 15_000, 3, t.ports);
    await t.done();
    assert.equal(reply.status, 200, `${via}: ${String(reply.body.error)}`);
    assert.deepEqual([reply.body.qty, reply.body.price, reply.body.balance], [3, 45_000, 5_000], via);
    assert.deepEqual(t.notices.map((n) => [n.leagueId, n.discordId, n.itemKey, n.qty, n.price]), [["league-1", ME, "ota", 3, 45_000]], via);
    assert.equal(t.ub.cash, 5_000, via);
    assert.equal(t.db.purchaseRows.length, 3, via);
  }
});

test("a route given no quantity buys one", async () => {
  const t = routes();
  const reply = await siteBuy("lg", { itemKey: "ota", requestId: RID, price: 15_000 }, t.ports);
  await t.done();
  assert.equal(reply.status, 200);
  assert.ok(!("qty" in reply.body));
  assert.deepEqual(t.notices.map((n) => [n.qty, n.price]), [[1, 15_000]]);
});
