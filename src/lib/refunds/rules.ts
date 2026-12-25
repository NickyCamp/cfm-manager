// Refunds of applied uses (Nick, 2026-12-25): what a request is, how long it can be asked for, who may ask, and which store purchase paid
// for a use. Pure.
//
//  - A store use: for 24 hours from when it was marked Applied. A redeemed item's use: until its event's use-by (none yet: still open).
//  - Only an applied use. A waiting one is cancelled as before.
//  - The member who made it, while every player on it is still on their team; a league admin for any use, at any time.
//  - The member gets something back only when an admin has undone it in Madden and tapped Applied (actions.ts).
import type { Catalog } from "@/lib/store/catalogDoc/types";
import { byKey, itemLabel } from "@/lib/store/catalogDoc/lookup";
import { PURCHASE_REMOVED, wasFlagged, type SitePurchase } from "@/lib/store/refund";
import type { QueueRow } from "@/lib/store/queueText";

export type RefundKind = "store" | "grant";
/** "applying": an admin's Applied is going through, or stopped half-way (then `needsReview` and `note` say what to check). */
export type RefundStatus = "pending" | "applying" | "applied" | "cancelled";
/** What Applied gives back: the Tickets the use cost, the item through UnbelievaBoat, or nothing to move ("held": it is the member's again
 *  because the use no longer counts). */
export type RefundPay = "tickets" | "item" | "held";

/** What the admin is asked to undo for one player. */
export type UndoLine = { name: string; position: string; todo: string; note?: string };

export type Refund = {
  requestId: string;
  kind: RefundKind;
  useMessageId: string;
  /** The member who made the use. */
  discordUserId: string;
  requestedBy: string;
  requestedAt: string;
  /** When the use was applied (the use row records the refund's time once it is refunded). */
  useAppliedAt: string | null;
  status: RefundStatus;
  /** Before Applied: what is expected. After: what was done. */
  pay: RefundPay | null;
  /** An item going back through UnbelievaBoat: "giving" until the inventory shows it, then "given". */
  giveState: "giving" | "given" | null;
  amount: number | null;
  handledBy: string | null;
  handledAt: string | null;
  /** Why it was cancelled. */
  reason: string | null;
  needsReview: boolean;
  note: string | null;
  /** What the admin was asked to undo, saved when it was applied. */
  undo: UndoLine[] | null;
  queueMessageId: string | null;
  completedMessageId: string | null;
  logMessageId: string | null;
};

export const STORE_WINDOW_MS = 24 * 3_600_000;

export type Window = { open: true; /** null: no end set. */ until: string | null } | { open: false; why: string };

/** Can a refund of an applied use still be asked for? `useBy`: the event's (a redeemed use only). */
export function refundWindow(kind: RefundKind, use: Pick<QueueRow, "appliedAt">, useBy: string | null, now: Date): Window {
  if (kind === "store") {
    const at = use.appliedAt ? Date.parse(use.appliedAt) : NaN;
    if (Number.isNaN(at)) return { open: false, why: "There's no record of when it was applied, so it can't be refunded here. Ask an admin." };
    const until = at + STORE_WINDOW_MS;
    return now.getTime() < until ? { open: true, until: new Date(until).toISOString() } : { open: false, why: "A store use can be refunded for 24 hours after it was applied. That time has passed." };
  }
  if (useBy != null && now.getTime() >= Date.parse(useBy)) return { open: false, why: "The use-by date of that event has passed, so its uses can't be refunded any more." };
  return { open: true, until: useBy };
}

export type Asker = {
  /** The viewer's linked Discord id; null when they have none. */
  discordId: string | null;
  admin: boolean;
  /** The ids of the players on the viewer's own team(s) now; null: couldn't be read. */
  team: ReadonlySet<string> | null;
};

/** Why `asker` can't ask for this use's refund, or "" when they can. */
export function askProblem(kind: RefundKind, use: QueueRow, asker: Asker, useBy: string | null, now: Date, catalog: Catalog): string {
  const own = asker.discordId != null && asker.discordId === use.discordUserId;
  if (!own && !asker.admin) return "Only the member who made this use (or a league admin) can ask for its refund.";
  if (use.status === "pending") return "That use is still waiting for an admin. Cancel it instead of refunding it.";
  if (use.status === "refunded") return "That use was already refunded.";
  if (use.status !== "applied") return "Only an applied use can be refunded.";
  if (use.needsReview) return "That use is flagged for an admin to check. It can be refunded once that is settled.";
  // admins can refund any applied use at any time (Nick, 2026-12-25): the windows and the catalog's "not refundable" are the members' rules.
  // A use made from an item unlocked after the use-by is therefore an admin's to refund only: a member's window has closed by then.
  if (!asker.admin) {
    const window = refundWindow(kind, use, useBy, now);
    if (!window.open) return window.why;
    if (kind === "store" && byKey(catalog, use.itemKey)?.refundable === false) return `${itemLabel(catalog, use.itemKey, use.rawName)} can't be refunded here. Ask an admin.`;
    if (!asker.team) return "Couldn't check your team just now. Try again in a minute.";
    const gone = use.details.players.find((p) => !asker.team!.has(String(p.id)));
    if (gone) return `${gone.name} isn't on your team any more, so you can't ask for this refund. Ask an admin.`;
  }
  return "";
}

type Spent = { itemKey: string; usedAt: string; qty: number; /** An old "Extra OTA" row of UnbelievaBoat's: never paid for by a site purchase. */ carried?: boolean };

/**
 * The store purchase that paid for a use: what a refund of it gives back. null: none has a recorded price (bought in UnbelievaBoat's own
 * store, or added by an admin), so the item itself goes back.
 * Purchases and uses aren't linked, so they are matched the way unused refunds count them (store/refund.ts): the store's own purchases are
 * used up first, the oldest by the oldest use made after it (an unused refund takes the newest). `uses`: the member's uses that count,
 * this one included or not.
 */
export function purchaseForUse(use: { itemKey: string; usedAt: string; carried?: boolean }, uses: readonly Spent[], purchases: readonly SitePurchase[]): SitePurchase | null {
  // an old UnbelievaBoat item: the item itself goes back
  if (use.carried) return null;
  const pool = purchases
    .filter((p) => p.itemKey === use.itemKey && p.refundState == null && !p.needsReview && !wasFlagged(p.reviewNote) && !p.reviewNote?.startsWith(PURCHASE_REMOVED) && p.qty === 1 && Number.isInteger(p.amount) && p.amount > 0)
    .sort((a, b) => Date.parse(a.boughtAt) - Date.parse(b.boughtAt) || a.messageId.localeCompare(b.messageId));
  const at = Date.parse(use.usedAt);
  const earlier = uses.filter((u) => u.itemKey === use.itemKey && !u.carried && Date.parse(u.usedAt) < at).sort((a, b) => Date.parse(a.usedAt) - Date.parse(b.usedAt));
  const take = (when: number) => {
    const i = pool.findIndex((p) => Date.parse(p.boughtAt) <= when);
    return i < 0 ? null : pool.splice(i, 1)[0];
  };
  for (const u of earlier) for (let n = 0; n < u.qty; n++) take(Date.parse(u.usedAt));
  return take(at);
}
