// Buying several of an item at once (Nick, 2027-01-01: no set cap, only the item's limits and the member's Tickets decide; too
// many buys nothing and says how many fit). Pure, no server imports: the buy path, /store and the store page all word it from here.

/** A technical ceiling, not a store rule: each unit is a row of its own, and a free item with no limit has nothing else to stop it. */
export const MAX_UNITS = 1000;

const num = (n: number) => n.toLocaleString("en-US");

/** What the store page's picker holds for `v` typed or tapped: a whole number from 1 to `most`. */
export const clampQty = (v: string | number, most: number): number => Math.min(most, Math.max(1, Math.floor(Number(v)) || 1));

/** "3 x OTA" (the label alone for one). */
export const unitsOf = (label: string, qty: number): string => (qty > 1 ? `${qty} x ${label}` : label);

/** How many the Tickets cover. A free item is covered any number of times, unless the balance is below zero. */
export const affordable = (balance: number, price: number): number => (balance < 0 ? 0 : price > 0 ? Math.floor(balance / price) : MAX_UNITS);

/** How many the item's limits leave (limits.ts buyRoom): `block` says why when that is fewer than were asked for. */
export type Room = { room: number; block: string | null };

/**
 * Why `qty` of an item can't be bought with `balance` Tickets and `limit` left of its limits, and how many can; null when they fit.
 * For one the words are the single buy's own.
 */
export function shortOf(label: string, price: number, qty: number, balance: number, limit: Room): { code: "limit" | "funds"; error: string } | null {
  if (limit.room < 1) return { code: "limit", error: limit.block! };
  const can = affordable(balance, price);
  if (can < 1) return { code: "funds", error: `${label} costs ${num(price)} Tickets and you have ${num(balance)}.` };
  if (qty <= limit.room && qty <= can) return null;
  // whichever leaves fewer is the reason given
  if (limit.room < can) return { code: "limit", error: `${limit.block} Nothing was bought.` };
  return { code: "funds", error: `${unitsOf(label, qty)} cost ${num(price * qty)} Tickets and you have ${num(balance)}: you can buy ${can}. Nothing was bought.` };
}
