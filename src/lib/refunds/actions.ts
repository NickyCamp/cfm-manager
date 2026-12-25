// Asking for a refund of an applied use, and what the admins' Applied, Cancel and settle do (Nick, 2026-12-25). Pure of I/O: the database
// (RefundDb, the store's StoreDb) and UnbelievaBoat are passed in, so the tests run them against fakes; the real ones are wired in site.ts.
//
// Nothing moves when a refund is asked for. On Applied (the admin has undone it in Madden), under the member's store lock:
//  1. a store use with a recorded price: the purchase that paid for it is claimed and the Tickets given back, the way the store refunds an
//     unused item (store/actions.ts): claim (refund_state none -> refunding), adjust, confirm, mark refunded. The claim carries the refund's
//     id, so a second tap or a retry finds it and never pays again. A store use with no price: the item goes back through UnbelievaBoat
//     (give_state "giving" until the inventory reads exactly one more), or, for an item held on the site, nothing has to move.
//  2. the use becomes 'refunded': it counts toward no limit, holding or check, and a redeemed one is the member's again.
//  3. the refund is marked applied.
// A clean refusal leaves it waiting, not paid, with why: Applied can be tapped again. An unknown outcome is flagged for an admin and is
// never retried by itself. Step 2 or 3 failing is finished by tapping Applied again.
import { IN_PROGRESS_NOTE, REFUND_NOTE, StoreUnavailable, isRequestId, oneAtATime, type StoreDb } from "@/lib/store/actions";
import { storeItemFor } from "@/lib/store/catalog";
import { byKey, itemLabel } from "@/lib/store/catalogDoc/lookup";
import type { Catalog } from "@/lib/store/catalogDoc/types";
import type { QueueRow } from "@/lib/store/queueText";
import { UbError, ubMessage, type UbPort } from "@/lib/store/ub";
import { askProblem, purchaseForUse, type Asker, type Refund, type RefundKind, type RefundPay, type UndoLine } from "./rules";

export type RefundDb = {
  get(requestId: string): Promise<Refund | null>;
  /** The use's refund that isn't cancelled, if any. */
  liveFor(useMessageId: string): Promise<Refund | null>;
  /** "duplicate": the use has a live refund already. */
  add(row: Refund): Promise<"ok" | "duplicate">;
  /** One conditional update, only while the refund's status is one of `from`. True when this call changed it. */
  update(requestId: string, from: readonly Refund["status"][], patch: Partial<Refund>): Promise<boolean>;
  use(kind: RefundKind, messageId: string): Promise<QueueRow | null>;
  /** The item going back through UnbelievaBoat is claimed: applying with no give state -> "giving", one conditional update. True when this
   *  call claimed it (false: another tap has, or it isn't applying). */
  claimGive(requestId: string): Promise<boolean>;
  /** applied -> refunded, one conditional update, recording who and when (a redeemed one's "needs review" is cleared). True when this call changed it. */
  markRefunded(kind: RefundKind, messageId: string, by: string, at: string): Promise<boolean>;
};

/** The store's side: the member's lock, and for a store use its purchases, uses and the refund claim. */
export type RefundStore = Pick<StoreDb, "lock" | "unlock" | "blocked" | "sitePurchases" | "uses" | "claimRefund" | "releaseRefund" | "finishRefund" | "flag">;

export type RefundDeps = {
  db: RefundDb;
  store: RefundStore;
  /** UnbelievaBoat (store uses only). null: the league has no store. */
  ub: UbPort | null;
  catalog: Catalog;
  now: () => Date;
  log?: (message: string) => void;
  /** A refund needs an admin, or couldn't pay: a line in the admins' channel. Never throws into the result. */
  flagged?: (n: { kind: "refund"; discordId: string; requestId: string; note: string }) => void;
};

export type RefundCode = "bad" | "not_found" | "forbidden" | "handled" | "already" | "flagged" | "busy" | "blocked" | "unavailable" | "ub" | "unpaid" | "unconfirmed";
export type RefundFail = { ok: false; code: RefundCode; error: string; needsAdmin?: true; refund?: Refund };
export function refundStatusCode(code: RefundCode): number {
  if (code === "bad") return 400;
  if (code === "forbidden") return 403;
  if (code === "not_found") return 404;
  if (code === "ub") return 502;
  if (code === "unavailable") return 503;
  return 409;
}

