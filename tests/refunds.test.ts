// Refunds of applied uses, the Super Bowl use-by, the admin unlock and the inventory tab's lines (Nick, 2026-12-25). The real database
// adapters (refundDb, siteDb, redemptionDb) run over a small in-memory client; UnbelievaBoat and Discord are fakes. No network, no
// database; every id and name is made up.
import { test } from "node:test";
import assert from "node:assert/strict";
import { postRefund, redrawRefundPosts, refundTap, type RefundPostDeps } from "../src/lib/discord/refundQueue";
import type { ComponentInteraction } from "../src/lib/discord/marketButtons";
import { applyRefund, cancelRefund, requestRefund, settleRefund, type RefundDeps } from "../src/lib/refunds/actions";
import { loadAllMemberUses, loadRefunds, refundDb, RefundsUnavailable } from "../src/lib/refunds/db";
import { grantLines, inventoryLine } from "../src/lib/refunds/inventory";
import { askProblem, purchaseForUse, refundWindow, type Asker } from "../src/lib/refunds/rules";
import { askForRefundWith, discordRefundAction, runRefundAction, siteRefunds, type RefundEnv, type RefundSiteDeps } from "../src/lib/refunds/site";
import { refundAskedText, refundCancelledText, refundCompletedMessage, refundQueueMessage, refundViewOf } from "../src/lib/refunds/text";
import { undoLines, type UndoData } from "../src/lib/refunds/undo";
import { createEvent, redeem, updateEvent, type RedemptionDb } from "../src/lib/redemptions/actions";
import { verifyApplied, type VerifyDeps } from "../src/lib/store/verifyRun";
import { redemptionCron, type CronDeps } from "../src/lib/redemptions/cron";
import { grantUseDb, loadEvents, loadRedemptions, loadSuperBowlEvents, redemptionDb, saveSuperBowlStep } from "../src/lib/redemptions/db";
import { countsAsGrantUse, holdings } from "../src/lib/redemptions/holdings";
import { DEFAULT_REDEMPTION_CATALOG } from "../src/lib/redemptions/inventory";
import { SEEN_MS, superBowlPlan, superBowlStep } from "../src/lib/redemptions/superBowl";
import { useGrant } from "../src/lib/redemptions/use";
import { redrawOtherPosts } from "../src/lib/discord/storeQueue";
import { longSnapperPlayers } from "../src/lib/league/longSnapper";
import { refundItem } from "../src/lib/store/actions";
import { siteHeld } from "../src/lib/store/siteHeld";
import { unlockItem } from "../src/lib/redemptions/unlock";
import type { RedemptionEvent, Redemption } from "../src/lib/redemptions/types";
import type { Player } from "../src/lib/league/types";
import type { UbHeld, UbItem } from "../src/lib/store/catalog";
import { DEFAULT_CATALOG } from "../src/lib/store/catalogDoc/defaults";
import { countsAsUse, loadUses } from "../src/lib/store/db";
import { VERIFY_CODES, verifyUse } from "../src/lib/store/verify";
import { RATING_KEYS } from "../src/lib/league/ratings";
import { memberStatus, viewOf, type QueueRow } from "../src/lib/store/queueText";
import { resolveDb, siteDb } from "../src/lib/store/siteDb";
import { PURCHASE_REMOVED, REFUND_NOT_DONE, type SitePurchase } from "../src/lib/store/refund";
import { UbError, type UbPort } from "../src/lib/store/ub";

const LEAGUE = "league-a";
const ME = "100000000000000001";
const OTHER = "100000000000000002";
const ADMIN = "100000000000000009";
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const USE = uuid(1), REFUND = uuid(2), REFUND2 = uuid(3), EVENT = uuid(4), OPTION = uuid(5), PICK = uuid(6), ITEM = uuid(7);
const APPLIED = "2026-12-09T12:00:00.000Z";
const NOW = new Date("2026-12-09T20:00:00.000Z");
const at = (iso: string) => new Date(iso);

type Row = Record<string, unknown>;

type DbErr = { code: string; message: string };
/** Supabase's query builder, as far as these reads and writes use it, over rows in memory. A table in `missing` isn't there; `refuse`: an
 *  error for a read of these columns (a column the database hasn't got, a timeout). */
