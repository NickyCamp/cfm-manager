// Items a commissioner adds to the store (phase 3): bought with Tickets, held on the site (never in UnbelievaBoat), used, refunded and
// cancelled like built-in ones. Pure checks against a fake UnbelievaBoat and a fake database; every id and name is made up.
import { test } from "node:test";
import assert from "node:assert/strict";
import type { SupabaseClient } from "@supabase/supabase-js";
import { DEFAULT_CATALOG } from "../src/lib/store/catalogDoc/defaults";
import { saveCatalog } from "../src/lib/store/catalogDoc/db";
import { parseCatalog } from "../src/lib/store/catalogDoc/parse";
import type { Catalog, CatalogItem, ItemEffect } from "../src/lib/store/catalogDoc/types";
import { buyItem, consumeItem, refundItem, StoreUnavailable, type Deps, type PurchaseRow, type StoreDb, type UseRow } from "../src/lib/store/actions";
import { cancelUse, type QueueDb } from "../src/lib/store/queue";
import type { QueueRow } from "../src/lib/store/queueText";
import { siteHeld } from "../src/lib/store/siteHeld";
import { refundViews, type SitePurchase } from "../src/lib/store/refund";
import { limitRows } from "../src/lib/store/limits";
import { planDev, planOtas, runSteps } from "../src/lib/store/plan";
import { resolveReview, type ResolveDb } from "../src/lib/store/resolve";
import { catalogFor } from "../src/lib/store/site";
import { buildStoreInfo } from "../src/lib/store/info";
import { chartColumns } from "../src/lib/discord/storeTrackerImage";
import { buildReport } from "../src/lib/store/report";
import { addedKeys, addItem, keyTaken, newItemKey, removeItem, resetToBuiltIn } from "../src/components/league/store/catalogEdit";
import { putStoreCatalog, type CatalogApiDeps } from "../src/lib/store/catalogApi";
import { DEFAULT_SEASON_STARTS } from "../src/lib/store/items";
import type { PlayerInfo } from "../src/lib/store/eligibility";
import { UbError, type UbPort } from "../src/lib/store/ub";
import { storeAutocomplete, storeCmd, type StoreEnv, type StorePort } from "../src/lib/discord/storeCommands";
import type { Interaction } from "../src/lib/discord/handlers";
import type { DiscordWho, HeldView } from "../src/lib/store/site";

const ME = "100000000000000001";
const STARTS = DEFAULT_SEASON_STARTS;
const NOW = new Date("2026-12-01T12:00:00.000Z"); // season 3
const rid = (n: number) => `11111111-2222-3333-4444-${String(n).padStart(12, "0")}`;
const player = (id: number, pos: string, dev: number, ratings: Record<string, number> = {}): PlayerInfo => ({ id, name: `Player ${id}`, pos, dev, ratings });
const ROSTER = new Map([player(1, "WR", 0, { AWR: 70, MCV: 60 }), player(2, "CB", 0, { AWR: 65 })].map((p) => [p.id, p] as const));

const item = (key: string, label: string, effect: ItemEffect, over: Partial<CatalogItem> = {}): CatalogItem =>
  ({ key, label, group: "training", price: 1_000, enabled: true, archived: false, order: 100, holding: "site", refundable: true, effect, ...over });
const POINTS: ItemEffect = { kind: "points", points: 3, perAttribute: null, maxPlayers: 2, attributes: "ota", positions: null, seasonCap: true };
const MINE: CatalogItem[] = [
  item("c_camp", "Camp Day", POINTS),
  item("c_legs", "Leg Day", { kind: "fixed", choices: [{ key: "a", label: "+1 Speed", add: { SPD: 1 } }] }, { order: 101 }),
  item("c_star", "Star Maker", { kind: "dev", from: ["N"], positions: null, excludePositions: null }, { order: 102 }),
  item("c_shout", "Shout Out", { kind: "manual", text: "Post a shout-out", note: true }, { order: 103 }),
];
function changed(edit: (c: Catalog) => void = () => {}): Catalog {
  const c = structuredClone(DEFAULT_CATALOG);
  c.items.push(...structuredClone(MINE));
  edit(c);
  const parsed = parseCatalog(c);
  assert.ok(parsed.ok, parsed.ok ? "" : parsed.errors.join(" "));
  return parsed.catalog;
}
const CATALOG = changed();

/** Tickets, and UnbelievaBoat's item calls, which a site-held item must never reach. */
class Ub implements UbPort {
  calls: string[] = [];
  down = false;
  constructor(public cash = 100_000, public items = [{ id: "u-ota", name: "OTA", price: 15_000 }], public inv: { itemId: string; name: string; quantity: number }[] = []) {}
  async balance() { return this.cash; }
  async adjust(_id: string, amount: number) { this.cash += amount; this.calls.push(`adjust ${amount}`); return this.cash; }
  async storeItems() { this.calls.push("storeItems"); if (this.down) throw new UbError(0, "network", "down"); return this.items; }
  async inventory() { this.calls.push("inventory"); if (this.down) throw new UbError(0, "network", "down"); return this.inv.map((i) => ({ ...i })); }
  async addItem(_id: string, itemId: string) { this.calls.push(`add ${itemId}`); this.inv.push({ itemId, name: "OTA", quantity: 1 }); }
  async removeItem(_id: string, itemId: string) { this.calls.push(`remove ${itemId}`); const r = this.inv.find((i) => i.itemId === itemId)!; r.quantity--; }
  itemCalls = () => this.calls.filter((c) => !c.startsWith("adjust"));
}