const fail = (code: RefundCode, error: string, refund?: Refund): RefundFail => ({ ok: false, code, error, ...(refund ? { refund } : {}) });
const unavailable = (e: unknown): RefundFail => fail("unavailable", e instanceof StoreUnavailable || (e as Error)?.name === "RefundsUnavailable" ? (e as Error).message : "Couldn't read or save the refund. Try again in a minute.");
/** Every error that ends in "couldn't read or save" is logged with what it was. */
function logError(deps: Pick<RefundDeps, "log">, what: string, e: unknown): void {
  try { (deps.log ?? console.error)(`refunds: ${what} failed: ${(e as Error)?.message ?? String(e)}`); } catch { /* logging must not throw */ }
}
const unclear = (e: unknown): boolean => !(e instanceof UbError) || e.ambiguous;
const qtyIn = (inv: { itemId: string; quantity: number }[], itemId: string) => inv.filter((i) => i.itemId === itemId).reduce((a, i) => a + i.quantity, 0);
const tickets = (n: number) => n.toLocaleString("en-US");

// ---------- asking ----------

export type AskInput = {
  kind: RefundKind;
  useMessageId: string;
  /** The new refund's own id. */
  requestId: string;
  /** Who is asking (a Discord id, else their site user id). */
  by: string;
  asker: Asker;
  /** The event's use-by (a redeemed use). */
  useBy: string | null;
};
export type Asked = { ok: true; refund: Refund; use: QueueRow };

export async function requestRefund(deps: Pick<RefundDeps, "db" | "store" | "catalog" | "now" | "log">, input: AskInput): Promise<Asked | RefundFail> {
  if (!isRequestId(input.requestId) || !input.useMessageId || !input.by) return fail("bad", "That request wasn't understood.");
  try {
    const use = await deps.db.use(input.kind, input.useMessageId);
    if (!use) return fail("not_found", "That use doesn't exist. Reload the page.");
    const now = deps.now();
    const why = askProblem(input.kind, use, input.asker, input.useBy, now, deps.catalog);
    if (why) return fail("forbidden", why);
    if (await deps.db.liveFor(use.messageId)) return fail("already", "A refund of that use has already been asked for.");
    const expected = await expectedPay(deps, input.kind, use);
    const refund: Refund = {
      requestId: input.requestId, kind: input.kind, useMessageId: use.messageId, discordUserId: use.discordUserId, requestedBy: input.by, requestedAt: now.toISOString(),
      useAppliedAt: use.appliedAt, status: "pending", pay: expected.pay, giveState: null, amount: expected.amount, handledBy: null, handledAt: null, reason: null,
      needsReview: false, note: null, undo: null, queueMessageId: null, completedMessageId: null, logMessageId: null,
    };
    if ((await deps.db.add(refund)) === "duplicate") return fail("already", "A refund of that use has already been asked for.");
    deps.log?.(`refunds: ${input.by} asked for ${input.requestId} (use ${use.requestId})`);
    return { ok: true, refund, use };
  } catch (e) {
    logError(deps, `asking for ${input.requestId}`, e);
    return unavailable(e);
  }
}

/** What Applied is expected to give back, for the post. Unknown (a read that fails): nothing is said. */
async function expectedPay(deps: Pick<RefundDeps, "store" | "catalog">, kind: RefundKind, use: QueueRow): Promise<{ pay: RefundPay | null; amount: number | null }> {
  if (kind === "grant") return { pay: "held", amount: null };
  try {
    const [purchases, uses] = await Promise.all([deps.store.sitePurchases(use.discordUserId), deps.store.uses(use.discordUserId)]);
    const paid = purchaseForUse(use, uses, purchases);
    if (paid) return { pay: "tickets", amount: paid.amount };
    return { pay: byKey(deps.catalog, use.itemKey)?.holding === "site" ? "held" : "item", amount: null };
  } catch {
    return { pay: null, amount: null };
  }
}

// ---------- Applied ----------

export type Applied = { ok: true; refund: Refund; use: QueueRow; /** When the refunded purchase was made (its season's chart is drawn again). */ boughtAt?: string };

type Paid = { ok: true; pay: RefundPay; amount: number | null; boughtAt?: string } | RefundFail;

