// The site's store: who an item can be used on, the limits, matching UnbelievaBoat's store, and buying/using with a fake UnbelievaBoat
// and a fake database (refund on failure, permission errors, double taps). Pure checks: no network, no database; all ids are made up.
import { test } from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_SEASON_STARTS, ITEM_BY_KEY } from "../src/lib/store/items";
import { applyPending, checkUse, eligiblePlayers, kindOfUse, type PendingUse, type PlayerInfo } from "../src/lib/store/eligibility";
import { buyBlock, limitRows, limitErrorForUse } from "../src/lib/store/limits";
import { heldRows, isCarriedName, storeItemFor, type UbHeld, type UbItem } from "../src/lib/store/catalog";
import { buyItem, httpStatus, oneAtATime, StoreUnavailable, consumeItem, type Deps, type PurchaseRow, type StoreDb, type UseRow } from "../src/lib/store/actions";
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
  async addItem(_id: string, itemId: string) { this.step("addItem"); const h = this.inv.find((i) => i.itemId === itemId); if (h) h.quantity++; else this.inv.push({ itemId, name: this.items.find((i) => i.id === itemId)!.name, quantity: 1 }); }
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
  constructor(public history: { purchases?: StoredPurchase[]; uses?: StoredUse[]; pending?: PendingUse[] } = {}) {}
  private check() { if (this.down) throw new StoreUnavailable("The store isn't ready yet (a database update hasn't been applied). Tell an admin."); }
  async purchases() { this.check(); return this.history.purchases || []; }
  async uses() { this.check(); return this.history.uses || []; }
  async pending() { this.check(); return this.history.pending || []; }
  async addPurchase(row: PurchaseRow) { this.check(); if (this.purchaseRows.some((r) => r.messageId === row.messageId)) return "duplicate" as const; this.purchaseRows.push(row); return "ok" as const; }
  async addUse(row: UseRow) { this.check(); if (this.useRows.some((r) => r.messageId === row.messageId)) return "duplicate" as const; this.useRows.push(row); return "ok" as const; }
  async exists(kind: "purchase" | "use", id: string) { return (kind === "purchase" ? this.purchaseRows : this.useRows).some((r) => r.messageId === id); }
  async drop(kind: "purchase" | "use", id: string) {
    if (this.dropFails) return false;
    if (kind === "purchase") this.purchaseRows = this.purchaseRows.filter((r) => r.messageId !== id); else this.useRows = this.useRows.filter((r) => r.messageId !== id);
    return true;
  }
  async blocked() { this.check(); return this.purchaseRows.some((r) => r.needsReview) || this.useRows.some((r) => r.needsReview); }
  private rowOf(kind: "purchase" | "use", id: string) { return (kind === "purchase" ? this.purchaseRows : this.useRows).find((r) => r.messageId === id); }
  async flag(kind: "purchase" | "use", id: string, note: string) {
    this.flags.push({ kind, id, note });
    const r = this.rowOf(kind, id);
    if (r) { r.needsReview = true; r.reviewNote = note; }
    return true;
  }
  async clearFlag(kind: "purchase" | "use", id: string) { const r = this.rowOf(kind, id); if (r) { r.needsReview = false; r.reviewNote = null; } return true; }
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
  assert.deepEqual(row.details, { players: [{ id: "1", name: "Player 1", position: "WR" }], add: { "1": { AWR: 3, SRR: 4 } } });
  assert.deepEqual(marks, ["use"]);
});

test("use: one OTA shared by two players is one use with each player's own points (what the calculator and /store use send)", async () => {
  const ub = new FakeUb(0, STORE, OTA_HELD), db = new FakeDb();
  const two = { players: [{ id: 1, add: { AWR: 4 } }, { id: 2, add: { AWR: 3 } }] };
  const r = await consumeItem(deps(ub, db), useReq(two));
  assert.ok(r.ok, r.ok ? "" : r.error);
  assert.equal(ub.inv[0].quantity, 0, "one item taken");
  assert.equal(db.useRows.length, 1, "one use row");
  assert.deepEqual(db.useRows[0].details, { players: [{ id: "1", name: "Player 1", position: "WR" }, { id: "2", name: "Player 2", position: "WR" }], add: { "1": { AWR: 4 }, "2": { AWR: 3 } } });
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
