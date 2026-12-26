// Store rebuild phase 5: the admin queue for item uses (Applied, Cancel), what counts as a use once one is cancelled, who may use the queue,
// the Discord posts, and the check against Madden after a sync. Pure checks with fakes: no network, no database; every id is made up.
import { test } from "node:test";
import assert from "node:assert/strict";
import { applyUse, cancelUse, CANCEL_OFF, FLAGGED_NO_CANCEL, type QueueDb, type QueueDeps } from "../src/lib/store/queue";
import { queueDb, queueCancelReady, resetQueueReady, saveQueueMessageId, loadWaitingVerify, saveVerify, loadQueueLists } from "../src/lib/store/queueDb";
import { todoFor, viewOf, memberStatus, CANCEL_BY_HAND, canCancel, type QueueRow } from "../src/lib/store/queueText";
import { countsAsUse, loadUses } from "../src/lib/store/db";
import { refundableOf } from "../src/lib/store/refund";
import { heldRows, type UbHeld, type UbItem } from "../src/lib/store/catalog";
import { LOCK_MS } from "../src/lib/store/locks";
import { CANCEL_IN_PROGRESS_MS, IN_PROGRESS_MS, resolveReview, stillInProgress, type ResolveDeps } from "../src/lib/store/resolve";
import { resolveDb } from "../src/lib/store/siteDb";
import { UbError, type UbPort } from "../src/lib/store/ub";
import { siteQueueAction, type SiteQueueDeps } from "../src/lib/store/queueSite";
import {
  QUEUE_APPLY, QUEUE_CANCEL, QUEUE_MODAL, ROLE_CHECK_FAILED, completedMessage, flagText, postFlagNotice, queueCancelGate, queueCancelModal, queueMessage, queueTap,
  refreshCompletedMessage, refreshQueueMessage, type QueueEnv, type QueueMsgDeps,
} from "../src/lib/discord/storeQueue";
import { NOT_ADMIN } from "../src/lib/discord/admin";
import { MAX_CHECKS, MAX_DAYS, expireNote, isCheckable, nextStep, snapOf, snapshotOf, verifyLine, verifyUse, windowOver, type PlayerSnap, type Snapshot } from "../src/lib/store/verify";
import { verifyApplied, type VerifyDeps } from "../src/lib/store/verifyRun";
import type { Player } from "../src/lib/league/types";
import { RATING_KEYS } from "../src/lib/league/ratings";
import type { UseDetails } from "../src/lib/store/eligibility";
import type { StoredUse } from "../src/lib/store/report";

const ME = "100000000000000001";
const ADMIN = "100000000000000002";
const RID = "11111111-2222-3333-4444-555555555555";
const RID2 = "11111111-2222-3333-4444-666666666666";
const NOW = new Date("2026-12-10T12:00:00.000Z");
const LEAGUE = "league-1";

const OTA_DETAILS: UseDetails = {
  players: [{ id: "1", name: "Player One", position: "WR" }],
  add: { "1": { AWR: 4, MCV: 3 } }, from: { "1": { AWR: 78, MCV: 60 } }, team: "AAA",
};

function row(over: Partial<QueueRow> = {}): QueueRow {
  return {
    messageId: `site:${RID}`, requestId: RID, discordUserId: ME, itemKey: "ota", rawName: "OTA", carried: false, usedAt: "2026-12-09T12:00:00.000Z",
    details: OTA_DETAILS, status: "pending", needsReview: false, reviewNote: null, appliedBy: null, appliedAt: null, queueMessageId: null,
    completedMessageId: null, before: null, verifyState: null, verifyChecks: 0, verifySyncAt: null, verifiedAt: null, verifyNote: null, ...over,
  };
}

// ---------- fakes ----------

type Fault = (op: string, n: number) => Error | undefined;
class FakeUb implements UbPort {
  log: string[] = [];
  counts = new Map<string, number>();
  inv: UbHeld[];
  constructor(public items: UbItem[], inv: UbHeld[], public fault: Fault = () => undefined) { this.inv = inv.map((i) => ({ ...i })); }
  private step(op: string) { const n = (this.counts.get(op) || 0) + 1; this.counts.set(op, n); this.log.push(op); const e = this.fault(op, n); if (e) throw e; }
  async balance() { return 0; }
  async adjust() { return 0; }
  async storeItems() { this.step("storeItems"); return this.items; }
  async inventory() { this.step("inventory"); return this.inv.map((i) => ({ ...i })); }
  async addItem(_id: string, itemId: string) { this.step("addItem"); const h = this.inv.find((i) => i.itemId === itemId); if (h) h.quantity++; else this.inv.push({ itemId, name: this.items.find((i) => i.id === itemId)!.name, quantity: 1 }); }
  async removeItem() { this.step("removeItem"); }
}
const STORE: UbItem[] = [
  { id: "u-ota", name: "OTA", price: 15000 },
  { id: "u-xl", name: "OTA-XL", price: 18000 },
  { id: "u-old", name: "Extra OTA (3 Max Per Season)", price: 15000 },
  { id: "u-steroid", name: "Steroid", price: 40000 },
];
const failure = (kind: "refused" | "permission" | "unclear", status = 400) =>
  kind === "unclear" ? new UbError(0, "network", "timed out") : kind === "permission" ? new UbError(403, "permission", "no") : new UbError(status, "client", "refused");

/** An in-memory QueueDb with the same conditional updates as the real one. */
class FakeQueueDb implements QueueDb {
  rows = new Map<string, QueueRow>();
  held = new Map<string, string>(); // member -> lock request
  flagged: { id: string; note: string }[] = [];
  notReady = false; // migration 0021 not run: the status check refuses 'cancelling'
  other = false; // the member has another request waiting for an admin
  down = false;
  applied: { by: string; at: string; verify: unknown }[] = [];
  constructor(...rs: QueueRow[]) { for (const r of rs) this.rows.set(r.messageId, { ...r }); }
  async get(id: string) { if (this.down) throw new (await import("../src/lib/store/actions")).StoreUnavailable("down"); const r = this.rows.get(id); return r ? { ...r } : null; }
  async markApplied(id: string, by: string, at: string, verify: { state: "waiting" | "cant_check"; note: string | null; before: Snapshot | null }) {
    const r = this.rows.get(id);
    if (!r || r.status !== "pending" || r.needsReview) return false;
    Object.assign(r, { status: "applied", appliedBy: by, appliedAt: at, verifyState: verify.state, verifyNote: verify.note, before: verify.before });
    this.applied.push({ by, at, verify });
    return true;
  }
  async claimCancel(id: string, note: string) {
    if (this.notReady) return "not_ready" as const;
    const r = this.rows.get(id);
    if (!r || r.status !== "pending" || r.needsReview || r.reviewNote != null) return "taken" as const; // the real update also needs review_note null
    Object.assign(r, { status: "cancelling", needsReview: true, reviewNote: note });
    return "ok" as const;
  }
  async releaseCancel(id: string) {
    const r = this.rows.get(id);
    if (!r || r.status !== "cancelling" || !/^cancel in progress/.test(r.reviewNote || "")) return false;
    Object.assign(r, { status: "pending", needsReview: false, reviewNote: null });
    return true;
  }
  async finishCancel(id: string, by: string, at: string, note: string) {
    const r = this.rows.get(id);
    if (!r || r.status !== "cancelling") return false;
    Object.assign(r, { status: "cancelled", needsReview: false, reviewNote: note, appliedBy: by, appliedAt: at });
    return true;
  }
  async flagCancel(id: string, note: string) {
    const r = this.rows.get(id);
    if (!r || r.status !== "cancelling") return false;
    r.needsReview = true; r.reviewNote = note; this.flagged.push({ id, note });
    return true;
  }
  async lock(member: string, request: string) { if (this.held.has(member)) return "busy" as const; this.held.set(member, request); return "ok" as const; }
  async unlock(member: string, request: string) { if (this.held.get(member) === request) this.held.delete(member); }
  async blocked() { return this.other; }
}

const qdeps = (ub: FakeUb, db: FakeQueueDb, extra: Partial<QueueDeps> = {}): QueueDeps => ({ ub, db, now: () => NOW, ...extra });

// ---------- Applied ----------

test("Applied: one conditional update; a second click or another admin finds it already handled", async () => {
  const db = new FakeQueueDb(row()), ub = new FakeUb(STORE, []);
  const a = await applyUse(qdeps(ub, db), { requestId: RID, by: ADMIN });
  assert.ok(a.ok && a.outcome === "applied");
  assert.equal(db.rows.get(`site:${RID}`)!.status, "applied");
  assert.equal(db.rows.get(`site:${RID}`)!.appliedBy, ADMIN);
  assert.equal(db.rows.get(`site:${RID}`)!.appliedAt, NOW.toISOString());
  const again = await applyUse(qdeps(ub, db), { requestId: RID, by: "100000000000000003" });
  assert.ok(!again.ok && again.code === "handled" && /already applied/.test(again.error));
  assert.equal(db.applied.length, 1, "only one update went through");
  assert.deepEqual(ub.log, [], "Applied never touches UnbelievaBoat");
});

test("Applied: two admins at once, only one wins", async () => {
  const db = new FakeQueueDb(row()), ub = new FakeUb(STORE, []);
  const rs = await Promise.all([applyUse(qdeps(ub, db), { requestId: RID, by: ADMIN }), applyUse(qdeps(ub, db), { requestId: RID, by: "100000000000000003" })]);
  assert.equal(rs.filter((r) => r.ok).length, 1);
  assert.equal(rs.filter((r) => !r.ok && r.code === "handled").length, 1);
  assert.equal(db.applied.length, 1);
});

test("Applied: unknown, bad and flagged requests are refused", async () => {
  const db = new FakeQueueDb(row({ messageId: `site:${RID2}`, requestId: RID2, needsReview: true, reviewNote: "check it" })), ub = new FakeUb(STORE, []);
  const missing = await applyUse(qdeps(ub, db), { requestId: RID, by: ADMIN });
  assert.ok(!missing.ok && missing.code === "not_found");
  const bad = await applyUse(qdeps(ub, db), { requestId: "nope", by: ADMIN });
  assert.ok(!bad.ok && bad.code === "bad");
  const flagged = await applyUse(qdeps(ub, db), { requestId: RID2, by: ADMIN });
  assert.ok(!flagged.ok && flagged.code === "flagged" && /Needs an admin/.test(flagged.error));
  db.down = true;
  const down = await applyUse(qdeps(ub, db), { requestId: RID2, by: ADMIN });
  assert.ok(!down.ok && down.code === "unavailable");
});

test("Applied records how it will be checked: its snapshot from when it was made; with none it is 'can't check' (never a snapshot taken now); items that can't be seen are not checked", async () => {
  const snap: Snapshot = { at: "use", players: { "1": { dev: 0, r: { AWR: 78 } } } };
  const ub = new FakeUb(STORE, []);
  const own = new FakeQueueDb(row({ before: snap }));
  await applyUse(qdeps(ub, own), { requestId: RID, by: ADMIN });
  assert.deepEqual(own.applied[0].verify, { state: "waiting", note: null, before: snap });
  // made before the check existed: by Apply time the ratings may already show the change, so nothing is read now and it isn't checked
  const old = new FakeQueueDb(row());
  const r = await applyUse(qdeps(ub, old), { requestId: RID, by: ADMIN });
  const v = old.applied[0].verify as { state: string; note: string; before: Snapshot | null };
  assert.equal(v.state, "cant_check");
  assert.equal(v.before, null);
  assert.match(v.note, /made before the check against Madden existed/);
  assert.ok(r.ok && r.row.verifyState === "cant_check");
  const am = new FakeQueueDb(row({ itemKey: "amnesty", details: { players: [{ id: "1", name: "Player One", position: "WR" }] } }));
  await applyUse(qdeps(ub, am), { requestId: RID, by: ADMIN });
  assert.equal((am.applied[0].verify as { state: string }).state, "cant_check");
});

// ---------- Cancel ----------

test("Cancel: claims the row, gives one item back, confirms the count, marks it cancelled with the reason", async () => {
  const db = new FakeQueueDb(row()), ub = new FakeUb(STORE, [{ itemId: "u-ota", name: "OTA", quantity: 2 }]);
  const r = await cancelUse(qdeps(ub, db), { requestId: RID, by: ADMIN, reason: "  wrong   player\n" });
  assert.ok(r.ok && r.outcome === "cancelled");
  assert.equal(ub.inv.find((i) => i.itemId === "u-ota")!.quantity, 3);
  const saved = db.rows.get(`site:${RID}`)!;
  assert.equal(saved.status, "cancelled");
  assert.equal(saved.needsReview, false);
  assert.equal(saved.reviewNote, "cancelled: wrong player");
  assert.equal(saved.appliedBy, ADMIN);
  assert.equal(ub.counts.get("addItem"), 1);
  assert.equal(db.held.size, 0, "the member's lock is released");
  assert.equal(memberStatus(viewOf(saved)), "Cancelled: wrong player");
  assert.equal(memberStatus(viewOf(row({ status: "applied", verifyState: "waiting" }))), "Applied");
  assert.equal(memberStatus(viewOf(row({ status: "applied", verifyState: "confirmed" }))), "Applied, confirmed in Madden");
});