/** An admin has undone it in Madden. `undo`: what they were asked to take off, kept with the refund. */
export async function applyRefund(deps: RefundDeps, req: { requestId: string; by: string; undo?: (use: QueueRow) => Promise<UndoLine[] | null> }): Promise<Applied | RefundFail> {
  return underLock(deps, req, async (row): Promise<Applied | RefundFail> => {
    // no one gives themselves something back (Nick, 2026-12-25): an admin's own refund is applied by another admin
    if (row.discordUserId === req.by) return fail("forbidden", "That's a refund of your own use, so another admin has to tap Applied.", row);
    const use = await deps.db.use(row.kind, row.useMessageId);
    if (!use) return fail("not_found", "The use this refund is of doesn't exist any more.", row);
    if (use.status !== "applied" && use.status !== "refunded") return fail("handled", "That use isn't applied any more, so there is nothing to refund. Cancel this request.", row);
    // read before anything changes: once the use is refunded its own numbers can't be worked out
    const undo = row.undo ?? (await req.undo?.(use).catch((e) => { logError(deps, `working out the undo of ${row.requestId}`, e); return null; })) ?? null;
    if (!(await deps.db.update(row.requestId, ["pending", "applying"], { status: "applying", handledBy: req.by, undo }))) return fail("handled", "That refund was just handled. Reload the page.", row);

    const paid = await payBack(deps, row, use);
    if (!paid.ok) return paid;

    const at = deps.now().toISOString();
    if (use.status === "applied" && !(await deps.db.markRefunded(row.kind, use.messageId, req.by, at).catch(() => false))) {
      const now = await deps.db.use(row.kind, use.messageId).catch(() => null);
      if (now?.status !== "refunded") return stuck(deps, row, `${paidWords(paid)}, but the use couldn't be marked refunded. Tap Applied again to finish it (nothing is given twice).`);
    }
    const patch: Partial<Refund> = { status: "applied", pay: paid.pay, amount: paid.amount, handledBy: req.by, handledAt: at, needsReview: false, note: null };
    if (!(await deps.db.update(row.requestId, ["applying"], patch).catch(() => false))) return stuck(deps, row, `${paidWords(paid)}, but the refund couldn't be marked finished. Tap Applied again to finish it (nothing is given twice).`);
    deps.log?.(`refunds: ${row.requestId} applied by ${req.by} (${paid.pay}${paid.amount ? ` ${paid.amount}` : ""})`);
    return { ok: true, refund: { ...row, ...patch, undo }, use: { ...use, status: "refunded", appliedBy: req.by, appliedAt: at }, ...(paid.boughtAt ? { boughtAt: paid.boughtAt } : {}) };
  });
}

const paidWords = (p: { pay: RefundPay; amount: number | null }) => (p.pay === "tickets" ? `${tickets(p.amount ?? 0)} Tickets were given back` : p.pay === "item" ? "The item was given back" : "Nothing had to be moved");

/** One refund at a time per member, across instances (the store's lock, shared with buys and uses). */
async function underLock<T>(deps: Pick<RefundDeps, "db" | "store" | "log">, req: { requestId: string; by: string }, work: (row: Refund) => Promise<T | RefundFail>): Promise<T | RefundFail> {
  if (!isRequestId(req.requestId) || !req.by) return fail("bad", "That request wasn't understood.");
  const done = (r: Refund) => fail("handled", r.status === "cancelled" ? "That refund was cancelled." : "That refund was already finished.", r);
  try {
    const first = await deps.db.get(req.requestId);
    if (!first) return fail("not_found", "That refund isn't in the queue (or it belongs to another league). Reload the page.");
    if (first.status === "applied" || first.status === "cancelled") return done(first);
    const member = first.discordUserId, lockId = `refund-${req.requestId}`.slice(0, 64);
    return await oneAtATime(`refund:${member}`, async (): Promise<T | RefundFail> => {
      if ((await deps.store.lock(member, lockId)) === "busy") return fail("busy", "That member has a purchase, use or refund going through right now. Wait a minute and try again.");
      try {
        const row = await deps.db.get(req.requestId);
        if (!row) return fail("not_found", "That refund isn't in the queue any more. Reload the page.");
        if (row.status === "applied" || row.status === "cancelled") return done(row);
        return await work(row);
      } finally {
        await deps.store.unlock(member, lockId).catch((e) => deps.log?.(`refunds: couldn't release the lock for ${req.requestId}: ${(e as Error).message}`));
      }
    });
  } catch (e) {
    logError(deps, `handling ${req.requestId}`, e);
    return unavailable(e);
  }
}

