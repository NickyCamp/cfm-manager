// Which items a member can refund, and for how much (pure). Nick, 2026-12-16: an item bought through the NEW store (the site's Store page,
// the archetype calculator or /store buy) can be refunded at the price that purchase actually cost, any time while the item is unused and
// still in the member's UnbelievaBoat inventory. Items bought in UnbelievaBoat's own store are never refundable here: an admin does those.
//
// UnbelievaBoat's inventory doesn't say where an item came from, and the new store sells the very same items as the old one. So the count
// is conservative: min(what is held now, new-store purchases not refunded, minus every use of that item made since the first of those
// purchases). Uses are counted against new-store purchases first, so when old and new items are mixed a member can never be given Tickets
// for an old one. The old "Extra OTA" items are never counted as held: they are old items.
import { DEFAULT_CATALOG } from "./catalogDoc/defaults";
import { byKey, itemLabel } from "./catalogDoc/lookup";
import type { Catalog } from "./catalogDoc/types";
import type { HeldRow } from "./catalog";
import type { StoredUse } from "./report";

/** What an admin's "Not refunded" leaves in a purchase's review note: the refund never happened, so the purchase is refundable again. */
export const REFUND_NOT_DONE = "refund not completed";
/** What an admin's "remove it" leaves in a purchase's review note (resolve.ts): it never happened, so nothing counts it, refunds included. */
export const PURCHASE_REMOVED = "purchase removed";
/** A purchase with any other review note was flagged at some point (a charge or item that wasn't confirmed, then resolved by an admin): it is the admin's to refund by hand. */
export const wasFlagged = (note: string | null): boolean => note != null && !note.startsWith(REFUND_NOT_DONE);

/** A purchase row made by the new store (message id "site:<request id>"), with its refund state. */
export type SitePurchase = {
  messageId: string; itemKey: string; qty: number;
  /** The name it was bought under. */
  rawName?: string;
  /** The Tickets the purchase cost: what a refund gives back. */
  amount: number;
  boughtAt: string;
  /** Not confirmed (or waiting for an admin): never counted, never refunded. */
  needsReview: boolean;
  /** null: not refunded. "refunding": claimed by a refund that is going through or is waiting for an admin. */
  refundState: "refunding" | "refunded" | null;
  /** The refund request that claimed it ("site:<id>"). */
  refundRequestId: string | null;
  /** The row's review note: a purchase that was ever flagged (its note isn't empty, unless it only records a refund that never happened) is never refundable by the member. */
  reviewNote: string | null;
};

/** What a member can refund of one catalog item. */
export type RefundView = { key: string; label: string; /** How many can be refunded (the most recent first, one at a time). */ count: number; /** The Tickets the next refund gives back. */ price: number };

export type Refundable = { count: number; /** The purchase the next refund takes: the most recent unrefunded one. */ purchase: SitePurchase | null; /** Why there is nothing to refund, in plain words. */ why?: string };

const sum = (xs: { qty: number }[]) => xs.reduce((a, x) => a + x.qty, 0);
const newest = (a: SitePurchase, b: SitePurchase) => Date.parse(b.boughtAt) - Date.parse(a.boughtAt) || (a.messageId < b.messageId ? 1 : a.messageId > b.messageId ? -1 : 0);

/**
 * How many `itemKey` can be refunded, and which purchase the next refund takes.
 * - purchases that count: the new store's, confirmed (a flagged one is never counted), including ones already refunded or being refunded, but
 *   not one an admin removed (it never happened);
 * - gone: those refunded or claimed by a refund (an unfinished refund counts as gone: it may have taken the item);
 * - used: every use of the item at or after the first counted purchase (an old item may have been the one used, but new ones count first);
 * - held: what the member holds now of the item, not counting the old "Extra OTA" rows.
 */
export function refundableOf(itemKey: string, held: HeldRow[], purchases: SitePurchase[], uses: StoredUse[]): Refundable {
  const heldNow = held.filter((h) => h.key === itemKey && !h.carried).reduce((a, h) => a + h.qty, 0);
  if (heldNow < 1) return { count: 0, purchase: null, why: "You don't hold one." };
  // a purchase waiting for review counts only once it is part of a refund (its flag then belongs to the refund); one that was ever flagged and
  // resolved (a charge that wasn't confirmed, say) is treated like an old-store item: the admin refunds it by hand, and it is not counted at all
  const counted = purchases.filter((p) => p.itemKey === itemKey && !p.reviewNote?.startsWith(PURCHASE_REMOVED) && (p.refundState != null || (!p.needsReview && !wasFlagged(p.reviewNote))));
  if (!counted.length) return { count: 0, purchase: null, why: "None of the ones you hold were bought in the new store (the site, the archetype calculator or /store buy)." };
  const first = Math.min(...counted.map((p) => Date.parse(p.boughtAt)));
  const bought = sum(counted), gone = sum(counted.filter((p) => p.refundState != null));
  const used = sum(uses.filter((u) => u.itemKey === itemKey && Date.parse(u.usedAt) >= first));
  // one unit at a time: a purchase of several is split into rows of one once it is confirmed (actions.ts boughtDone), so a row of more
  // than one was never confirmed or split, and is left to an admin
  const candidates = counted.filter((p) => p.refundState == null && !p.needsReview && p.qty === 1 && Number.isInteger(p.amount) && p.amount > 0).sort(newest);
  const purchase = candidates[0] ?? null;
  const count = Math.max(0, Math.min(heldNow, bought - gone - used, candidates.length));
  if (count < 1 || !purchase) return { count: 0, purchase: null, why: "The ones you hold were used, refunded already, or bought in UnbelievaBoat's own store. Ask an admin to refund those." };
  return { count, purchase };
}

/** Everything the member can refund now: one row per catalog item with a refundable unit. */
export function refundViews(held: HeldRow[], purchases: SitePurchase[], uses: StoredUse[], catalog: Catalog = DEFAULT_CATALOG): RefundView[] {
  const out: RefundView[] = [];
  for (const key of new Set(held.filter((h) => !h.carried).map((h) => h.key))) {
    const r = refundableOf(key, held, purchases, uses);
    if (r.purchase && byKey(catalog, key)?.refundable !== false) out.push({ key, label: itemLabel(catalog, key), count: r.count, price: r.purchase.amount });
  }
  return out;
}
