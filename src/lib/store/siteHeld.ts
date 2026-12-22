// What a member holds of the items an admin added (held on this site, never in UnbelievaBoat). Nothing is stored: it is what they bought
// and didn't get refunded, minus their uses that aren't cancelled (as redeemed items are, lib/redemptions/holdings.ts). Pure.
//
// Buying is a purchase row, using is a use row, and a refund takes its purchase row out of the count (refund_state), so the refund's
// "item first, then Tickets" order holds with no item to move. Only site buys count: a purchase still going through or waiting for an
// admin (needs_review) doesn't, and neither does one refunded or claimed by a refund.
import type { HeldRow } from "./catalog";
import { DEFAULT_CATALOG } from "./catalogDoc/defaults";
import { isSiteKey, itemLabel } from "./catalogDoc/lookup";
import type { Catalog } from "./catalogDoc/types";

/** A purchase row, as far as holding goes. */
export type SiteBought = { itemKey: string; qty: number; rawName?: string; needsReview?: boolean; refundState?: string | null };
/** A use row. `uses` must be the member's own uses of bought items: never redeemed items' (they spend their grant, not a purchase). */
export type SiteUsed = { itemKey: string; qty: number };

const PREFIX = "site:";
/** The id a held site item goes by where an UnbelievaBoat item id would be (the use form, the calculator). */
export const siteItemId = (key: string): string => `${PREFIX}${key}`;
export const siteKeyOfId = (id: string): string | null => (id.startsWith(PREFIX) && isSiteKey(id.slice(PREFIX.length)) ? id.slice(PREFIX.length) : null);

/** Bought minus used, by key. Below zero: more was used than is on record, so nothing is held and nothing may be refunded. */
export function siteBalances(bought: readonly SiteBought[], used: readonly SiteUsed[]): Map<string, number> {
  const out = new Map<string, number>();
  for (const p of bought) if (isSiteKey(p.itemKey) && !p.needsReview && !p.refundState) out.set(p.itemKey, (out.get(p.itemKey) ?? 0) + p.qty);
  for (const u of used) if (isSiteKey(u.itemKey)) out.set(u.itemKey, (out.get(u.itemKey) ?? 0) - u.qty);
  return out;
}

/** The site items a member holds, as rows like the UnbelievaBoat ones (catalog.ts heldRows). */
export function siteHeld(bought: readonly SiteBought[], used: readonly SiteUsed[], catalog: Catalog = DEFAULT_CATALOG): HeldRow[] {
  return [...siteBalances(bought, used)].filter(([, qty]) => qty > 0).map(([key, qty]) => {
    const name = itemLabel(catalog, key, bought.find((p) => p.itemKey === key)?.rawName);
    return { itemId: siteItemId(key), name, qty, key, carried: false };
  });
}

export const UB_ITEMS_UNREAD = "Couldn't read your items from UnbelievaBoat. Try again in a minute.";
export const SITE_ITEMS_UNREAD = "The items your league added aren't available right now.";
/** Is "you don't hold it" unsafe to say about `key`? UnbelievaBoat's items couldn't be read and it is one of those. */
export const ubUnread = (key: string, ubFailed: boolean): boolean => ubFailed && !isSiteKey(key);

/** Does buying `key` need the member's UnbelievaBoat items too? Only under a limit counting what is held that also has a built-in item. */
export const needsUbHeld = (key: string, catalog: Catalog): boolean =>
  catalog.limits.some((l) => l.counts === "both" && l.keys.includes(key) && l.keys.some((k) => !isSiteKey(k)));