type P = PurchaseRow & { refundState: "refunding" | "refunded" | null; refundRequestId: string | null };
type U = Omit<UseRow, "status"> & { status: string };
/** store_purchases and store_uses as the real reads see them: refunded purchases and cancelled uses don't count. */
function fakeDb(o: { siteBroken?: boolean } = {}) {
  const P: P[] = [], U: U[] = [];
  const db: StoreDb = {
    purchases: async () => P.filter((p) => p.refundState == null).map((p) => ({ discordUserId: p.discordUserId, itemKey: p.itemKey, rawName: p.rawName, qty: p.qty, amount: p.amount, priceMismatch: false, boughtAt: p.boughtAt })),
    uses: async () => U.filter((u) => u.status !== "cancelled" && u.status !== "cancelling"),
    pending: async () => [],
    applied: async () => [],
    addPurchase: async (row) => { if (P.some((p) => p.messageId === row.messageId)) return "duplicate"; P.push({ ...row, refundState: null, refundRequestId: null }); return "ok"; },
    addUse: async (row) => { if (U.some((u) => u.messageId === row.messageId)) return "duplicate"; U.push({ ...row }); return "ok"; },
    exists: async (kind, id) => (kind === "purchase" ? P : U).some((r) => r.messageId === id),
    drop: async (kind, id) => { const list: { messageId: string }[] = kind === "purchase" ? P : U; const i = list.findIndex((r) => r.messageId === id); if (i >= 0) list.splice(i, 1); return true; },
    clearFlag: async (kind, id) => { const r = (kind === "purchase" ? P : U).find((x) => x.messageId === id)!; r.needsReview = false; r.reviewNote = null; return true; },
    blocked: async (_d, except) => [...P, ...U].some((r) => r.needsReview && r.messageId !== except),
    flag: async (kind, id, note) => { const r = (kind === "purchase" ? P : U).find((x) => x.messageId === id)!; r.needsReview = true; r.reviewNote = note; return true; },
    lock: async () => "ok",
    unlock: async () => {},
    sitePurchases: async (): Promise<SitePurchase[]> => {
      if (o.siteBroken) throw new StoreUnavailable("The store isn't ready yet (a database update hasn't been applied). Tell an admin.");
      return P.map((p) => ({ messageId: p.messageId, itemKey: p.itemKey, rawName: p.rawName, qty: p.qty, amount: p.amount, boughtAt: p.boughtAt, needsReview: p.needsReview, reviewNote: p.reviewNote, refundState: p.refundState, refundRequestId: p.refundRequestId }));
    },
    claimRefund: async (id, ref) => { const p = P.find((x) => x.messageId === id)!; if (p.refundState || p.needsReview) return false; Object.assign(p, { refundState: "refunding", refundRequestId: ref, needsReview: true }); return true; },
    releaseRefund: async (id) => { Object.assign(P.find((x) => x.messageId === id)!, { refundState: null, refundRequestId: null, needsReview: false }); return true; },
    finishRefund: async (id) => { Object.assign(P.find((x) => x.messageId === id)!, { refundState: "refunded", needsReview: false, reviewNote: null }); return true; },
  };
  return { db, P, U };
}
const deps = (ub: Ub, db: StoreDb, catalog: Catalog = CATALOG): Deps => ({ ub, db, starts: STARTS, now: () => NOW, catalog });
const held = (f: ReturnType<typeof fakeDb>, catalog = CATALOG) => Promise.all([f.db.sitePurchases(ME), f.db.uses(ME)]).then(([p, u]) => siteHeld(p, u, catalog).map((h) => [h.key, h.qty]));

const USES: { key: string; req: Partial<Parameters<typeof consumeItem>[1]> }[] = [
  { key: "c_camp", req: { players: [{ id: 1, add: { AWR: 2 } }, { id: 2, add: { AWR: 1 } }] } },
  { key: "c_legs", req: { players: [{ id: 1 }] } },
  { key: "c_star", req: { players: [{ id: 1 }] } },
  { key: "c_shout", req: { players: [{ id: 1 }], note: "for the game winner" } },
];