/** Not paid, and safe to tap Applied again: back to waiting, with why. */
async function unpaid(deps: RefundDeps, row: Refund, why: string, code: RefundCode = "unpaid"): Promise<RefundFail> {
  const note = `Not given back yet: ${why} Tap Applied to try again.`.slice(0, 500);
  await deps.db.update(row.requestId, ["applying"], { status: "pending", note, needsReview: false }).catch(() => false);
  deps.log?.(`refunds: ${row.requestId} not paid: ${why}`);
  tell(deps, row, note);
  return fail(code, note, { ...row, status: "pending", note });
}

/** Something an admin has to look at: stays "applying", flagged. */
async function stuck(deps: RefundDeps, row: Refund, why: string): Promise<RefundFail> {
  const note = why.slice(0, 500);
  const marked = await deps.db.update(row.requestId, ["applying"], { needsReview: true, note }).catch(() => false);
  deps.log?.(`refunds: NEEDS AN ADMIN, ${row.requestId}: ${note}${marked ? "" : " (it couldn't be marked; this log line is the only flag)"}`);
  tell(deps, row, note);
  return { ok: false, code: "unconfirmed", needsAdmin: true, error: `${note} (request id ${row.requestId})`, refund: { ...row, status: "applying", needsReview: true, note } };
}

function tell(deps: Pick<RefundDeps, "flagged">, row: Refund, note: string): void {
  try { deps.flagged?.({ kind: "refund", discordId: row.discordUserId, requestId: row.requestId, note }); } catch { /* telling the admins must not change the result */ }
}

async function payBack(deps: RefundDeps, row: Refund, use: QueueRow): Promise<Paid> {
  if (row.kind === "grant") return { ok: true, pay: "held", amount: null };
  const id = row.discordUserId, ref = `site:${row.requestId}`;
  let purchases;
  try { purchases = await deps.store.sitePurchases(id); } catch (e) { return unpaid(deps, row, (e as Error).message, "unavailable"); }
  // what an earlier tap of this refund already did
  const claimed = purchases.find((p) => p.refundRequestId === ref);
  if (claimed?.refundState === "refunded") return { ok: true, pay: "tickets", amount: claimed.amount, boughtAt: claimed.boughtAt };
  if (claimed) return stuck(deps, row, `It isn't known whether the ${tickets(claimed.amount)} Tickets were given back. Check the member's balance, settle it on the Store page's "Needs an admin" list (Refund finished or Not refunded), then tap Applied again.`);
  if (row.giveState === "given") return { ok: true, pay: "item", amount: null };
  if (row.giveState === "giving") return stuck(deps, row, "It isn't known whether the item was given back. Check the member's UnbelievaBoat inventory, then choose \"Item was given back\" or \"Not given back\" on the site's Store queue page.");
  // refunded already, so what had to move has
  if (use.status === "refunded") return { ok: true, pay: row.pay ?? "held", amount: row.amount };
  try {
    if (await deps.store.blocked(id)) return unpaid(deps, row, "The member has another store request waiting for an admin. Settle that first.", "blocked");
    const paid = purchaseForUse(use, await deps.store.uses(id), purchases);
    if (paid) return payTickets(deps, row, use, paid);
  } catch (e) {
    return unpaid(deps, row, (e as Error).message, "unavailable");
  }
  const item = byKey(deps.catalog, use.itemKey);
  if (item?.holding === "site") return { ok: true, pay: "held", amount: null };
  return giveItem(deps, row, use);
}

