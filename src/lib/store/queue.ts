// The admin queue for item uses made through the new store (Nick, 2026-12-16, store rebuild phase 5). A use waits as 'pending' until an
// admin applies it in Madden by hand and marks it Applied, or cancels it, which gives the item back to the member's UnbelievaBoat
// inventory. Pure of I/O: UnbelievaBoat (UbPort) and the database (QueueDb) are passed in, so the tests run it against fakes; the site's
// page and the Discord buttons both come here (queueSite.ts), so they follow the same rules.
//
// Applied: one conditional update, pending -> applied. A second click, or another admin's, finds it taken: "already handled".
//
// Cancel follows the refund pattern in actions.ts (it is the same kind of risk: an item moves in UnbelievaBoat):
//  1. checks and reads (the row is pending, not flagged now and never flagged before, the member has nothing else waiting for an admin, the store item and the
//     member's inventory are read), under the member's lock;
//  2. the row is claimed: one conditional update, pending -> cancelling, flagged "cancel in progress" for an admin, so two admins can't
//     both give the item back and a cut-off function leaves a row an admin can find;
//  3. the item is added to the inventory (POST, 1 of the UnbelievaBoat item the catalog item is) and the inventory is read back: exactly one more;
//  4. the row is marked cancelled (who, when, "cancelled: <reason>") and its flag comes off.
// A clean refusal (4xx) before anything moved gives the claim back (cancelling -> pending). Anything other than a CONFIRMED exactly-one-more
// (a timeout, a server error, an inventory that can't be read back or doesn't read exactly one more) keeps the claim, flags the row for an
// admin, and is NEVER retried by itself.
// An item an admin added is held on the site (siteHeld.ts): cancelling its use is all it takes to give it back, so nothing is added in
// UnbelievaBoat; the row is claimed and marked cancelled.
// A use that was ever flagged (its review note is set, even after "Mark resolved") is never cancelled from here: nobody can say what happened to
// the member's inventory, so the admin gives the item back by hand. It can still be marked Applied.
import { DEFAULT_CATALOG } from "./catalogDoc/defaults";
import { byKey, isSiteKey, itemLabel } from "./catalogDoc/lookup";
import type { Catalog } from "./catalogDoc/types";
import { storeItemFor } from "./catalog";
import { StoreUnavailable, isRequestId, oneAtATime, type StoreDb } from "./actions";
import { CANCEL_IN_PROGRESS_NOTE } from "./resolve";
import { wasFlagged, type QueueRow } from "./queueText";
import { UbError, ubMessage, type UbPort } from "./ub";
import { isCheckable, type Snapshot } from "./verify";

/** The database side of the queue. Methods throw StoreUnavailable when a table or column isn't there. */
export type QueueDb = Pick<StoreDb, "lock" | "unlock" | "blocked"> & {
  /** The site use with this message id ("site:<request id>") of this league, or null. */
  get(messageId: string): Promise<QueueRow | null>;
  /** pending -> applied, one conditional update (only while pending and not flagged), recording how it will be checked against Madden (verify.ts):
   *  'waiting' (with the players' ratings before) or 'cant_check'. True when this call changed it. Works without migration 0021's columns (they are skipped). */
  markApplied(messageId: string, by: string, at: string, verify: { state: "waiting" | "cant_check"; note: string | null; before: Snapshot | null }): Promise<boolean>;
  /** pending -> cancelling, flagged with `note` (only while pending, not flagged and never flagged: no review note). "not_ready": the database doesn't accept the status yet (migration 0021). */
  claimCancel(messageId: string, note: string): Promise<"ok" | "taken" | "not_ready">;
  /** cancelling -> pending, unflagged (a clean refusal: nothing moved). Only a claim still marked "cancel in progress". False when it couldn't. */
  releaseCancel(messageId: string): Promise<boolean>;
  /** cancelling -> cancelled, unflagged, with who, when and the note. False when it couldn't. */
  finishCancel(messageId: string, by: string, at: string, note: string): Promise<boolean>;
  /** Marks a claimed cancel for an admin with a note (the outcome is unknown). False when it couldn't. */
  flagCancel(messageId: string, note: string): Promise<boolean>;
};