test("Cancel: no reason is fine", async () => {
  const db = new FakeQueueDb(row()), ub = new FakeUb(STORE, []);
  const r = await cancelUse(qdeps(ub, db), { requestId: RID, by: ADMIN });
  assert.ok(r.ok);
  assert.equal(db.rows.get(`site:${RID}`)!.reviewNote, "cancelled");
});

test("Cancel: an Extra OTA (old name) use gives back the regular OTA", async () => {
  const db = new FakeQueueDb(row({ carried: true, rawName: "Extra OTA (3 Max Per Season)" })), ub = new FakeUb(STORE, []);
  const r = await cancelUse(qdeps(ub, db), { requestId: RID, by: ADMIN });
  assert.ok(r.ok);
  assert.deepEqual(ub.inv.map((i) => [i.itemId, i.quantity]), [["u-ota", 1]]);
  const xl = new FakeQueueDb(row({ itemKey: "ota_xl", carried: true, rawName: "Extra OTA XL" })), ub2 = new FakeUb(STORE, []);
  const r2 = await cancelUse(qdeps(ub2, xl), { requestId: RID, by: ADMIN });
  assert.ok(r2.ok);
  assert.deepEqual(ub2.inv.map((i) => [i.itemId, i.quantity]), [["u-xl", 1]]);
});

test("Cancel: a clean refusal gives the claim back, so the use is pending again and nothing moved", async () => {
  const db = new FakeQueueDb(row()), ub = new FakeUb(STORE, [], (op) => (op === "addItem" ? failure("refused", 400) : undefined));
  const r = await cancelUse(qdeps(ub, db), { requestId: RID, by: ADMIN });
  assert.ok(!r.ok && r.code === "ub" && !r.needsAdmin);
  const saved = db.rows.get(`site:${RID}`)!;
  assert.equal(saved.status, "pending");
  assert.equal(saved.needsReview, false);
  assert.equal(saved.reviewNote, null);
  assert.equal(ub.inv.length, 0);
  assert.equal(db.held.size, 0);
  // and it can be tried again
  const ub2 = new FakeUb(STORE, []);
  assert.ok((await cancelUse(qdeps(ub2, db), { requestId: RID, by: ADMIN })).ok);
});

test("Cancel: a permission refusal says so and also gives the claim back", async () => {
  const db = new FakeQueueDb(row()), ub = new FakeUb(STORE, [], (op) => (op === "addItem" ? failure("permission", 403) : undefined));
  const r = await cancelUse(qdeps(ub, db), { requestId: RID, by: ADMIN });
  assert.ok(!r.ok && r.code === "permission");
  assert.equal(db.rows.get(`site:${RID}`)!.status, "pending");
});

test("Cancel: a timeout where the inventory did get exactly one more is confirmed and finished", async () => {
  const db = new FakeQueueDb(row()), ub = new FakeUb(STORE, []);
  const real = ub.addItem.bind(ub);
  ub.addItem = async (...a) => { await real(...a); throw failure("unclear"); }; // UnbelievaBoat did it, the answer was lost
  const r = await cancelUse(qdeps(ub, db), { requestId: RID, by: ADMIN });
  assert.ok(r.ok);
  assert.equal(ub.inv[0].quantity, 1);
  assert.equal(db.rows.get(`site:${RID}`)!.status, "cancelled");
});