async function payTickets(deps: RefundDeps, row: Refund, use: QueueRow, purchase: { messageId: string; amount: number; boughtAt: string; reviewNote: string | null }): Promise<Paid> {
  const { ub, store } = deps;
  const id = row.discordUserId, rid = row.requestId, ref = `site:${rid}`, price = purchase.amount;
  if (!ub) return unpaid(deps, row, "This league's store isn't set up, so Tickets can't be moved.", "unavailable");
  let bal: number;
  try { bal = await ub.balance(id); } catch (e) { return unpaid(deps, row, ubMessage(e), "ub"); }
  if (!(await deps.db.update(rid, ["applying"], { pay: "tickets", amount: price }).catch(() => false))) return unpaid(deps, row, "The refund couldn't be saved.", "unavailable");
  const before = purchase.reviewNote;
  try {
    if (!(await store.claimRefund(purchase.messageId, ref, `${IN_PROGRESS_NOTE} (${rid}), refund started ${deps.now().toISOString()}`, before))) return unpaid(deps, row, "The purchase that paid for it was just refunded or changed.");
  } catch (e) {
    return unpaid(deps, row, (e as Error).message, "unavailable");
  }
  const flagPurchase = (note: string) => store.flag("purchase", purchase.messageId, `${REFUND_NOTE} (request ${rid}): refund of a used item: ${note}${before ? ` (earlier note: ${before})` : ""}`).catch(() => false);
  const release = () => store.releaseRefund(purchase.messageId, ref, before).catch(() => false);
  // the member lock may have run out under a slow request (as in the store's own refund)
  const others = await store.blocked(id, purchase.messageId).catch(() => true);
  if (others) {
    if (await release()) return unpaid(deps, row, "The member has another store request waiting for an admin, or it couldn't be checked.", "blocked");
    await flagPurchase("nothing was given back, and the claim couldn't be released");
    return stuck(deps, row, "No Tickets were given back, and the claim couldn't be cleared. Settle it on the Store page's \"Needs an admin\" list (Not refunded), then tap Applied again.");
  }
  try {
    await ub.adjust(id, price, `CFM store: refund a used ${itemLabel(deps.catalog, use.itemKey, use.rawName)}`);
  } catch (e) {
    if (!unclear(e)) {
      // refused: nothing moved, so the claim is given back
      if (await release()) return unpaid(deps, row, `UnbelievaBoat refused (${ubMessage(e)}).`, "ub");
      await flagPurchase(`UnbelievaBoat refused, no Tickets were given back, and the claim couldn't be released`);
      return stuck(deps, row, "UnbelievaBoat refused and no Tickets were given back, but the claim couldn't be cleared. Settle it on the Store page's \"Needs an admin\" list (Not refunded), then tap Applied again.");
    }
    // a timeout or server error: only an exact balance of "before plus the price" shows it landed
    const after = await ub.balance(id).catch(() => null);
    if (after !== bal + price) {
      await flagPurchase(`${price} Tickets not confirmed: balance was ${bal} before and ${after ?? "unreadable"} after`);
      return stuck(deps, row, `UnbelievaBoat didn't confirm the ${tickets(price)} Tickets (balance ${tickets(bal)} before, ${after == null ? "unreadable" : tickets(after)} after). Settle it on the Store page's "Needs an admin" list, then tap Applied again.`);
    }
  }
  if (!(await store.finishRefund(purchase.messageId, ref, price, deps.now().toISOString()).catch(() => false))) {
    await flagPurchase(`done: ${price} Tickets given back, but the purchase couldn't be marked refunded`);
    return stuck(deps, row, `${tickets(price)} Tickets were given back, but the purchase couldn't be marked. Choose "Refund finished" for it on the Store page's "Needs an admin" list, then tap Applied again.`);
  }
  return { ok: true, pay: "tickets", amount: price, boughtAt: purchase.boughtAt };
}

/** A use with no recorded price (bought in UnbelievaBoat's own store): the item goes back into the member's inventory. */
async function giveItem(deps: RefundDeps, row: Refund, use: QueueRow): Promise<Paid> {
  const { ub, db } = deps;
  const id = row.discordUserId, rid = row.requestId;
  if (!ub) return unpaid(deps, row, "This league's store isn't set up, so the item can't be given back from here.", "unavailable");
  let itemId: string, name: string, had: number;
  try {
    const [found, inv] = await Promise.all([ub.storeItems(), ub.inventory(id)]);
    const item = storeItemFor(use.itemKey, found, deps.catalog);
    if (!item) {
      await db.update(rid, ["applying"], { pay: "item" });
      return unpaid(deps, row, `${itemLabel(deps.catalog, use.itemKey, use.rawName)} isn't in UnbelievaBoat's store. Give it back by hand, then choose "Item was given back" on the site's Store queue page.`, "ub");
    }
    itemId = item.id; name = item.name; had = qtyIn(inv, item.id);
  } catch (e) { return unpaid(deps, row, ubMessage(e), "ub"); }
  // claimed on its own (no give state yet): two taps that both got here can't both add the item
  if (!(await db.claimGive(rid).catch((e) => { logError(deps, `claiming the item's return for ${rid}`, e); return false; }))) {
    const now = await db.get(rid).catch((e) => { logError(deps, `reading ${rid} after a lost claim`, e); return null; });
    if (now?.giveState) return stuck(deps, row, `Another tap is giving back ${name} (or it was). Check the inventory, then choose "Item was given back" or "Not given back" on the site's Store queue page.`);
    return unpaid(deps, row, "The refund couldn't be saved.", "unavailable");
  }
  const clear = () => db.update(rid, ["applying"], { giveState: null }).catch(() => false);
  let addErr: unknown = null;
  try {
    await ub.addItem(id, itemId, 1);
  } catch (e) {
    if (!unclear(e)) {
      if (await clear()) return unpaid(deps, row, `UnbelievaBoat refused (${ubMessage(e)}).`, "ub");
      return stuck(deps, row, `UnbelievaBoat refused to add ${name}, but the refund couldn't be cleared. Choose "Not given back" on the site's Store queue page, then tap Applied again.`);
    }
    addErr = e;
  }
  const after = await ub.inventory(id).then((i) => qtyIn(i, itemId)).catch(() => null);
  if (after !== had + 1) {
    return stuck(deps, row, `Giving back ${name} ${addErr ? "wasn't confirmed" : "couldn't be confirmed"}: held ${had} before, ${after ?? "unreadable"} after. Check the inventory, then choose "Item was given back" or "Not given back" on the site's Store queue page.`);
  }
  if (!(await db.update(rid, ["applying"], { giveState: "given" }).catch(() => false))) return stuck(deps, row, `${name} was given back, but that couldn't be saved. Choose "Item was given back" on the site's Store queue page.`);
  return { ok: true, pay: "item", amount: null };
}