export type QueueDeps = {
  ub: UbPort;
  db: QueueDb;
  now: () => Date;
  log?: (message: string) => void;
  /** Called when a cancel is flagged for an admin (the outcome is unknown): the admins' channel gets a line. Never throws into the result. */
  flagged?: (n: { kind: "cancel"; discordId: string; requestId: string; note: string }) => void;
  /** What a use's message id starts with ("site:") and what log lines start with: redemption uses have their own (redemptions/queue.ts). */
  prefix?: string;
  label?: string;
  /** The league's catalog (the built-in one when left out, or when it can't be read: the queue goes on). */
  catalog?: Catalog;
};

export type QueueCode = "bad" | "not_found" | "handled" | "flagged" | "busy" | "blocked" | "not_ready" | "unavailable" | "permission" | "ub" | "not_in_store" | "unconfirmed";
export type QueueFail = {
  ok: false; code: QueueCode; error: string;
  /** The outcome is unknown: an admin has to check the member's inventory. Never retry. */
  needsAdmin?: true;
  /** The row as it stands now (for "already handled": what to show). */
  row?: QueueRow;
};
export type QueueOk = { ok: true; outcome: "applied" | "cancelled"; row: QueueRow };

export const REASON_MAX = 200;
export const cleanReason = (s: unknown): string => (typeof s === "string" ? s.replace(/\s+/g, " ").trim().slice(0, REASON_MAX) : "");

export const CANCEL_OFF = "Cancelling isn't switched on yet: it needs a database update (migration 0021). Mark it Applied, or ask the site's owner to run the update.";

/** What each failure answers over HTTP. */
export function queueStatus(code: QueueCode): number {
  switch (code) {
    case "bad": return 400;
    case "not_found": return 404;
    case "handled": case "flagged": case "busy": case "blocked": case "unconfirmed": return 409;
    case "ub": return 502;
    default: return 503;
  }
}

const fail = (code: QueueCode, error: string, row?: QueueRow): QueueFail => ({ ok: false, code, error, ...(row ? { row } : {}) });
const unavailable = (e: unknown): QueueFail => fail("unavailable", e instanceof StoreUnavailable ? e.message : "The queue couldn't read the database. Try again in a minute.");
const failFromUb = (e: unknown): QueueFail => (e instanceof UbError && e.kind === "permission" ? fail("permission", ubMessage(e)) : fail("ub", ubMessage(e)));
const unclear = (e: unknown): boolean => !(e instanceof UbError) || e.ambiguous;
const qtyIn = (inv: { itemId: string; quantity: number }[], itemId: string) => inv.filter((i) => i.itemId === itemId).reduce((a, i) => a + i.quantity, 0);

/** Who handled a use, in words. */
export const handledText = (row: QueueRow): string => {
  const who = row.appliedBy ? (/^\d{15,22}$/.test(row.appliedBy) ? `<@${row.appliedBy}>` : "an admin") : "an admin";
  if (row.status === "applied") return `That use was already applied by ${who}.`;
  if (row.status === "cancelled") return `That use was already cancelled by ${who}.`;
  if (row.status === "refunded") return "That use was refunded.";
  if (row.status === "cancelling") return "That use is being cancelled, or its cancel needs an admin to check it (see the Needs an admin list).";
  return "That use is still waiting.";
};

/** A row that can't be acted on: not there, not pending, or flagged. Null when it can. */
export function notActionable(row: QueueRow | null): QueueFail | null {
  if (!row) return fail("not_found", "That use isn't in the queue (or it belongs to another league). Reload the page.");
  if (row.status !== "pending") return fail("handled", handledText(row), row);
  if (row.needsReview) return fail("flagged", `That use is flagged for an admin check${row.reviewNote ? ` (${row.reviewNote})` : ""}. Settle it on the admin Store page's "Needs an admin" list first.`, row);
  return null;
}