test("a custom item of each kind is bought, held, used and refunded on the site; UnbelievaBoat's items are never touched", async () => {
  for (const [n, u] of USES.entries()) {
    const ub = new Ub(), f = fakeDb();
    const spend = (request: number) => ({ discordId: ME, requestId: rid(request), ubItemId: `site:${u.key}`, roster: ROSTER, players: [], ...u.req });
    for (const k of [0, 1]) {
      const bought = await buyItem(deps(ub, f.db), { discordId: ME, itemKey: u.key, requestId: rid(10 * n + k), expectPrice: 1_000 });
      assert.ok(bought.ok, bought.ok ? "" : bought.error);
    }
    assert.equal(ub.cash, 98_000);
    assert.deepEqual(await held(f), [[u.key, 2]]);
    const again = await buyItem(deps(ub, f.db), { discordId: ME, itemKey: u.key, requestId: rid(10 * n) });
    assert.ok(!again.ok && again.code === "duplicate", "a repeated tap charges nothing");

    const used = await consumeItem(deps(ub, f.db), spend(100 + n));
    assert.ok(used.ok, used.ok ? "" : used.error);
    assert.equal(used.key, u.key);
    assert.equal(used.details.effect?.kind, CATALOG.items.find((i) => i.key === u.key)!.effect.kind, "the use keeps what the item did");
    assert.equal(f.U[0].needsReview, false, "one write: nothing is left half done");
    assert.deepEqual(await held(f), [[u.key, 1]]);

    // one of the two is left to refund, not the used one
    const [p, us] = await Promise.all([f.db.sitePurchases(ME), f.db.uses(ME)]);
    assert.deepEqual(refundViews(siteHeld(p, us, CATALOG), p, us, CATALOG).map((r) => [r.key, r.count, r.price]), [[u.key, 1, 1_000]]);
    const back = await refundItem(deps(ub, f.db), { discordId: ME, itemKey: u.key, requestId: rid(200 + n), expectAmount: 1_000 });
    assert.ok(back.ok, back.ok ? "" : back.error);
    assert.equal(ub.cash, 99_000);
    assert.deepEqual(await held(f), []);

    const none = await refundItem(deps(ub, f.db), { discordId: ME, itemKey: u.key, requestId: rid(300 + n), expectAmount: 1_000 });
    assert.ok(!none.ok && none.code === "not_refundable", "refused once used");
    const gone = await consumeItem(deps(ub, f.db), spend(400 + n));
    assert.ok(!gone.ok && gone.code === "not_held");
    assert.equal(ub.cash, 99_000);
    assert.deepEqual(ub.itemCalls(), []);
  }
});

test("a charge that isn't confirmed gives no item until an admin says so; the admin keeps or removes it", async () => {
  const ub = new Ub(), f = fakeDb();
  ub.adjust = async () => { throw new UbError(500, "server", "boom"); };
  const r = await buyItem(deps(ub, f.db), { discordId: ME, itemKey: "c_camp", requestId: rid(1) });
  assert.ok(!r.ok && r.needsAdmin);
  assert.deepEqual(await held(f), [], "not held while it waits");

  const removed: string[] = [], resolved: string[] = [];
  const db: ResolveDb = {
    find: async () => ({ discordUserId: ME, at: "2026-11-01T00:00:00.000Z", note: f.P[0].reviewNote }),
    resolve: async (_k, id) => { resolved.push(id); await f.db.clearFlag("purchase", id); return "ok"; },
    resolveRefund: async () => "not_found",
    removePurchase: async (id) => { removed.push(id); Object.assign(f.P[0], { refundState: "refunded", needsReview: false }); return "ok"; },
  };
  const d = { userId: "admin", isAdmin: async () => true, discordId: async () => null, whoLabel: async () => "admin", db, now: () => NOW };
  assert.equal((await resolveReview(d, { kind: "purchase", requestId: rid(1), outcome: "removed" })).status, 200);
  assert.deepEqual([removed, resolved, await held(f)], [[`site:${rid(1)}`], [], []]);
  // an UnbelievaBoat item's purchase that never happened can be removed too, so it counts in no limit or total
  db.find = async () => ({ discordUserId: ME, at: "2026-11-01T00:00:00.000Z", note: null });
  assert.equal((await resolveReview(d, { kind: "purchase", requestId: rid(2), outcome: "removed" })).status, 200);
  assert.deepEqual(removed, [`site:${rid(1)}`, `site:${rid(2)}`]);
  // without the removal the database offers, it isn't understood
  delete db.removePurchase;
  assert.equal((await resolveReview(d, { kind: "purchase", requestId: rid(2), outcome: "removed" })).status, 400);
  assert.equal((await resolveReview(d, { kind: "use", requestId: rid(1), outcome: "removed" })).status, 400);
});

test("a refund credits nothing when the item was used after it was claimed", async () => {
  const ub = new Ub(), f = fakeDb();
  assert.ok((await buyItem(deps(ub, f.db), { discordId: ME, itemKey: "c_legs", requestId: rid(1) })).ok);
  const claim = f.db.claimRefund;
  f.db.claimRefund = async (...a) => {
    const got = await claim(...a);
    f.U.push({ messageId: "site:late", discordUserId: ME, itemKey: "c_legs", rawName: "Leg Day", qty: 1, carried: false, usedAt: NOW.toISOString(), details: { players: [] }, status: "pending", needsReview: false, reviewNote: null });
    return got;
  };
  const r = await refundItem(deps(ub, f.db), { discordId: ME, itemKey: "c_legs", requestId: rid(2), expectAmount: 1_000 });
  assert.ok(!r.ok);
  assert.equal(ub.cash, 99_000, "no Tickets for a used item");
  assert.equal(f.P[0].refundState, null);
});