function fakeClient(tables: Record<string, Row[]>, missing: Set<string> = new Set(), refuse?: (table: string, cols: string) => DbErr | null) {
  const clash = (table: string, rows: Row[], row: Row) => rows.some((r) => {
    if (table === "use_refunds") return r.league_id === row.league_id && (r.request_id === row.request_id || (r.status !== "cancelled" && r.use_message_id === row.use_message_id));
    if (table === "redemption_unlocks") return r.redemption_id === row.redemption_id && r.option_item_id === row.option_item_id;
    return false;
  });
  const from = (table: string) => {
    const rows = (tables[table] ??= []);
    const tests: ((r: Row) => boolean)[] = [];
    let change: Row | null = null, added: Row | null = null, window: [number, number] | null = null, cols = "";
    const sorts: { col: string; asc: boolean }[] = [];
    const run = () => {
      if (missing.has(table)) return { data: null, count: null, error: { code: "42P01", message: `relation "${table}" does not exist` } };
      const refused = !added && !change ? refuse?.(table, cols) : null;
      if (refused) return { data: null, count: null, error: refused };
      if (added) {
        if (clash(table, rows, added)) return { data: null, count: null, error: { code: "23505", message: "duplicate" } };
        rows.push(structuredClone(added));
        return { data: null, count: null, error: null };
      }
      let hit = rows.filter((r) => tests.every((t) => t(r)));
      if (change) hit.forEach((r) => Object.assign(r, structuredClone(change!)));
      for (const s of [...sorts].reverse()) hit = [...hit].sort((a, b) => String(a[s.col] ?? "").localeCompare(String(b[s.col] ?? "")) * (s.asc ? 1 : -1));
      if (window) hit = hit.slice(window[0], window[1] + 1);
      return { data: structuredClone(hit), count: hit.length, error: null };
    };
    const q = {
      select: (c?: string) => { if (typeof c === "string") cols = c; return q; },
      insert: (row: Row) => { added = row; return q; },
      update: (patch: Row) => { change = patch; return q; },
      eq: (col: string, v: unknown) => { tests.push((r) => r[col] === v); return q; },
      neq: (col: string, v: unknown) => { tests.push((r) => r[col] !== v); return q; },
      is: (col: string, v: unknown) => { tests.push((r) => (r[col] ?? null) === v); return q; },
      in: (col: string, list: unknown[]) => { tests.push((r) => list.includes(r[col])); return q; },
      not: (col: string, op: string, list: unknown) => {
        if (op === "is") tests.push((r) => r[col] != null);
        else { const out = String(list).slice(1, -1).split(","); tests.push((r) => !out.includes(String(r[col]))); }
        return q;
      },
      like: (col: string, v: string) => { tests.push((r) => String(r[col] ?? "").startsWith(v.replace(/%$/, ""))); return q; },
      lte: (col: string, v: string) => { tests.push((r) => r[col] != null && String(r[col]) <= v); return q; },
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

// ---------- the world of one use ----------

const OTA = { players: [{ id: "1", name: "Alex Example", position: "QB" }], add: { "1": { AWR: 4 } }, from: { "1": { AWR: 78 } }, team: "AAA" };
const SNAP = { at: "use", takenAt: "2026-12-09T11:00:00.000Z", pulledAt: "2026-12-09T06:00:00.000Z", players: { "1": { r: { AWR: 78 }, dev: 1, wt: 220 } } };

const appliedRow = (over: Row = {}): Row => ({
  league_id: LEAGUE, message_id: `site:${USE}`, source: "site", discord_user_id: ME, item_key: "ota", raw_name: "OTA", qty: 1, carried: false, used_at: "2026-12-09T11:00:00.000Z",
  details: OTA, status: "applied", needs_review: false, review_note: null, applied_by: ADMIN, applied_at: APPLIED, before_snapshot: SNAP, verify_state: "waiting", verify_checks: 0, ...over,
});
const bought = (n: number, over: Row = {}): Row => ({
  league_id: LEAGUE, message_id: `site:${uuid(100 + n)}`, discord_user_id: ME, item_key: "ota", raw_name: "OTA", qty: 1, amount: 15000, bought_at: `2026-12-0${n}T00:00:00.000Z`,
  needs_review: false, review_note: null, refund_state: null, refund_request_id: null, ...over,
});

const UB_ITEMS: UbItem[] = [{ id: "u-ota", name: "OTA", price: 15000 }];
const failure = (kind: "refused" | "unclear") => (kind === "unclear" ? new UbError(0, "network", "timed out") : new UbError(400, "client", "refused"));

/** UnbelievaBoat: a balance and an inventory, with a fault to throw on the next adjust or addItem (`lands`: it happened anyway). */
function fakeUb() {
  const state = { balance: 1000, held: [] as UbHeld[], paid: [] as number[], added: 0, fail: null as null | { kind: "refused" | "unclear"; lands?: boolean } };
  const port: UbPort = {
    balance: async () => state.balance,
    adjust: async (_u, delta) => {
      const f = state.fail; state.fail = null;
      if (f && !f.lands) throw failure(f.kind);
      state.balance += delta; state.paid.push(delta);
      if (f) throw failure(f.kind);
      return state.balance;
    },
    storeItems: async () => UB_ITEMS,
    inventory: async () => structuredClone(state.held),
    addItem: async (_u, itemId) => {
      const f = state.fail; state.fail = null;
      if (f && !f.lands) throw failure(f.kind);
      state.added++;
      const h = state.held.find((i) => i.itemId === itemId);
      if (h) h.quantity++; else state.held.push({ itemId, name: "OTA", quantity: 1 });
      if (f) throw failure(f.kind);
    },
    removeItem: async () => { throw new Error("a refund never takes an item"); },
  };
  return { state, port };
}

function world(o: { use?: Row; uses?: Row[]; purchases?: Row[]; grant?: boolean; missing?: string[] } = {}) {
  const tables: Record<string, Row[]> = {
    store_uses: o.grant ? [] : o.uses ?? [appliedRow(o.use)],
    redemption_uses: o.grant ? [appliedRow({ item_key: "ota", grant_key: "ota", event_id: EVENT, redemption_id: PICK, option_item_id: ITEM, ...o.use })] : [],
    store_purchases: o.purchases ?? [], use_refunds: [], redemption_unlocks: [],
  };
  const client = fakeClient(tables, new Set(o.missing));
  const ub = fakeUb();
  const locks = new Set<string>(), flags: string[] = [];
  const deps: RefundDeps = {
    db: refundDb(LEAGUE, client),
    store: { ...siteDb(LEAGUE, client), lock: async (id) => { if (locks.has(id)) return "busy"; locks.add(id); return "ok"; }, unlock: async (id) => { locks.delete(id); } },
    ub: ub.port, catalog: DEFAULT_CATALOG, now: () => NOW, flagged: (n) => flags.push(n.note),
  };
  const kind = o.grant ? "grant" as const : "store" as const;
  const owner: Asker = { discordId: ME, admin: false, team: new Set(["1"]) };
  const ask = (over: { requestId?: string; asker?: Asker; useBy?: string | null; use?: string } = {}) =>
    requestRefund(deps, { kind, useMessageId: over.use ?? `site:${USE}`, requestId: over.requestId ?? REFUND, by: ME, asker: over.asker ?? owner, useBy: over.useBy ?? null });
  const apply = (by = ADMIN, requestId = REFUND) => applyRefund(deps, { requestId, by });
  const use = () => (o.grant ? tables.redemption_uses : tables.store_uses)[0];
  const refund = () => tables.use_refunds[0];
  return { tables, client, ub, deps, ask, apply, use, refund, flags, owner };
}

// ---------- the windows and who may ask ----------

test("the windows: a store use for 24 hours from Applied; a redeemed use until the use-by", () => {
  const use = { appliedAt: APPLIED };
  assert.deepEqual(refundWindow("store", use, null, at("2026-12-10T11:59:59.000Z")), { open: true, until: "2026-12-10T12:00:00.000Z" });
  assert.equal(refundWindow("store", use, null, at("2026-12-10T12:00:00.000Z")).open, false);
  assert.equal(refundWindow("store", { appliedAt: null }, null, NOW).open, false);
  const useBy = "2027-01-15T05:00:00.000Z";
  assert.deepEqual(refundWindow("grant", use, useBy, at("2027-01-15T04:59:59.000Z")), { open: true, until: useBy });
  assert.equal(refundWindow("grant", use, useBy, at(useBy)).open, false);
  assert.deepEqual(refundWindow("grant", use, null, at("2030-01-01T00:00:00.000Z")), { open: true, until: null });
});

test("only the member who made the use, with the player still on their team; an admin for any use", () => {
  const row: QueueRow = { ...viewRow(), status: "applied", appliedAt: APPLIED };
  const ask = (asker: Asker, use = row, now = NOW) => askProblem("store", use, asker, null, now, DEFAULT_CATALOG);
  assert.equal(ask({ discordId: ME, admin: false, team: new Set(["1"]) }), "");
  assert.match(ask({ discordId: OTHER, admin: false, team: new Set(["1"]) }), /Only the member who made this use/);
  assert.match(ask({ discordId: null, admin: false, team: null }), /Only the member/);
  assert.match(ask({ discordId: ME, admin: false, team: new Set(["2"]) }), /Alex Example isn't on your team any more/);
  assert.equal(ask({ discordId: OTHER, admin: true, team: null }), "", "an admin, for a traded player too");
  assert.match(ask({ discordId: ME, admin: true, team: null }, { ...row, status: "pending" }), /still waiting/);
  assert.match(ask({ discordId: ME, admin: true, team: null }, { ...row, status: "refunded" }), /already refunded/);
  assert.match(ask({ discordId: ME, admin: true, team: null }, { ...row, needsReview: true }), /flagged/);
  // R2 (Nick, 2026-12-25): an admin can refund any applied use at any time, past the window and a "not refundable" item too
  assert.equal(ask({ discordId: OTHER, admin: true, team: null }, row, at("2026-12-11T00:00:00.000Z")), "", "an admin, past the 24 hours");
  assert.match(ask({ discordId: ME, admin: false, team: new Set(["1"]) }, row, at("2026-12-11T00:00:00.000Z")), /24 hours/, "a member keeps the window");
  const locked = { ...DEFAULT_CATALOG, items: DEFAULT_CATALOG.items.map((i) => (i.key === "ota" ? { ...i, refundable: false } : i)) } as typeof DEFAULT_CATALOG;
  assert.match(askProblem("store", row, { discordId: ME, admin: false, team: new Set(["1"]) }, null, NOW, locked), /can't be refunded here/);
  assert.equal(askProblem("store", row, { discordId: OTHER, admin: true, team: null }, null, NOW, locked), "", "an admin, a not-refundable item");
});

test("a redeemed use made from an item unlocked after the use-by: only an admin can refund it (R4)", () => {
  const useBy = "2026-12-01T00:00:00.000Z";
  const row: QueueRow = { ...viewRow(), messageId: `grant:${USE}`, status: "applied", appliedAt: APPLIED };
  assert.match(askProblem("grant", row, { discordId: ME, admin: false, team: new Set(["1"]) }, useBy, NOW, DEFAULT_CATALOG), /use-by date of that event has passed/);
  assert.equal(askProblem("grant", row, { discordId: OTHER, admin: true, team: null }, useBy, NOW, DEFAULT_CATALOG), "");
});

function viewRow(): QueueRow {
  return {
    messageId: `site:${USE}`, requestId: USE, discordUserId: ME, itemKey: "ota", rawName: "OTA", carried: false, usedAt: "2026-12-09T11:00:00.000Z", details: OTA, status: "applied",
    needsReview: false, reviewNote: null, appliedBy: ADMIN, appliedAt: APPLIED, queueMessageId: null, completedMessageId: null, before: SNAP as QueueRow["before"],
    verifyState: "waiting", verifyChecks: 0, verifySyncAt: null, verifiedAt: null, verifyNote: null,
  };
}

test("the purchase that paid for a use: oldest first, never a refunded, flagged or free one", () => {
  const p = (n: number, over: Partial<SitePurchase> = {}): SitePurchase => ({
    messageId: `site:${n}`, itemKey: "ota", qty: 1, amount: 1000 * n, boughtAt: `2026-12-0${n}T00:00:00.000Z`, needsReview: false, refundState: null, refundRequestId: null, reviewNote: null, ...over,
  });
  const use = (usedAt: string) => ({ itemKey: "ota", usedAt, qty: 1 });
  const first = use("2026-12-05T00:00:00.000Z"), second = use("2026-12-06T00:00:00.000Z");
  assert.equal(purchaseForUse(first, [first, second], [p(1), p(2)])!.amount, 1000);
  assert.equal(purchaseForUse(second, [first, second], [p(1), p(2)])!.amount, 2000);
  assert.equal(purchaseForUse(first, [first], [p(1, { refundState: "refunded" }), p(2)])!.amount, 2000);
  assert.equal(purchaseForUse(first, [first], [p(1, { needsReview: true }), p(7)]), null, "bought after the use: it didn't pay for it");
  assert.equal(purchaseForUse(second, [first, second], [p(1)]), null, "the one purchase went to the earlier use");
});

// ---------- asking and Applied: the store ----------

test("asking moves nothing; Applied gives back the Tickets it cost, once, however often it is tapped", async () => {
  const w = world({ purchases: [bought(1)] });
  const asked = await w.ask();
  assert.ok(asked.ok);
  assert.deepEqual([w.refund().status, w.refund().pay, w.refund().amount], ["pending", "tickets", 15000]);
  assert.deepEqual(w.ub.state.paid, [], "nothing on the request");
  assert.equal(w.use().status, "applied");
  const again = await w.ask({ requestId: REFUND2 });
  assert.ok(!again.ok && again.code === "already");

  const [a, b] = await Promise.all([w.apply(), w.apply()]);
  assert.equal([a, b].filter((r) => r.ok).length, 1, "a double tap: one goes through");
  const c = await w.apply();
  assert.ok(!c.ok && c.code === "handled");
  assert.deepEqual(w.ub.state.paid, [15000]);
  assert.equal(w.use().status, "refunded");
  assert.equal(w.refund().status, "applied");
  assert.equal(w.tables.store_purchases[0].refund_state, "refunded");
});

test("a refused UnbelievaBoat call leaves the refund unpaid and waiting; tapping again pays once", async () => {
  const w = world({ purchases: [bought(1)] });
  assert.ok((await w.ask()).ok);
  w.ub.state.fail = { kind: "refused" };
  const failed = await w.apply();
  assert.ok(!failed.ok && failed.code === "ub");
  assert.deepEqual([w.refund().status, w.use().status, w.tables.store_purchases[0].refund_state], ["pending", "applied", null]);
  assert.match(String(w.refund().note), /Not given back yet/);
  assert.equal(w.flags.length, 1, "the admins are told");
  assert.deepEqual(w.ub.state.paid, []);

  assert.ok((await w.apply()).ok);
  assert.deepEqual(w.ub.state.paid, [15000]);
});

test("an unclear answer: confirmed by the balance, or flagged and never paid again by itself", async () => {
  const landed = world({ purchases: [bought(1)] });
  assert.ok((await landed.ask()).ok);
  landed.ub.state.fail = { kind: "unclear", lands: true };
  assert.ok((await landed.apply()).ok, "the balance shows it arrived");
  assert.deepEqual(landed.ub.state.paid, [15000]);

  const lost = world({ purchases: [bought(1)] });
  assert.ok((await lost.ask()).ok);
  lost.ub.state.fail = { kind: "unclear" };
  const first = await lost.apply();
  assert.ok(!first.ok && first.needsAdmin);
  assert.deepEqual([lost.refund().status, lost.refund().needs_review, lost.use().status], ["applying", true, "applied"], "not marked paid");
  const second = await lost.apply();
  assert.ok(!second.ok && second.needsAdmin);
  assert.deepEqual(lost.ub.state.paid, [], "no second try while nobody knows");
  // the admin says on the Store page that nothing arrived ("Not refunded")
  Object.assign(lost.tables.store_purchases[0], { refund_state: null, refund_request_id: null, needs_review: false, review_note: `${REFUND_NOT_DONE}, resolved by an admin` });
  assert.ok((await lost.apply()).ok);
  assert.deepEqual(lost.ub.state.paid, [15000]);

  const byHand = world({ purchases: [bought(1)] });
  assert.ok((await byHand.ask()).ok);
  byHand.ub.state.fail = { kind: "unclear" };
  await byHand.apply();
  Object.assign(byHand.tables.store_purchases[0], { refund_state: "refunded", needs_review: false }); // "Refund finished"
  assert.ok((await byHand.apply()).ok);
  assert.deepEqual(byHand.ub.state.paid, [], "given by hand: not again");
  assert.equal(byHand.use().status, "refunded");
});

test("a use of an item bought in UnbelievaBoat's own store gets the item back, once", async () => {
  const w = world();
  assert.ok((await w.ask()).ok);
  assert.equal(w.refund().pay, "item");
  assert.equal(w.ub.state.added, 0);
  assert.ok((await w.apply()).ok);
  await w.apply();
  assert.equal(w.ub.state.added, 1);
  assert.deepEqual(w.ub.state.paid, [], "no Tickets");
  assert.equal(w.use().status, "refunded");
});

test("an item that may or may not have gone back is settled by an admin before anything else", async () => {
  const w = world();
  assert.ok((await w.ask()).ok);
  w.ub.state.fail = { kind: "unclear" };
  const first = await w.apply();
  assert.ok(!first.ok && first.needsAdmin);
  await w.apply();
  assert.equal(w.ub.state.added, 0, "never added again by itself");
  const own = await settleRefund(w.deps, { requestId: REFUND, by: ME, outcome: "given" });
  assert.ok(!own.ok && own.code === "forbidden");
  assert.ok(!(await cancelRefund(w.deps, { requestId: REFUND, by: ADMIN })).ok, "not cancelled while it may have been given");
  assert.ok((await settleRefund(w.deps, { requestId: REFUND, by: ADMIN, outcome: "not_given" })).ok);
  assert.ok((await w.apply()).ok);
  assert.equal(w.ub.state.added, 1);
});

test("Cancel leaves the use applied, and it can be asked for again", async () => {
  const w = world({ purchases: [bought(1)] });
  assert.ok((await w.ask()).ok);
  const cancelled = await cancelRefund(w.deps, { requestId: REFUND, by: ADMIN, reason: "  already  played " });
  assert.ok(cancelled.ok && cancelled.refund.reason === "already played");
  assert.deepEqual([w.use().status, w.refund().status], ["applied", "cancelled"]);
  const late = await w.apply();
  assert.ok(!late.ok && late.code === "handled");
  assert.deepEqual(w.ub.state.paid, []);
  assert.ok((await w.ask({ requestId: REFUND2 })).ok);
});

test("a request made in time can be finished after the window has closed", async () => {
  const w = world({ purchases: [bought(1)] });
  assert.ok((await w.ask()).ok);
  w.deps.now = () => at("2027-03-01T00:00:00.000Z");
  assert.ok((await w.apply()).ok);
  assert.deepEqual(w.ub.state.paid, [15000]);
});

// ---------- the redeemed use, and what a refunded use counts for ----------

test("a redeemed use comes back to the holdings on Applied, and counts nowhere", async () => {
  const w = world({ grant: true });
  const items = [{ id: ITEM, position: 1, grantKey: "ota", label: "OTA", qty: 1, special: null }];
  const pick = { id: PICK, eventId: EVENT, discordUserId: ME, optionId: OPTION, status: "active", redeemedAt: APPLIED } as Redemption;
  const left = () => holdings(pick, items, [{ redemptionId: PICK, optionItemId: ITEM, qty: 1, status: w.use().status as never }], null, NOW)[0].left;
  assert.ok((await w.ask()).ok);
  assert.equal(left(), 0, "asked: still used");
  assert.ok((await w.apply()).ok);
  assert.equal(left(), 1);
  assert.deepEqual(w.ub.state.paid, []);
  assert.equal(countsAsGrantUse("refunded"), false);
});

test("a refunded store use is left out of the uses that count, and reads as Refunded", async () => {
  const w = world({ purchases: [bought(1)] });
  const counted = async () => { const r = await loadUses(LEAGUE, ME, (w.client as () => never)()); assert.ok(r.ok); return r.data.length; };
  assert.equal(await counted(), 1);
  assert.ok((await w.ask()).ok);
  assert.ok((await w.apply()).ok);
  assert.equal(await counted(), 0);
  assert.equal(countsAsUse("refunded"), false);
  assert.equal(memberStatus({ status: "refunded", needsReview: false, reason: null }), "Refunded");
});

// ---------- what the admin undoes ----------

const player = (over: Partial<Player> & { awr?: number } = {}): Player =>
  ({ id: 1, first: "Alex", last: "Example", pos: "QB", dev: 1, weight: 220, gone: false, ratings: RATING_KEYS.map((k) => (k === VERIFY_CODES.AWR ? over.awr ?? 82 : 70)), ...over }) as unknown as Player;
const data = (p: Player, pulledAt = "2026-12-09T06:00:00.000Z"): UndoData => ({ players: [p], pulledAt });
const todo = (use: QueueRow, d: UndoData, others: QueueRow[] | undefined = [use]) => undoLines(use, others, d, DEFAULT_CATALOG).map((l) => l.todo);

test("the undo is the inverse of the use, exact when certain and plain otherwise", () => {
  const use = viewRow();
  // applied, no sync since: the use's own numbers
  assert.deepEqual(todo(use, data(player({ awr: 78 }))), ["AWR -4 (82 → 78)"]);
  // confirmed, and a later sync with a rise from progression: only the boost comes off
  const confirmed = { ...use, verifyState: "confirmed" as const, verifyChecks: 1 };
  assert.deepEqual(todo(confirmed, data(player({ awr: 84 }), "2026-12-10T06:00:00.000Z")), ["AWR -4 (84 → 80)"]);
  // a sync has run and nothing was confirmed; no data; the other uses unread
  assert.deepEqual(todo({ ...use, verifyChecks: 2 }, data(player(), "2026-12-10T06:00:00.000Z")), ["AWR -4"]);
  assert.deepEqual(todo(use, null), ["AWR -4"]);
  assert.deepEqual(undoLines(use, undefined, data(player()), DEFAULT_CATALOG).map((l) => l.todo), ["AWR -4"]);
  // another use on the same player applied since
  const later = { ...use, messageId: "site:other", appliedAt: "2026-12-09T18:00:00.000Z" };
  assert.deepEqual(todo(use, data(player({ awr: 78 })), [use, later]), ["AWR -4"]);
});

test("a split OTA is undone as a whole, both players; a Steroid and a Bulking Diet line by line", () => {
  const split: QueueRow = { ...viewRow(), before: null, details: { players: [{ id: "1", name: "Alex Example", position: "QB" }, { id: "2", name: "Sam Sample", position: "WR" }], add: { "1": { AWR: 2 }, "2": { AWR: 2 } }, team: "AAA" } };
  assert.deepEqual(undoLines(split, [split], null, DEFAULT_CATALOG).map((l) => `${l.name}: ${l.todo}`), ["Alex Example: AWR -2", "Sam Sample: AWR -2"]);
  const plain = (itemKey: string, choice?: string) => undoLines({ ...viewRow(), itemKey, details: { players: OTA.players, team: "AAA", choice } }, undefined, null, DEFAULT_CATALOG)[0].todo;
  const bulk = plain("bulking");
  assert.match(bulk, /Weight -10 lbs/);
  assert.match(bulk, /SPD \+1/);
  assert.match(bulk, /STR -2/);
  assert.equal(plain("steroid", "athletic").split(", ").sort().join(), "ACC -1,AGI -1,COD -1,JMP -1,SPD -1");
});

test("a dev upgrade is undone by name when certain, else one step down", () => {
  const use: QueueRow = { ...viewRow(), itemKey: "sss", rawName: "S->SS", details: { players: OTA.players, team: "AAA" } };
  assert.deepEqual(todo(use, data(player({ dev: 1 }))), ["Superstar → Star"]);
  assert.deepEqual(todo(use, null), ["Dev: one step down"]);
});

// ---------- the posts ----------

test("the posts: the queue post with its buttons, the line when asked, the outcome", () => {
  const use = viewRow();
  const refund = {
    requestId: REFUND, kind: "store" as const, useMessageId: use.messageId, discordUserId: ME, requestedBy: ME, requestedAt: NOW.toISOString(), useAppliedAt: APPLIED, status: "pending" as const,
    pay: "tickets" as const, giveState: null, amount: 15000, handledBy: null, handledAt: null, reason: null, needsReview: false, note: null, undo: null, queueMessageId: null, completedMessageId: null, logMessageId: null,
  };
  const view = refundViewOf(refund, use, { catalog: DEFAULT_CATALOG, others: [use], data: data(player({ awr: 78 })) });
  const post = refundQueueMessage(view);
  assert.match(post.content, /Refund to undo in Madden/);
  assert.match(post.content, /• \*\*Alex Example\*\* \(QB\): AWR -4 \(82 → 78\)/);
  assert.match(post.content, /they get 15,000 Tickets back/);
  assert.deepEqual(JSON.stringify(post.components).match(/rf[ac]\|/g), ["rfa|", "rfc|"]);
  assert.equal(refundAskedText(view), `↩️ <@${ME}> asked to refund **${view.item}** used on **Alex Example** (QB): AWR -4 (82 → 78)`);
  const done = { ...view, status: "applied" as const, handledBy: ADMIN, handledAt: NOW.toISOString() };
  assert.deepEqual(refundQueueMessage(done).components, []);
  assert.equal(refundCompletedMessage(done).content, `↩️ <@${ME}>: **${view.item}** refunded for **Alex Example** (QB): AWR -4 (82 → 78). 15,000 Tickets given back.`);
  assert.deepEqual(refundCompletedMessage(done).allowed_mentions, { parse: [], users: [ME] });
  assert.match(refundCancelledText({ ...done, status: "cancelled", reason: "too late" }), /cancelled the refund of .* too late\. The use stays applied\./);
});

test("posting: a Discord error or an unreadable refunds table is only logged", async () => {
  const logs: string[] = [];
  const view = refundViewOf({
    requestId: REFUND, kind: "store", useMessageId: `site:${USE}`, discordUserId: ME, requestedBy: ME, requestedAt: NOW.toISOString(), useAppliedAt: APPLIED, status: "pending", pay: "tickets", giveState: null,
    amount: 15000, handledBy: null, handledAt: null, reason: null, needsReview: false, note: null, undo: null, queueMessageId: null, completedMessageId: null, logMessageId: null,
  }, viewRow(), { catalog: DEFAULT_CATALOG });
  const posted: string[] = [];
  const deps: RefundPostDeps = {
    channels: async () => ({ queue: "C-queue", log: "C-log", completed: "C-done" }), view: async () => view,
    dc: async (_m, path) => { posted.push(path); if (path.includes("C-queue")) throw new Error("Discord is down"); return { ok: true, status: 200, data: { id: "1" } }; },
    saveId: async () => "saved", log: (m) => logs.push(m),
  };
  await postRefund(LEAGUE, REFUND, "asked", deps);
  assert.deepEqual(posted, ["/channels/C-queue/messages", "/channels/C-log/messages"], "the log line still goes out");
  assert.equal(logs.length, 1);
  await redrawRefundPosts(LEAGUE, ["1"], { open: async () => { throw new RefundsUnavailable("not switched on"); }, post: async () => assert.fail("nothing to post") });
});

test("the Discord buttons need the server's admin role", async () => {
  const acted: string[] = [];
  const env = { isAdmin: async () => false, act: async () => { acted.push("x"); return { status: 200, body: { ok: true } }; } };
  const tap = { type: 3, guild_id: "g", member: { user: { id: OTHER, username: "x" }, roles: [] }, data: { custom_id: `rfa|${REFUND}` } } as unknown as ComponentInteraction;
  assert.ok((await refundTap(tap, env)).reply);
  assert.deepEqual(acted, []);
  await refundTap(tap, { ...env, isAdmin: async () => true });
  assert.deepEqual(acted, ["x"]);
});

// ---------- the site's route ----------

test("the route: signed in only; only an admin applies, cancels, settles or unlocks", async () => {
  const did: string[] = [];
  const deps = (userId: string | null, admin: boolean): RefundSiteDeps => ({
    league: async () => ({ id: LEAGUE, slug: "test" }), userId: async () => userId, isAdmin: async () => admin, isMember: async () => true, discordId: async () => ME,
    run: async (_l, _by, action) => { did.push(action); return { status: 200, body: { ok: true } }; },
    ask: async (_l, who, input) => { did.push(`ask ${input.kind} ${who.admin ? "admin" : "member"}`); return { status: 200, body: { ok: true } }; },
    unlock: async () => { did.push("unlock"); return { status: 200, body: { ok: true } }; },
  });
  assert.equal((await siteRefunds("test", { action: "request", kind: "store", useId: USE }, deps(null, false))).status, 401);
  for (const action of ["apply", "cancel", "settle", "unlock"]) assert.equal((await siteRefunds("test", { action, requestId: REFUND }, deps("u", false))).status, 403, action);
  assert.deepEqual(did, []);
  await siteRefunds("test", { action: "request", kind: "grant", useId: USE }, deps("u", false));
  for (const action of ["apply", "unlock"]) await siteRefunds("test", { action, requestId: REFUND }, deps("u", true));
  assert.deepEqual(did, ["ask grant member", "apply", "unlock"]);
});

// ---------- the Super Bowl use-by ----------

test("the first advance into the offseason after the event opens closes it", () => {
  const e = { opensAt: "2026-12-20T00:00:00.000Z", publishedAt: "2026-12-19T00:00:00.000Z", useBySeason: null as number | null };
  const fresh = "2026-12-20T06:00:00.000Z"; // pulled from EA after the event opened
  assert.equal(superBowlStep({ ...e, publishedAt: null }, { year: 2027, stage: 1 }, NOW, fresh), null);
  assert.equal(superBowlStep(e, { year: 2027, stage: 1 }, NOW, fresh), null, "not open yet");
  const open = at("2026-12-21T00:00:00.000Z");
  assert.deepEqual(superBowlStep(e, { year: 2027, stage: 1 }, open, fresh), { season: 2027 });
  assert.deepEqual(superBowlStep(e, { year: 2027, stage: 2 }, open, fresh), { season: 2028 }, "opened in an offseason: the next one");
  // a late sync: data pulled before the event opened can't say which season it opened in, so nothing is recorded yet
  assert.equal(superBowlStep(e, { year: 2027, stage: 1 }, open, "2026-12-19T23:00:00.000Z"), null, "pulled before it opened");
  assert.equal(superBowlStep({ ...e, publishedAt: "2026-12-20T12:00:00.000Z" }, { year: 2027, stage: 1 }, open, fresh), null, "pulled before it was published");
  assert.equal(superBowlStep(e, { year: 2027, stage: 1 }, open, null), null, "no pull time");
  const set = { ...e, useBySeason: 2027 };
  assert.equal(superBowlStep(set, { year: 2027, stage: 1 }, open), null);
  assert.equal(superBowlStep(set, { year: 2027, stage: 2 }, open), "stamp");
  assert.equal(superBowlStep(set, { year: 2028, stage: 0 }, open), "stamp");
});

const eventRow = (over: Row = {}): Row => ({
  id: EVENT, league_id: LEAGUE, title: "Holiday", opens_at: "2026-11-20T00:00:00.000Z", closes_at: "2027-06-01T00:00:00.000Z", use_by: null, published_at: "2026-11-19T00:00:00.000Z",
  use_by_super_bowl: true, use_by_season: null, redemption_options: [{ id: OPTION, position: 1, label: "Option A", redemption_option_items: [{ id: ITEM, position: 1, grant_key: "ota", label: "OTA", qty: 2, special: null }] }], ...over,
});

test("the cron records the season, then stamps the use-by when that offseason comes", async () => {
  const tables: Record<string, Row[]> = { redemption_events: [eventRow()], leagues: [{ id: LEAGUE, slug: "test" }], redemption_uses: [] };
  const season = { year: 2027, stage: 1 };
  const deps: CronDeps = {
    client: fakeClient(tables) as CronDeps["client"], data: async () => ({ players: [], season, pulledAt: "2026-12-09T06:00:00.000Z" }), now: () => NOW, log: (m) => assert.fail(m),
    posts: {} as CronDeps["posts"],
  };
  await redemptionCron({}, deps);
  assert.deepEqual([tables.redemption_events[0].use_by_season, tables.redemption_events[0].use_by], [2027, null]);
  season.stage = 2;
  const said = await redemptionCron({}, deps);
  assert.equal(tables.redemption_events[0].use_by, NOW.toISOString());
  assert.match(said["redemption Super Bowl"], /1 event reached the use-by/);
  await redemptionCron({ }, { ...deps, now: () => at("2027-01-01T00:00:00.000Z") });
  assert.equal(tables.redemption_events[0].use_by, NOW.toISOString(), "stamped once");
});

test("expiry and the admin unlock: only an expired, unused item, logged once, with no new deadline", async () => {
  const useBy = "2026-12-01T00:00:00.000Z";
  const tables: Record<string, Row[]> = {
    redemption_events: [eventRow({ use_by: useBy, use_by_super_bowl: false })],
    redemptions: [{ id: PICK, league_id: LEAGUE, event_id: EVENT, discord_user_id: ME, option_id: OPTION, status: "active", redeemed_at: "2026-11-21T00:00:00.000Z" }],
    redemption_uses: [], redemption_unlocks: [],
  };
  const db = redemptionDb(LEAGUE, fakeClient(tables) as never);
  const unlock = (now = NOW) => unlockItem({ redemption: db.redemption, event: db.event, usesOf: db.usesOf, addUnlock: db.addUnlock! }, now, { redemptionId: PICK, optionItemId: ITEM, by: ADMIN });
  const line = async () => {
    const pick = (await db.redemption(PICK))!, event = (await db.event(EVENT))!;
    return grantLines(event, pick, [], true, NOW)!.items[0];
  };
  assert.deepEqual([(await line()).expired, (await line()).canUnlock], [true, true]);
  const early = await unlock(at("2026-11-30T00:00:00.000Z"));
  assert.ok(!early.ok && /hasn't expired/.test(early.error));
  assert.ok((await unlock()).ok);
  assert.deepEqual([tables.redemption_unlocks[0].unlocked_by, tables.redemption_unlocks[0].unlocked_at], [ADMIN, NOW.toISOString()]);
  assert.deepEqual([(await line()).expired, (await line()).unlocked, (await line()).canUnlock, (await line()).left], [false, true, false, 2]);
  assert.equal(tables.redemption_events[0].use_by, useBy, "no new deadline");
  const again = await unlock();
  assert.ok(!again.ok);
});

// ---------- the inventory tab ----------

test("the inventory tab's lines: state, the effect, and who gets a Refund button", () => {
  const row = viewRow();
  const use = { row, site: true, redemptionId: null, optionItemId: null, eventId: null, qty: 1 };
  const line = (asker: Asker, over: Partial<Parameters<typeof inventoryLine>[0]> = {}) =>
    inventoryLine({ kind: "store", use, view: viewOf(row, { catalog: DEFAULT_CATALOG, others: [row] }), refund: undefined, asker, useBy: null, catalog: DEFAULT_CATALOG, refundsOn: true, now: NOW, ...over });
  const mine: Asker = { discordId: ME, admin: false, team: new Set(["1"]) };
  const l = line(mine);
  assert.deepEqual(l.players, ["Alex Example (QB): AWR +4 (78 → 82)"]);
  assert.equal(l.state, "Applied");
  assert.deepEqual(l.refund, { until: "2026-12-10T12:00:00.000Z" });
  assert.equal(line({ discordId: null, admin: false, team: null }).refund, null, "anyone else only looks");
  assert.equal(line(mine, { refundsOn: false }).refund, null);
  assert.equal(line(mine, { now: at("2026-12-11T00:00:00.000Z") }).refund, null);
  const cancelled = { view: { ...viewOf(row, { catalog: DEFAULT_CATALOG }), status: "cancelled" as const, reason: "wrong player" } };
  assert.equal(line(mine, cancelled).state, "Cancelled: wrong player");
  assert.equal(line({ discordId: null, admin: false, team: null }, cancelled).state, "Cancelled", "the reason isn't for everyone");
  const waiting = line(mine, { refund: { status: "pending" } as never });
  assert.deepEqual([waiting.state, waiting.refund], ["Applied · Refund requested", null]);
});

// ---------- before migration 0036 ----------

test("without the migration: refunds say so, and the store and redemptions read and save as before", async () => {
  const w = world({ purchases: [bought(1)], missing: ["use_refunds"] });
  const asked = await w.ask();
  assert.ok(!asked.ok && asked.code === "unavailable" && /aren't switched on yet/.test(asked.error));
  await assert.rejects(loadRefunds(LEAGUE, { open: true }, w.client as never), RefundsUnavailable);
  assert.equal(w.use().status, "applied");
  assert.deepEqual(w.ub.state.paid, []);

  // no new columns or tables: the events load with no Super Bowl setting and nothing unlocked, and the cron finds nothing to do
  const old = eventRow({ use_by: "2026-12-31T00:00:00.000Z" });
  delete old.use_by_super_bowl; delete old.use_by_season;
  const tables: Record<string, Row[]> = { redemption_events: [old] };
  const base = fakeClient(tables, new Set(["redemption_unlocks"]), (t, c) => (t === "redemption_events" && /use_by_(super_bowl|season|seen)/.test(c) ? { code: "42703", message: "column does not exist" } : null));
  // the database refuses a query that names a column it hasn't got (a read of it, and a filter on it)
  const client = () => {
    const real = base() as unknown as { from(t: string): Record<string, unknown> };
    return { from: (t: string) => {
      const q = real.from(t) as { eq(c: string, v: unknown): unknown };
      const eq = q.eq.bind(q);
      q.eq = (c: string, v: unknown) => {
        if (c !== "use_by_super_bowl") return eq(c, v);
        const gone = { data: null, error: { code: "42703", message: "column does not exist" } };
        const chain: Record<string, unknown> = { then: (done: (x: typeof gone) => unknown) => Promise.resolve(gone).then(done) };
        for (const m of ["eq", "is", "not", "order", "range"]) chain[m] = () => chain;
        return chain;
      };
      return q;
    } } as never;
  };
  const events = await loadEvents(LEAGUE, {}, client);
  assert.equal(events.length, 1);
  assert.equal(events[0].useBySuperBowl, undefined);
  assert.deepEqual(await loadSuperBowlEvents(client), []);

  // saving an event that doesn't use the setting never touches it
  let saved: RedemptionEvent | null = null;
  const db = {
    async saveEvent() { return { status: "ok", id: EVENT }; }, async event() { return saved; }, async hasRedemption() { return false; },
    async superBowlReady() { return false; }, async setSuperBowl() { assert.fail("not touched"); },
  } as unknown as RedemptionDb;
  const input = { title: "Winter", opensAt: "2026-12-24T05:00:00.000Z", closesAt: "2026-12-27T05:00:00.000Z", useBy: null, options: [{ items: [{ grantKey: "ota", qty: 1 }] }] };
  assert.ok((await createEvent(db, input, ADMIN, DEFAULT_REDEMPTION_CATALOG)).ok);
  saved = events[0];
  assert.ok((await updateEvent(db, EVENT, input, ADMIN, DEFAULT_REDEMPTION_CATALOG)).ok);
  const refused = await createEvent(db, { ...input, useBySuperBowl: true }, ADMIN, DEFAULT_REDEMPTION_CATALOG);
  assert.ok(!refused.ok && /isn't switched on yet/.test(refused.error));
});

// ---------- review round (2026-12-25) ----------


test("an admin's own refund needs another admin to tap Applied (R5)", async () => {
  const w = world({ purchases: [bought(1)] });
  assert.ok((await w.ask()).ok);
  const own = await w.apply(ME);
  assert.ok(!own.ok && own.code === "forbidden" && /another admin/.test(own.error));
  assert.deepEqual(w.ub.state.paid, [], "nothing paid to themselves");
  assert.equal(w.refund().status, "pending", "left waiting");
  assert.ok((await w.apply(ADMIN)).ok);
  assert.deepEqual(w.ub.state.paid, [15000]);
});

test("the route: a Discord lookup that fails stops Applied and asking, never reads as not linked", async () => {
  let ran = 0;
  const deps: RefundSiteDeps = {
    league: async () => ({ id: LEAGUE, slug: "test" }), userId: async () => "user-1", isAdmin: async () => true, isMember: async () => true,
    discordId: async () => { throw new Error("auth is down"); },
    run: async () => { ran++; return { status: 200, body: { ok: true } }; }, ask: async () => { ran++; return { status: 200, body: { ok: true } }; }, unlock: async () => ({ status: 200, body: { ok: true } }),
  };
  const apply = await siteRefunds("test", { action: "apply", requestId: REFUND }, deps);
  const ask = await siteRefunds("test", { action: "request", kind: "store", useId: USE }, deps);
  assert.deepEqual([apply.status, ask.status, ran], [503, 503, 0]);
});

test("an item seen back can't be marked not given back; the give claim is taken once", async () => {
  const w = world();
  assert.ok((await w.ask()).ok);
  // the item went back, but the refund couldn't be finished: "given" stays
  w.refund().status = "applying"; w.refund().pay = "item"; w.refund().give_state = "given"; w.refund().note = "couldn't be saved";
  const no = await settleRefund(w.deps, { requestId: REFUND, by: ADMIN, outcome: "not_given" });
  assert.ok(!no.ok && /can't be marked not given back/.test(no.error));
  assert.equal(w.refund().give_state, "given");
  assert.ok((await w.apply()).ok, "Applied finishes it");
  assert.equal(w.ub.state.added, 0, "and adds nothing");
  // two claims of the same return: only the first gets it
  const v = world();
  assert.ok((await v.ask()).ok);
  v.refund().status = "applying";
  assert.equal(await v.deps.db.claimGive(REFUND), true);
  assert.equal(await v.deps.db.claimGive(REFUND), false);
});

test("a carried (UnbelievaBoat) use is never paid in Tickets: the item goes back", async () => {
  assert.equal(purchaseForUse({ itemKey: "ota", usedAt: "2026-12-05T00:00:00.000Z", carried: true }, [], [{ messageId: "site:p", itemKey: "ota", qty: 1, amount: 15000, boughtAt: "2026-12-01T00:00:00.000Z", needsReview: false, reviewNote: null, refundState: null, refundRequestId: null } as never]), null);
  const w = world({ use: { carried: true }, purchases: [bought(1)] });
  assert.ok((await w.ask()).ok);
  assert.ok((await w.apply()).ok);
  assert.deepEqual([w.ub.state.paid, w.ub.state.added], [[], 1]);
});

test("after a payout that didn't go through, the post says it is already undone in Madden", () => {
  const use = viewRow();
  const refund = {
    requestId: REFUND, kind: "store" as const, useMessageId: use.messageId, discordUserId: ME, requestedBy: ME, requestedAt: NOW.toISOString(), useAppliedAt: APPLIED, status: "pending" as const,
    pay: "tickets" as const, giveState: null, amount: 15000, handledBy: ADMIN, handledAt: null, reason: null, needsReview: false, note: "Not given back yet: UnbelievaBoat refused. Tap Applied to try again.",
    undo: [{ name: "Alex Example", position: "QB", todo: "AWR -4 (82 → 78)" }], queueMessageId: null, completedMessageId: null, logMessageId: null,
  };
  const post = refundQueueMessage(refundViewOf(refund, use, { catalog: DEFAULT_CATALOG }));
  assert.match(post.content, /Already undone in Madden: don't remove it again\. Tap Applied to retry: they get 15,000 Tickets back\./);
  assert.match(post.content, /Re-apply the boost in Madden first: the use stays applied/);
  assert.doesNotMatch(post.content, /Take only that off/);
});

test("the undo's numbers: none once a sync may have moved the rating; a cap note; a warning when Madden never showed it", () => {
  const use = viewRow();
  // a later pull, and progression since the snapshot (78 then, 80 now): the snapshot's numbers would wipe it
  assert.deepEqual(todo(use, data(player({ awr: 80 }), "2026-12-09T09:00:00.000Z")), ["AWR -4"]);
  // a later pull that still reads what the snapshot did: still exact
  assert.deepEqual(todo(use, data(player({ awr: 78 }), "2026-12-09T09:00:00.000Z")), ["AWR -4 (82 → 78)"]);
  // stacked near the cap: AWR 93, an earlier +4 waiting, this +4: the plain -4 may be more than landed
  const high: QueueRow = { ...use, verifyChecks: 2, before: { ...SNAP, players: { "1": { r: { AWR: 93 }, dev: 1, wt: 220 } } } as QueueRow["before"] };
  const earlier: QueueRow = { ...high, messageId: "site:earlier", requestId: uuid(50), usedAt: "2026-12-09T10:00:00.000Z", status: "pending", verifyState: null };
  const [line] = undoLines(high, [high, earlier], data(player({ awr: 99 }), "2026-12-10T06:00:00.000Z"), DEFAULT_CATALOG);
  assert.equal(line.todo, "AWR -4");
  assert.match(line.note ?? "", /AWR may have landed less than \+4 \(the 99 cap\): check the rating before removing it/);
  assert.equal(undoLines(high, [high], data(player({ awr: 97 }), "2026-12-10T06:00:00.000Z"), DEFAULT_CATALOG)[0].note, undefined, "93 + 4 alone stays under the cap");
  const unseen = undoLines({ ...use, verifyState: "not_matched", verifyChecks: 3 }, [use], data(player()), DEFAULT_CATALOG)[0];
  assert.match(unseen.note ?? "", /Madden never showed this use: check it was added before removing anything/);
});

test("the check against Madden: a use refunded before a new one on the same rating doesn't flag the new one", async () => {
  const snapAt = (awr: number, pulledAt: string) => ({ at: "use", takenAt: pulledAt, pulledAt, players: { "1": { r: { AWR: awr }, dev: 1, wt: 220 } } }) as QueueRow["before"];
  // A: +4 (78 → 82), seen in Madden, then refunded (taken back off) after the data B's snapshot came from was pulled
  const a: QueueRow = { ...viewRow(), messageId: "site:a", requestId: uuid(60), usedAt: "2026-12-01T00:00:00.000Z", before: snapAt(78, "2026-11-30T06:00:00.000Z"),
    status: "refunded", appliedAt: "2026-12-05T00:00:00.000Z", verifyState: "confirmed", verifyChecks: 1, verifySyncAt: "2026-12-02T06:00:00.000Z", ratingCapped: false };
  // B: +4 made after, its snapshot still holds A's rise (82)
  const b: QueueRow = { ...viewRow(), messageId: "site:b", requestId: uuid(61), usedAt: "2026-12-06T00:00:00.000Z", before: snapAt(82, "2026-12-04T06:00:00.000Z"),
    details: { ...OTA, from: { "1": { AWR: 82 } } }, status: "applied", appliedAt: "2026-12-07T00:00:00.000Z", verifyState: "waiting", verifyChecks: 0, verifySyncAt: null, ratingCapped: false };
  const run = async (awr: number) => {
    const saved: string[] = [];
    const deps: VerifyDeps = {
      waiting: async () => [b], players: async () => [player({ awr })], pulledAt: async () => "2026-12-08T06:00:00.000Z", starts: [], catalog: DEFAULT_CATALOG,
      save: async (_m, _c, patch) => { saved.push(patch.state); return true; }, refresh: async () => undefined, flag: async () => undefined,
      now: () => at("2026-12-08T07:00:00.000Z"), log: () => undefined, others: async () => [a, b],
    };
    await verifyApplied("2026-12-08T06:00:00.000Z", deps);
    assert.equal(saved.length, 1);
    return saved[0];
  };
  assert.equal(await run(82), "confirmed", "A off, B on: 82");
  assert.equal(await run(78), "waiting", "B never entered: still 78 (not matched yet, more checks to come)");
  // when it can't be told whether A was in B's snapshot, it never confirms on that alone
  const unsure = { ...a, verifyState: "waiting" as const, verifySyncAt: null };
  const deps = (awr: number): VerifyDeps => ({
    waiting: async () => [b], players: async () => [player({ awr })], pulledAt: async () => "2026-12-08T06:00:00.000Z", starts: [], catalog: DEFAULT_CATALOG,
    save: async (_m, _c, patch) => { seen.push(patch.state); return true; }, refresh: async () => undefined, flag: async () => undefined,
    now: () => at("2026-12-08T07:00:00.000Z"), log: () => undefined, others: async () => [unsure, b],
  });
  const seen: string[] = [];
  await verifyApplied("2026-12-08T06:00:00.000Z", deps(82));
  assert.deepEqual(seen, ["cant_check"], "82 may be B's snapshot without B");
  await verifyApplied("2026-12-08T06:00:00.000Z", deps(78));
  assert.equal(seen.length, 2);
  assert.equal(seen[1], "waiting", "and 78 isn't flagged yet: it waits for the next sync");
});

test("a redeemed use refunded after the use-by comes back usable, with no deadline (R1)", () => {
  const useBy = "2026-12-01T00:00:00.000Z";
  const pick = { id: PICK, status: "active" } as Redemption;
  const items = [{ id: ITEM, grantKey: "ota", label: "OTA", qty: 3, special: null }] as never;
  const use = (status: "applied" | "refunded" | "pending", usedAt: string, refundedAt?: string) => ({ redemptionId: PICK, optionItemId: ITEM, qty: 1, status, usedAt, ...(refundedAt ? { refundedAt } : {}) });
  // 3 granted, 1 used before the use-by, 2 left expired
  const before = [use("applied", "2026-11-20T00:00:00.000Z")];
  assert.deepEqual(holdings(pick, items, before, useBy, NOW).map((h) => [h.left, h.expired]), [[2, true]]);
  // that one refunded after the use-by: only it comes back, the 2 left stay expired
  const late = [use("refunded", "2026-11-20T00:00:00.000Z", "2026-12-05T00:00:00.000Z")];
  assert.deepEqual(holdings(pick, items, late, useBy, NOW).map((h) => [h.left, h.expired, h.returned]), [[1, false, true]]);
  // used again: nothing is left that can be used
  assert.deepEqual(holdings(pick, items, [...late, use("pending", "2026-12-06T00:00:00.000Z")], useBy, NOW).map((h) => [h.left, h.expired]), [[2, true]]);
  // refunded before the use-by: it expired with the rest
  assert.deepEqual(holdings(pick, items, [use("refunded", "2026-11-20T00:00:00.000Z", "2026-11-25T00:00:00.000Z")], useBy, NOW).map((h) => [h.left, h.expired]), [[3, true]]);
});

test("a stamp while picking is open closes picking; no pick once the use-by has passed", async () => {
  const tables: Record<string, Row[]> = { redemption_events: [eventRow({ use_by_season: 2027 })], redemptions: [], redemption_uses: [] };
  await saveSuperBowlStep(LEAGUE, EVENT, { stamp: 2027 }, NOW, fakeClient(tables) as never, "2027-06-01T00:00:00.000Z");
  assert.deepEqual([tables.redemption_events[0].use_by, tables.redemption_events[0].closes_at], [NOW.toISOString(), NOW.toISOString()]);
  const db = { event: async () => ({ id: EVENT, title: "Holiday", opensAt: "2026-11-20T00:00:00.000Z", closesAt: "2027-06-01T00:00:00.000Z", useBy: "2026-12-09T00:00:00.000Z", publishedAt: "2026-11-19T00:00:00.000Z", options: [{ id: OPTION, label: "Option A", items: [] }] }), activeRedemption: async () => null, addRedemption: async () => "ok" } as unknown as RedemptionDb;
  const r = await redeem(db, NOW, { discordId: ME, eventId: EVENT, optionId: OPTION });
  assert.ok(!r.ok && /use-by has passed/.test(r.error));
});

test("a failed read of the Super Bowl setting is never read as off", async () => {
  const tables: Record<string, Row[]> = { redemption_events: [eventRow({ use_by: "2026-12-05T00:00:00.000Z" })], redemptions: [], redemption_uses: [] };
  // the event's read names the setting, and fails (a timeout, not a missing column)
  const client = fakeClient(tables, new Set(), (t, c) => (t === "redemption_events" && c.includes("use_by_super_bowl") ? { code: "57014", message: "timeout" } : null));
  const db = redemptionDb(LEAGUE, client as never);
  await assert.rejects(() => db.event(EVENT), /Couldn't read the database/);
  await assert.rejects(() => loadEvents(LEAGUE, {}, client as never), /Couldn't read the database/);
  await assert.rejects(() => updateEvent(db, EVENT, { title: "Holiday" }, ADMIN));
  assert.equal(tables.redemption_events[0].use_by, "2026-12-05T00:00:00.000Z", "the stamped date stays");
});

// ---------- final review (2026-12-25) ----------

const grantItems3 = (qty: number) => [{ id: ITEM, grantKey: "ota", label: "OTA", qty, special: null }] as never;
const gUse = (status: "applied" | "refunded" | "pending", usedAt: string, refundedAt?: string) => ({ redemptionId: PICK, optionItemId: ITEM, qty: 1, status, usedAt, ...(refundedAt ? { refundedAt } : {}) });
const LATE_USE_BY = "2026-12-01T00:00:00.000Z";

test("R1: a use made after the use-by and refunded counts neither way, so use and refund cycles never grow what comes back", () => {
  const pick = { id: PICK, status: "active" } as Redemption;
  // 3 granted; A used in time and refunded late; B uses the returned unit and is refunded too
  const a = gUse("refunded", "2026-11-20T00:00:00.000Z", "2026-12-05T00:00:00.000Z");
  const b = gUse("refunded", "2026-12-06T00:00:00.000Z", "2026-12-07T00:00:00.000Z");
  const line = (uses: ReturnType<typeof gUse>[]) => holdings(pick, grantItems3(3), uses, LATE_USE_BY, NOW)[0];
  assert.deepEqual([line([a, b]).left, line([a, b]).returned, line([a, b]).expiredLeft], [1, true, 2]);
  // C and D do the same: still 1
  const more = [a, b, gUse("refunded", "2026-12-08T00:00:00.000Z", "2026-12-08T01:00:00.000Z"), gUse("refunded", "2026-12-08T02:00:00.000Z", "2026-12-08T03:00:00.000Z")];
  assert.deepEqual([line(more).left, line(more).returned], [1, true]);
  // and a use of the returned unit takes it
  assert.deepEqual([line([...more, gUse("pending", "2026-12-09T00:00:00.000Z")]).left, line([...more, gUse("pending", "2026-12-09T00:00:00.000Z")]).expired], [2, true]);
});

test("the unlock works on a line partly brought back by a late refund", async () => {
  // 2 granted: one used in time and refunded late, one never used
  const tables: Record<string, Row[]> = {
    redemption_events: [eventRow({ use_by: LATE_USE_BY, use_by_super_bowl: false })],
    redemptions: [{ id: PICK, league_id: LEAGUE, event_id: EVENT, discord_user_id: ME, option_id: OPTION, status: "active", redeemed_at: "2026-11-21T00:00:00.000Z" }],
    redemption_uses: [{ ...appliedRow({ message_id: `grant:${USE}`, item_key: "ota", grant_key: "ota", event_id: EVENT }), redemption_id: PICK, option_item_id: ITEM, status: "refunded", used_at: "2026-11-25T00:00:00.000Z", applied_at: "2026-12-05T00:00:00.000Z" }],
    redemption_unlocks: [],
  };
  const client = fakeClient(tables);
  const db = redemptionDb(LEAGUE, client as never);
  const line = async () => grantLines((await db.event(EVENT))!, (await db.redemption(PICK))!, await loadAllMemberUses(LEAGUE, ME, "redemption_uses", client as never), true, NOW)!.items[0];
  const before = await line();
  assert.deepEqual([before.left, before.returned, before.expired, before.canUnlock], [1, true, false, true], "the returned unit is usable, the unused one can be unlocked");
  const r = await unlockItem({ redemption: db.redemption, event: db.event, usesOf: db.usesOf, addUnlock: db.addUnlock! }, NOW, { redemptionId: PICK, optionItemId: ITEM, by: ADMIN });
  assert.ok(r.ok, r.ok ? "" : r.error);
  assert.equal(r.left, 2);
  const after = await line();
  assert.deepEqual([after.left, after.unlocked, after.expired, after.canUnlock], [2, true, false, false], "both usable now");
  // nothing expired unused: no unlock, and no "unlocked already" when it wasn't
  tables.redemption_unlocks.length = 0;
  tables.redemption_uses.push({ ...tables.redemption_uses[0], message_id: "grant:x", status: "applied", used_at: "2026-11-26T00:00:00.000Z", applied_at: "2026-11-27T00:00:00.000Z" });
  const none = await unlockItem({ redemption: db.redemption, event: db.event, usesOf: db.usesOf, addUnlock: db.addUnlock! }, NOW, { redemptionId: PICK, optionItemId: ITEM, by: ADMIN });
  assert.ok(!none.ok && /None of that item expired unused/.test(none.error), none.ok ? "" : none.error);
});

test("the Madden check never confirms a value that reads the same without the use", () => {
  const details = (add: Record<string, number>) => ({ players: [{ id: "1", name: "Player 1", position: "WR" }], add: { "1": add }, from: { "1": { SPD: 80 } } });
  const before = { at: "use" as const, players: { "1": { dev: 0, r: { SPD: 80, STR: 60 }, wt: 200 } } };
  const now = (spd: number) => ({ "1": { dev: 0, r: { SPD: spd, STR: 60 }, wt: 200 } });
  // a Bulking Diet (SPD -1) applied before an SPD +1 OTA; neither entered yet. The posts start the OTA at 79 (after the diet)
  const diet = { itemKey: "bulking", details: { players: [{ id: "1", name: "Player 1", position: "WR" }] }, before, cap: 99, applied: true };
  assert.deepEqual(verifyUse("ota", details({ SPD: 1 }), before, 99, now(80), [diet], DEFAULT_CATALOG, { certain: { "1": { SPD: 79 } } }).state, "cant_check", "80 reads the same without the OTA");
  assert.deepEqual(verifyUse("ota", details({ SPD: 1 }), before, 99, now(80), [diet], DEFAULT_CATALOG).state, "cant_check");
  // 81 is only left to an admin (conservative): the target the posts give (80) is what it reads without the OTA, so it never confirms alone
  assert.deepEqual(verifyUse("ota", details({ SPD: 1 }), before, 99, now(81), [diet], DEFAULT_CATALOG, { certain: { "1": { SPD: 79 } } }).state, "cant_check");
  // with no diet before it, 81 shows it
  assert.deepEqual(verifyUse("ota", details({ SPD: 1 }), before, 99, now(81), [], DEFAULT_CATALOG).state, "confirmed");
});

test("the Madden check: a refunded use's fall put back can't pass for a later boost", () => {
  const p = [{ id: "1", name: "Player 1", position: "WR" }];
  // the snapshot was taken after a Bulking Diet (SPD 80 -> 79); the diet was then refunded (SPD back to 80); an SPD +1 OTA is waiting
  const before = { at: "use" as const, pulledAt: "2026-12-05T06:00:00.000Z", players: { "1": { dev: 0, r: { SPD: 79, STR: 62 }, wt: 210 } } };
  const diet = { itemKey: "bulking", details: { players: p }, before: { at: "use" as const, players: { "1": { dev: 0, r: { SPD: 80, STR: 60 }, wt: 200 } } }, cap: 99, undone: "certain" as const, undoneAt: "2026-12-06T00:00:00.000Z" };
  const ota = { players: p, add: { "1": { SPD: 1 } }, from: { "1": { SPD: 79 } } };
  const at80 = { "1": { dev: 0, r: { SPD: 80, STR: 60 }, wt: 200 } }, at81 = { "1": { dev: 0, r: { SPD: 81, STR: 60 }, wt: 200 } };
  assert.equal(verifyUse("ota", ota, before, 99, at80, [diet]).state, "not_matched", "80 is the restore alone");
  assert.equal(verifyUse("ota", ota, before, 99, at81, [diet]).state, "confirmed");
  // not sure the restore was in: 80 isn't flagged, and never confirms
  assert.equal(verifyUse("ota", ota, before, 99, at80, [{ ...diet, undone: "maybe" }]).state, "cant_check");
  assert.equal(verifyUse("ota", ota, before, 99, at80, [{ ...diet, undoneAt: null }]).state, "cant_check", "when it was put back isn't known");
});

test("the Madden check: a restore put back before the new use's snapshot was pulled is already in it", () => {
  const p = [{ id: "1", name: "Player 1", position: "WR" }];
  // the diet was refunded (SPD 79 -> 80) on 12-02 and synced; the OTA's snapshot, pulled 12-03, reads 80
  const before = { at: "use" as const, pulledAt: "2026-12-03T06:00:00.000Z", players: { "1": { dev: 0, r: { SPD: 80, STR: 60 }, wt: 200 } } };
  const diet = { itemKey: "bulking", details: { players: p }, before: { at: "use" as const, players: { "1": { dev: 0, r: { SPD: 80, STR: 60 }, wt: 200 } } }, cap: 99, undone: "certain" as const, undoneAt: "2026-12-02T00:00:00.000Z" };
  const ota = { players: p, add: { "1": { SPD: 1 } }, from: { "1": { SPD: 80 } } };
  const read = (spd: number) => ({ "1": { dev: 0, r: { SPD: spd, STR: 60 }, wt: 200 } });
  const right = verifyUse("ota", ota, before, 99, read(81), [diet]).state;
  assert.ok(right === "confirmed" || right === "cant_check", right);
  assert.equal(right, "confirmed");
  assert.equal(verifyUse("ota", ota, before, 99, read(81), [{ ...diet, undone: "maybe" }]).state, "confirmed", "a maybe restore before the pull: the same");
  assert.equal(verifyUse("ota", ota, before, 99, read(80), [diet]).state, "not_matched", "and not entered is still told");
});

test("the Super Bowl season: a regular-season pull just before the open says which season; else the next, logged", async () => {
  const e = { opensAt: "2026-12-20T00:00:00.000Z", publishedAt: "2026-12-19T00:00:00.000Z", useBySeason: null as number | null, seen: null as null | { year: number; pulledAt: string } };
  const early = at("2026-12-19T12:00:00.000Z"), open = at("2026-12-21T00:00:00.000Z");
  // before it opens, the latest regular-season pull is kept
  assert.deepEqual(superBowlPlan(e, { year: 2027, stage: 1 }, early, "2026-12-19T06:00:00.000Z"), { step: "seen", seen: { year: 2027, pulledAt: "2026-12-19T06:00:00.000Z" } });
  assert.deepEqual(superBowlPlan({ ...e, seen: { year: 2027, pulledAt: "2026-12-19T06:00:00.000Z" } }, { year: 2027, stage: 1 }, early, "2026-12-19T06:00:00.000Z").step, "none", "the same pull: nothing new");
  assert.deepEqual(superBowlPlan(e, { year: 2027, stage: 2 }, early, "2026-12-19T06:00:00.000Z").step, "none", "an offseason pull isn't kept");
  // an offseason pull newer than the kept one clears it: the league reached the offseason before the open
  assert.deepEqual(superBowlPlan({ ...e, seen: { year: 2027, pulledAt: "2026-12-19T06:00:00.000Z" } }, { year: 2027, stage: 2 }, early, "2026-12-19T09:00:00.000Z"), { step: "seen", seen: null });
  assert.deepEqual(superBowlPlan({ ...e, seen: { year: 2027, pulledAt: "2026-12-19T06:00:00.000Z" } }, { year: 2027, stage: 2 }, early, "2026-12-19T05:00:00.000Z").step, "none", "an older offseason copy doesn't");
  // the first pull after the open is already in the offseason
  const seen = { year: 2027, pulledAt: "2026-12-19T06:00:00.000Z" };
  assert.deepEqual(superBowlPlan({ ...e, seen }, { year: 2027, stage: 2 }, open, "2026-12-20T06:00:00.000Z"), { step: "season", season: 2027 }, "it opened in 2027's season");
  const old = { year: 2027, pulledAt: new Date(Date.parse(e.opensAt) - SEEN_MS - 1).toISOString() };
  assert.deepEqual(superBowlPlan({ ...e, seen: old }, { year: 2027, stage: 2 }, open, "2026-12-20T06:00:00.000Z"), { step: "season", season: 2028, guessed: true }, "too long before the open");
  assert.deepEqual(superBowlPlan(e, { year: 2027, stage: 2 }, open, "2026-12-20T06:00:00.000Z"), { step: "season", season: 2028, guessed: true });
  // every case with nothing to do says why
  assert.match((superBowlPlan(e, { year: 2027, stage: 1 }, open, "2026-12-19T23:00:00.000Z") as { why: string }).why, /before the event opened/);
  assert.match((superBowlPlan(e, { year: 0, stage: 1 }, open, "2026-12-20T06:00:00.000Z") as { why: string }).why, /no valid season/);
  assert.match((superBowlPlan(e, undefined, open, "2026-12-20T06:00:00.000Z") as { why: string }).why, /no valid season/);

  // through the cron: the guess and the stale pull are logged
  const tables: Record<string, Row[]> = { redemption_events: [eventRow({ opens_at: e.opensAt, published_at: e.publishedAt })], leagues: [{ id: LEAGUE, slug: "test" }], redemption_uses: [] };
  const logs: string[] = [];
  let pull = { season: { year: 2027, stage: 1 }, pulledAt: "2026-12-19T06:00:00.000Z" };
  const deps = (now: Date): CronDeps => ({ client: fakeClient(tables) as CronDeps["client"], data: async () => ({ players: [], ...pull }), now: () => now, log: (m) => logs.push(m), posts: {} as CronDeps["posts"] });
  await redemptionCron({}, deps(early));
  assert.deepEqual(tables.redemption_events[0].use_by_seen, seen);
  assert.deepEqual(logs, [], "waiting for the open isn't logged");
  pull = { season: { year: 2027, stage: 1 }, pulledAt: "2026-12-19T23:00:00.000Z" };
  await redemptionCron({}, deps(open));
  assert.equal(tables.redemption_events[0].use_by_season, null);
  assert.match(logs.join("\n"), /not worked out: the league data was pulled 2026-12-19T23:00:00.000Z, before the event opened/);
  pull = { season: { year: 2027, stage: 2 }, pulledAt: "2026-12-20T06:00:00.000Z" };
  await redemptionCron({}, deps(open));
  assert.equal(tables.redemption_events[0].use_by_season, 2027, "the pull seen before the open");
  // no seen pull: the next season, and an admin is told
  tables.redemption_events[0].use_by_season = null; tables.redemption_events[0].use_by_seen = null; logs.length = 0;
  await redemptionCron({}, deps(open));
  assert.equal(tables.redemption_events[0].use_by_season, 2028);
  assert.match(logs.join("\n"), /opened in an offseason with no regular-season pull seen just before; it runs to the 2028 season's offseason/);
  // a data file with no season is logged
  logs.length = 0; tables.redemption_events[0].use_by_season = null;
  const noSeason: CronDeps = { ...deps(open), data: async () => ({ players: [], pulledAt: "2026-12-20T06:00:00.000Z" }) };
  await redemptionCron({}, noSeason);
  assert.match(logs.join("\n"), /no valid season/);
});

test("the post after a failed payout says already undone even when the undo couldn't be worked out", () => {
  const use = viewRow();
  const refund = {
    requestId: REFUND, kind: "store" as const, useMessageId: use.messageId, discordUserId: ME, requestedBy: ME, requestedAt: NOW.toISOString(), useAppliedAt: APPLIED, status: "pending" as const,
    pay: "tickets" as const, giveState: null, amount: 15000, handledBy: ADMIN, handledAt: null, reason: null, needsReview: false, note: "Not given back yet: UnbelievaBoat refused. Tap Applied to try again.",
    undo: null, queueMessageId: null, completedMessageId: null, logMessageId: null,
  };
  const post = refundQueueMessage(refundViewOf(refund, use, { catalog: DEFAULT_CATALOG }));
  assert.match(post.content, /Already undone in Madden: don't remove it again/);
  const fresh = refundQueueMessage(refundViewOf({ ...refund, handledBy: null, note: null }, use, { catalog: DEFAULT_CATALOG }));
  assert.doesNotMatch(fresh.content, /Already undone/, "never tapped: not undone");
});

test("events read the Super Bowl setting in the same query, falling back to the old columns when 0036 isn't run", async () => {
  for (const code of ["42703", "PGRST204"]) {
    const old = eventRow({ use_by: "2026-12-31T00:00:00.000Z" });
    delete old.use_by_super_bowl; delete old.use_by_season;
    const tables: Record<string, Row[]> = { redemption_events: [old], redemptions: [], redemption_uses: [] };
    const asked: string[] = [];
    const client = fakeClient(tables, new Set(), (t, c) => { if (t === "redemption_events") asked.push(c); return t === "redemption_events" && c.includes("use_by_super_bowl") ? { code, message: "no column" } : null; });
    const events = await loadEvents(LEAGUE, {}, client as never);
    assert.deepEqual([events.length, events[0].useBySuperBowl], [1, undefined], "missing column = off");
    assert.ok((await redemptionDb(LEAGUE, client as never).event(EVENT))!.id === EVENT);
    // twice: with the wheel's columns (0037), which need 0036 too, then with 0036's alone
    assert.equal(asked.filter((c) => c.includes("use_by_super_bowl")).length, 2, "asked once each per client, then the old columns");
    // 30 s later it is asked again (the migration may have been run)
    const realNow = Date.now;
    try {
      Date.now = () => realNow() + 31_000;
      await loadEvents(LEAGUE, {}, client as never);
    } finally { Date.now = realNow; }
    assert.equal(asked.filter((c) => c.includes("use_by_super_bowl")).length, 4);
  }
  const on = await loadEvents(LEAGUE, {}, fakeClient({ redemption_events: [eventRow()] }) as never);
  assert.equal(on[0].useBySuperBowl, true);
});

test("/redeem and the site: a returned unit shows no past date", async () => {
  const pick = { id: PICK, status: "active" } as Redemption;
  const h = holdings(pick, grantItems3(1), [gUse("refunded", "2026-11-20T00:00:00.000Z", "2026-12-05T00:00:00.000Z")], LATE_USE_BY, NOW)[0];
  assert.deepEqual([h.expired, h.returned, h.left], [false, true, 1]);
  const { readFileSync } = await import("node:fs");
  assert.match(readFileSync("src/components/league/redemptions/HeldGrants.tsx", "utf8"), /h\.returned \? "Refunded after the use-by: no deadline"/);
  assert.match(readFileSync("src/lib/discord/redeemCommands.ts", "utf8"), /h\.expired && h\.left > 0\) \? `Expired/);
});

// ---------- payouts ----------

test("payout: Tickets given back, then the use or the refund can't be marked: Applied again finishes it, paying once", async () => {
  // the use can't be marked refunded, once
  const w = world({ purchases: [bought(1)] });
  assert.ok((await w.ask()).ok);
  const mark = w.deps.db.markRefunded;
  let marks = 0;
  w.deps.db = { ...w.deps.db, markRefunded: async (k, m, b, t) => (marks++ === 0 ? Promise.reject(new Error("timeout")) : mark(k, m, b, t)) };
  const first = await w.apply();
  assert.ok(!first.ok && first.needsAdmin);
  assert.deepEqual([w.use().status, w.refund().status, w.tables.store_purchases[0].refund_state], ["applied", "applying", "refunded"]);
  assert.ok((await w.apply()).ok);
  assert.deepEqual(w.ub.state.paid, [15000]);
  assert.deepEqual([w.use().status, w.refund().status], ["refunded", "applied"]);

  // the refund can't be marked applied, once
  const v = world({ purchases: [bought(1)] });
  assert.ok((await v.ask()).ok);
  const update = v.deps.db.update;
  let finals = 0;
  v.deps.db = { ...v.deps.db, update: async (id, from, patch) => (patch.status === "applied" && finals++ === 0 ? false : update(id, from, patch)) };
  const once = await v.apply();
  assert.ok(!once.ok && once.needsAdmin);
  assert.deepEqual([v.use().status, v.refund().status], ["refunded", "applying"]);
  assert.ok((await v.apply()).ok);
  assert.deepEqual(v.ub.state.paid, [15000]);
  assert.deepEqual([v.use().status, v.refund().status], ["refunded", "applied"]);
});

test("payout: the purchase can't be marked refunded: flagged, never paid again, finished by Refund finished", async () => {
  const w = world({ purchases: [bought(1)] });
  assert.ok((await w.ask()).ok);
  const finish = w.deps.store.finishRefund;
  let n = 0;
  w.deps.store = { ...w.deps.store, finishRefund: async (...a: Parameters<typeof finish>) => (n++ === 0 ? false : finish(...a)) };
  const first = await w.apply();
  assert.ok(!first.ok && first.needsAdmin);
  assert.deepEqual(w.ub.state.paid, [15000]);
  assert.deepEqual([w.tables.store_purchases[0].refund_state, w.tables.store_purchases[0].needs_review], ["refunding", true]);
  const second = await w.apply();
  assert.ok(!second.ok && second.needsAdmin, "unknown: an admin settles it");
  assert.deepEqual(w.ub.state.paid, [15000], "no second payment");
  // the admin's "Refund finished" on the Store page
  assert.equal(await resolveDb(LEAGUE, w.client).resolveRefund(`site:${REFUND}`, "finished", "Refund finished by an admin", 15000, NOW.toISOString()), "ok");
  assert.ok((await w.apply()).ok);
  assert.deepEqual(w.ub.state.paid, [15000]);
  assert.deepEqual([w.use().status, w.refund().status], ["refunded", "applied"]);
});

test("Cancel: not after a payout that may have landed; a use already refunded is said so", async () => {
  const w = world({ purchases: [bought(1)] });
  assert.ok((await w.ask()).ok);
  w.ub.state.fail = { kind: "unclear" };
  assert.ok(!(await w.apply()).ok);
  const c = await cancelRefund(w.deps, { requestId: REFUND, by: ADMIN });
  assert.ok(!c.ok && c.code === "flagged");
  assert.equal(w.refund().status, "applying");

  const v = world({ purchases: [bought(1)] });
  assert.ok((await v.ask()).ok);
  v.use().status = "refunded";
  const d = await cancelRefund(v.deps, { requestId: REFUND, by: ADMIN });
  assert.ok(!d.ok && d.code === "handled" && /already refunded/.test(d.error));
  assert.equal(v.refund().status, "pending");
});

test("across instances: a lock held elsewhere, a claim lost, an item claimed by another tap: nothing is paid twice", async () => {
  const busy = world({ purchases: [bought(1)] });
  assert.ok((await busy.ask()).ok);
  busy.deps.store = { ...busy.deps.store, lock: async () => "busy" };
  const b = await busy.apply();
  assert.ok(!b.ok && b.code === "busy");
  assert.deepEqual([busy.ub.state.paid, busy.refund().status], [[], "pending"]);

  // the lock ran out under a slow request (it always says ok), and the other instance claimed the purchase first
  const lost = world({ purchases: [bought(1)] });
  assert.ok((await lost.ask()).ok);
  lost.deps.store = { ...lost.deps.store, lock: async () => "ok", claimRefund: async () => false };
  const l = await lost.apply();
  assert.ok(!l.ok && l.code === "unpaid");
  assert.deepEqual(lost.ub.state.paid, []);

  // an item: another instance claims the give between this tap's checks and its own claim
  const item = world();
  assert.ok((await item.ask()).ok);
  const claim = item.deps.db.claimGive;
  item.deps.db = { ...item.deps.db, claimGive: async (rid) => { assert.equal(await claim(rid), true, "the other tap"); item.ub.state.added++; return claim(rid); } };
  const i = await item.apply();
  assert.ok(!i.ok && i.needsAdmin);
  assert.equal(item.ub.state.added, 1, "only the other tap's add");
});

test("the item back: unclear but landed, refused, unreadable after, or not in UnbelievaBoat's store", async () => {
  const landed = world();
  assert.ok((await landed.ask()).ok);
  landed.ub.state.fail = { kind: "unclear", lands: true };
  assert.ok((await landed.apply()).ok);
  assert.deepEqual([landed.ub.state.added, landed.refund().give_state, landed.refund().status], [1, "given", "applied"]);
  assert.ok(!(await landed.apply()).ok);
  assert.equal(landed.ub.state.added, 1);

  const refused = world();
  assert.ok((await refused.ask()).ok);
  refused.ub.state.fail = { kind: "refused" };
  const r = await refused.apply();
  assert.ok(!r.ok && r.code === "ub");
  assert.deepEqual([refused.refund().give_state ?? null, refused.refund().status, refused.ub.state.added], [null, "pending", 0]);
  assert.ok((await refused.apply()).ok);
  assert.equal(refused.ub.state.added, 1);

  const blind = world();
  assert.ok((await blind.ask()).ok);
  let reads = 0;
  const inv = blind.ub.port.inventory;
  blind.deps.ub = { ...blind.ub.port, inventory: async (u) => { if (reads++ > 0) throw new UbError(0, "network", "timed out"); return inv(u); } };
  const x = await blind.apply();
  assert.ok(!x.ok && x.needsAdmin);
  assert.deepEqual([blind.ub.state.added, blind.refund().give_state], [1, "giving"]);
  assert.ok(!(await blind.apply()).ok);
  assert.equal(blind.ub.state.added, 1, "never added again");

  const absent = world();
  assert.ok((await absent.ask()).ok);
  absent.deps.ub = { ...absent.ub.port, storeItems: async () => [] };
  const y = await absent.apply();
  assert.ok(!y.ok && y.code === "ub");
  assert.deepEqual([absent.refund().status, absent.refund().pay], ["pending", "item"]);
  assert.ok((await settleRefund(absent.deps, { requestId: REFUND, by: ADMIN, outcome: "given" })).ok, "given back by hand");
  assert.ok((await absent.apply()).ok);
  assert.deepEqual([absent.ub.state.added, absent.use().status, absent.refund().status], [0, "refunded", "applied"]);
});

test("an item held on the site: with a price the Tickets go back and it isn't held; without, it is held again and UnbelievaBoat isn't called", async () => {
  const camp = { key: "c_camp", label: "Camp Day", group: "training", price: 1_000, enabled: true, archived: false, order: 100, holding: "site", refundable: true, effect: { kind: "manual", text: "Camp", note: false } };
  const catalog = { ...DEFAULT_CATALOG, items: [...DEFAULT_CATALOG.items, camp] } as typeof DEFAULT_CATALOG;
  const held = async (w: ReturnType<typeof world>) => {
    const [bought, used] = await Promise.all([w.deps.store.sitePurchases(ME), w.deps.store.uses(ME)]);
    return siteHeld(bought, used.filter((u) => u.itemKey === "c_camp"), catalog).find((h) => h.key === "c_camp")?.qty ?? 0;
  };
  const use = { item_key: "c_camp", raw_name: "Camp Day", details: { players: OTA.players } };
  const paid = world({ use, purchases: [bought(1, { item_key: "c_camp", raw_name: "Camp Day", amount: 1000 })] });
  paid.deps.catalog = catalog;
  assert.ok((await paid.ask()).ok);
  assert.ok((await paid.apply()).ok);
  assert.deepEqual([paid.ub.state.paid, paid.refund().pay, await held(paid)], [[1000], "tickets", 0]);

  // given free (no price): nothing to pay, the item is held again
  const free = world({ use, purchases: [bought(1, { item_key: "c_camp", raw_name: "Camp Day", amount: 0 })] });
  free.deps.catalog = catalog;
  free.deps.ub = { balance: async () => assert.fail("no UnbelievaBoat call"), adjust: async () => assert.fail("no adjust"), storeItems: async () => assert.fail("no store read"), inventory: async () => assert.fail("no inventory read"), addItem: async () => assert.fail("no add"), removeItem: async () => assert.fail("no remove") };
  assert.equal(await held(free), 0);
  assert.ok((await free.ask()).ok);
  assert.ok((await free.apply()).ok);
  assert.deepEqual([free.refund().pay, await held(free)], ["held", 1]);
});

test("the purchase a use came from: only a paid, unflagged, unclaimed one; two prices, either order, each once", async () => {
  const p = (n: number, over: Partial<SitePurchase> = {}): SitePurchase => ({
    messageId: `site:${n}`, itemKey: "ota", qty: 1, amount: 1000 * n, boughtAt: `2026-12-0${n}T00:00:00.000Z`, needsReview: false, refundState: null, refundRequestId: null, reviewNote: null, ...over,
  });
  const use = { itemKey: "ota", usedAt: "2026-12-08T00:00:00.000Z", qty: 1 };
  assert.equal(purchaseForUse(use, [use], [p(1, { amount: 0 })]), null, "free");
  assert.equal(purchaseForUse(use, [use], [p(1, { reviewNote: "flagged: unclear" })]), null, "flagged");
  assert.equal(purchaseForUse(use, [use], [p(1, { reviewNote: `${PURCHASE_REMOVED} by an admin` })]), null, "removed");
  assert.equal(purchaseForUse(use, [use], [p(1, { refundState: "refunding" })]), null, "being refunded");
  assert.equal(purchaseForUse(use, [use], [p(1, { reviewNote: `${REFUND_NOT_DONE}, resolved by an admin` })])!.amount, 1000, "a refund that didn't happen: still its purchase");

  for (const order of [[0, 1], [1, 0]]) {
    const ids = [uuid(70), uuid(71)];
    const uses = ids.map((id, i) => appliedRow({ message_id: `site:${id}`, used_at: `2026-12-0${3 + i}T00:00:00.000Z` }));
    const w = world({ uses, purchases: [bought(1, { amount: 10000 }), bought(2, { amount: 20000 })] });
    for (const i of order) {
      const rid = uuid(80 + i);
      assert.ok((await w.ask({ requestId: rid, use: `site:${ids[i]}` })).ok);
      assert.ok((await w.apply(ADMIN, rid)).ok);
    }
    assert.equal(w.ub.state.paid.reduce((a, b) => a + b, 0), 30000, `order ${order}`);
    assert.deepEqual(w.tables.store_purchases.map((r) => r.refund_state), ["refunded", "refunded"]);
  }
});

test("a use refund, then an unused item refund of the same item: each purchase is paid back once", async () => {
  // two OTAs bought, one used (it took the older purchase), one still held in UnbelievaBoat
  const w = world({ use: { used_at: "2026-12-05T00:00:00.000Z" }, purchases: [bought(1, { amount: 10000 }), bought(2, { amount: 20000 })] });
  w.ub.state.held = [{ itemId: "u-ota", name: "OTA", quantity: 1 }];
  assert.ok((await w.ask()).ok);
  assert.ok((await w.apply()).ok);
  assert.deepEqual(w.ub.state.paid, [10000]);
  const store = { ...siteDb(LEAGUE, w.client), lock: async () => "ok" as const, unlock: async () => undefined };
  const ub = { ...w.ub.port, removeItem: async () => { w.ub.state.held[0].quantity--; } };
  const r = await refundItem({ ub, db: store, starts: [], now: () => NOW, catalog: DEFAULT_CATALOG }, { discordId: ME, itemKey: "ota", requestId: uuid(90), expectAmount: 20000 });
  assert.ok(r.ok, r.ok ? "" : r.error);
  assert.deepEqual(w.ub.state.paid, [10000, 20000], "the other purchase");
  const again = await refundItem({ ub, db: store, starts: [], now: () => NOW, catalog: DEFAULT_CATALOG }, { discordId: ME, itemKey: "ota", requestId: uuid(91), expectAmount: 10000 });
  assert.ok(!again.ok);
  assert.deepEqual(w.ub.state.paid, [10000, 20000]);
});

// ---------- end to end through the database adapters ----------

const grantWorld = (uses: Row[], o: { refuse?: (t: string, c: string) => DbErr | null; missing?: string[] } = {}) => {
  const tables: Record<string, Row[]> = {
    redemption_events: [eventRow({ use_by: LATE_USE_BY, use_by_super_bowl: false, redemption_options: [{ id: OPTION, position: 1, label: "Option A", redemption_option_items: [{ id: ITEM, position: 1, grant_key: "steroid", label: "Steroid", qty: 2, special: null }] }] })],
    redemptions: [{ id: PICK, league_id: LEAGUE, event_id: EVENT, discord_user_id: ME, option_id: OPTION, status: "active", redeemed_at: "2026-11-21T00:00:00.000Z" }],
    redemption_uses: uses, store_uses: [], store_purchases: [], redemption_unlocks: [],
  };
  const client = fakeClient(tables, new Set(o.missing), o.refuse);
  const db = { ...grantUseDb(LEAGUE, client as never), lock: async () => "ok" as const, unlock: async () => undefined };
  let n = 200;
  const use = () => useGrant(db, () => NOW, {
    discordId: ME, eventId: EVENT, optionItemId: ITEM, requestId: uuid(++n), roster: new Map([[1, { id: 1, name: "Player 1", pos: "WR", dev: 0, ratings: { THP: 60 } }]]), team: "AAA",
    starts: [], players: [{ id: 1 }], choice: "thp",
  });
  return { tables, client, db, use };
};
const grantRow = (over: Row): Row => ({ league_id: LEAGUE, message_id: `grant:${uuid(300 + Math.floor(Math.random() * 1e6))}`, event_id: EVENT, redemption_id: PICK, option_item_id: ITEM, discord_user_id: ME,
  grant_key: "steroid", item_key: "steroid", raw_name: "Steroid", qty: 1, carried: false, source: "site", details: { players: [{ id: "1", name: "Player 1", position: "WR" }], choice: "thp" }, ...over });

test("R1 end to end: the returned unit is used once through the real reads, then the item is expired", async () => {
  const w = grantWorld([grantRow({ status: "refunded", used_at: "2026-11-25T00:00:00.000Z", applied_at: "2026-12-05T00:00:00.000Z" })]);
  const line = holdings((await w.db.activeRedemption(EVENT, ME))!, (await w.db.event(EVENT))!.options[0].items, await w.db.usesOf(PICK), LATE_USE_BY, NOW)[0];
  assert.deepEqual([line.left, line.returned, line.expiredLeft], [1, true, 1]);
  const first = await w.use();
  assert.ok(first.ok, first.ok ? "" : first.error);
  const second = await w.use();
  assert.ok(!second.ok && second.code === "expired", second.ok ? "" : second.error);
});

test("without migration 0036 (42P01 or PGRST205): picks, a grant use, the cron and the other posts' redraw still work", async () => {
  for (const code of ["42P01", "PGRST205"]) {
    const refuse = (t: string, c: string) => (t === "redemption_unlocks" || t === "use_refunds" ? { code, message: "not there" } : t === "redemption_events" && /use_by_(super_bowl|season|seen)/.test(c) ? { code: "42703", message: "no column" } : null);
    const w = grantWorld([], { refuse });
    w.tables.redemption_events[0].use_by = "2027-01-31T00:00:00.000Z";
    assert.equal((await loadRedemptions(LEAGUE, ME, w.client as never)).length, 1, code);
    const used = await w.use();
    assert.ok(used.ok, used.ok ? "" : used.error);
    const logs: string[] = [];
    const out = await redemptionCron({}, { client: w.client as CronDeps["client"], data: async () => null, now: () => NOW, log: (m) => logs.push(m), posts: {} as CronDeps["posts"] });
    assert.doesNotMatch(logs.join("\n"), /failed/, `${code}: ${logs.join(" | ")}`);
    assert.ok(out);
  }
  // the refund posts' redraw throws: the queue posts are still redrawn, and it is only logged
  const redrawn: string[] = [], logs: string[] = [];
  const changed = { ...viewRow(), messageId: "site:a", requestId: uuid(95) };
  const other = { ...viewRow(), messageId: "grant:b", requestId: uuid(96), status: "pending" as const, queueMessageId: "q1" };
  await redrawOtherPosts(changed, { uses: async () => [changed, other], store: async (m) => redrawn.push(m), grant: async (m) => redrawn.push(m), log: (m) => logs.push(m), refunds: async () => { throw new Error("use_refunds does not exist"); } });
  assert.deepEqual(redrawn, ["grant:b"]);
  assert.match(logs.join("\n"), /couldn't redraw the refund posts: use_refunds does not exist/);
});

test("the exact numbers: a use refunded after the snapshot's pull on the same rating makes them plain", () => {
  const b: QueueRow = { ...viewRow(), messageId: "site:b", requestId: uuid(62), usedAt: "2026-12-09T11:00:00.000Z", status: "pending", appliedAt: null };
  const a = (appliedAt: string, add: Record<string, number> = { AWR: 2 }): QueueRow => ({ ...viewRow(), messageId: "site:a", requestId: uuid(63), usedAt: "2026-12-08T00:00:00.000Z", status: "refunded", appliedAt, details: { ...OTA, add: { "1": add } } });
  const todoOf = (others: QueueRow[]) => viewOf(b, { catalog: DEFAULT_CATALOG, others }).players[0].todo;
  assert.equal(todoOf([b, a("2026-12-09T08:00:00.000Z")]), "AWR +4", "refunded after the pull (06:00): the snapshot may hold it");
  assert.equal(todoOf([b, a("2026-12-09T05:00:00.000Z")]), "AWR +4 (78 → 82)", "refunded before the pull");
  assert.equal(todoOf([b, a("2026-12-09T08:00:00.000Z", { SPD: 1 })]), "AWR +4 (78 → 82)", "another rating");
});

test("a refunded use counts toward no redeemed limit, and no Long Snapper School move", async () => {
  const w = grantWorld([
    grantRow({ status: "refunded", used_at: "2026-11-25T00:00:00.000Z", applied_at: "2026-11-26T00:00:00.000Z" }),
    grantRow({ status: "applied", used_at: "2026-11-27T00:00:00.000Z", applied_at: "2026-11-28T00:00:00.000Z" }),
  ]);
  assert.equal((await w.db.limitUses(ME)).length, 1);
  w.tables.redemption_uses.push(grantRow({ item_key: "long_snapper", status: "refunded", used_at: "2026-11-29T00:00:00.000Z", details: { players: [{ id: "7" }] } }));
  w.tables.redemption_uses.push(grantRow({ item_key: "long_snapper", status: "applied", used_at: "2026-11-30T00:00:00.000Z", details: { players: [{ id: "8" }] } }));
  const ls = await longSnapperPlayers((w.client as () => never)(), LEAGUE);
  assert.deepEqual([...(ls ?? [])], [8]);
});

// ---------- the route's work, over fakes ----------

test("the request and Applied: a traded player is refused, a catalog that can't be read stops it, another league's server can't apply it", async () => {
  const w = world({ purchases: [bought(1)] });
  const league = { id: LEAGUE, slug: "a" };
  let team = new Set(["2"]), catalogOk = true;
  const env: RefundEnv = {
    depsFor: async () => { if (!catalogOk) throw new Error("Couldn't read the store's items."); return w.deps; },
    teamPlayers: async () => team, eventUseBy: async () => null,
    refund: (leagueId, id) => refundDb(leagueId, w.client).get(id),
    leagueForGuild: async (g) => (g === "guild-b" ? { id: "league-b", slug: "b" } : league),
    undo: async () => null, view: async () => null, after: () => undefined,
  };
  const who = { userId: "user-1", discordId: ME, admin: false };
  const traded = await askForRefundWith(league, who, { kind: "store", useId: USE }, env);
  assert.equal(traded.status, 403);
  assert.match(String((traded.body as { error?: string }).error), /isn't on your team any more/);
  assert.equal(w.tables.use_refunds.length, 0);

  catalogOk = false; team = new Set(["1"]);
  assert.equal((await askForRefundWith(league, who, { kind: "store", useId: USE }, env)).status, 503);
  catalogOk = true;
  assert.equal((await askForRefundWith(league, who, { kind: "store", useId: USE }, env)).status, 200);
  const rid = String(w.tables.use_refunds[0].request_id);

  catalogOk = false;
  assert.equal((await runRefundAction(league, ADMIN, "apply", rid, {}, env)).status, 503);
  catalogOk = true;
  const other = await discordRefundAction("guild-b", ADMIN, "apply", rid, undefined, env);
  assert.equal(other.status, 404, "league B's server: not in its queue");
  assert.deepEqual([w.ub.state.paid, w.refund().status], [[], "pending"]);
  assert.equal((await discordRefundAction("guild-a", ADMIN, "apply", rid, undefined, env)).status, 200);
  assert.deepEqual(w.ub.state.paid, [15000]);
});

test("the league reaches the offseason before the event opens: it isn't stamped then, and waits for the next offseason", async () => {
  const opensAt = "2026-12-20T00:00:00.000Z";
  const tables: Record<string, Row[]> = { redemption_events: [eventRow({ opens_at: opensAt, published_at: "2026-12-18T00:00:00.000Z" })], leagues: [{ id: LEAGUE, slug: "test" }], redemption_uses: [] };
  let pull = { season: { year: 2027, stage: 1 }, pulledAt: "2026-12-18T06:00:00.000Z" };
  const logs: string[] = [];
  const deps = (now: string): CronDeps => ({ client: fakeClient(tables) as CronDeps["client"], data: async () => ({ players: [], ...pull }), now: () => at(now), log: (m) => logs.push(m), posts: {} as CronDeps["posts"] });
  await redemptionCron({}, deps("2026-12-18T12:00:00.000Z"));
  assert.deepEqual(tables.redemption_events[0].use_by_seen, { year: 2027, pulledAt: "2026-12-18T06:00:00.000Z" });
  // the Super Bowl is played and the league advances before the open
  pull = { season: { year: 2027, stage: 2 }, pulledAt: "2026-12-19T06:00:00.000Z" };
  await redemptionCron({}, deps("2026-12-19T12:00:00.000Z"));
  assert.equal(tables.redemption_events[0].use_by_seen, null);
  pull = { season: { year: 2027, stage: 2 }, pulledAt: "2026-12-20T06:00:00.000Z" };
  await redemptionCron({}, deps("2026-12-20T12:00:00.000Z"));
  assert.deepEqual([tables.redemption_events[0].use_by_season, tables.redemption_events[0].use_by], [2028, null], "not stamped: the next offseason");
  pull = { season: { year: 2028, stage: 1 }, pulledAt: "2027-01-10T06:00:00.000Z" };
  await redemptionCron({}, deps("2027-01-10T12:00:00.000Z"));
  assert.equal(tables.redemption_events[0].use_by, null);
  pull = { season: { year: 2028, stage: 2 }, pulledAt: "2027-03-01T06:00:00.000Z" };
  await redemptionCron({}, deps("2027-03-01T12:00:00.000Z"));
  assert.equal(tables.redemption_events[0].use_by, "2027-03-01T12:00:00.000Z");
  // a stamp only for the season it was planned for
  tables.redemption_events[0].use_by = null; tables.redemption_events[0].use_by_season = 2029;
  await saveSuperBowlStep(LEAGUE, EVENT, { stamp: 2028 }, NOW, fakeClient(tables) as never);
  assert.equal(tables.redemption_events[0].use_by, null);
});

test("setting the Super Bowl use-by clears what the cron worked out; the ready check reads every column", async () => {
  const tables: Record<string, Row[]> = { redemption_events: [eventRow({ use_by_season: 2027, use_by_seen: { year: 2027, pulledAt: "2026-12-01T00:00:00.000Z" } })] };
  const db = redemptionDb(LEAGUE, fakeClient(tables) as never);
  await db.setSuperBowl!(EVENT, true);
  assert.deepEqual([tables.redemption_events[0].use_by_season, tables.redemption_events[0].use_by_seen], [null, null]);
  const cols: string[] = [];
  const ready = redemptionDb(LEAGUE, fakeClient(tables, new Set(), (t, c) => { cols.push(c); return c.includes("use_by_seen") ? { code: "42703", message: "column use_by_seen does not exist" } : null; }) as never);
  assert.equal(await ready.superBowlReady!(), false);
  assert.ok(cols.some((c) => c.includes("use_by_seen")));
});