test("Cancel: a timeout with nothing added is flagged for an admin, kept as cancelling, never retried, and tells the admins' channel", async () => {
  const db = new FakeQueueDb(row()), ub = new FakeUb(STORE, [], (op) => (op === "addItem" ? failure("unclear") : undefined));
  const told: unknown[] = [];
  const r = await cancelUse(qdeps(ub, db, { flagged: (n) => told.push(n) }), { requestId: RID, by: ADMIN });
  assert.ok(!r.ok && r.code === "unconfirmed" && r.needsAdmin);
  const saved = db.rows.get(`site:${RID}`)!;
  assert.equal(saved.status, "cancelling");
  assert.equal(saved.needsReview, true);
  assert.match(saved.reviewNote!, /wasn't confirmed/);
  assert.equal(ub.counts.get("addItem"), 1, "never retried");
  assert.equal(told.length, 1);
  assert.deepEqual((told[0] as { kind: string; requestId: string }).kind, "cancel");
  // clicking Cancel again does nothing: the use is being cancelled
  const again = await cancelUse(qdeps(ub, db), { requestId: RID, by: ADMIN });
  assert.ok(!again.ok && again.code === "handled");
  assert.equal(ub.counts.get("addItem"), 1);
  // and telling the admins' channel failing changes nothing
  const db2 = new FakeQueueDb(row()), ub2 = new FakeUb(STORE, [], (op) => (op === "addItem" ? failure("unclear") : undefined));
  const r2 = await cancelUse(qdeps(ub2, db2, { flagged: () => { throw new Error("discord down"); } }), { requestId: RID, by: ADMIN });
  assert.ok(!r2.ok && r2.code === "unconfirmed");
});

test("Cancel: a clean answer but the count is not exactly one more is flagged, not marked cancelled", async () => {
  const db = new FakeQueueDb(row()), ub = new FakeUb(STORE, []);
  ub.addItem = async () => { ub.inv.push({ itemId: "u-ota", name: "OTA", quantity: 2 }); }; // two came back
  const r = await cancelUse(qdeps(ub, db), { requestId: RID, by: ADMIN });
  assert.ok(!r.ok && r.code === "unconfirmed" && r.needsAdmin);
  assert.equal(db.rows.get(`site:${RID}`)!.status, "cancelling");
  assert.match(db.rows.get(`site:${RID}`)!.reviewNote!, /didn't add exactly one/);
});

test("Cancel: the use that can't be marked cancelled after the item went back is flagged", async () => {
  const db = new FakeQueueDb(row()), ub = new FakeUb(STORE, []);
  db.finishCancel = async () => false;
  const r = await cancelUse(qdeps(ub, db), { requestId: RID, by: ADMIN });
  assert.ok(!r.ok && r.code === "unconfirmed" && r.needsAdmin);
  assert.equal(ub.inv[0].quantity, 1);
  assert.equal(db.rows.get(`site:${RID}`)!.status, "cancelling");
});

test("Cancel: a double click or two admins at once gives the item back once", async () => {
  const db = new FakeQueueDb(row()), ub = new FakeUb(STORE, []);
  const rs = await Promise.all([cancelUse(qdeps(ub, db), { requestId: RID, by: ADMIN }), cancelUse(qdeps(ub, db), { requestId: RID, by: "100000000000000003" })]);
  assert.equal(rs.filter((r) => r.ok).length, 1);
  assert.equal(ub.counts.get("addItem"), 1);
  assert.equal(ub.inv[0].quantity, 1);
  assert.equal(db.rows.get(`site:${RID}`)!.status, "cancelled");
});

test("Cancel: two requests that both read the row before either claims it still give back once (the claim is the conditional update)", async () => {
  const db = new FakeQueueDb(row()), ub = new FakeUb(STORE, []);
  // another process (another server instance: no shared in-memory queue) races: the second lock attempt is refused, or the second claim finds it taken
  const other = new FakeQueueDb(); other.rows = db.rows; // shares the rows, has its own lock table
  const rs = await Promise.all([cancelUse(qdeps(ub, db), { requestId: RID, by: ADMIN }), cancelUse(qdeps(ub, other), { requestId: RID, by: "100000000000000003" })]);
  assert.equal(rs.filter((r) => r.ok).length, 1);
  assert.equal(ub.counts.get("addItem"), 1);
});

test("Cancel: a Cancel and an Applied at once, only one happens", async () => {
  const db = new FakeQueueDb(row()), ub = new FakeUb(STORE, []);
  const [c, a] = await Promise.all([cancelUse(qdeps(ub, db), { requestId: RID, by: ADMIN }), applyUse(qdeps(ub, db), { requestId: RID, by: ADMIN })]);
  const status = db.rows.get(`site:${RID}`)!.status;
  assert.ok(c.ok !== a.ok || (!c.ok && !a.ok), "never both");
  if (a.ok) { assert.equal(status, "applied"); assert.equal(ub.counts.get("addItem") || 0, 0); } else { assert.equal(status, "cancelled"); }
});

test("Cancel: an already handled or flagged use, a busy member and another waiting request move nothing", async () => {
  const applied = new FakeQueueDb(row({ status: "applied", appliedBy: ADMIN })), ub = new FakeUb(STORE, []);
  const h = await cancelUse(qdeps(ub, applied), { requestId: RID, by: ADMIN });
  assert.ok(!h.ok && h.code === "handled" && h.row?.status === "applied");
  const flagged = new FakeQueueDb(row({ needsReview: true, reviewNote: "x" }));
  assert.equal(((await cancelUse(qdeps(ub, flagged), { requestId: RID, by: ADMIN })) as { code: string }).code, "flagged");
  const busy = new FakeQueueDb(row()); busy.held.set(ME, "something else");
  assert.equal(((await cancelUse(qdeps(ub, busy), { requestId: RID, by: ADMIN })) as { code: string }).code, "busy");
  const blocked = new FakeQueueDb(row()); blocked.other = true;
  assert.equal(((await cancelUse(qdeps(ub, blocked), { requestId: RID, by: ADMIN })) as { code: string }).code, "blocked");
  assert.equal(blocked.rows.get(`site:${RID}`)!.status, "pending");
  assert.equal(ub.counts.get("addItem") || 0, 0);
});

test("Cancel: before migration 0021 the claim is refused and nothing changes", async () => {
  const db = new FakeQueueDb(row()); db.notReady = true;
  const ub = new FakeUb(STORE, []);
  const r = await cancelUse(qdeps(ub, db), { requestId: RID, by: ADMIN });
  assert.ok(!r.ok && r.code === "not_ready" && r.error === CANCEL_OFF);
  assert.match(CANCEL_OFF, /migration 0021/);
  assert.equal(db.rows.get(`site:${RID}`)!.status, "pending");
  assert.equal(ub.counts.get("addItem") || 0, 0);
  // Applied still works without it
  assert.ok((await applyUse(qdeps(ub, db), { requestId: RID, by: ADMIN })).ok);
});

test("Cancel: an item UnbelievaBoat's store doesn't have is not given back (and not claimed)", async () => {
  const db = new FakeQueueDb(row({ itemKey: "bulking", details: { players: [{ id: "1", name: "Player One", position: "WR" }] } })), ub = new FakeUb(STORE, []);
  const r = await cancelUse(qdeps(ub, db), { requestId: RID, by: ADMIN });
  assert.ok(!r.ok && r.code === "not_in_store");
  assert.equal(db.rows.get(`site:${RID}`)!.status, "pending");
});

test("Cancel: reading the store fails before the claim, so nothing is claimed", async () => {
  const db = new FakeQueueDb(row()), ub = new FakeUb(STORE, [], (op) => (op === "inventory" ? failure("unclear") : undefined));
  const r = await cancelUse(qdeps(ub, db), { requestId: RID, by: ADMIN });
  assert.ok(!r.ok);
  assert.equal(db.rows.get(`site:${RID}`)!.status, "pending");
  assert.equal(ub.counts.get("addItem") || 0, 0);
});

test("Cancel: a clean answer but the inventory can't be read back is NOT marked cancelled: flagged, claim kept, never retried", async () => {
  const db = new FakeQueueDb(row()), ub = new FakeUb(STORE, [{ itemId: "u-ota", name: "OTA", quantity: 2 }], (op, n) => (op === "inventory" && n >= 2 ? failure("unclear") : undefined));
  const told: unknown[] = [];
  const r = await cancelUse(qdeps(ub, db, { flagged: (n) => told.push(n) }), { requestId: RID, by: ADMIN });
  assert.ok(!r.ok && r.code === "unconfirmed" && r.needsAdmin);
  assert.match(r.error, /couldn't be read back/);
  const saved = db.rows.get(`site:${RID}`)!;
  assert.equal(saved.status, "cancelling");
  assert.equal(saved.needsReview, true);
  assert.match(saved.reviewNote!, /was added but the inventory couldn't be read back to confirm it: held 2 before, unreadable after/);
  assert.equal(ub.counts.get("addItem"), 1, "never retried");
  assert.equal(told.length, 1);
});

test("Cancel: a use that was ever flagged (even settled since) is refused, moves nothing, can still be Applied; so is the claim itself", async () => {
  const settled = row({ reviewNote: "resolved by 100000000000000002 at 2026-12-10T10:00:00.000Z" });
  assert.equal(canCancel(settled), false);
  assert.equal(canCancel(row()), true);
  const db = new FakeQueueDb(settled), ub = new FakeUb(STORE, []);
  const r = await cancelUse(qdeps(ub, db), { requestId: RID, by: ADMIN });
  assert.ok(!r.ok && r.code === "flagged" && r.error === FLAGGED_NO_CANCEL);
  assert.match(r.error, /flagged/);
  assert.match(r.error, /by hand/);
  assert.equal(db.rows.get(`site:${RID}`)!.status, "pending");
  assert.deepEqual(ub.log, [], "UnbelievaBoat wasn't even read");
  assert.equal(db.held.size, 0);
  // flagged between the read and the claim (the claim needs no review note): the reread says why
  const racy = new FakeQueueDb(row()), ub2 = new FakeUb(STORE, []);
  const claim = racy.claimCancel.bind(racy);
  racy.claimCancel = async (id, note) => { racy.rows.get(id)!.reviewNote = "flagged meanwhile"; return claim(id, note); };
  const r2 = await cancelUse(qdeps(ub2, racy), { requestId: RID, by: ADMIN });
  assert.ok(!r2.ok && r2.code === "flagged");
  assert.equal(ub2.counts.get("addItem") || 0, 0);
  // Applied is still fine
  const a = await applyUse(qdeps(ub, db), { requestId: RID, by: ADMIN });
  assert.ok(a.ok && a.outcome === "applied");
  // the view and the Discord post: no Cancel, Applied stays, and it says why
  const v = viewOf(settled);
  assert.equal(v.cancellable, false);
  assert.equal(v.flaggedBefore, true);
  const m = queueMessage(v, { cancelReady: true });
  const ids = JSON.stringify(m.components);
  assert.ok(ids.includes(QUEUE_APPLY + RID) && !ids.includes(QUEUE_CANCEL));
  assert.match(m.content, /flagged earlier/);
  assert.equal(viewOf(row()).flaggedBefore, false);
});

test("queueDb: the claim needs no review note, so a use ever flagged can't be claimed", async () => {
  const sb = fakeSb({ rows: [dbRow({ review_note: "resolved by x at y" })] });
  const db = queueDb(LEAGUE, () => sb.client);
  assert.equal(await db.claimCancel(`site:${RID}`, "cancel in progress (x), cancel started t"), "taken");
  assert.equal(sb.rows[0].status, "pending");
});

test("Mark resolved on a cancel that wasn't confirmed is ONE conditional update: cancelled, unflagged, noted as settled by hand", async () => {
  const note = "resolved by 100000000000000002 at 2026-12-10T12:00:00.000Z: gave it back";
  const sb = fakeSb({ rows: [dbRow({ status: "cancelling", needs_review: true, review_note: "cancel (request x): giving back OTA wasn't confirmed" })] });
  const rdb = resolveDb(LEAGUE, () => sb.client);
  assert.equal(await rdb.resolve("use", `site:${RID}`, note, ADMIN, NOW.toISOString()), "cancelled");
  const r = sb.rows[0];
  assert.equal(r.status, "cancelled");
  assert.equal(r.needs_review, false);
  assert.ok(String(r.review_note).startsWith(CANCEL_BY_HAND));
  assert.ok(String(r.review_note).includes(note));
  assert.equal(r.applied_by, ADMIN);
  assert.equal(r.applied_at, NOW.toISOString());
  assert.equal(sb.log.filter((q) => q.op === "update").length, 1, "one update, not two");
  assert.equal(await rdb.resolve("use", `site:${RID}`, note, ADMIN, NOW.toISOString()), "not_found", "a second tap finds nothing waiting");
  // any other flagged use: only the flag clears (and the note stays, so it can never be cancelled afterwards)
  const sb2 = fakeSb({ rows: [dbRow({ needs_review: true, review_note: "taking OTA wasn't confirmed" })] });
  assert.equal(await resolveDb(LEAGUE, () => sb2.client).resolve("use", `site:${RID}`, note, ADMIN, NOW.toISOString()), "ok");
  assert.deepEqual([sb2.rows[0].status, sb2.rows[0].needs_review, sb2.rows[0].review_note], ["pending", false, note]);
  assert.equal(canCancel({ status: "pending", needsReview: false, reviewNote: String(sb2.rows[0].review_note) }), false);
  // before migration 0021 there is no 'cancelling' row, and a status check that doesn't know it isn't touched
  const sb3 = fakeSb({ rows: [dbRow({ needs_review: true, review_note: "x" })], statuses: ["pending", "applied"] });
  assert.equal(await resolveDb(LEAGUE, () => sb3.client).resolve("use", `site:${RID}`, note, ADMIN, NOW.toISOString()), "ok");
});

test("Mark resolved: a settled cancel is reported so the tracker's chart is redrawn, and the post says an admin settled it, not that the item was given back", async () => {
  const deps: ResolveDeps = {
    userId: "admin-user", isAdmin: async () => true, discordId: async () => ADMIN, whoLabel: async () => ADMIN, now: () => NOW,
    db: {
      find: async () => ({ discordUserId: ME, at: "2026-12-09T12:00:00.000Z", note: "cancel (request x): giving back OTA wasn't confirmed" }),
      resolve: async () => "cancelled", resolveRefund: async () => "not_found",
    },
  };
  const r = await resolveReview(deps, { kind: "use", requestId: RID });
  assert.deepEqual(r.body, { ok: true, cancelled: true, usedAt: "2026-12-09T12:00:00.000Z" });
  const settled = row({ status: "cancelled", appliedBy: ADMIN, appliedAt: NOW.toISOString(), reviewNote: `${CANCEL_BY_HAND}: resolved by ${ADMIN}` });
  const v = viewOf(settled);
  assert.equal(v.byHand, true);
  assert.equal(v.reason, null);
  const m = queueMessage(v, { cancelReady: true });
  assert.match(m.content, /settled by an admin by hand/);
  assert.doesNotMatch(m.content, /given back to the member/);
  assert.equal(memberStatus(v), "Cancelled");
  // a normal cancel still says so
  assert.match(queueMessage(viewOf(row({ status: "cancelled", appliedBy: ADMIN, reviewNote: "cancelled: oops" })), { cancelReady: true }).content, /given back to the member/);
});

test("the member lock is held 11 minutes (as long as a refund), and a cancel in progress is still 'in progress' by its own note", () => {
  assert.equal(LOCK_MS, 11 * 60_000);
  const note = `cancel in progress (${ADMIN}), cancel started ${NOW.toISOString()}`;
  assert.equal(stillInProgress({ at: NOW.toISOString(), note }, new Date(NOW.getTime() + 60_000)), true);
  assert.equal(stillInProgress({ at: NOW.toISOString(), note }, new Date(NOW.getTime() + LOCK_MS + 60_000)), false);
});

test("a cancel is 'in progress' for 11 minutes (the Discord route can run 600 seconds); a purchase's note keeps two", () => {
  assert.ok(CANCEL_IN_PROGRESS_MS >= 11 * 60_000);
  const note = `cancel in progress (${ADMIN}), cancel started ${NOW.toISOString()}`;
  assert.equal(stillInProgress({ at: NOW.toISOString(), note }, new Date(NOW.getTime() + 10 * 60_000)), true, "a 600 second route is still running");
  assert.equal(stillInProgress({ at: NOW.toISOString(), note }, new Date(NOW.getTime() + CANCEL_IN_PROGRESS_MS)), false);
  assert.equal(stillInProgress({ at: NOW.toISOString(), note: "request in progress (x)" }, new Date(NOW.getTime() + 5 * 60_000)), false);
  assert.equal(IN_PROGRESS_MS, 2 * 60_000);
});

// ---------- what counts as a use ----------

type Q = { table: string; filters: string[]; op: string; cols?: string };
/** A small in-memory supabase client: enough of the query builder for the queue's and loadUses' reads and updates. */
function fakeSb(opts: { rows?: Record<string, unknown>[]; missing?: string[]; statuses?: string[] } = {}) {
  const rows: Record<string, unknown>[] = (opts.rows ?? []).map((r) => ({ ...r }));
  const missing = new Set(opts.missing ?? []);
  const statuses = opts.statuses;
  const log: Q[] = [];
  const colError = (cols: string[]) => {
    const bad = cols.find((c) => missing.has(c));
    return bad ? { code: "42703", message: `column store_uses.${bad} does not exist` } : null;
  };
  const from = (table: string) => {
    const q: Q = { table, filters: [], op: "select" };
    const tests: ((r: Record<string, unknown>) => boolean)[] = [];
    let patch: Record<string, unknown> | undefined, insert: Record<string, unknown> | undefined, returning = false, limit = Infinity, offset = 0;
    const order: [string, boolean][] = [];
    const b: Record<string, unknown> = {};
    const add = (name: string, f: (r: Record<string, unknown>) => boolean) => { q.filters.push(name); tests.push(f); return b; };
    b.select = (cols?: string) => { if (q.op === "update" || q.op === "insert") returning = true; else { q.cols = cols; } return b; };
    b.update = (p: Record<string, unknown>) => { q.op = "update"; patch = p; return b; };
    b.insert = (p: Record<string, unknown>) => { q.op = "insert"; insert = p; return b; };
    b.eq = (c: string, v: unknown) => add(`eq ${c}`, (r) => r[c] === v);
    b.is = (c: string, v: unknown) => add(`is ${c}`, (r) => (r[c] ?? null) === v);
    b.not = (c: string, _o: string, v: string) => { const set = v.replace(/[()]/g, "").split(","); return add(`not ${c} in ${set.join("|")}`, (r) => !set.includes(String(r[c]))); };
    b.in = (c: string, vals: unknown[]) => add(`in ${c}`, (r) => vals.includes(r[c]));
    b.like = (c: string, v: string) => add(`like ${c}`, (r) => String(r[c] ?? "").startsWith(v.replace(/%$/, "")));
    b.gte = (c: string, v: string) => add(`gte ${c}`, (r) => String(r[c] ?? "") >= v);
    b.order = (c: string, o?: { ascending?: boolean }) => { order.push([c, o?.ascending !== false]); return b; };
    b.limit = (n: number) => { limit = n; return b; };
    b.range = (a: number, z: number) => { offset = a; limit = z - a + 1; return b; };
    b.then = (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) => {
      log.push(q);
      const run = () => {
        if (q.op === "select") {
          const err = colError((q.cols || "").split(",").map((s) => s.trim()).filter(Boolean).concat(q.filters.map((f) => f.split(" ")[1])));
          if (err) return { data: null, error: err };
          const out = rows.filter((r) => tests.every((t) => t(r)));
          for (const [c, asc] of [...order].reverse()) out.sort((x, y) => (String(x[c] ?? "") < String(y[c] ?? "") ? -1 : String(x[c] ?? "") > String(y[c] ?? "") ? 1 : 0) * (asc ? 1 : -1));
          return { data: out.slice(offset, offset + limit), error: null };
        }
        if (q.op === "insert") {
          const err = colError(Object.keys(insert!));
          if (err) return { data: null, error: err };
          rows.push({ ...insert! });
          return { data: null, error: null };
        }
        const err = colError(Object.keys(patch!).concat(q.filters.map((f) => f.split(" ")[1])));
        if (err) return { data: null, error: err };
        const hit = rows.filter((r) => tests.every((t) => t(r)));
        // a check constraint is only tested on rows an update actually changes: an update that matches nothing never fails on it
        if (hit.length && statuses && patch!.status !== undefined && !statuses.includes(String(patch!.status))) return { data: null, error: { code: "23514", message: 'new row violates check constraint "store_uses_status_check"' } };
        for (const r of hit) Object.assign(r, patch);
        return { data: returning ? hit.map((r) => ({ message_id: r.message_id })) : null, error: null };
      };
      return Promise.resolve(run()).then(res, rej);
    };
    return b;
  };
  return { client: { from } as never, rows, log };
}
const dbRow = (over: Record<string, unknown> = {}) => ({
  league_id: LEAGUE, message_id: `site:${RID}`, discord_user_id: ME, item_key: "ota", raw_name: "OTA", qty: 1, carried: false, used_at: "2026-12-09T12:00:00.000Z",
  source: "site", details: OTA_DETAILS, status: "pending", needs_review: false, review_note: null, ...over,
});

test("cancelled and cancelling uses are not uses: loadUses leaves them out (limits, waiting points, tracker charts and refunds all read it)", async () => {
  const sb = fakeSb({ rows: [
    dbRow({ message_id: "site:a", status: "pending" }), dbRow({ message_id: "site:b", status: "applied" }),
    dbRow({ message_id: "site:c", status: "cancelled" }), dbRow({ message_id: "site:d", status: "cancelling" }),
    dbRow({ message_id: "x", source: "discord", status: "pending" }),
    dbRow({ league_id: "other", message_id: "site:z" }),
  ] });
  const r = await loadUses(LEAGUE, undefined, sb.client);
  assert.ok(r.ok);
  assert.equal(r.data.length, 3, "the pending, the applied and the old Discord use");
  assert.equal(countsAsUse("cancelled"), false);
  assert.equal(countsAsUse("cancelling"), false);
  assert.equal(countsAsUse("pending"), true);
  assert.equal(countsAsUse("applied"), true);
  assert.equal(countsAsUse(null), true);
});

test("loadUses still works before the status column is there (it reads everything, as before)", async () => {
  const sb = fakeSb({ rows: [dbRow({ message_id: "site:a" }), dbRow({ message_id: "site:b" })], missing: ["status"] });
  const r = await loadUses(LEAGUE, ME, sb.client);
  assert.ok(r.ok && r.data.length === 2);
});

test("a cancelled use is not 'used' for a refund: the item that came back can be refunded", () => {
  const held = heldRows([{ itemId: "u-ota", name: "OTA", quantity: 1 }], [{ id: "u-ota", name: "OTA", price: 15000 }]);
  const purchases = [{ messageId: "m1", itemKey: "ota", qty: 1, amount: 15000, boughtAt: "2026-12-01T00:00:00.000Z", needsReview: false, reviewNote: null, refundState: null, refundNote: null }] as never;
  const use: StoredUse = { discordUserId: ME, itemKey: "ota", rawName: "OTA", qty: 1, carried: false, usedAt: "2026-12-02T00:00:00.000Z" };
  assert.equal(refundableOf("ota", held, purchases, [use]).count, 0, "a use that counts leaves nothing to refund");
  assert.equal(refundableOf("ota", held, purchases, []).count, 1, "with the use cancelled (left out by loadUses) the item is refundable");
});

// ---------- the queue's database layer (and the missing migration) ----------

test("queueDb: Applied and Cancel are conditional updates with row counts", async () => {
  resetQueueReady();
  const onRow: Snapshot = { at: "use", players: { "1": { dev: 0, r: { AWR: 80 } } } };
  const sb = fakeSb({ rows: [dbRow({ queue_message_id: null, before_snapshot: onRow })] });
  const db = queueDb(LEAGUE, () => sb.client);
  const snap: Snapshot = { at: "use", players: { "1": { dev: 0, r: { AWR: 78 } } } };
  assert.equal(await db.markApplied(`site:${RID}`, ADMIN, NOW.toISOString(), { state: "waiting", note: null, before: snap }), true);
  assert.equal(await db.markApplied(`site:${RID}`, ADMIN, NOW.toISOString(), { state: "waiting", note: null, before: snap }), false, "the second is refused");
  assert.equal(sb.rows[0].status, "applied");
  assert.equal(sb.rows[0].verify_state, "waiting");
  assert.deepEqual(sb.rows[0].before_snapshot, onRow, "Applied leaves the row's snapshot: the one passed in was read earlier");
  const sb2 = fakeSb({ rows: [dbRow({ queue_message_id: null })] });
  const db2 = queueDb(LEAGUE, () => sb2.client);
  assert.equal(await db2.claimCancel(`site:${RID}`, "cancel in progress (x), cancel started t"), "ok");
  assert.equal(await db2.claimCancel(`site:${RID}`, "cancel in progress (y), cancel started t"), "taken");
  assert.equal(sb2.rows[0].status, "cancelling");
  assert.equal(await db2.releaseCancel(`site:${RID}`), true);
  assert.equal(sb2.rows[0].status, "pending");
  assert.equal(await db2.releaseCancel(`site:${RID}`), false);
});

test("queueDb: before migration 0021 Applied still works (plain update), Cancel is refused, the reads still work", async () => {
  resetQueueReady();
  const miss = ["queue_message_id", "completed_message_id", "before_snapshot", "verify_state", "verify_checks", "verify_sync_at", "verified_at", "verify_note"];
  const sb = fakeSb({ rows: [dbRow()], missing: miss, statuses: ["pending", "applied"] });
  const db = queueDb(LEAGUE, () => sb.client);
  assert.equal(await queueCancelReady(() => sb.client), false);
  const read = await db.get(`site:${RID}`);
  assert.equal(read?.status, "pending");
  assert.equal(await db.claimCancel(`site:${RID}`, "cancel in progress (x)"), "not_ready");
  assert.equal(sb.rows[0].status, "pending");
  assert.equal(await db.markApplied(`site:${RID}`, ADMIN, NOW.toISOString(), { state: "waiting", note: null, before: null }), true);
  assert.equal(sb.rows[0].status, "applied");
  assert.equal("verify_state" in sb.rows[0], false);
  const lists = await loadQueueLists(LEAGUE, () => sb.client);
  assert.equal(lists.history.length, 1);
  assert.deepEqual(lists.notMatched, []);
  assert.equal(await saveQueueMessageId(LEAGUE, `site:${RID}`, "5550001", () => sb.client), "unsupported");
});

test("queueDb: Applied still works when only part of migration 0021 is there (a column missing at the write is retried plain)", async () => {
  resetQueueReady();
  const sb = fakeSb({ rows: [dbRow({ queue_message_id: null })], missing: ["verify_state", "before_snapshot"] });
  const db = queueDb(LEAGUE, () => sb.client);
  assert.equal(await queueCancelReady(() => sb.client), true);
  assert.equal(await db.markApplied(`site:${RID}`, ADMIN, NOW.toISOString(), { state: "waiting", note: null, before: null }), true);
  assert.equal(sb.rows[0].status, "applied");
});

test("queueDb: a Discord message id is saved once, per kind, and never over another", async () => {
  resetQueueReady();
  const sb = fakeSb({ rows: [dbRow({ queue_message_id: null, completed_message_id: null })] });
  assert.equal(await saveQueueMessageId(LEAGUE, `site:${RID}`, "5550001", () => sb.client), "saved");
  assert.equal(await saveQueueMessageId(LEAGUE, `site:${RID}`, "5550002", () => sb.client), "taken");
  assert.equal(sb.rows[0].queue_message_id, "5550001");
  assert.equal(await saveQueueMessageId(LEAGUE, `site:${RID}`, "5550003", () => sb.client, "completed"), "saved");
  assert.equal(sb.rows[0].completed_message_id, "5550003");
});

test("queueDb: the admin page's lists: pending oldest first and unflagged, history newest first, not-matched", async () => {
  resetQueueReady();
  const sb = fakeSb({ rows: [
    dbRow({ message_id: "site:p2", used_at: "2026-12-09T14:00:00.000Z" }), dbRow({ message_id: "site:p1", used_at: "2026-12-09T10:00:00.000Z" }),
    dbRow({ message_id: "site:pf", needs_review: true, review_note: "x" }),
    dbRow({ message_id: "site:h1", status: "applied", applied_at: new Date(Date.now() - 3_600_000).toISOString(), verify_state: "not_matched" }),
    dbRow({ message_id: "site:h2", status: "cancelled", applied_at: new Date(Date.now() - 7_200_000).toISOString(), review_note: "cancelled: oops" }),
    dbRow({ message_id: "site:cg", status: "cancelling", needs_review: true, review_note: "cancel in progress" }),
  ] });
  const l = await loadQueueLists(LEAGUE, () => sb.client);
  assert.deepEqual(l.pending.map((r) => r.requestId), ["p1", "p2"]);
  assert.deepEqual(l.history.map((r) => r.requestId), ["h1", "h2"]);
  assert.deepEqual(l.notMatched!.map((r) => r.requestId), ["h1"]);
});

// ---------- the view ----------

test("what to do is spelled out for every player", () => {
  const two: UseDetails = { players: [{ id: "1", name: "A", position: "WR" }, { id: "2", name: "B", position: "CB" }], add: { "1": { AWR: 4, MCV: 3 }, "2": { AWR: 1 } }, from: { "1": { AWR: 78, MCV: 60 } } };
  assert.equal(todoFor("ota", two, "1"), "AWR +4, MCV +3");
  assert.equal(todoFor("ota", two, "2"), "AWR +1");
  assert.equal(todoFor("sss", { players: [] }, "1"), "Dev: Star → Superstar");
  assert.equal(todoFor("steroid", { players: [], choice: "thp" }, "1"), "Steroid: +1 THP");
  assert.match(todoFor("bulking", { players: [] }, "1"), /Bulking Diet/);
  const v = viewOf(row({ details: two }), { names: { [ME]: "Member Name" } });
  assert.equal(v.players.length, 2);
  assert.equal(v.member, "Member Name");
});

test("the queue post shows both players, the buttons only while pending, and Cancel only when it is switched on", () => {
  const two: UseDetails = { players: [{ id: "1", name: "Player One", position: "WR" }, { id: "2", name: "Player Two", position: "CB" }], add: { "1": { AWR: 4 }, "2": { AWR: 2 } } };
  const m = queueMessage(viewOf(row({ details: two })), { cancelReady: true });
  assert.match(m.content, /Player One/);
  assert.match(m.content, /Player Two/);
  assert.match(m.content, new RegExp(RID));
  const ids = (b: ReturnType<typeof queueMessage>) => JSON.stringify(b.components);
  assert.ok(ids(m).includes(QUEUE_APPLY + RID) && ids(m).includes(QUEUE_CANCEL + RID));
  assert.ok(!ids(queueMessage(viewOf(row()), { cancelReady: false })).includes(QUEUE_CANCEL));
  const done = queueMessage(viewOf(row({ status: "applied", appliedBy: ADMIN, appliedAt: NOW.toISOString() })), { cancelReady: true });
  assert.deepEqual(done.components, [], "buttons are gone once handled");
  assert.match(done.content, /pplied/);
  const gone = queueMessage(viewOf(row({ status: "cancelled", appliedBy: ADMIN, reviewNote: "cancelled: wrong player" })), { cancelReady: true });
  assert.deepEqual(gone.components, []);
  assert.match(gone.content, /wrong player/);
  const flagged = queueMessage(viewOf(row({ needsReview: true, reviewNote: "x" })), { cancelReady: true });
  assert.deepEqual(flagged.components, [], "a flagged use has no buttons");
  assert.deepEqual(m.allowed_mentions.parse, [], "a post pings nobody by itself");
});

test("a flag line names the kind, the member, and the request id, and never pings", () => {
  for (const kind of ["purchase", "use", "refund", "cancel"] as const) {
    const t = flagText({ kind, discordId: ME, requestId: RID, note: "charge not confirmed" });
    assert.match(t, new RegExp(kind));
    assert.match(t, new RegExp(RID));
    assert.match(t, new RegExp(ME));
  }
});

// ---------- the Discord posts never affect the use ----------

function fakeMsgDeps(rows: QueueRow[], over: Partial<QueueMsgDeps> = {}) {
  const posted: { channel: string; body: { content: string; allowed_mentions: { users?: string[]; parse: string[] } } }[] = [];
  const edited: { channel: string; id: string; content: string }[] = [];
  const removed: string[] = [];
  const saved: { id: string; which: string }[] = [];
  const logs: string[] = [];
  const store = new Map(rows.map((r) => [r.messageId, { ...r }]));
  const deps: QueueMsgDeps = {
    channelId: async (_l, which = "queue") => (which === "completed" ? "C-done" : "C-queue"),
    row: async (_l, id) => store.get(id) ?? null,
    view: async (_l, r) => viewOf(r, { names: { [ME]: "Member Name" } }),
    cancelReady: async () => true,
    post: async (channel, body) => { posted.push({ channel, body: body as never }); return { ok: true, status: 200, id: `msg-${posted.length}` }; },
    edit: async (channel, id, body) => { edited.push({ channel, id, content: body.content }); return { ok: true, status: 200 }; },
    remove: async (_c, id) => { removed.push(id); },
    saveId: async (_l, id, discordId, which = "queue") => { saved.push({ id: discordId, which }); const r = store.get(id)!; if (which === "queue") r.queueMessageId = discordId; else r.completedMessageId = discordId; return "saved"; },
    log: (m) => logs.push(m),
    ...over,
  };
  return { deps, posted, edited, removed, saved, logs, store };
}

test("a new pending use is posted in the admins' channel with buttons, and its message id is saved", async () => {
  const f = fakeMsgDeps([row()]);
  assert.equal(await refreshQueueMessage(LEAGUE, `site:${RID}`, f.deps), true);
  assert.equal(f.posted.length, 1);
  assert.equal(f.posted[0].channel, "C-queue");
  assert.deepEqual(f.saved, [{ id: "msg-1", which: "queue" }]);
  // handled: the same post is edited, without buttons, instead of posting again
  const r = f.store.get(`site:${RID}`)!; Object.assign(r, { status: "applied", appliedBy: ADMIN, appliedAt: NOW.toISOString() });
  assert.equal(await refreshQueueMessage(LEAGUE, `site:${RID}`, f.deps), true);
  assert.equal(f.posted.length, 1);
  assert.equal(f.edited.length, 1);
  assert.equal(f.edited[0].id, "msg-1");
});

test("no admins' channel: nothing is posted and nothing breaks; a flagged or handled use that was never posted is not posted", async () => {
  const none = fakeMsgDeps([row()], { channelId: async () => null });
  assert.equal(await refreshQueueMessage(LEAGUE, `site:${RID}`, none.deps), false);
  assert.equal(none.posted.length, 0);
  const flagged = fakeMsgDeps([row({ needsReview: true, reviewNote: "x" })]);
  assert.equal(await refreshQueueMessage(LEAGUE, `site:${RID}`, flagged.deps), false);
  assert.equal(flagged.posted.length, 0);
  assert.equal(await postFlagNotice(LEAGUE, { kind: "use", discordId: ME, requestId: RID, note: "x" }, none.deps), false);
});

test("a second post of the same use is deleted when its id can't be saved over the first", async () => {
  const f = fakeMsgDeps([row()], { saveId: async () => "taken" });
  await refreshQueueMessage(LEAGUE, `site:${RID}`, f.deps);
  assert.deepEqual(f.removed, ["msg-1"]);
});

test("posting or editing never throws, whatever Discord or the database does", async () => {
  const boom = async () => { throw new Error("discord is down"); };
  const bad = fakeMsgDeps([row({ status: "applied" })], { post: boom, edit: boom, channelId: boom as never, log: () => { throw new Error("even the log"); } });
  assert.equal(await refreshQueueMessage(LEAGUE, `site:${RID}`, bad.deps), false);
  assert.equal(await refreshCompletedMessage(LEAGUE, `site:${RID}`, bad.deps), false);
  assert.equal(await postFlagNotice(LEAGUE, { kind: "use", discordId: ME, requestId: RID, note: "x" }, bad.deps), false);
  const refused = fakeMsgDeps([row()], { post: async () => ({ ok: false, status: 403 }) });
  assert.equal(await refreshQueueMessage(LEAGUE, `site:${RID}`, refused.deps), false);
  assert.match(refused.logs.join("\n"), /403/);
});

test("Applied is the same whether or not Discord works: the use is applied before any post is tried", async () => {
  const db = new FakeQueueDb(row()), ub = new FakeUb(STORE, []);
  const r = await applyUse(qdeps(ub, db), { requestId: RID, by: ADMIN });
  assert.ok(r.ok);
  // the posting runs after, from the saved row, and can only fail on its own
  const f = fakeMsgDeps([db.rows.get(`site:${RID}`)!], { post: async () => { throw new Error("down"); }, edit: async () => { throw new Error("down"); } });
  assert.equal(await refreshCompletedMessage(LEAGUE, `site:${RID}`, f.deps), false);
  assert.equal(db.rows.get(`site:${RID}`)!.status, "applied");
});

// ---------- #store-completed posts ----------

test("#store-completed: the post tags the member (only them), names the item and every player with what was done", async () => {
  const two: UseDetails = { players: [{ id: "1", name: "Player One", position: "WR" }, { id: "2", name: "Player Two", position: "CB" }], add: { "1": { AWR: 4, MCV: 3 }, "2": { AWR: 2 } } };
  const f = fakeMsgDeps([row({ details: two, status: "applied", appliedBy: ADMIN, appliedAt: NOW.toISOString() })]);
  assert.equal(await refreshCompletedMessage(LEAGUE, `site:${RID}`, f.deps), true);
  assert.equal(f.posted.length, 1);
  assert.equal(f.posted[0].channel, "C-done");
  const c = f.posted[0].body.content;
  assert.ok(c.startsWith(`✅ <@${ME}>`));
  assert.match(c, /Player One/);
  assert.match(c, /AWR \+4, MCV \+3/);
  assert.match(c, /Player Two/);
  assert.deepEqual(f.posted[0].body.allowed_mentions, { parse: [], users: [ME] });
  assert.deepEqual(f.saved, [{ id: "msg-1", which: "completed" }]);
  // again: edited, not posted twice
  assert.equal(await refreshCompletedMessage(LEAGUE, `site:${RID}`, f.deps), true);
  assert.equal(f.posted.length, 1);
  assert.equal(f.edited.length, 1);
  assert.equal(f.edited[0].channel, "C-done");
  assert.deepEqual(completedMessage(viewOf(row({ status: "applied" }))).allowed_mentions.users, [ME]);
});

test("#store-completed: nothing for a use that isn't applied, or when the channel isn't set up", async () => {
  const pend = fakeMsgDeps([row()]);
  assert.equal(await refreshCompletedMessage(LEAGUE, `site:${RID}`, pend.deps), false);
  const none = fakeMsgDeps([row({ status: "applied" })], { channelId: async () => null });
  assert.equal(await refreshCompletedMessage(LEAGUE, `site:${RID}`, none.deps), false);
  assert.equal(pend.posted.length + none.posted.length, 0);
});

test("#store-completed: a name in the item or a player's name can't ping anyone else", () => {
  const evil: UseDetails = { players: [{ id: "1", name: "@everyone <@999999999999999999>", position: "WR" }], add: { "1": { AWR: 1 } } };
  const m = completedMessage(viewOf(row({ details: evil, status: "applied" })));
  assert.deepEqual(m.allowed_mentions, { parse: [], users: [ME] });
});

// ---------- who may use the queue ----------

const okReply = { status: 200, body: { ok: true } };
function siteDeps(over: Partial<SiteQueueDeps> = {}) {
  const ran: unknown[][] = [];
  const deps: SiteQueueDeps = {
    setup: async () => ({ lg: { id: LEAGUE, slug: "lg" } } as never),
    userId: async () => "user-1",
    isAdmin: async () => true,
    discordId: async () => ADMIN,
    run: async (...a) => { ran.push(a.slice(1)); return okReply; },
    ...over,
  };
  return { deps, ran };
}

test("the site's queue route: only a signed-in league admin can apply or cancel", async () => {
  const input = { action: "apply", requestId: RID };
  const anon = siteDeps({ userId: async () => null });
  assert.equal((await siteQueueAction("lg", input, anon.deps)).status, 401);
  const member = siteDeps({ isAdmin: async () => false });
  const denied = await siteQueueAction("lg", { action: "cancel", requestId: RID }, member.deps);
  assert.equal(denied.status, 403);
  assert.equal(member.ran.length + anon.ran.length, 0, "nothing ran");
  const nolg = siteDeps({ setup: async () => null });
  assert.equal((await siteQueueAction("lg", input, nolg.deps)).status, 404);
  const ok = siteDeps();
  assert.equal((await siteQueueAction("lg", input, ok.deps)).status, 200);
  assert.deepEqual(ok.ran[0], [ADMIN, "apply", RID, undefined]);
  // an admin without a linked Discord account is recorded by site user id
  const nolink = siteDeps({ discordId: async () => null });
  await siteQueueAction("lg", { action: "cancel", requestId: RID, reason: "why" }, nolink.deps);
  assert.deepEqual(nolink.ran[0], ["user-1", "cancel", RID, "why"]);
  // a thrown admin check is a refusal, never a pass
  const broken = siteDeps({ isAdmin: async () => { throw new Error("db"); } });
  assert.equal((await siteQueueAction("lg", input, broken.deps)).status, 403);
});

test("the site's queue route: nonsense input is a 400 after the admin check", async () => {
  const s = siteDeps();
  assert.equal((await siteQueueAction("lg", { action: "delete", requestId: RID }, s.deps)).status, 400);
  assert.equal((await siteQueueAction("lg", { action: "apply", requestId: "not-an-id" }, s.deps)).status, 400);
  assert.equal((await siteQueueAction("lg", { action: "apply" }, s.deps)).status, 400);
  assert.equal(s.ran.length, 0);
});

function tapEnv(over: Partial<QueueEnv> = {}, reply = okReply as { status: number; body: Record<string, unknown> }) {
  const acts: unknown[][] = [];
  const env: QueueEnv = {
    isAdmin: async () => true,
    port: { act: async (...a) => { acts.push(a); return reply; } },
    cancelReady: async () => true,
    ...over,
  };
  return { env, acts };
}
const tap = (custom_id: string, extra: Record<string, unknown> = {}) => ({ type: 3, guild_id: "900000000000000001", member: { user: { id: ADMIN }, roles: [] }, data: { custom_id, ...extra } }) as never;

test("the Discord buttons: a non-admin is refused whatever channel the button is in, and nothing runs", async () => {
  const t = tapEnv({ isAdmin: async () => false });
  const a = await queueTap(tap(QUEUE_APPLY + RID), t.env);
  assert.ok(a.reply && !a.message);
  const c = await queueTap(tap(QUEUE_MODAL + RID, { components: [{ components: [{ custom_id: "reason", value: "x" }] }] }), t.env);
  assert.ok(c.reply && !c.message);
  assert.equal(t.acts.length, 0);
  const threw = tapEnv({ isAdmin: async () => { throw new Error("discord"); } });
  await assert.rejects(() => queueTap(tap(QUEUE_APPLY + RID), threw.env)); // the route catches it and answers privately (nothing ran either way)
  assert.equal(threw.acts.length, 0);
});

test("the Discord buttons: an admin's Applied and Cancel run the same actions as the site, and the post is redrawn from the answer", async () => {
  const view = viewOf(row({ status: "applied", appliedBy: ADMIN, appliedAt: NOW.toISOString() }));
  const t = tapEnv({}, { status: 200, body: { ok: true, outcome: "applied", view } });
  const a = await queueTap(tap(QUEUE_APPLY + RID), t.env);
  assert.deepEqual(t.acts[0], ["900000000000000001", "apply", RID, ADMIN, undefined]);
  assert.ok(a.message && !a.reply);
  assert.deepEqual(a.message!.components, [], "the buttons are gone");
  const c = await queueTap(tap(QUEUE_MODAL + RID, { components: [{ type: 1, components: [{ custom_id: "reason", value: "wrong player" }] }] }), t.env);
  assert.deepEqual(t.acts[1], ["900000000000000001", "cancel", RID, ADMIN, "wrong player"]);
  assert.ok(c.message);
});

test("the Discord buttons: 'already handled' redraws the post with the outcome and tells the admin privately; junk ids are ignored", async () => {
  const view = viewOf(row({ status: "applied", appliedBy: ADMIN }));
  const t = tapEnv({}, { status: 409, body: { ok: false, code: "handled", error: "That use was already applied by someone.", view } });
  const r = await queueTap(tap(QUEUE_APPLY + RID), t.env);
  assert.ok(r.message && /already applied/.test(r.reply!));
  const junk = await queueTap(tap(QUEUE_APPLY + "nope"), t.env);
  assert.ok(junk.reply && !junk.message);
  assert.equal(t.acts.length, 1);
});

test("the Cancel button opens a box asking for an optional reason; its submit is the confirmation", () => {
  const m = queueCancelModal(tap(QUEUE_CANCEL + RID)) as { type: number; data: { custom_id: string; components: { components: { required: boolean }[] }[] } };
  assert.equal(m.type, 9);
  assert.equal(m.data.custom_id, QUEUE_MODAL + RID);
  assert.equal(m.data.components[0].components[0].required, false);
  assert.equal((queueCancelModal(tap(QUEUE_CANCEL + "nope")) as { type: number }).type, 4);
});

// ---------- the check against Madden ----------

const ratings = (o: Record<string, number>): number[] => {
  const arr = new Array(RATING_KEYS.length).fill(50);
  const map: Record<string, string> = { AWR: "awareRating", MCV: "manCoverRating", THP: "throwPowerRating", SPD: "speedRating", ACC: "accelRating", AGI: "agilityRating", COD: "changeOfDirectionRating", JMP: "jumpRating", STR: "strengthRating", SRR: "routeRunShortRating" };
  for (const [c, v] of Object.entries(o)) arr[RATING_KEYS.indexOf(map[c] as never)] = v;
  return arr;
};
const pl = (id: number, o: Record<string, number>, dev = 0, gone = false): Player => ({ id, dev, ratings: ratings(o), gone } as unknown as Player);
const snap = (r: Record<string, number>, dev = 0): PlayerSnap => ({ dev, r });
const before = (players: Record<string, PlayerSnap>): Snapshot => ({ at: "use", players });
const det = (add: Record<string, Record<string, number>>, extra: Partial<UseDetails> = {}): UseDetails => ({
  players: Object.keys(add).map((id) => ({ id, name: `Player ${id}`, position: "WR" })), add, ...extra,
});

test("verify: an OTA matches when every rating rose by at least the points (progression can add more)", () => {
  const d = det({ "1": { AWR: 4, MCV: 3 } });
  const b = before({ "1": snap({ AWR: 78, MCV: 60 }) });
  assert.deepEqual(verifyUse("ota", d, b, 91, { "1": snap({ AWR: 82, MCV: 63 }) }), { state: "confirmed" });
  assert.deepEqual(verifyUse("ota", d, b, 91, { "1": snap({ AWR: 85, MCV: 66 }) }), { state: "confirmed" }, "progression moved them further");
  const short = verifyUse("ota", d, b, 91, { "1": snap({ AWR: 82, MCV: 62 }) });
  assert.equal(short.state, "not_matched");
  assert.match((short as { why: string[] }).why[0], /MCV is 62, expected at least 63/);
  assert.equal(verifyUse("ota", d, b, 91, { "1": snap({ AWR: 78, MCV: 60 }) }).state, "not_matched", "nothing moved");
});

test("verify: a rating at the season's cap counts as matched", () => {
  const d = det({ "1": { AWR: 4 } });
  const b = before({ "1": snap({ AWR: 87 }) });
  assert.equal(verifyUse("ota", d, b, 88, { "1": snap({ AWR: 88 }) }).state, "confirmed", "87 + 4 hits the season 2 cap of 88");
  assert.equal(verifyUse("ota", d, b, 88, { "1": snap({ AWR: 87 }) }).state, "not_matched");
  // a rating already over the cap needs nothing more, and can't show the use either: not flagged, not confirmed
  const over = verifyUse("ota", det({ "1": { AWR: 2 } }), before({ "1": snap({ AWR: 90 }) }), 88, { "1": snap({ AWR: 90 }) });
  assert.equal(over.state, "cant_check");
  assert.match((over as { why: string }).why, /nothing in the synced ratings could show this use/);
  // one rating that can show it is enough
  const b2 = before({ "1": snap({ AWR: 90, MCV: 60 }) });
  assert.equal(verifyUse("ota", det({ "1": { AWR: 2, MCV: 3 } }), b2, 88, { "1": snap({ AWR: 90, MCV: 63 }) }).state, "confirmed");
});

test("verify: an OTA split across two players is checked player by player", () => {
  const d = det({ "1": { AWR: 4 }, "2": { MCV: 3 } });
  const b = before({ "1": snap({ AWR: 70 }), "2": snap({ MCV: 60 }) });
  assert.equal(verifyUse("ota", d, b, 91, { "1": snap({ AWR: 74 }), "2": snap({ MCV: 63 }) }).state, "confirmed");
  const v = verifyUse("ota", d, b, 91, { "1": snap({ AWR: 74 }), "2": snap({ MCV: 60 }) });
  assert.equal(v.state, "not_matched");
  assert.equal((v as { why: string[] }).why.length, 1, "only the second player is short");
  assert.match((v as { why: string[] }).why[0], /Player 2/);
});

test("verify: an OTA falls back on the rating recorded when it was used when there is no snapshot", () => {
  const d = det({ "1": { AWR: 4 } }, { from: { "1": { AWR: 78 } } });
  assert.equal(verifyUse("ota", d, null, 91, { "1": snap({ AWR: 82 }) }).state, "confirmed");
  // the saved rating may count a use cancelled since, so falling short of it flags nothing
  assert.equal(verifyUse("ota", d, null, 91, { "1": snap({ AWR: 79 }) }).state, "cant_check");
  assert.equal(verifyUse("ota", det({ "1": { AWR: 4 } }), null, 91, { "1": snap({ AWR: 82 }) }).state, "cant_check", "no earlier rating at all");
});

test("verify: Steroid (Throw Power, or the five athletic ratings) and Bulking Diet (Strength)", () => {
  const p = [{ id: "1", name: "Player 1", position: "QB" }];
  const thp: UseDetails = { players: p, choice: "thp" };
  assert.equal(verifyUse("steroid", thp, before({ "1": snap({ THP: 90 }) }), 91, { "1": snap({ THP: 91 }) }).state, "confirmed");
  assert.equal(verifyUse("steroid", thp, before({ "1": snap({ THP: 90 }) }), 91, { "1": snap({ THP: 90 }) }).state, "not_matched");
  assert.equal(verifyUse("steroid", thp, before({ "1": snap({ THP: 99 }) }), 91, { "1": snap({ THP: 99 }) }).state, "cant_check", "already at 99: nothing can show it");
  const ath: UseDetails = { players: p, choice: "athletic" };
  const b = before({ "1": snap({ SPD: 80, ACC: 81, AGI: 82, COD: 83, JMP: 84 }) });
  assert.equal(verifyUse("steroid", ath, b, 91, { "1": snap({ SPD: 81, ACC: 82, AGI: 83, COD: 84, JMP: 85 }) }).state, "confirmed");
  const one = verifyUse("steroid", ath, b, 91, { "1": snap({ SPD: 81, ACC: 82, AGI: 82, COD: 84, JMP: 85 }) });
  assert.equal(one.state, "not_matched");
  assert.match((one as { why: string[] }).why[0], /AGI/);
  const bulk: UseDetails = { players: p };
  assert.equal(verifyUse("bulking", bulk, before({ "1": snap({ STR: 70 }) }), 91, { "1": snap({ STR: 72 }) }).state, "confirmed");
  assert.equal(verifyUse("bulking", bulk, before({ "1": snap({ STR: 70 }) }), 91, { "1": snap({ STR: 71 }) }).state, "not_matched");
});

test("verify: a dev upgrade matches when the trait is the target or higher", () => {
  const d: UseDetails = { players: [{ id: "1", name: "Player 1", position: "WR" }] };
  const was1 = before({ "1": snap({}, 1) }), was0 = before({ "1": snap({}, 0) });
  assert.equal(verifyUse("sss", d, was1, 91, { "1": snap({}, 2) }).state, "confirmed");
  assert.equal(verifyUse("sss", d, was1, 91, { "1": snap({}, 3) }).state, "confirmed", "higher is fine");
  assert.equal(verifyUse("sss", d, was1, 91, { "1": snap({}, 1) }).state, "not_matched", "no rise");
  assert.equal(verifyUse("ns", d, was0, 91, { "1": snap({}, 0) }).state, "not_matched");
  assert.equal(verifyUse("ns", d, was0, 91, { "1": snap({}, 1) }).state, "confirmed");
});

test("verify: a dev upgrade needs the trait recorded before, and a rise: already at the target before, or no snapshot, can't be told", () => {
  const d: UseDetails = { players: [{ id: "1", name: "Player 1", position: "WR" }] };
  const none = verifyUse("sss", d, null, 91, { "1": snap({}, 2) });
  assert.equal(none.state, "cant_check", "a player at the target proves nothing without the trait from before");
  assert.match((none as { why: string }).why, /no earlier dev trait/);
  const already = verifyUse("sss", d, before({ "1": snap({}, 2) }), 91, { "1": snap({}, 2) });
  assert.equal(already.state, "cant_check");
  assert.match((already as { why: string }).why, /already .* before/);
  assert.equal(verifyUse("sss", d, before({}), 91, { "1": snap({}, 2) }).state, "cant_check", "the player wasn't in the snapshot");
});

test("verify: two OTAs stacked on one player are each checked against their own total", () => {
  const snapBefore = before({ "1": snap({ AWR: 78 }) });
  const first = det({ "1": { AWR: 4 } }, { from: { "1": { AWR: 78 } } });
  const second = det({ "1": { AWR: 3 } }, { from: { "1": { AWR: 82 } } }); // 78 + the first's 4
  const earlier = [{ itemKey: "ota", details: first, before: snapBefore, cap: 91 }];
  // only the first applied so far: the rating reads 82
  assert.equal(verifyUse("ota", first, snapBefore, 91, { "1": snap({ AWR: 82 }) }).state, "confirmed");
  const miss = verifyUse("ota", second, snapBefore, 91, { "1": snap({ AWR: 82 }) }, earlier);
  assert.equal(miss.state, "not_matched", "82 is not the second use's 85: it must not confirm off the shared snapshot's 78 + 3 = 81");
  assert.match((miss as { why: string[] }).why[0], /expected at least 85/);
  assert.equal(verifyUse("ota", second, snapBefore, 91, { "1": snap({ AWR: 85 }) }, earlier).state, "confirmed");
  // the first cancelled since (so not among the earlier ones): the rating saved with the second still counts it and isn't a floor
  assert.equal(verifyUse("ota", second, snapBefore, 91, { "1": snap({ AWR: 81 }) }).state, "confirmed");
  // a use with no "from" goes by the snapshot
  assert.equal(verifyUse("ota", det({ "1": { AWR: 4 } }), snapBefore, 91, { "1": snap({ AWR: 82 }) }).state, "confirmed");
});

test("verify: items the synced data can't show are not checked, and a player who left can't be", () => {
  for (const k of ["amnesty", "rookie_name", "throwing_motion", "long_snapper"]) {
    assert.equal(isCheckable(k), false);
    assert.equal(verifyUse(k, { players: [{ id: "1", name: "P", position: "QB" }] }, null, 91, { "1": snap({}) }).state, "cant_check");
  }
  for (const k of ["ota", "ota_xl", "ol_ota", "steroid", "bulking", "sss"]) assert.equal(isCheckable(k), true);
  const d = det({ "1": { AWR: 4 } });
  const gone = verifyUse("ota", d, before({ "1": snap({ AWR: 70 }) }), 91, { "1": null });
  assert.equal(gone.state, "cant_check");
  assert.match((gone as { why: string }).why, /isn't on a roster/);
});

test("verify: snapshots read the synced league data (by id), and leave out players who are gone or missing", () => {
  const players = [pl(1, { AWR: 78, THP: 70 }), pl(2, { AWR: 60 }, 1), pl(3, { AWR: 50 }, 0, true)];
  const s = snapshotOf(players, ["1", "2", "3", "9"], "use");
  assert.equal(s.at, "use");
  assert.deepEqual(Object.keys(s.players).sort(), ["1", "2"]);
  assert.equal(s.players["1"].r.AWR, 78);
  assert.equal(s.players["1"].r.THP, 70);
  assert.equal(s.players["2"].dev, 1);
  assert.equal(snapOf({ dev: 0 } as never).r.AWR, undefined, "an older build without ratings gives an empty snapshot");
});

test("verify: only a sync that finished after the use was applied counts, and each sync once", () => {
  const applied = "2026-12-10T12:00:00.000Z";
  const r = (o: Partial<{ verifyChecks: number; verifySyncAt: string | null }> = {}) => ({ appliedAt: applied, verifyChecks: 0, verifySyncAt: null, ...o });
  const after = new Date("2026-12-10T20:00:00.000Z");
  assert.equal(nextStep(r(), "2026-12-10T11:59:00.000Z", after), "skip", "synced before it was applied");
  assert.equal(nextStep(r(), "2026-12-10T12:00:00.000Z", after), "skip", "exactly at applied is not after");
  assert.equal(nextStep(r(), "2026-12-10T13:00:00.000Z", after), "check");
  assert.equal(nextStep(r({ verifyChecks: 1, verifySyncAt: "2026-12-10T13:00:00.000Z" }), "2026-12-10T13:00:00.000Z", after), "skip", "that sync was already counted");
  assert.equal(nextStep(r({ verifyChecks: 1, verifySyncAt: "2026-12-10T13:00:00.000Z" }), "2026-12-10T18:00:00.000Z", after), "check", "a later sync counts");
  assert.equal(nextStep(r(), null, after), "skip");
  assert.equal(nextStep({ appliedAt: null, verifyChecks: 0, verifySyncAt: null }, "2026-12-10T13:00:00.000Z", after), "skip");
});

test("verify: the window is three syncs or seven days, then it expires", () => {
  const applied = "2026-12-10T12:00:00.000Z";
  const row0 = { appliedAt: applied, verifyChecks: 0, verifySyncAt: null };
  assert.equal(MAX_CHECKS, 3);
  assert.equal(MAX_DAYS, 7);
  assert.equal(windowOver(row0, new Date("2026-12-11T12:00:00.000Z")), false);
  assert.equal(windowOver({ ...row0, verifyChecks: 1 }, new Date("2026-12-11T12:00:00.000Z")), false);
  assert.equal(windowOver({ ...row0, verifyChecks: 2 }, new Date("2026-12-11T12:00:00.000Z")), true, "the third check is the last");
  assert.equal(windowOver(row0, new Date("2026-12-17T12:00:00.000Z")), true, "seven days");
  // no sync at all in a week: expires without a comparison
  assert.equal(nextStep(row0, "2026-12-09T00:00:00.000Z", new Date("2026-12-17T12:00:01.000Z")), "expire");
  assert.equal(nextStep(row0, "2026-12-09T00:00:00.000Z", new Date("2026-12-16T12:00:00.000Z")), "skip");
});

test("verify: how the posts word it", () => {
  const date = (iso: string) => iso.slice(0, 10);
  assert.equal(verifyLine({ state: "confirmed", checks: 1, syncAt: "2026-12-11T00:00:00.000Z", note: null }, date), "✔ Confirmed in Madden (sync 2026-12-11)");
  assert.match(verifyLine({ state: "waiting", checks: 1, syncAt: null, note: null }, date)!, /Not seen in Madden yet/);
  assert.equal(verifyLine({ state: "waiting", checks: 0, syncAt: null, note: null }, date), null, "not checked yet: nothing to say");
  assert.match(verifyLine({ state: "not_matched", checks: 3, syncAt: null, note: null }, date)!, /Not seen in Madden after 3 syncs/);
  assert.equal(verifyLine({ state: null, checks: 0, syncAt: null, note: null }, date), null);
});

// ---------- the check after a sync (the cron's part) ----------

const APPLIED_AT = "2026-12-10T12:00:00.000Z";
const waitingRow = (over: Partial<QueueRow> = {}) => row({
  status: "applied", appliedBy: ADMIN, appliedAt: APPLIED_AT, verifyState: "waiting", before: before({ "1": snap({ AWR: 78, MCV: 60 }) }),
  usedAt: "2026-12-09T12:00:00.000Z", ...over,
});
function verifyDeps(rows: QueueRow[], players: Player[] | null, over: Partial<VerifyDeps> = {}) {
  const saved: { id: string; expect: number; patch: Parameters<VerifyDeps["save"]>[2] }[] = [];
  const refreshed: string[] = [], flags: unknown[] = [], logs: string[] = [];
  let reads = 0, playerReads = 0;
  const deps: VerifyDeps = {
    waiting: async () => { reads++; return rows; },
    players: async () => { playerReads++; return players; },
    starts: ["2026-10-01T00:00:00.000Z", "2026-11-15T00:00:00.000Z"],
    save: async (id, expect, patch) => { saved.push({ id, expect, patch }); return true; },
    refresh: async (id) => { refreshed.push(id); },
    flag: async (n) => { flags.push(n); },
    now: () => new Date("2026-12-11T12:00:00.000Z"),
    log: (m) => logs.push(m),
    ...over,
  };
  return { deps, saved, refreshed, flags, logs, reads: () => reads, playerReads: () => playerReads };
}
const SYNC = "2026-12-11T06:00:00.000Z";

test("the other posts are drawn again whenever the check moves, also when the use's own line stays as it was", async () => {
  const redrawn: string[] = [];
  const v = verifyDeps([waitingRow({ verifyChecks: 1, verifySyncAt: "2026-12-10T20:00:00.000Z" })], [pl(1, { AWR: 78, MCV: 60 })], { redrawOthers: async (r) => { redrawn.push(r.messageId); } });
  await verifyApplied(SYNC, v.deps);
  assert.deepEqual([v.saved[0].patch.checks, v.refreshed, redrawn], [2, [], [`site:${RID}`]]);
  // nothing counted, nothing drawn
  const lost = verifyDeps([waitingRow()], [pl(1, { AWR: 78, MCV: 60 })], { save: async () => false, redrawOthers: async () => assert.fail("not saved") });
  await verifyApplied(SYNC, lost.deps);
});

test("after a sync that shows the ratings: confirmed, saved once, both posts edited, nothing flagged", async () => {
  const v = verifyDeps([waitingRow()], [pl(1, { AWR: 82, MCV: 63 })]);
  assert.equal(await verifyApplied(SYNC, v.deps), 1);
  assert.equal(v.saved.length, 1);
  assert.equal(v.saved[0].patch.state, "confirmed");
  assert.equal(v.saved[0].patch.checks, 1);
  assert.equal(v.saved[0].patch.syncAt, SYNC);
  assert.deepEqual(v.refreshed, [`site:${RID}`]);
  assert.deepEqual(v.flags, []);
});

test("a sync that doesn't show it yet keeps waiting (and says so); after the third sync it is flagged for the admins", async () => {
  const early = verifyDeps([waitingRow()], [pl(1, { AWR: 78, MCV: 60 })]);
  await verifyApplied(SYNC, early.deps);
  assert.equal(early.saved[0].patch.state, "waiting");
  assert.equal(early.saved[0].patch.checks, 1);
  assert.deepEqual(early.refreshed, [`site:${RID}`], "the posts say 'not seen yet'");
  assert.deepEqual(early.flags, []);
  const last = verifyDeps([waitingRow({ verifyChecks: 2, verifySyncAt: "2026-12-10T20:00:00.000Z" })], [pl(1, { AWR: 78, MCV: 60 })]);
  await verifyApplied(SYNC, last.deps);
  assert.equal(last.saved[0].patch.state, "not_matched");
  assert.equal(last.saved[0].patch.checks, 3);
  assert.equal(last.flags.length, 1);
  assert.equal((last.flags[0] as { kind: string }).kind, "verify");
  assert.match(flagText(last.flags[0] as never), new RegExp(RID));
});

test("a sync from before the use was applied is ignored: nothing is read, saved or posted", async () => {
  const v = verifyDeps([waitingRow()], [pl(1, { AWR: 82, MCV: 63 })]);
  assert.equal(await verifyApplied("2026-12-10T11:00:00.000Z", v.deps), 0);
  assert.equal(v.saved.length, 0);
  assert.equal(v.playerReads(), 0, "the league data isn't even read");
  assert.deepEqual(v.refreshed, []);
});

test("a league with nothing waiting costs one read and no Discord call; the same sync is never counted twice", async () => {
  const none = verifyDeps([], [pl(1, {})]);
  assert.equal(await verifyApplied(SYNC, none.deps), 0);
  assert.equal(none.playerReads(), 0);
  assert.deepEqual(none.refreshed, []);
  const counted = verifyDeps([waitingRow({ verifyChecks: 1, verifySyncAt: SYNC })], [pl(1, { AWR: 82, MCV: 63 })]);
  assert.equal(await verifyApplied(SYNC, counted.deps), 0);
  assert.equal(counted.saved.length, 0);
  // two overlapping runs: the loser's save is refused, so it changes no post and flags nothing
  const race = verifyDeps([waitingRow({ verifyChecks: 2 })], [pl(1, { AWR: 78, MCV: 60 })], { save: async () => false });
  assert.equal(await verifyApplied(SYNC, race.deps), 0);
  assert.deepEqual(race.refreshed.concat(race.flags as never), []);
});

test("a check that changes nothing the posts say makes no Discord call", async () => {
  // second 'not yet' on a use that already says "not seen yet"
  const v = verifyDeps([waitingRow({ verifyChecks: 1, verifySyncAt: "2026-12-10T20:00:00.000Z" })], [pl(1, { AWR: 78, MCV: 60 })]);
  await verifyApplied(SYNC, v.deps);
  assert.equal(v.saved[0].patch.state, "waiting");
  assert.deepEqual(v.refreshed, []);
});

test("no sync for a week: the use expires and is flagged, without a comparison", async () => {
  const v = verifyDeps([waitingRow()], null, { now: () => new Date("2026-12-17T12:30:00.000Z") });
  assert.equal(await verifyApplied("2026-12-09T00:00:00.000Z", v.deps), 1);
  assert.equal(v.saved[0].patch.state, "not_matched");
  assert.match(v.saved[0].patch.note!, /No league sync/);
  assert.equal(v.flags.length, 1);
  assert.equal(v.playerReads(), 0);
});

test("a player who left is 'can't check', the league data being unreadable changes nothing, and the check never throws", async () => {
  const left = verifyDeps([waitingRow()], [pl(1, { AWR: 82 }, 0, true)]);
  await verifyApplied(SYNC, left.deps);
  assert.equal(left.saved[0].patch.state, "cant_check");
  assert.deepEqual(left.flags, []);
  const unread = verifyDeps([waitingRow()], null);
  assert.equal(await verifyApplied(SYNC, unread.deps), 0);
  assert.equal(unread.saved.length, 0);
  const boom = verifyDeps([waitingRow()], [pl(1, {})], { waiting: async () => { throw new Error("db"); }, log: () => { throw new Error("log"); } });
  assert.equal(await verifyApplied(SYNC, boom.deps), 0);
  const cannot = verifyDeps([waitingRow({ itemKey: "amnesty", details: { players: [{ id: "1", name: "P", position: "QB" }] } })], [pl(1, {})]);
  await verifyApplied(SYNC, cannot.deps);
  assert.equal(cannot.saved[0].patch.state, "cant_check");
});

test("a failing post or flag never changes the saved check", async () => {
  const v = verifyDeps([waitingRow({ verifyChecks: 2 })], [pl(1, { AWR: 78, MCV: 60 })], { refresh: async () => { throw new Error("discord"); }, flag: async () => { throw new Error("discord"); } });
  assert.equal(await verifyApplied(SYNC, v.deps), 1);
  assert.equal(v.saved[0].patch.state, "not_matched");
});

test("the check's database side: only a use still waiting with the same count is changed (so two runs can't both count a sync)", async () => {
  const sb = fakeSb({ rows: [dbRow({ status: "applied", verify_state: "waiting", verify_checks: 0, applied_at: APPLIED_AT })] });
  const patch = { state: "waiting" as const, checks: 1, syncAt: SYNC, verifiedAt: null, note: "short" };
  assert.equal(await saveVerify(LEAGUE, `site:${RID}`, 0, patch, () => sb.client), true);
  assert.equal(await saveVerify(LEAGUE, `site:${RID}`, 0, patch, () => sb.client), false, "the second run read the old count");
  assert.equal(sb.rows[0].verify_checks, 1);
  const waiting = await loadWaitingVerify(LEAGUE, () => sb.client);
  assert.equal(waiting.length, 1);
  assert.equal(waiting[0].verifyChecks, 1);
  await saveVerify(LEAGUE, `site:${RID}`, 1, { ...patch, state: "confirmed", checks: 2, verifiedAt: NOW.toISOString() }, () => sb.client);
  assert.equal((await loadWaitingVerify(LEAGUE, () => sb.client)).length, 0, "a confirmed use is no longer waiting");
});

test("a use that expired after some checks says 'not seen in Madden after N syncs', not 'no sync finished'", async () => {
  assert.match(expireNote(2), /Not seen in Madden after 2 syncs/);
  assert.match(expireNote(1), /after 1 sync,/);
  assert.match(expireNote(0), /No league sync finished within 7 days/);
  const v = verifyDeps([waitingRow({ verifyChecks: 2, verifySyncAt: "2026-12-10T20:00:00.000Z" })], null, { now: () => new Date("2026-12-17T12:30:00.000Z") });
  assert.equal(await verifyApplied("2026-12-10T20:00:00.000Z", v.deps), 1);
  assert.match(v.saved[0].patch.note!, /Not seen in Madden after 2 syncs/);
  assert.doesNotMatch(v.saved[0].patch.note!, /No league sync finished/);
});

test("the check stops at the cron's deadline, and data pulled before the use was applied is not a check (no check is used up)", async () => {
  const late = verifyDeps([waitingRow()], [pl(1, { AWR: 82, MCV: 63 })], { deadline: new Date("2026-12-11T12:00:00.000Z").getTime() });
  assert.equal(await verifyApplied(SYNC, late.deps), 0);
  assert.equal(late.saved.length, 0);
  assert.equal(late.playerReads(), 0, "out of time: the league data isn't read");
  assert.match(late.logs.join("\n"), /out of time/);
  const ok = verifyDeps([waitingRow()], [pl(1, { AWR: 82, MCV: 63 })], { deadline: new Date("2026-12-11T12:00:01.000Z").getTime() });
  assert.equal(await verifyApplied(SYNC, ok.deps), 1);
  // the data in hand was pulled before it was applied: it can't show it, so the sync isn't counted
  const stale = verifyDeps([waitingRow()], [pl(1, { AWR: 78, MCV: 60 })], { pulledAt: async () => "2026-12-10T11:00:00.000Z" });
  assert.equal(await verifyApplied(SYNC, stale.deps), 0);
  assert.equal(stale.saved.length, 0);
  assert.match(stale.logs.join("\n"), /older than use/);
  const fresh = verifyDeps([waitingRow()], [pl(1, { AWR: 82, MCV: 63 })], { pulledAt: async () => "2026-12-11T05:55:00.000Z" });
  assert.equal(await verifyApplied(SYNC, fresh.deps), 1);
});

// ---------- the Cancel button fails closed ----------

test("the Cancel button: a server admin gets the box; anyone else, a failed role lookup and a slow one are refused (no box)", async () => {
  const i = tap(QUEUE_CANCEL + RID);
  const yes = await queueCancelGate(i, async () => true);
  assert.equal(yes.type, 9);
  const no = await queueCancelGate(i, async () => false);
  assert.deepEqual([no.type, no.data.content], [4, NOT_ADMIN]);
  const broke = await queueCancelGate(i, async () => { throw new Error("discord down"); });
  assert.deepEqual([broke.type, broke.data.content, broke.data.flags], [4, ROLE_CHECK_FAILED, 1 << 6]);
  const syncThrow = await queueCancelGate(i, () => { throw new Error("sync throw"); });
  assert.equal(syncThrow.type, 4);
  const slow = await queueCancelGate(i, () => new Promise<boolean>(() => undefined), 20);
  assert.deepEqual([slow.type, slow.data.content], [4, ROLE_CHECK_FAILED]);
  // the timer is cleared once the answer is in (a 60 second timer left running would hold this test process open)
  assert.equal((await queueCancelGate(i, async () => true, 60_000)).type, 9);
});

// ---------- saving a queue post's id ----------

test("a database error saving a new post's id is retried once; if it still fails the post is removed (the next refresh posts once), never treated as 'unsupported'", async () => {
  const calls: string[] = [];
  const flaky = fakeMsgDeps([row()], { saveId: async () => { calls.push("try"); if (calls.length === 1) return "error"; return "saved"; } });
  assert.equal(await refreshQueueMessage(LEAGUE, `site:${RID}`, flaky.deps), true);
  assert.equal(calls.length, 2);
  assert.deepEqual(flaky.removed, [], "the second try saved it: the post stays");
  const down = fakeMsgDeps([row()], { saveId: async () => { calls.push("down"); return "error"; } });
  assert.equal(await refreshQueueMessage(LEAGUE, `site:${RID}`, down.deps), false);
  assert.equal(calls.filter((c) => c === "down").length, 2, "one retry, no more");
  assert.deepEqual(down.removed, ["msg-1"], "the post is taken down so the next refresh doesn't make a second one");
  assert.match(down.logs.join("\n"), /database error/);
  const thrown = fakeMsgDeps([row()], { saveId: async () => { throw new Error("socket"); } });
  assert.equal(await refreshQueueMessage(LEAGUE, `site:${RID}`, thrown.deps), false);
  assert.deepEqual(thrown.removed, ["msg-1"]);
  // the column not being there (migration 0021) is the one case that keeps the post without an id
  const off = fakeMsgDeps([row()], { saveId: async () => "unsupported" });
  assert.equal(await refreshQueueMessage(LEAGUE, `site:${RID}`, off.deps), true);
  assert.deepEqual(off.removed, []);
  // #store-completed is the same
  const done = fakeMsgDeps([row({ status: "applied" })], { saveId: async () => "error" });
  assert.equal(await refreshCompletedMessage(LEAGUE, `site:${RID}`, done.deps), false);
  assert.deepEqual(done.removed, ["msg-1"]);
});

test("queueDb: saving a message id reports a database error as 'error', only a missing column as 'unsupported'", async () => {
  const failing = (error: { code: string; message: string }) => ({ from: () => { const b: Record<string, unknown> = { update: () => b, eq: () => b, is: () => b, select: () => Promise.resolve({ data: null, error }) }; return b; } }) as never;
  assert.equal(await saveQueueMessageId(LEAGUE, `site:${RID}`, "5550001", () => failing({ code: "57014", message: "canceling statement due to statement timeout" })), "error");
  assert.equal(await saveQueueMessageId(LEAGUE, `site:${RID}`, "5550001", () => failing({ code: "42703", message: "column store_uses.queue_message_id does not exist" })), "unsupported");
});

// ---------- the check and the posts' exact numbers ----------

/** A use of player 1 by the admin's member, made `hour` o'clock on the 9th, with AWR 78 and SPD 80 synced then. */
const stacked = (n: number, hour: number, over: Partial<QueueRow> = {}): QueueRow => waitingRow({
  messageId: `site:${String(n).padStart(20, "0")}`, requestId: String(n).padStart(20, "0"), usedAt: `2026-12-09T${String(hour).padStart(2, "0")}:00:00.000Z`,
  itemKey: "ota", details: det({ "1": { AWR: 4 } }), before: before({ "1": snap({ AWR: 78, SPD: 80, STR: 70, ACC: 80, AGI: 80, COD: 80, JMP: 80 }) }), ...over,
});
const secondOta = (over: Partial<QueueRow> = {}) => stacked(2, 10, { details: det({ "1": { AWR: 3 } }, { from: { "1": { AWR: 82 } } }), ...over });
const waitingStill: Partial<QueueRow> = { status: "pending", appliedBy: null, appliedAt: null, verifyState: null };

/** The check of `use` against `now`, with the league's uses as `others`. */
async function checkOf(use: QueueRow, others: QueueRow[], now: Record<string, number>) {
  const v = verifyDeps([use], [pl(1, now)], { others: async () => others });
  await verifyApplied(SYNC, v.deps);
  return { state: v.saved[0].patch.state, note: v.saved[0].patch.note };
}

test("an earlier OTA cancelled: the later one, entered as the post says, is confirmed and not flagged", async () => {
  const second = secondOta();
  const cancelled = stacked(1, 9, { ...waitingStill, status: "cancelled" });
  assert.deepEqual(await checkOf(second, [cancelled, second], { AWR: 81 }), { state: "confirmed", note: null });
  // and it never landing still shows
  const short = await checkOf(second, [cancelled, second], { AWR: 78 });
  assert.equal(short.state, "waiting");
  assert.match(short.note!, /AWR is 78, expected at least 81 \(was 78, \+3\)/);
});

test("two stacked OTAs still confirm at their totals, and one that is missing still flags", async () => {
  const first = stacked(1, 9), second = secondOta();
  assert.equal((await checkOf(second, [first, second], { AWR: 85 })).state, "confirmed");
  assert.equal((await checkOf(first, [first, second], { AWR: 82 })).state, "confirmed");
  const missing = await checkOf(second, [first, second], { AWR: 82 });
  assert.equal(missing.state, "waiting");
  assert.match(missing.note!, /expected at least 85 \(was 78, \+4 from earlier items, \+3\)/);
  // the first still waiting: the numbers aren't certain, and the second still has to show on top of it
  const waiting = stacked(1, 9, waitingStill);
  assert.equal((await checkOf(second, [waiting, second], { AWR: 82 })).state, "waiting");
  assert.equal((await checkOf(second, [waiting, second], { AWR: 85 })).state, "confirmed");
  // one still flagged for an admin may never be applied
  assert.equal((await checkOf(second, [{ ...waiting, needsReview: true }, second], { AWR: 81 })).state, "confirmed");
  // another member's waiting use isn't part of the plain floor
  const own = secondOta({ details: det({ "1": { AWR: 3 } }) });
  assert.equal((await checkOf(own, [{ ...waiting, discordUserId: "100000000000000007" }, own], { AWR: 81 })).state, "confirmed");
});

test("a certain number is what the check expects: a Bulking Diet's speed loss before a Steroid", async () => {
  const bulk = stacked(1, 9, { itemKey: "bulking", details: { players: det({ "1": {} }).players } });
  const shot = stacked(2, 10, { itemKey: "steroid", details: { players: det({ "1": {} }).players, choice: "athletic" } });
  // the post said SPD 79 -> 80: that is enough, though the snapshot alone would ask for 81
  const took = { SPD: 80, STR: 72, ACC: 81, AGI: 81, COD: 81, JMP: 81 };
  assert.equal((await checkOf(shot, [bulk, shot], took)).state, "confirmed");
  assert.match((await checkOf(shot, [bulk, shot], { ...took, SPD: 79 })).note!, /SPD is 79, expected at least 80 \(was 80, -1 from earlier items, \+1\)/);
  // and when it isn't certain (a sync looked for the Bulking Diet and didn't show it), an applied loss is still allowed for
  assert.equal((await checkOf(shot, [{ ...bulk, verifyChecks: 1 }, shot], took)).state, "confirmed");
  // a waiting one can't have taken anything off yet
  const pending = await checkOf(shot, [{ ...bulk, ...waitingStill }, shot], took);
  assert.equal(pending.state, "waiting");
  assert.match(pending.note!, /SPD is 80, expected at least 81/);
});

/** A waiting Bulking Diet (SPD -1) made before the use. */
const diet = (n: number, over: Partial<QueueRow> = {}) => stacked(n, 8, { itemKey: "bulking", details: { players: det({ "1": {} }).players }, ...waitingStill, ...over });

test("a speed OTA behind waiting Bulking Diets is not confirmed while the speed reads as before", async () => {
  const one = stacked(3, 10, { details: det({ "1": { SPD: 1 } }) });
  assert.equal((await checkOf(one, [diet(1), one], { SPD: 80 })).state, "waiting");
  assert.equal((await checkOf(one, [diet(1), one], { SPD: 81 })).state, "confirmed");
  const two = stacked(3, 10, { details: det({ "1": { SPD: 2 } }) });
  assert.equal((await checkOf(two, [diet(1), diet(2), two], { SPD: 80 })).state, "waiting");
  // applied, the diet's loss leaves the OTA only making it up: 80 reads the same without either, so it never confirms
  const behind = await checkOf(one, [diet(1, { status: "applied", appliedAt: APPLIED_AT, verifyState: "waiting", verifyChecks: 1 }), one], { SPD: 80 });
  assert.equal(behind.state, "cant_check");
  // and speed below even that is a miss
  assert.equal((await checkOf(one, [diet(1, { status: "applied", appliedAt: APPLIED_AT, verifyState: "waiting", verifyChecks: 1 }), one], { SPD: 79 })).state, "waiting");
});

test("a loss the use's own snapshot already shows is not taken off again", async () => {
  // the diet was made at 80 and is in this use's 79 already
  const use = stacked(3, 10, { details: det({ "1": { SPD: 2 } }), before: before({ "1": snap({ SPD: 79 }) }) });
  const applied = diet(1, { status: "applied", appliedAt: "2026-12-09T09:00:00.000Z", verifyState: "waiting", verifyChecks: 1 });
  assert.equal((await checkOf(use, [applied, use], { SPD: 81 })).state, "confirmed");
  assert.match((await checkOf(use, [applied, use], { SPD: 80 })).note!, /expected at least 81/);
});

test("a stale snapshot doesn't lower what was promised when the use was made", async () => {
  // the use was told 82 -> 85; its snapshot (taken at Applied, so the posts' numbers aren't certain) read 78
  const late = secondOta({ before: { at: "applied", players: { "1": snap({ AWR: 78 }) } } });
  assert.match((await checkOf(late, [late], { AWR: 81 })).note!, /expected at least 85/);
  assert.equal((await checkOf(late, [late], { AWR: 85 })).state, "confirmed");
  // one that counted and has since been cancelled, is being cancelled or was flagged: the new floor wins
  const gone = (over: Partial<QueueRow>) => stacked(1, 9, { ...waitingStill, ...over });
  for (const first of [gone({ status: "cancelled", appliedAt: "2026-12-09T11:00:00.000Z" }), gone({ status: "cancelled" }), gone({ status: "cancelling" }), gone({ needsReview: true }),
    stacked(1, 9, { verifyState: "not_matched" })]) {
    assert.equal((await checkOf(late, [first, late], { AWR: 81 })).state, "confirmed");
  }
  // cancelled before this use was made: it never counted, so the promise stands
  assert.equal((await checkOf(late, [gone({ status: "cancelled", appliedAt: "2026-12-09T09:30:00.000Z" }), late], { AWR: 81 })).state, "waiting");
  // rating by rating: a cancelled one on another rating takes nothing from this one
  const speed = gone({ status: "cancelled", details: det({ "1": { SPD: 2 } }) });
  assert.equal((await checkOf(late, [speed, late], { AWR: 81 })).state, "waiting");
});

test("a use applied before there were checks is not counted again", async () => {
  const old = stacked(1, 9, { verifyState: null });
  const use = secondOta({ details: det({ "1": { AWR: 3 } }) });
  assert.equal((await checkOf(use, [old, use], { AWR: 81 })).state, "confirmed");
});

test("a rating that dropped between two uses is not expected on top of the old one", async () => {
  const first = stacked(1, 9, waitingStill);
  const later = secondOta({ before: before({ "1": snap({ AWR: 76 }) }), details: det({ "1": { AWR: 3 } }) });
  // 76, +4 and +3: 83, not the 85 the first's own base would give
  assert.equal((await checkOf(later, [first, later], { AWR: 83 })).state, "confirmed");
  assert.match((await checkOf(later, [first, later], { AWR: 82 })).note!, /expected at least 83/);
});

test("the other uses can't be read: the use isn't checked and no check is used up", async () => {
  const v = verifyDeps([secondOta()], [pl(1, { AWR: 85 })], { others: async () => { throw new Error("database down"); } });
  assert.equal(await verifyApplied(SYNC, v.deps), 0);
  assert.equal(v.saved.length, 0);
  assert.match(v.logs.join("\n"), /other uses couldn't be read \(database down\)/);
  assert.doesNotMatch(v.logs.join("\n"), /NEEDS AN ADMIN/);
});

test("uses left unchecked for more than a week by failed reads are said loudly, once a run, with the table", async () => {
  const broken = Object.assign(new Error("The queue couldn't read the database."), { detail: "redemption_uses: timeout" });
  const v = verifyDeps([waitingRow(), { ...waitingRow(), messageId: "site:other" }], [pl(1, { AWR: 82 })], { others: async () => { throw broken; }, now: () => new Date("2026-12-18T12:00:00.000Z") });
  assert.equal(await verifyApplied("2026-12-18T06:00:00.000Z", v.deps), 0);
  assert.equal(v.saved.length, 0);
  assert.deepEqual(v.logs.filter((l) => l.includes("NEEDS AN ADMIN")), ["store verify: NEEDS AN ADMIN: 2 applied uses have gone unchecked for more than 7 days because the other uses can't be read (redemption_uses: timeout)"]);
});