/** Cancel is refused for a use that was ever flagged: the admin gives the item back by hand. Null when Cancel may go on. */
export const FLAGGED_NO_CANCEL = "This one was flagged earlier: give the item back by hand. It can still be marked Applied.";
function noCancel(row: QueueRow | null): QueueFail | null {
  return row && wasFlagged(row) ? fail("flagged", FLAGGED_NO_CANCEL, row) : null;
}

async function reread(deps: ApplyDeps | QueueDeps, messageId: string): Promise<QueueRow | null> {
  return deps.db.get(messageId).catch(() => null);
}

/** What Applied needs (no UnbelievaBoat: nothing moves). */
export type ApplyDeps = Pick<QueueDeps, "now" | "log" | "prefix" | "label" | "catalog"> & { db: Pick<QueueDb, "get" | "markApplied"> };

/** Marks a pending use Applied (the admin did it in Madden). `by`: the admin's Discord id, else their site user id. */
export async function applyUse(deps: ApplyDeps, req: { requestId: string; by: string }): Promise<QueueOk | QueueFail> {
  if (!isRequestId(req.requestId) || !req.by) return fail("bad", "That request wasn't understood.");
  const messageId = `${deps.prefix ?? "site:"}${req.requestId}`;
  try {
    const row = await deps.db.get(messageId);
    const no = notActionable(row);
    if (no) return no;
    const at = deps.now().toISOString();
    // how the use will be checked against Madden after the next sync: the snapshot taken when it was made. A use with none (made before the check
    // existed) is NOT given one now: by Apply time the ratings may already show the change, which would "confirm" a use that was never applied.
    let verify: { state: "waiting" | "cant_check"; note: string | null; before: Snapshot | null };
    if (!isCheckable(row!.itemKey, deps.catalog, row!.details)) verify = { state: "cant_check", note: "This item can't be checked automatically (it isn't in the synced data).", before: null };
    else if (row!.before) verify = { state: "waiting", note: null, before: row!.before };
    else verify = { state: "cant_check", note: "This use was made before the check against Madden existed, so it has no ratings from before and can't be checked automatically.", before: null };
    if (await deps.db.markApplied(messageId, req.by, at, verify)) {
      deps.log?.(`${deps.label ?? "store queue"}: use ${req.requestId} applied by ${req.by}`);
      return { ok: true, outcome: "applied", row: { ...row!, status: "applied", appliedBy: req.by, appliedAt: at, verifyState: verify.state, verifyNote: verify.note, verifyChecks: 0, before: verify.before } };
    }
    // someone got there first (or it was flagged meanwhile): say how it stands now
    const now = await reread(deps, messageId);
    return notActionable(now) ?? fail("handled", "That use was just handled. Reload the page.", now ?? undefined);
  } catch (e) {
    return unavailable(e);
  }
}

/** Cancels a pending use and gives the item back to the member in UnbelievaBoat. See the top of this file for the order and the failures. */
export async function cancelUse(deps: QueueDeps, req: { requestId: string; by: string; reason?: unknown }): Promise<QueueOk | QueueFail> {
  if (!isRequestId(req.requestId) || !req.by) return fail("bad", "That request wasn't understood.");
  const rid = req.requestId, messageId = `site:${rid}`;
  const reason = cleanReason(req.reason);
  // the member the use belongs to decides whose lock to take: read the row first, then again under the lock
  let first: QueueRow | null;
  try { first = await deps.db.get(messageId); } catch (e) { return unavailable(e); }
  const early = notActionable(first) ?? noCancel(first);
  if (early) return early;
  const member = first!.discordUserId;
  return oneAtATime(`use:${member}`, async (): Promise<QueueOk | QueueFail> => {
    let got: "ok" | "busy";
    try { got = await deps.db.lock(member, `cancel-${rid}`.slice(0, 64)); } catch (e) { return unavailable(e); }
    if (got === "busy") return fail("busy", "That member has a purchase, use or refund going through right now. Wait a minute and try again.");
    try { return await cancelLocked(deps, rid, messageId, member, req.by, reason); } finally {
      await deps.db.unlock(member, `cancel-${rid}`.slice(0, 64)).catch((e) => deps.log?.(`store queue: couldn't release the lock for ${rid}: ${(e as Error).message}`));
    }
  });
}

