// Refunds of applied uses, the Super Bowl use-by, the admin unlock and the inventory tab's lines (Nick, 2026-12-25). The real database
// adapters (refundDb, siteDb, redemptionDb) run over a small in-memory client; UnbelievaBoat and Discord are fakes. No network, no
// database; every id and name is made up.
import { test } from "node:test";
import assert from "node:assert/strict";
import { postRefund, redrawRefundPosts, refundTap, type RefundPostDeps } from "../src/lib/discord/refundQueue";
import type { ComponentInteraction } from "../src/lib/discord/marketButtons";
import { applyRefund, cancelRefund, requestRefund, settleRefund, type RefundDeps } from "../src/lib/refunds/actions";
import { loadRefunds, refundDb, RefundsUnavailable } from "../src/lib/refunds/db";
import { grantLines, inventoryLine } from "../src/lib/refunds/inventory";
import { askProblem, purchaseForUse, refundWindow, type Asker } from "../src/lib/refunds/rules";
import { siteRefunds, type RefundSiteDeps } from "../src/lib/refunds/site";
import { refundAskedText, refundCancelledText, refundCompletedMessage, refundQueueMessage, refundViewOf } from "../src/lib/refunds/text";
import { undoLines, type UndoData } from "../src/lib/refunds/undo";
import { createEvent, updateEvent, type RedemptionDb } from "../src/lib/redemptions/actions";
import { redemptionCron, type CronDeps } from "../src/lib/redemptions/cron";
import { loadEvents, loadSuperBowlEvents, redemptionDb } from "../src/lib/redemptions/db";
import { countsAsGrantUse, holdings } from "../src/lib/redemptions/holdings";
import { DEFAULT_REDEMPTION_CATALOG } from "../src/lib/redemptions/inventory";
import { superBowlStep } from "../src/lib/redemptions/superBowl";
import { unlockItem } from "../src/lib/redemptions/unlock";
import type { RedemptionEvent, Redemption } from "../src/lib/redemptions/types";
import type { Player } from "../src/lib/league/types";
import type { UbHeld, UbItem } from "../src/lib/store/catalog";
import { DEFAULT_CATALOG } from "../src/lib/store/catalogDoc/defaults";
import { countsAsUse, loadUses } from "../src/lib/store/db";
import { VERIFY_CODES } from "../src/lib/store/verify";
import { RATING_KEYS } from "../src/lib/league/ratings";
import { memberStatus, viewOf, type QueueRow } from "../src/lib/store/queueText";
import { siteDb } from "../src/lib/store/siteDb";
import { REFUND_NOT_DONE, type SitePurchase } from "../src/lib/store/refund";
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

/** Supabase's query builder, as far as these reads and writes use it, over rows in memory. A table in `missing` isn't there. */
function fakeClient(tables: Record<string, Row[]>, missing: Set<string> = new Set()) {
  const clash = (table: string, rows: Row[], row: Row) => rows.some((r) => {
    if (table === "use_refunds") return r.league_id === row.league_id && (r.request_id === row.request_id || (r.status !== "cancelled" && r.use_message_id === row.use_message_id));
    if (table === "redemption_unlocks") return r.redemption_id === row.redemption_id && r.option_item_id === row.option_item_id;
    return false;
  });
  const from = (table: string) => {
    const rows = (tables[table] ??= []);
    const tests: ((r: Row) => boolean)[] = [];
    let change: Row | null = null, added: Row | null = null, window: [number, number] | null = null;
    const sorts: { col: string; asc: boolean }[] = [];
    const run = () => {
      if (missing.has(table)) return { data: null, count: null, error: { code: "42P01", message: `relation "${table}" does not exist` } };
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
      select: () => q,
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

function world(o: { use?: Row; purchases?: Row[]; grant?: boolean; missing?: string[] } = {}) {
  const tables: Record<string, Row[]> = {
    store_uses: o.grant ? [] : [appliedRow(o.use)],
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
  const ask = (over: { requestId?: string; asker?: Asker; useBy?: string | null } = {}) =>
    requestRefund(deps, { kind, useMessageId: `site:${USE}`, requestId: over.requestId ?? REFUND, by: ME, asker: over.asker ?? owner, useBy: over.useBy ?? null });
  const apply = (by = ADMIN) => applyRefund(deps, { requestId: REFUND, by });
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
  assert.match(ask({ discordId: ME, admin: true, team: null }, row, at("2026-12-11T00:00:00.000Z")), /24 hours/);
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
  assert.equal(superBowlStep({ ...e, publishedAt: null }, { year: 2027, stage: 1 }, NOW), null);
  assert.equal(superBowlStep(e, { year: 2027, stage: 1 }, NOW), null, "not open yet");
  const open = at("2026-12-21T00:00:00.000Z");
  assert.deepEqual(superBowlStep(e, { year: 2027, stage: 1 }, open), { season: 2027 });
  assert.deepEqual(superBowlStep(e, { year: 2027, stage: 2 }, open), { season: 2028 }, "opened in an offseason: the next one");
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
    client: fakeClient(tables) as CronDeps["client"], data: async () => ({ players: [], season }), now: () => NOW, log: (m) => assert.fail(m),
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
  const base = fakeClient(tables, new Set(["redemption_unlocks"]));
  // the database refuses a query that names a column it hasn't got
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
