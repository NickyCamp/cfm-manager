// The site's store: who an item can be used on, the limits, matching UnbelievaBoat's store, and buying/using with a fake UnbelievaBoat
// and a fake database (refund on failure, permission errors, double taps). Pure checks: no network, no database; all ids are made up.
import { test } from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_SEASON_STARTS, ITEM_BY_KEY } from "../src/lib/store/items";
import { applyPending, checkUse, eligiblePlayers, kindOfUse, type PendingUse, type PlayerInfo } from "../src/lib/store/eligibility";
import { buyBlock, limitRows, limitErrorForUse } from "../src/lib/store/limits";
import { heldRows, isCarriedName, storeItemFor, type UbHeld, type UbItem } from "../src/lib/store/catalog";
import { buyItem, httpStatus, oneAtATime, StoreUnavailable, consumeItem, type Deps, type PurchaseRow, type StoreDb, type UseRow } from "../src/lib/store/actions";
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
  async balance() { this.step("balance"); return this.cash; }
  async adjust(_id: string, delta: number, reason: string) { this.log.push(`reason:${reason}`); this.step(`adjust${delta < 0 ? "-" : "+"}`); this.cash += delta; return this.cash; }
  async storeItems() { this.step("storeItems"); return this.items; }
  async inventory() { this.step("inventory"); return this.inv.map((i) => ({ ...i })); }
  async addItem(_id: string, itemId: string) { this.step("addItem"); const h = this.inv.find((i) => i.itemId === itemId); if (h) h.quantity++; else this.inv.push({ itemId, name: this.items.find((i) => i.id === itemId)!.name, quantity: 1 }); }
  async removeItem(_id: string, itemId: string, qty: number) { this.step("removeItem"); const h = this.inv.find((i) => i.itemId === itemId); if (h) h.quantity -= qty; }
}
class FakeDb implements StoreDb {
  purchaseRows: PurchaseRow[] = [];
  useRows: UseRow[] = [];
  down = false;
  constructor(public history: { purchases?: StoredPurchase[]; uses?: StoredUse[]; pending?: PendingUse[] } = {}) {}
  private check() { if (this.down) throw new StoreUnavailable("The store isn't ready yet (a database update hasn't been applied). Tell an admin."); }
  async purchases() { this.check(); return this.history.purchases || []; }
  async uses() { this.check(); return this.history.uses || []; }
  async pending() { this.check(); return this.history.pending || []; }
  async addPurchase(row: PurchaseRow) { this.check(); if (this.purchaseRows.some((r) => r.messageId === row.messageId)) return "duplicate" as const; this.purchaseRows.push(row); return "ok" as const; }
  async addUse(row: UseRow) { this.check(); if (this.useRows.some((r) => r.messageId === row.messageId)) return "duplicate" as const; this.useRows.push(row); return "ok" as const; }
  async drop(kind: "purchase" | "use", id: string) { if (kind === "purchase") this.purchaseRows = this.purchaseRows.filter((r) => r.messageId !== id); else this.useRows = this.useRows.filter((r) => r.messageId !== id); }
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
  assert.deepEqual({ ...db.purchaseRows[0] }, { messageId: `site:${RID}`, discordUserId: ME, itemKey: "ota", rawName: "OTA", qty: 1, amount: 15000, boughtAt: NOW.toISOString() });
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

test("buy: the refund fails too: the member is told not to retry, and the log has it", async () => {
  const logs: string[] = [];
  const ub = new FakeUb(20000, STORE, [], (op) => (op === "addItem" ? new UbError(500, "server", "x") : op === "adjust+" ? new UbError(500, "server", "y") : undefined));
  // the add "maybe went through" (500) but the inventory doesn't show it, so it counts as not added
  const db = new FakeDb();
  const r = await buyItem(deps(ub, db, { log: (m) => logs.push(m) }), buyReq("ota"));
  assert.ok(!r.ok && r.code === "refund_failed" && /tell an admin/i.test(r.error));
  assert.equal(db.purchaseRows.length, 0);
  assert.ok(logs.some((l) => /refund for request/.test(l)));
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

test("buy: a timeout on the charge is settled by looking at the balance", async () => {
  // it went through
  const ub1 = new FakeUb(20000, STORE, []);
  const orig = ub1.adjust.bind(ub1);
  ub1.adjust = async (id, d, why) => { await orig(id, d, why).catch(() => undefined); throw new UbError(0, "network", "timeout"); };
  const r1 = await buyItem(deps(ub1, new FakeDb()), buyReq("ota"));
  assert.ok(r1.ok, "the balance dropped, so the charge counts");
  assert.equal(ub1.inv.length, 1);
  // it didn't
  const ub2 = new FakeUb(20000, STORE, [], (op) => (op === "adjust-" ? new UbError(0, "network", "timeout") : undefined));
  const db2 = new FakeDb();
  const r2 = await buyItem(deps(ub2, db2), buyReq("ota"));
  assert.ok(!r2.ok);
  assert.equal(ub2.cash, 20000);
  assert.equal(ub2.inv.length, 0, "no item without a charge");
  assert.equal(db2.purchaseRows.length, 0);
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

test("one at a time per member", async () => {
  const order: string[] = [];
  const slow = (name: string, ms: number) => oneAtATime("k", async () => { order.push(`${name}-start`); await new Promise((r) => setTimeout(r, ms)); order.push(`${name}-end`); });
  await Promise.all([slow("a", 20), slow("b", 1)]);
  assert.deepEqual(order, ["a-start", "a-end", "b-start", "b-end"]);
});