async function cancelLocked(deps: QueueDeps, rid: string, messageId: string, member: string, by: string, reason: string): Promise<QueueOk | QueueFail> {
  const { ub, db } = deps;
  try {
    const row = await db.get(messageId);
    const no = notActionable(row) ?? noCancel(row);
    if (no) return no;
    const catalog = deps.catalog ?? DEFAULT_CATALOG;
    const onSite = isSiteKey(row!.itemKey);
    const item = byKey(catalog, row!.itemKey);
    if (!onSite && (!item || item.holding !== "ub")) return fail("bad", "That item isn't in the catalog, so it can't be given back from here. Give it back by hand, then mark the use Applied.");
    // anything else of the member's waiting for an admin means their inventory may not be what we expect: stop before anything moves
    if (await db.blocked(member)) return fail("blocked", "That member has another request waiting for an admin. Settle it first (the Needs an admin list), then cancel this use.");
    if (onSite || !item) return await cancelSite(deps, row!, messageId, rid, member, by, reason, itemLabel(catalog, row!.itemKey, row!.rawName));

    // reads: which UnbelievaBoat item this is and how many the member holds. Nothing is claimed yet, so a failure here changes nothing.
    let ubItemId: string, ubName: string, had: number;
    try {
      const [found, inv] = await Promise.all([ub.storeItems(), ub.inventory(member)]);
      const ubItem = storeItemFor(row!.itemKey, found, catalog);
      if (!ubItem) return fail("not_in_store", `${item.label} isn't in UnbelievaBoat's store, so it can't be given back from here. Give it back by hand, then mark the use Applied.`);
      ubItemId = ubItem.id; ubName = ubItem.name; had = qtyIn(inv, ubItem.id);
    } catch (e) { return failFromUb(e); }

    // claim: only one admin can move the row from pending to cancelling
    const startedAt = deps.now().toISOString();
    const claim = await db.claimCancel(messageId, `${CANCEL_IN_PROGRESS_NOTE} (${by}), cancel started ${startedAt}`);
    if (claim === "not_ready") return fail("not_ready", CANCEL_OFF);
    if (claim === "taken") {
      const now = await reread(deps, messageId);
      return notActionable(now) ?? noCancel(now) ?? fail("handled", "That use was just handled. Reload the page.", now ?? undefined);
    }
    deps.log?.(`store queue: cancelling use ${rid} for ${member} by ${by}: giving back ${row!.itemKey} (${ubName}), held ${had}`);
    const flagIt = async (note: string) => {
      const marked = await db.flagCancel(messageId, `cancel (request ${rid}): ${note}`).catch(() => false);
      deps.log?.(`store queue: NEEDS AN ADMIN, cancel of use ${rid}: ${note}${marked ? "" : " (the row couldn't be marked; this log line is the only flag)"}`);
      try { deps.flagged?.({ kind: "cancel", discordId: member, requestId: rid, note }); } catch { /* telling the admins must not change the result */ }
    };
    const needsAdmin = (what: string): QueueFail => ({ ok: false, code: "unconfirmed", needsAdmin: true, error: `${what} This needs an admin: don't try again. It is on the admin Store page's "Needs an admin" list under request id ${rid}.` });

    // give the item back
    let addErr: unknown = null;
    try {
      await ub.addItem(member, ubItemId, 1);
    } catch (e) {
      if (!unclear(e)) {
        // refused: nothing moved, so the claim is given back
        if (await db.releaseCancel(messageId).catch(() => false)) return failFromUb(e);
        await flagIt(`giving back ${ubName} was refused (${ubMessage(e)}) and the claim couldn't be released`);
        return needsAdmin("UnbelievaBoat refused to add the item, and the claim couldn't be cleared.");
      }
      addErr = e;
    }
    // The use is marked cancelled only on a CONFIRMED exactly one more: the read-back is the only proof, after a timeout or server error and after a
    // clean answer alike. An unreadable inventory, or any other count, keeps the claim and flags the row (a wrongly "cancelled" use gives the item twice).
    const after = await ub.inventory(member).then((i) => qtyIn(i, ubItemId)).catch(() => null);
    if (after !== had + 1) {
      const why = addErr ? "wasn't confirmed" : after == null ? "was added but the inventory couldn't be read back to confirm it" : "didn't add exactly one";
      await flagIt(`giving back ${ubName} ${why}: held ${had} before, ${after ?? "unreadable"} after`);
      return needsAdmin(!addErr && after == null ? "UnbelievaBoat said the item was added, but the inventory couldn't be read back to confirm it." : "UnbelievaBoat didn't confirm the item was given back.");
    }

    const at = deps.now().toISOString();
    const note = reason ? `cancelled: ${reason}` : "cancelled";
    if (!(await db.finishCancel(messageId, by, at, note).catch(() => false))) {
      await flagIt(`done: ${ubName} was given back, but the use couldn't be marked cancelled`);
      return needsAdmin("The item was given back, but the use couldn't be marked cancelled.");
    }
    return { ok: true, outcome: "cancelled", row: { ...row!, status: "cancelled", needsReview: false, reviewNote: note, appliedBy: by, appliedAt: at } };
  } catch (e) {
    return unavailable(e);
  }
}