test("if the site's records of what is held can't be read, custom items stop and built-in ones carry on", async () => {
  const ub = new Ub(), f = fakeDb({ siteBroken: true });
  const custom = await buyItem(deps(ub, f.db), { discordId: ME, itemKey: "c_camp", requestId: rid(1) });
  assert.ok(!custom.ok && custom.code === "unavailable" && /isn't ready/.test(custom.error));
  assert.deepEqual([ub.cash, f.P.length], [100_000, 0]);
  const builtin = await buyItem(deps(ub, f.db), { discordId: ME, itemKey: "ota", requestId: rid(2) });
  assert.ok(builtin.ok, builtin.ok ? "" : builtin.error);
  const used = await consumeItem(deps(ub, f.db), { discordId: ME, requestId: rid(3), ubItemId: "u-ota", roster: ROSTER, players: [{ id: 1, add: { AWR: 4, MCV: 3 } }] });
  assert.ok(used.ok, used.ok ? "" : used.error);

  // the page: the built-in rows stay buyable
  const rows = catalogFor({ held: [], items: ub.items, invOk: true, purchases: [], usesList: [], balance: 100_000, buyReady: true, needsAccess: false, blocked: false, starts: STARTS, now: NOW, catalog: CATALOG, catalogOk: true, siteReady: false });
  assert.equal(rows.find((r) => r.key === "ota")!.blocked, undefined);
  assert.equal(rows.find((r) => r.key === "c_camp")!.blocked, "Not available right now");
});

test("custom items are listed for sale without UnbelievaBoat's store or inventory", () => {
  const base = { held: [], items: null, invOk: false, purchases: [], usesList: [], buyReady: false, needsAccess: true, blocked: false, starts: STARTS, now: NOW, catalog: CATALOG, catalogOk: true, siteReady: true };
  const rows = catalogFor({ ...base, balance: 100_000 });
  assert.equal(rows.find((r) => r.key === "c_camp")!.blocked, undefined);
  assert.ok(rows.find((r) => r.key === "ota")!.blocked);
  assert.equal(catalogFor({ ...base, balance: 500 }).find((r) => r.key === "c_camp")!.blocked, "Not enough Tickets");
});

test("a limit counting what is held counts site items and UnbelievaBoat items together", async () => {
  const shared = changed((c) => {
    c.items.push(item("c_pass", "Cut Pass", { kind: "manual", text: "Waive a penalty", note: false }, { group: "cap", order: 104 }));
    c.limits.find((l) => l.id === "amnesty")!.keys.push("c_pass");
  });
  const amnesty = DEFAULT_CATALOG.limits.find((l) => l.id === "amnesty")!.keys[0];
  // one held in UnbelievaBoat stops the custom one
  const ub = new Ub(100_000, [{ id: "u-am", name: DEFAULT_CATALOG.items.find((i) => i.key === amnesty)!.label, price: 1 }], [{ itemId: "u-am", name: DEFAULT_CATALOG.items.find((i) => i.key === amnesty)!.label, quantity: 1 }]);
  const a = await buyItem(deps(ub, fakeDb().db, shared), { discordId: ME, itemKey: "c_pass", requestId: rid(1) });
  assert.ok(!a.ok && a.code === "limit", a.ok ? "bought" : a.error);
  // and a held custom one stops the UnbelievaBoat one, even bought before the cycle began
  const cycle = { ...shared, cycleStart: "2026-11-01T05:00:00.000Z" };
  const f = fakeDb(), bare = new Ub(100_000, ub.items);
  f.P.push({ messageId: "site:old", discordUserId: ME, itemKey: "c_pass", rawName: "Cut Pass", qty: 1, amount: 1_000, boughtAt: "2026-10-01T00:00:00.000Z", needsReview: false, reviewNote: null, refundState: null, refundRequestId: null });
  const b = await buyItem(deps(bare, f.db, cycle), { discordId: ME, itemKey: amnesty, requestId: rid(2) });
  assert.ok(!b.ok && b.code === "limit" && /inventory/.test(b.error), b.ok ? "bought" : b.error);
  assert.equal(limitRows(STARTS, NOW, [], shared).rows.length > 0, true);
});

test("cancelling a custom item's use gives it back without UnbelievaBoat", async () => {
  const ub = new Ub(), f = fakeDb();
  assert.ok((await buyItem(deps(ub, f.db), { discordId: ME, itemKey: "c_legs", requestId: rid(1) })).ok);
  assert.ok((await consumeItem(deps(ub, f.db), { discordId: ME, requestId: rid(2), ubItemId: "site:c_legs", roster: ROSTER, players: [{ id: 1 }] })).ok);
  assert.deepEqual(await held(f), []);
  const row = (): QueueRow => { const u = f.U[0]; return { messageId: u.messageId, discordUserId: ME, itemKey: u.itemKey, rawName: u.rawName, status: u.status, needsReview: u.needsReview, reviewNote: u.reviewNote } as unknown as QueueRow; };
  const db: QueueDb = {
    lock: f.db.lock, unlock: f.db.unlock, blocked: f.db.blocked,
    get: async () => row(),
    markApplied: async () => false,
    claimCancel: async (_id, note) => { Object.assign(f.U[0], { status: "cancelling", needsReview: true, reviewNote: note }); return "ok"; },
    releaseCancel: async () => true,
    finishCancel: async (_id, _by, _at, note) => { Object.assign(f.U[0], { status: "cancelled", needsReview: false, reviewNote: note }); return true; },
    flagCancel: async () => true,
  };
  ub.calls.length = 0;
  // even with the catalog unreadable (the built-in one is passed): the key says where it is held
  const r = await cancelUse({ ub, db, now: () => NOW, catalog: DEFAULT_CATALOG }, { requestId: rid(2), by: "admin" });
  assert.ok(r.ok, r.ok ? "" : r.error);
  assert.deepEqual(ub.calls, []);
  assert.deepEqual(await held(f), [["c_legs", 1]]);
});

test("the calculator plans with custom OTAs and dev upgrades", () => {
  const cheap = changed((c) => { c.items.find((i) => i.key === "c_camp")!.price = 10; });
  const plan = planOtas({ position: "WR", ratings: { AWR: 70 }, increases: { AWR: 3 }, season: 3, catalog: cheap });
  assert.deepEqual(plan.blockers, []);
  assert.deepEqual(plan.buy.map((b) => [b.key as string, b.qty]), [["c_camp", 1]]);
  const dev = planDev({ player: player(1, "WR", 0), to: 1, held: { c_star: 1 }, catalog: CATALOG });
  assert.deepEqual(dev.steps.map((s) => [s.key, s.fromHeld]), [["c_star", true]]);
  const run = runSteps(plan.items, dev.steps, [{ itemId: "site:c_star", name: "Star Maker", qty: 1, key: "c_star", carried: false }], { c_camp: "site:c_camp" });
  assert.deepEqual(run.steps.map((s) => [s.ubItemId, s.buy]), [["site:c_camp", true], ["site:c_star", false]]);
});

test("a catalog with many custom OTAs still plans quickly", () => {
  const many = changed((c) => { for (let i = 0; i < 40; i++) c.items.push(item(`c_x${i}`, `Extra ${i}`, { ...POINTS, points: 2 + (i % 9) } as ItemEffect, { price: 500 + i * 37, order: 200 + i })); });
  const t = Date.now();
  const plan = planOtas({ position: "LT", ratings: { AWR: 40, STR: 40, PBK: 40, RBK: 40 }, increases: { AWR: 30, PBK: 30, RBK: 30 }, season: 5, catalog: many });
  assert.ok(Date.now() - t < 5_000, `took ${Date.now() - t} ms`);
  assert.deepEqual(plan.blockers, []);
});

test("the guide lists custom items; the chart gives one a column only when the season has some", () => {
  const info = buildStoreInfo(3, CATALOG);
  const shout = info.groups.flatMap((g) => g.items).find((i) => i.key === "c_shout")!;
  assert.deepEqual([shout.label, shout.price, shout.effect], ["Shout Out", 1_000, "Post a shout-out"]);
  const empty = buildReport(3, STARTS, [], [], [], CATALOG);
  assert.ok(!chartColumns(empty, CATALOG).some((i) => i.key.startsWith("c_")));
  const some = buildReport(3, STARTS, [{ discordUserId: ME, itemKey: "c_camp", rawName: "Camp Day", qty: 1, amount: 1_000, priceMismatch: false, boughtAt: NOW.toISOString() }], [], [], CATALOG);
  assert.deepEqual(chartColumns(some, CATALOG).filter((i) => i.key.startsWith("c_")).map((i) => i.key), ["c_camp"]);
});

// ---------- the catalog document ----------

test("a new item's key starts with c_, and the built-in entries don't count toward the maximums", () => {
  const bad = structuredClone(CATALOG);
  bad.items.push(item("extra", "Extra", MINE[3].effect));
  const r = parseCatalog(bad);
  assert.ok(!r.ok && r.errors.some((e) => /starts with "c_"/.test(e)));

  const full = structuredClone(DEFAULT_CATALOG);
  for (let i = 0; i < 100; i++) full.items.push(item(`c_n${i}`, `N ${i}`, MINE[3].effect, { order: 100 + i }));
  assert.ok(parseCatalog(full).ok, "a hundred of the league's own beside the built-in ones");
  full.items.push(item("c_over", "Over", MINE[3].effect));
  const over = parseCatalog(full);
  assert.ok(!over.ok && over.errors.some((e) => /at most 100 of your own/.test(e)));
});

test("adding, removing and resetting in the editor", () => {
  const key = newItemKey("Camp Day: the VERY long one!", DEFAULT_CATALOG);
  assert.ok(key.startsWith("c_") && key.length <= 16 && /^[a-z0-9_]+$/.test(key), key);
  const added = addItem(DEFAULT_CATALOG, { key: "c_camp", label: "Camp", group: "training", price: 5, kind: "manual" });
  assert.ok(parseCatalog(added).ok);
  assert.equal(newItemKey("Camp", added), "c_camp_2");
  assert.equal(removeItem(added, "ota"), added, "a built-in item can't be removed");

  const edited = changed((c) => {
    c.limits.find((l) => l.id === "amnesty")!.keys.push("c_shout");
    c.limits.push({ id: "camp", label: "Camp", keys: ["c_camp"], scope: "season", counts: "uses", limit: 1 });
    c.items.find((i) => i.key === "ota")!.price = 1;
  });
  const reset = resetToBuiltIn(edited, edited);
  assert.ok(parseCatalog(reset).ok);
  assert.equal(reset.items.find((i) => i.key === "ota")!.price, DEFAULT_CATALOG.items.find((i) => i.key === "ota")!.price);
  assert.deepEqual(reset.items.filter((i) => i.key.startsWith("c_")).map((i) => [i.key, i.archived]), MINE.map((i) => [i.key, true]));
  assert.ok(reset.limits.find((l) => l.id === "amnesty")!.keys.includes("c_shout"));
  assert.deepEqual(reset.limits.find((l) => l.id === "camp")!.keys, ["c_camp"]);
  assert.equal(resetToBuiltIn(added, DEFAULT_CATALOG), DEFAULT_CATALOG, "one never saved just goes");
});

/** store_catalogs plus the two record tables, as far as saveCatalog reads and writes them. */
function fakeClient(saved: unknown, rows: Partial<Record<"store_purchases" | "store_uses", string[]>>, broken = false, late: string[] = []) {
  const state = { catalog: saved as unknown, version: 1, writes: 0 };
  const client = {
    from: (table: string) => ({
      select: (_c: string, o?: { head?: boolean }) => {
        const where: Record<string, unknown> = {};
        const q = {
          eq: (col: string, v: unknown) => { where[col] = v; return q; },
          maybeSingle: async () => ({ data: { catalog: state.catalog, version: state.version }, error: null }),
          then: (done: (x: unknown) => unknown) => {
            assert.ok(o?.head, "only counts are read from the record tables");
            if (broken) return done({ count: null, error: { code: "57014", message: "timeout" } });
            // `late`: bought between the look before the write and the write
            const all = [...(rows[table as "store_uses"] ?? []), ...(state.writes && table === "store_purchases" ? late : [])];
            return done({ count: all.filter((k) => k === where.item_key).length, error: null });
          },
        };
        return q;
      },
      update: (values: { catalog: unknown; version: number }) => ({ eq: () => ({ eq: (_col: string, from: number) => ({ select: async () => {
        if (from !== state.version) return { data: [], error: null };
        state.catalog = values.catalog; state.version = values.version; state.writes++;
        return { data: [{ version: values.version }], error: null };
      } }) }) }),
    }),
  };
  return { state, client: () => client as unknown as SupabaseClient };
}

const custom = (c: Catalog) => c.items.filter((i) => i.key.startsWith("c_")).map((i) => [i.key, i.archived]);
const kept = async (saved: unknown, next: Catalog, rows: Parameters<typeof fakeClient>[1], late: string[] = []) => {
  const db = fakeClient(saved, rows, false, late);
  const r = await saveCatalog("league", next, 1, "admin", db.client);
  assert.ok(r.ok, r.ok ? "" : r.error);
  assert.deepEqual(db.state.catalog, r.catalog, "the answer is what was saved");
  assert.equal(db.state.version, r.version);
  assert.ok(parseCatalog(r.catalog).ok);
  return r;
};

test("removing a bought item keeps it under Deleted with its limits; one nobody bought goes", async () => {
  const before = changed((c) => {
    c.limits.find((l) => l.id === "amnesty")!.keys.push("c_camp");
    c.limits.push({ id: "camp", label: "Camp", keys: ["c_camp"], scope: "season", counts: "uses", limit: 1 });
  });
  const next = removeItem(removeItem(before, "c_camp"), "c_legs");
  const r = await kept(before, next, { store_purchases: ["c_camp"] });
  assert.deepEqual(custom(r.catalog).sort(), [["c_camp", true], ["c_shout", false], ["c_star", false]]);
  const back = r.catalog.items.find((i) => i.key === "c_camp")!;
  assert.deepEqual([back.group, back.price, back.effect], ["training", 1_000, POINTS]);
  assert.ok(r.catalog.limits.find((l) => l.id === "amnesty")!.keys.includes("c_camp"));
  assert.ok(!r.catalog.limits.some((l) => l.id === "camp"), "a removed limit isn't brought back");
  assert.match(r.note!, /^Camp Day was bought, so it was kept under Deleted\. .*limit "Camp"/);

  // a use alone counts too, and nothing bought means nothing said
  assert.deepEqual(custom((await kept(before, next, { store_uses: ["c_legs"] })).catalog).filter(([, archived]) => archived), [["c_legs", true]]);
  assert.equal((await kept(before, next, {})).note, undefined);
});

test("its group deleted too: it lands in the first group and the save goes through", async () => {
  const before = changed((c) => { c.groups.push({ key: "extras", label: "Extras" }); c.items.find((i) => i.key === "c_camp")!.group = "extras"; });
  const next = removeItem(before, "c_camp");
  next.groups = next.groups.filter((g) => g.key !== "extras");
  const r = await kept(before, next, { store_purchases: ["c_camp"] });
  assert.equal(r.catalog.items.find((i) => i.key === "c_camp")!.group, next.groups[0].key);
});

test("starting from the built-in store, also over a document that can't be read, keeps what was bought", async () => {
  const bought = { store_purchases: ["c_camp", "c_shout"] };
  const r = await kept(CATALOG, DEFAULT_CATALOG, bought);
  assert.deepEqual(custom(r.catalog), [["c_camp", true], ["c_shout", true]]);
  assert.match(r.note!, /Camp Day and Shout Out were bought, so they were kept/);

  const broken = structuredClone(CATALOG) as unknown as { items: { key: string; effect: unknown; group: string }[] };
  broken.items.find((i) => i.key === "c_camp")!.effect = { kind: "nonsense" };
  broken.items.find((i) => i.key === "c_shout")!.group = "gone";
  const fixed = await kept(broken, DEFAULT_CATALOG, bought);
  assert.deepEqual(custom(fixed.catalog), [["c_camp", true], ["c_shout", true]]);
  assert.equal(fixed.catalog.items.find((i) => i.key === "c_camp")!.effect.kind, "manual");
  assert.match(fixed.note!, /Camp Day's settings couldn't be read/);
});

test("a purchase that slips in while the save is going brings the item back", async () => {
  const r = await kept(CATALOG, removeItem(CATALOG, "c_camp"), {}, ["c_camp"]);
  assert.equal(r.version, 3);
  assert.deepEqual(custom(r.catalog).filter(([k]) => k === "c_camp"), [["c_camp", true]]);
  assert.match(r.note!, /Camp Day was bought/);
});

test("an unreadable record saves nothing; an old version is a conflict", async () => {
  const down = fakeClient(CATALOG, {}, true);
  const d = await saveCatalog("league", removeItem(CATALOG, "c_camp"), 1, "admin", down.client);
  assert.ok(!d.ok && d.code === "unavailable");
  const stale = await saveCatalog("league", CATALOG, 7, "admin", down.client);
  assert.ok(!stale.ok && stale.code === "conflict");
  assert.equal(down.state.writes, 0);
  assert.ok((await saveCatalog("league", CATALOG, 1, "admin", down.client)).ok, "nothing removed: nothing to check");
});

test("a new item can't take a key that was used before: one the saved store has, or one somebody bought", async () => {
  // the editor: removed from the draft, the saved key is still taken, and the suggestion moves past it
  const draft = removeItem(CATALOG, "c_camp");
  assert.equal(keyTaken("c_camp", draft, CATALOG), "c_camp was used before; pick another key.");
  assert.equal(keyTaken("c_camp", CATALOG, null), "Another item has that key.");
  assert.equal(keyTaken("c_new", draft, CATALOG), null);
  assert.deepEqual(addedKeys(addItem(draft, { key: "c_new", label: "New", group: "training", price: 1, kind: "manual" }), CATALOG), ["c_new"]);
  assert.deepEqual(addedKeys(CATALOG, null), MINE.map((i) => i.key), "over a document that can't be read, every added item is new");

  // the server: a key the stored document has, on an item sent as new
  const same = fakeClient(CATALOG, {});
  const replaced = await saveCatalog("league", CATALOG, 1, "admin", same.client, ["c_camp"]);
  assert.ok(!replaced.ok && replaced.code === "invalid");
  assert.equal(replaced.error, 'Item "Camp Day": c_camp was used before; pick another key.');
  assert.equal(same.state.writes, 0);

  // a key the stored document no longer has but somebody bought, whatever the request calls new; also on the first save
  const gone = fakeClient(DEFAULT_CATALOG, { store_purchases: ["c_camp"] });
  for (const [version, added] of [[1, []], [1, ["c_camp"]], [0, []]] as const) {
    const r = await saveCatalog("league", CATALOG, version, "admin", gone.client, added);
    assert.ok(!r.ok && r.errors?.length === 1 && /c_camp was used before; pick another key/.test(r.error), r.ok ? "saved" : r.error);
  }
  assert.equal(gone.state.writes, 0);

  // never used: saved, and the items already there aren't "new"
  const free = fakeClient(DEFAULT_CATALOG, {});
  assert.ok((await saveCatalog("league", CATALOG, 1, "admin", free.client, MINE.map((i) => i.key))).ok);
  assert.ok((await saveCatalog("league", CATALOG, 2, "admin", free.client)).ok);
  const down = fakeClient(DEFAULT_CATALOG, {}, true);
  const d = await saveCatalog("league", CATALOG, 1, "admin", down.client);
  assert.ok(!d.ok && d.code === "unavailable", "unreadable records: nothing is saved");

  // the route hands the new keys on
  let got: string[] = [];
  const api: CatalogApiDeps = {
    viewer: async () => ({ userId: "u", leagueId: "l" }), isAdmin: async () => true, discordId: async () => null, refresh: () => {},
    load: async () => ({ ok: true, catalog: CATALOG, version: 1, saved: true }),
    save: async (_l, _d, _v, _by, added) => { got = added; return { ok: true, catalog: CATALOG, version: 2 }; },
  };
  assert.equal((await putStoreCatalog("tst", { catalog: CATALOG, version: 1, added: ["c_camp", 5] }, api)).status, 200);
  assert.deepEqual(got, ["c_camp"]);
});

test("an item taken out while it is being bought is refused before any Tickets move", async () => {
  const off = (edit: (i: CatalogItem) => void) => changed((c) => edit(c.items.find((i) => i.key === "c_camp")!));
  for (const [now, code] of [
    [removeItem(CATALOG, "c_camp"), "limit"], [off((i) => { i.archived = true; }), "limit"], [off((i) => { i.enabled = false; }), "limit"],
    [off((i) => { i.price = 5_000; }), "price_changed"], [null, "unavailable"],
  ] as const) {
    const ub = new Ub(), f = fakeDb();
    let rowsAtRead = -1;
    const r = await buyItem({ ...deps(ub, f.db), reload: async () => { rowsAtRead = f.P.length; return now; } }, { discordId: ME, itemKey: "c_camp", requestId: rid(1) });
    assert.ok(!r.ok && r.code === code, r.ok ? "bought" : r.error);
    assert.equal(rowsAtRead, 1, "read again after the row is written, so a save looking afterwards sees it");
    assert.deepEqual([ub.cash, f.P.length, ub.calls], [100_000, 0, []]);
  }
  const ub = new Ub(), f = fakeDb();
  assert.ok((await buyItem({ ...deps(ub, f.db), reload: async () => CATALOG }, { discordId: ME, itemKey: "c_camp", requestId: rid(1) })).ok);
});

// ---------- Discord ----------

const LONG = "c_abcdefghijklmn"; // 16 characters, the most a key can be
const BIG = changed((c) => { c.items.push(item(LONG, "Long Key OTA", POINTS, { order: 150 })); });
const SNOW = "12345678901234567890";
const who: DiscordWho = { setup: {} as DiscordWho["setup"], userId: "u", discordId: SNOW, team: { id: 1, abbr: "TST", name: "Test" }, players: [player(2_000_000_001, "WR", 0, { AWR: 70 }), player(2_000_000_002, "CB", 0, { AWR: 65 })] };
const env = (): StoreEnv => {
  const mine: HeldView = { itemId: `site:${LONG}`, name: "Long Key OTA", qty: 1, key: LONG, carried: false, label: "Long Key OTA", kind: "ota" };
  const port = {
    who: async () => ({ ok: true, who }),
    catalog: async () => BIG,
    snapshot: async () => ({ balance: 100_000, catalog: [] }),
    held: async () => ({ items: [mine] }),
    check: async () => ({ players: who.players }),
    refundables: async () => ({ ok: true, items: [{ key: LONG, label: "Long Key OTA", count: 1, price: 100_000_000 }] }),
  } as unknown as StorePort;
  return { port, newId: () => "abcdef0123456789abcdef0123456789", slugFor: async () => "tst", base: "https://site.test" };
};
const slash = (sub: string, options: { name: string; value?: string; focused?: boolean }[]): Interaction => ({
  type: 2, id: "1", application_id: "2", token: "t", guild_id: "300000000000000001", member: { user: { id: SNOW, username: "member" } },
  data: { name: "store", options: [{ type: 1, name: sub, options: options.map((o) => ({ type: 3, ...o })) }] },
});
const ids = (x: unknown): string[] => [...JSON.stringify(x).matchAll(/"custom_id":"([^"]+)"/g)].map((m) => m[1]);

test("/store offers custom items, and their buttons fit Discord's 100 characters", async () => {
  const box = await storeAutocomplete(slash("buy", [{ name: "item", value: "Long Key", focused: true }]), "tst", env(), "server");
  assert.deepEqual(box.map((c) => c.value), [LONG]);
  const mine = await storeAutocomplete(slash("use", [{ name: "item", value: "", focused: true }]), "tst", env(), "server");
  assert.deepEqual(mine.map((c) => c.value), [LONG]);
  const messages = [
    await storeCmd(slash("buy", [{ name: "item", value: LONG }]), "tst", env()),
    await storeCmd(slash("refund", [{ name: "item", value: LONG }]), "tst", env()),
    await storeCmd(slash("use", [{ name: "item", value: LONG }, { name: "player", value: "2000000001" }, { name: "ratings", value: "AWR+2" }, { name: "player2", value: "2000000002" }, { name: "ratings2", value: "AWR+1" }]), "tst", env()),
  ];
  for (const m of messages) {
    const found = ids(m).filter((id) => !id.startsWith("sx|"));
    assert.equal(found.length, 1, JSON.stringify(m));
    assert.ok(found[0].includes(LONG) && found[0].length <= 100, `${found[0]} (${found[0].length})`);
  }
});

test("with UnbelievaBoat unreadable, nobody is told they don't hold a built-in item, and the partial lists aren't kept", async () => {
  const base = env();
  let asked = 0, refunds = 0;
  const mine: HeldView = { itemId: `site:${LONG}`, name: "Long Key OTA", qty: 1, key: LONG, carried: false, label: "Long Key OTA", kind: "ota" };
  const down: StoreEnv = { ...base, port: { ...base.port,
    held: async () => { asked++; return { items: [mine], ubFailed: true }; },
    refundables: async () => { refunds++; return { ok: true, items: [{ key: LONG, label: "Long Key OTA", count: 1, price: 1_000 }], ubError: "Couldn't read your items: down" }; },
  } };
  const use = JSON.stringify(await storeCmd(slash("use", [{ name: "item", value: "ota" }, { name: "player", value: "2000000001" }, { name: "ratings", value: "AWR+4 MCV+3" }]), "tst", down));
  assert.match(use, /Couldn't read your items from UnbelievaBoat/);
  assert.doesNotMatch(use, /don't hold/);
  const refund = JSON.stringify(await storeCmd(slash("refund", [{ name: "item", value: "ota" }]), "tst", down));
  assert.match(refund, /Couldn't read your items: down/);
  assert.doesNotMatch(refund, /can't refund/);
  // the custom item still works
  assert.equal(ids(await storeCmd(slash("refund", [{ name: "item", value: LONG }]), "tst", down)).length, 2);

  asked = 0; refunds = 0;
  for (let keystroke = 0; keystroke < 2; keystroke++) {
    assert.deepEqual((await storeAutocomplete(slash("use", [{ name: "item", value: "", focused: true }]), "tst", down, "server")).map((c) => c.value), [LONG]);
    assert.deepEqual((await storeAutocomplete(slash("refund", [{ name: "item", value: "", focused: true }]), "tst", down, "server")).map((c) => c.value), [LONG]);
  }
  assert.deepEqual([asked, refunds], [2, 2], "asked again each time");
  // the site's own records unreadable: a custom item isn't called "not held" either
  const site = JSON.stringify(await storeCmd(slash("use", [{ name: "item", value: "c_camp" }, { name: "player", value: "2000000001" }, { name: "ratings", value: "AWR+1" }]), "tst",
    { ...base, port: { ...base.port, held: async () => ({ items: [], siteFailed: true }) } }));
  assert.match(site, /aren't available right now/);
});
