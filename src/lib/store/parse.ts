// Reads UnbelievaBoat's #store-audit-log (pure: no Discord or database calls).
// Every entry is a message from the bot with one embed: author.name "Balance updated" and a description like
//   **User:** <@123>
//   **Amount:** Cash: `-60,000` | Bank: `0`
//   **Reason:** buy item (S->SS Dev Upgrade (OL))
// Only "buy item (<name>)" reasons are purchases. Admin changes carry an "**Actioned by:**" line, role-wide changes
// have "**Role:**" instead of a User, and anything else (other bots, people, "Balance reset") is ignored.
import { ITEMS, ITEM_BY_KEY, OTHER_KEY, type StoreItem } from "./items";
import { DEFAULT_CATALOG } from "./catalogDoc/defaults";
import { byKey } from "./catalogDoc/lookup";
import type { Catalog } from "./catalogDoc/types";

/** The parts of a Discord message this reads. */
export type LogMessage = {
  id: string;
  timestamp: string;
  author?: { bot?: boolean };
  embeds?: { author?: { name?: string }; description?: string }[];
};

export type Purchase = {
  messageId: string;
  userId: string;
  /** Canonical item key, or "other". */
  itemKey: string;
  rawName: string;
  qty: number;
  /** Tickets spent on the line (cash + bank, positive). */
  amount: number;
  /** The amount wasn't a whole multiple of the item's price: counted as 1. */
  priceMismatch: boolean;
  boughtAt: string;
};

/** Lower-case, one space between words, arrows written "->". */
export function normalizeName(name: string): string {
  return name.toLowerCase().replace(/&gt;/g, ">").replace(/[→➔➜➡]/g, "->").replace(/[−–—]>/g, "->").replace(/\s+/g, " ").trim();
}

/** The store item a log name is for, or undefined (it goes in "Other"). With a league's catalog, an original item renamed there is
 *  found by its new name too (when only one item has it); every other name goes by items.ts's rules, deleted items' included. */
export function matchItem(rawName: string, catalog?: Catalog): StoreItem | undefined {
  const n = normalizeName(rawName);
  if (typeof catalog === "object") {
    const named = catalog.items.filter((i) => i.holding === "ub" && normalizeName(i.label) === n);
    if (named.length === 1) return ITEM_BY_KEY.get(named[0].key);
  }
  return ITEMS.find((i) => i.test(n));
}

/** "Cash: `-60,000` | Bank: `0`" → 60000 (both added, absolute values). NaN unless every number is a whole number (no decimals, no text). */
export function parseAmount(line: string): number {
  const tokens = [...line.matchAll(/`([^`]*)`/g)].map((m) => m[1].trim());
  if (!tokens.length) return NaN;
  let total = 0;
  for (const t of tokens) {
    if (!/^[+-]?(\d{1,3}(,\d{3})+|\d+)$/.test(t)) return NaN;
    total += Math.abs(Number(t.replace(/,/g, "")));
  }
  return Number.isSafeInteger(total) ? total : NaN;
}

/** How many units a line bought: amount / price when it divides evenly, else 1 with the mismatch mark. Unknown items count 1. The price
 *  is the catalog's; a name that isn't an item's name there goes by its old price rule in items.ts first. */
export function quantityOf(item: StoreItem | undefined, amount: number, name = "", catalog: Catalog = DEFAULT_CATALOG): { qty: number; mismatch: boolean } {
  if (!item) return { qty: 1, mismatch: false };
  const n = normalizeName(name), listed = byKey(catalog, item.key);
  const v = listed && normalizeName(listed.label) === n ? undefined : item.prices?.find((p) => p.test(n));
  if (v && v.price == null) return { qty: 1, mismatch: false }; // price unknown: one per line
  const price = v?.price ?? listed?.price ?? item.price;
  if (price === 0) return { qty: 1, mismatch: amount !== 0 }; // a free item: one per line
  const q = amount / price;
  if (Number.isInteger(q) && q >= 1) return { qty: q, mismatch: false };
  return { qty: 1, mismatch: true };
}

const field = (desc: string, name: string): string | null => {
  const m = desc.match(new RegExp(`^\\s*\\*\\*${name}:\\*\\*\\s*(.*?)\\s*$`, "im"));
  return m ? m[1] : null;
};

/** One log message → the purchase it records, or null when it isn't one. Never throws. `catalog`: the league's, for names and prices.
 *  (Two signatures, so it can still be handed to `map`, whose index is not a catalog.) */
export function parsePurchase(msg: LogMessage, catalog: Catalog): Purchase | null;
export function parsePurchase(msg: LogMessage): Purchase | null;
export function parsePurchase(msg: LogMessage, catalog?: Catalog): Purchase | null {
  try {
    const e = msg.embeds?.[0];
    if (!msg.author?.bot || !e || e.author?.name !== "Balance updated" || !e.description) return null;
    const d = e.description;
    if (field(d, "Actioned by") != null || field(d, "Role") != null) return null; // an admin's change
    const who = field(d, "User")?.match(/^<@!?(\d+)>/);
    const reason = field(d, "Reason")?.match(/^buy item \((.+)\)$/i); // greedy: the name may hold its own brackets
    const amountLine = field(d, "Amount");
    if (!who || !reason || !amountLine) return null;
    const amount = parseAmount(amountLine);
    if (!Number.isFinite(amount)) return null;
    const rawName = reason[1].trim();
    const own = typeof catalog === "object" ? catalog : undefined;
    const item = matchItem(rawName, own);
    const { qty, mismatch } = quantityOf(item, amount, rawName, own);
    return { messageId: msg.id, userId: who[1], itemKey: item?.key ?? OTHER_KEY, rawName, qty, amount, priceMismatch: mismatch, boughtAt: msg.timestamp };
  } catch {
    return null;
  }
}

// ---------- Discord snowflakes ----------
const EPOCH = BigInt("1420070400000");
/** The smallest message id created at `ms` (to page "after" a date). */
export const snowflakeAt = (ms: number): string => String((BigInt(ms) - EPOCH) << BigInt(22));
/** The larger of two snowflakes (ids are numbers too big for Number). */
export const maxSnowflake = (a: string | undefined | null, b: string): string => (a && BigInt(a) > BigInt(b) ? a : b);