/** Cancel of a use of an item held on the site: the cancelled use no longer counts against what the member bought, so nothing has to move.
 *  Claimed and then finished, so two admins can't both do it and the flagged and verify columns behave as for any cancel. */
async function cancelSite(deps: QueueDeps, row: QueueRow, messageId: string, rid: string, member: string, by: string, reason: string, label: string): Promise<QueueOk | QueueFail> {
  const { db } = deps;
  const claim = await db.claimCancel(messageId, `${CANCEL_IN_PROGRESS_NOTE} (${by}), cancel started ${deps.now().toISOString()}`);
  if (claim === "not_ready") return fail("not_ready", CANCEL_OFF);
  if (claim === "taken") {
    const now = await reread(deps, messageId);
    return notActionable(now) ?? noCancel(now) ?? fail("handled", "That use was just handled. Reload the page.", now ?? undefined);
  }
  deps.log?.(`store queue: cancelling use ${rid} for ${member} by ${by}: ${row.itemKey} (${label}), held on the site`);
  const at = deps.now().toISOString();
  const note = reason ? `cancelled: ${reason}` : "cancelled";
  if (await db.finishCancel(messageId, by, at, note).catch(() => false)) return { ok: true, outcome: "cancelled", row: { ...row, status: "cancelled", needsReview: false, reviewNote: note, appliedBy: by, appliedAt: at } };
  // nothing moved anywhere, so the claim can simply be given back
  if (await db.releaseCancel(messageId).catch(() => false)) return fail("unavailable", "That use couldn't be cancelled just now. Try again in a minute.");
  const why = `the use couldn't be marked cancelled (${label} is held on the site)`;
  const marked = await db.flagCancel(messageId, `cancel (request ${rid}): ${why}`).catch(() => false);
  deps.log?.(`store queue: NEEDS AN ADMIN, cancel of use ${rid}: ${why}${marked ? "" : " (the row couldn't be marked; this log line is the only flag)"}`);
  try { deps.flagged?.({ kind: "cancel", discordId: member, requestId: rid, note: why }); } catch { /* telling the admins must not change the result */ }
  return { ok: false, code: "unconfirmed", needsAdmin: true, error: `The use couldn't be marked cancelled. This needs an admin: don't try again. It is on the admin Store page's "Needs an admin" list under request id ${rid}.` };
}
