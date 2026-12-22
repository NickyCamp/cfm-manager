// "Mark resolved" on the store page's "Needs an admin" list (Nick, 2026-12-16): until the admin queue exists, a league admin clears a stuck
// purchase or use by hand after checking UnbelievaBoat, which also lets that member buy and use again (actions.ts refuses while any of
// their rows is marked). Pure: the signed-in user, the admin check and the database are passed in, so the tests run it against fakes.
import { IN_PROGRESS_NOTE, isRequestId } from "./actions";
import { isSiteKey } from "./catalogDoc/lookup";
import { REFUND_NOT_DONE } from "./refund";

/** A request marked "in progress" younger than this may just be slow: it can't be resolved yet. */
export const IN_PROGRESS_MS = 2 * 60_000;
/** A cancel in progress: the Discord route that runs it may take up to 600 seconds, and the member's lock is held 11 minutes (locks.ts LOCK_MS), so a cancel is
 *  "in progress" that long (resolving it sooner could settle a use whose item is still being given back). */
export const CANCEL_IN_PROGRESS_MS = 11 * 60_000;

/** The row an admin is about to resolve, as far as the checks need it. */
export type ReviewFound = {
  discordUserId: string; /** When the purchase or use was made (ISO). */ at: string; note: string | null;
  /** A purchase row's refund state; "refunding" means a refund is waiting for an admin (resolved with an outcome, not plainly). */
  refundState?: "refunding" | "refunded" | null;
  /** A purchase row's price: what "Refund finished" records as the amount refunded. */
  amount?: number;
  /** A purchase row's item: one held on the site exists only through this row, so the admin can also remove it. */
  itemKey?: string;
};
/** What an admin found when they checked a stuck refund: "finished" (the item is gone and the Tickets were given) or "not_refunded" (the member still has the item and no Tickets). */
export type RefundOutcome = "finished" | "not_refunded";

/** Is this row a request still going through, too young to call stuck? A refund's row is the purchase's, made long before the refund: its
 *  note says when the refund started ("refund started <ISO time>"), and that is the time that counts. */
export const stillInProgress = (row: { at: string; note: string | null }, now: Date): boolean => {
  const note = row.note || "";
  const started = /(?:refund|cancel) started (\d{4}-\d\d-\d\dT[\d:.]+Z)/.exec(note)?.[1];
  const age = now.getTime() - Date.parse(started ?? row.at);
  return (note.startsWith(IN_PROGRESS_NOTE) && age < IN_PROGRESS_MS) || (note.startsWith(CANCEL_IN_PROGRESS_NOTE) && age < CANCEL_IN_PROGRESS_MS);
};

/** What a use's review note starts with while an admin's Cancel is going through (queue.ts): its note says when it started ("cancel started <ISO time>"). */
export const CANCEL_IN_PROGRESS_NOTE = "cancel in progress";

export type ResolveDb = {
  /** The site row waiting for review, or null: a purchase or use by its message id, a refund by the refund's request id ("site:<id>"). */
  find(kind: "purchase" | "use" | "refund", ref: string): Promise<ReviewFound | null>;
  /** Clears needs_review on the site row with this message id and writes the note. "not_found": no such row waiting for review. */
  resolve(kind: "purchase" | "use", messageId: string, note: string, by?: string, at?: string): Promise<"ok" | "cancelled" | "not_found">;
  /** Settles a stuck refund (the purchase row claimed by this refund request id), only while it is still 'refunding' and flagged: "finished" marks it
   *  refunded (time, `amount`); "not_refunded" gives the claim back (state and request id cleared) so it can be refunded again. Both clear the flag. */
  resolveRefund(refundRequestId: string, outcome: RefundOutcome, note: string, amount: number, at: string): Promise<"ok" | "not_found">;
  /** A flagged purchase of an item held on the site whose Tickets weren't taken (or were given back by hand): the row is kept, marked
   *  refunded with 0 Tickets, so the member doesn't hold the item. Only while it is flagged and unclaimed. */
  removePurchase?(messageId: string, note: string, at: string): Promise<"ok" | "not_found">;
};
export type ResolveDeps = {
  /** The signed-in site user, or null. */
  userId: string | null;
  isAdmin(userId: string): Promise<boolean>;
  /** The admin's linked Discord id, or null. A member's own request isn't theirs to resolve. */
  discordId(userId: string): Promise<string | null>;
  /** How the note names the admin: their Discord id when linked, else their site user id. */
  whoLabel(userId: string): Promise<string>;
  db: ResolveDb;
  now(): Date;
};
export type ResolveReply = { status: number; body: Record<string, unknown> };

