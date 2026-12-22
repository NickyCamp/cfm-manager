// Matching UnbelievaBoat's store to our catalog (pure). UnbelievaBoat keeps the item ids and the inventories; our catalog (catalogDoc/)
// has the rules and the prices. Items are matched by name with the same tolerant rules the tracker reads the audit log with (parse.ts
// matchItem: an original item renamed in the league's catalog is found by its old names and by its new one).
import { byKey } from "./catalogDoc/lookup";
import { DEFAULT_CATALOG } from "./catalogDoc/defaults";
import type { Catalog } from "./catalogDoc/types";
import { matchItem, normalizeName } from "./parse";

/** An item in UnbelievaBoat's store. `price`: null when UnbelievaBoat's price isn't a plain number. */
export type UbItem = { id: string; name: string; price: number | null };
/** An item in a member's UnbelievaBoat inventory. */
export type UbHeld = { itemId: string; name: string; quantity: number };

/** "Extra OTA" items are the store's old names for OTA / OTA-XL (renamed around 2026-10-25): bought this cycle like any OTA. `carried`
 *  marks a held row under an old name, so plans use those up first. */
export const isCarriedName = (name: string): boolean => /^extra\s+ota\b/.test(normalizeName(name));

/** The UnbelievaBoat store item that is `key`, or undefined. The old "Extra OTA ..." items are never picked for a purchase; of several
 *  matches the one at our price, then the one named like ours, wins. */
export function storeItemFor(key: string, items: UbItem[], catalog: Catalog = DEFAULT_CATALOG): UbItem | undefined {
  const item = byKey(catalog, key);
  if (!item || item.holding !== "ub") return undefined;
  const mine = items.filter((i) => !isCarriedName(i.name) && matchItem(i.name, catalog)?.key === key);
  const score = (i: UbItem) => (i.price === item.price ? 2 : 0) + (normalizeName(i.name) === normalizeName(item.label) ? 1 : 0);
  return [...mine].sort((a, b) => score(b) - score(a))[0];
}

export type HeldRow = { itemId: string; name: string; qty: number; /** Our catalog key. */ key: string; /** Left over from last Madden year. */ carried: boolean };

/** What a member holds that is in our catalog (quantity 1 or more). Rows are matched by item id to the store's item list (`store`), whose
 *  names are the reliable ones; an inventory row's own name is only the fallback when the store list is unknown. Anything else is left out. */
export function heldRows(inventory: UbHeld[], store?: UbItem[], catalog: Catalog = DEFAULT_CATALOG): HeldRow[] {
  const names = new Map((store || []).map((i) => [i.id, i.name] as const));
  const out: HeldRow[] = [];
  for (const h of inventory) {
    const name = names.get(h.itemId) || h.name;
    const m = name ? matchItem(name, catalog) : undefined;
    if (!m || !(h.quantity >= 1)) continue;
    out.push({ itemId: h.itemId, name, qty: h.quantity, key: m.key, carried: isCarriedName(name) });
  }
  return out;
}

/** How many of a catalog item a member holds (every UnbelievaBoat item that is it, the old Extra OTA ones too). */
export const heldOf = (key: string, held: HeldRow[]): number => held.filter((h) => h.key === key).reduce((a, h) => a + h.qty, 0);