// ---------- Cancel and settle ----------

export type Changed = { ok: true; refund: Refund };

/** Cancel: the use stays applied. Not once something may have been given back. */
export async function cancelRefund(deps: Pick<RefundDeps, "db" | "store" | "log" | "now">, req: { requestId: string; by: string; reason?: unknown }): Promise<Changed | RefundFail> {
  return underLock(deps, req, async (row): Promise<Changed | RefundFail> => {
    if (row.giveState) return fail("flagged", "The item may already have been given back. Settle that first.", row);
    if (row.kind === "store") {
      const purchases = await deps.store.sitePurchases(row.discordUserId);
      if (purchases.some((p) => p.refundRequestId === `site:${row.requestId}`)) return fail("flagged", "Its Tickets refund has started. Settle it on the Store page's \"Needs an admin\" list, then tap Applied.", row);
    }
    const use = await deps.db.use(row.kind, row.useMessageId);
    if (use?.status === "refunded") return fail("handled", "The use was already refunded. Tap Applied to finish it.", row);
    const reason = typeof req.reason === "string" ? req.reason.replace(/\s+/g, " ").trim().slice(0, 200) || null : null;
    const patch: Partial<Refund> = { status: "cancelled", handledBy: req.by, handledAt: deps.now().toISOString(), reason, needsReview: false, note: null };
    if (!(await deps.db.update(row.requestId, ["pending", "applying"], patch))) return fail("handled", "That refund was just handled. Reload the page.", row);
    deps.log?.(`refunds: ${row.requestId} cancelled by ${req.by}`);
    return { ok: true, refund: { ...row, ...patch } };
  });
}

/** An admin checked the member's inventory for an item going back: it is there ("given"), or it isn't ("not_given": Applied tries again). */
export async function settleRefund(deps: Pick<RefundDeps, "db" | "store" | "log" | "now">, req: { requestId: string; by: string; outcome: unknown }): Promise<Changed | RefundFail> {
  if (req.outcome !== "given" && req.outcome !== "not_given") return fail("bad", "That request wasn't understood.");
  const given = req.outcome === "given";
  return underLock(deps, req, async (row): Promise<Changed | RefundFail> => {
    if (row.pay !== "item") return fail("handled", "There is no item to settle on that refund.", row);
    if (row.discordUserId === req.by) return fail("forbidden", "That's your own request, so another admin has to settle it.", row);
    // it was seen in the inventory: "not given back" would let Applied add it a second time
    if (!given && row.giveState === "given") return fail("handled", "The item was seen back in the member's inventory, so it can't be marked not given back. Tap Applied to finish.", row);
    const patch: Partial<Refund> = { giveState: given ? "given" : null, needsReview: false, status: "pending", note: given ? "The item was given back. Tap Applied to finish." : "Not given back yet. Tap Applied to try again." };
    if (!(await deps.db.update(row.requestId, ["pending", "applying"], patch))) return fail("handled", "That refund was just handled. Reload the page.", row);
    deps.log?.(`refunds: ${row.requestId} settled by ${req.by}: ${req.outcome}`);
    return { ok: true, refund: { ...row, ...patch } };
  });
}