export const RESOLVE_NOTE_MAX = 200;
const bad = (status: number, error: string): ResolveReply => ({ status, body: { ok: false, error } });

/** POST .../store/resolve  { kind: "purchase" | "use" | "refund", requestId, outcome?, note? }. A refund's outcome is "finished" or
 *  "not_refunded" (required). A purchase of a site-held item may be "removed" (else the member gets the item). */
export async function resolveReview(deps: ResolveDeps, input: { kind?: unknown; requestId?: unknown; outcome?: unknown; note?: unknown }): Promise<ResolveReply> {
  if (!deps.userId) return bad(401, "Sign in first.");
  if (!(await deps.isAdmin(deps.userId).catch(() => false))) return bad(403, "Only league admins can mark a request resolved.");
  const kind = input.kind;
  if ((kind !== "purchase" && kind !== "use" && kind !== "refund") || !isRequestId(input.requestId)) return bad(400, "That request wasn't understood.");
  const outcome = input.outcome;
  const removing = kind === "purchase" && outcome === "removed";
  if (kind === "refund" ? outcome !== "finished" && outcome !== "not_refunded" : !removing && outcome !== undefined && outcome !== null) return bad(400, "That request wasn't understood.");
  const ref = `site:${input.requestId}`; // a purchase or use's message id, or a refund's request id
  let row: ReviewFound | null;
  try { row = await deps.db.find(kind, ref); } catch (e) { return bad(503, (e as Error).message || "Couldn't read that request. Try again."); }
  if (!row) return bad(404, "That request isn't waiting for an admin any more. Reload the page.");
  // a purchase whose refund is stuck is settled from the refund's own entry, with an outcome: a plain "resolved" would leave it neither refunded nor refundable
  if (kind === "purchase" && row.refundState === "refunding") return bad(409, "A refund of that purchase is waiting for an admin: settle it from the refund's own entry (Refund finished or Not refunded).");
  const mine = await deps.discordId(deps.userId).catch(() => null);
  if (mine && mine === row.discordUserId) return bad(403, "That's your own request, so another admin has to resolve it.");
  // only an item held on the site can be removed here: an UnbelievaBoat one is fixed in the member's inventory
  if (removing && !(row.itemKey && isSiteKey(row.itemKey) && deps.db.removePurchase)) return bad(400, "That request wasn't understood.");
  if (stillInProgress(row, deps.now())) return bad(409, "That request is still in progress (it may just be slow). Wait a few minutes (a cancel can take up to 11), then check it again.");
  const extra = typeof input.note === "string" ? input.note.replace(/\s+/g, " ").trim().slice(0, RESOLVE_NOTE_MAX) : "";
  const by = await deps.whoLabel(deps.userId).catch(() => deps.userId as string);
  const at = deps.now().toISOString();
  const tail = `resolved by ${by} at ${at}${extra ? `: ${extra}` : ""}`;
  try {
    if (kind === "refund") {
      const amount = row.amount;
      if (outcome === "finished" && !(typeof amount === "number" && Number.isInteger(amount) && amount > 0)) return bad(503, "Couldn't read the refund's amount. Try again.");
      // "not refunded" leaves a note starting REFUND_NOT_DONE: the purchase is refundable again (refund.ts) though its note isn't empty
      const note = outcome === "finished" ? `refund finished, ${tail}` : `${REFUND_NOT_DONE}, ${tail}`;
      const r = await deps.db.resolveRefund(ref, outcome as RefundOutcome, note, amount ?? 0, at);
      return r === "ok" ? { status: 200, body: { ok: true } } : bad(404, "That refund isn't waiting for an admin any more. Reload the page.");
    }
    if (removing) {
      const gone = await deps.db.removePurchase!(ref, `purchase removed, ${tail}`, at);
      return gone === "ok" ? { status: 200, body: { ok: true } } : bad(404, "That request isn't waiting for an admin any more. Reload the page.");
    }
    const r = await deps.db.resolve(kind, ref, tail, by, at);
    // "cancelled": it was a cancel that wasn't confirmed and is now settled as cancelled (the use no longer counts: the caller redraws the tracker's charts)
    if (r === "cancelled") return { status: 200, body: { ok: true, cancelled: true, usedAt: row.at } };
    return r === "ok" ? { status: 200, body: { ok: true } } : bad(404, "That request isn't waiting for an admin any more. Reload the page.");
  } catch (e) {
    return bad(503, (e as Error).message || "Couldn't save that. Try again.");
  }
}
