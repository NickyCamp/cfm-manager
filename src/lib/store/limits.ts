// How much of each limit a member has used (pure). Limits are judged on USES (buying early and holding is fine, Nick 2026-12-16):
// 1 Bulking Diet and 1 Steroid per season, as many SS/XF dev upgrades as the season's number, 1 amnesty per Madden cycle.
// Uses on a season's start day count for the previous season while it has room (report.ts placeUses).
import { ITEM_BY_KEY, ONE_PER_CYCLE } from "./items";
import { placeUses, seasonOf, type StoredPurchase, type StoredUse } from "./report";
import { CYCLE_LIMIT, seasonGroups } from "./rules";

export type LimitRow = { label: string; used: number; limit: number; /** The item keys that count toward it. */ keys: string[]; scope: "season" | "cycle" };

/** A marker no stored use has: the use being checked. */
const NEW = "__new__";

const sumQty = (xs: { qty: number }[]) => xs.reduce((a, x) => a + x.qty, 0);

/**
 * Each limit with what the member has used. `uses`: the member's uses, all seasons (any status, waiting ones too). Seasons before the
 * first start give no rows. Season rows are for the season `now` is in; the amnesty row is the whole cycle.
 */
export function limitRows(starts: string[], now: Date | string | number, uses: StoredUse[]): { season: number; rows: LimitRow[] } {
  const season = seasonOf(now, starts);
  if (season < 1) return { season, rows: [] };
  const placed = placeUses(starts, uses);
  const mine = placed.filter((u) => u.season === season);
  const rows: LimitRow[] = seasonGroups(season).map((g) => ({
    label: g.label, limit: g.limit, keys: g.keys, scope: "season" as const,
    used: sumQty(mine.filter((u) => g.keys.includes(u.itemKey))),
  }));
  for (const key of ONE_PER_CYCLE) {
    rows.push({ label: `${ITEM_BY_KEY.get(key)?.label || key} (per Madden cycle)`, limit: CYCLE_LIMIT, keys: [key], scope: "cycle", used: sumQty(placed.filter((u) => u.itemKey === key)) });
  }
  return { season, rows };
}

/**
 * Would one more use of `itemKey` right now break a limit? Returns the reason in plain words, or null when it's fine. The new use is
 * placed like any other: on a season's start day it goes to the previous season while that has room, else the new one.
 * `qty`: how many are used at once (a redemption's Mini Steroid / Special Bulk can spend several).
 */
export function limitErrorForUse(starts: string[], now: Date | string | number, uses: StoredUse[], itemKey: string, qty = 1): string | null {
  const label = ITEM_BY_KEY.get(itemKey)?.label || itemKey;
  if (seasonOf(now, starts) < 1) return "No season has started yet, so nothing can be used.";
  if (ONE_PER_CYCLE.includes(itemKey) && sumQty(uses.filter((u) => u.itemKey === itemKey)) >= CYCLE_LIMIT) {
    return `You've already used an ${label.toLowerCase()} this Madden cycle (the limit is ${CYCLE_LIMIT}).`;
  }
  const usedAt = new Date(now).toISOString();
  // placeUses works per member: the uses given are one member's, so they are all treated as the same person as the new one
  const placed = placeUses(starts, [...uses.map((u) => ({ ...u, discordUserId: "" })), { discordUserId: "", itemKey, rawName: NEW, qty, carried: false, usedAt }]);
  // on a start day a use of more than one can be split over two seasons: each part is checked in its own
  const added = placed.filter((u) => u.rawName === NEW);
  if (!added.length) return "That use falls before the first season.";
  for (const mine of added) for (const g of seasonGroups(mine.season)) {
    if (!g.keys.includes(itemKey)) continue;
    const n = sumQty(placed.filter((u) => u.season === mine.season && g.keys.includes(u.itemKey)));
    if (n > g.limit) {
      const used = n - mine.qty;
      if (used < g.limit) return `Only ${g.limit - used} of ${g.limit} ${g.label} left this season (season ${mine.season}), and this would use ${mine.qty}.`;
      return g.keys.length === 1
        ? `You've already used ${used} of ${g.limit} ${g.label} this season (season ${mine.season}).`
        : `You've already used ${used} of ${g.limit} ${g.label} in season ${mine.season}.`;
    }
  }
  return null;
}

/** Does the buy check of `itemKey` look at what was used? Only the once-a-cycle items (the amnesty): everything else can be bought and held. */
export const buyNeedsUses = (itemKey: string): boolean => ONE_PER_CYCLE.includes(itemKey);

/**
 * Can the member buy `itemKey`? Buying is allowed any time and holding is fine, except the amnesty (1 per cycle, any variant): not when
 * they already bought or used one this cycle, or hold one in UnbelievaBoat now. Returns the reason, or null.
 */
export function buyBlock(itemKey: string, purchases: StoredPurchase[], uses: StoredUse[], heldQty: number): string | null {
  if (!buyNeedsUses(itemKey)) return null;
  const label = (ITEM_BY_KEY.get(itemKey)?.label || itemKey).toLowerCase();
  const bought = sumQty(purchases.filter((p) => p.itemKey === itemKey)), used = sumQty(uses.filter((u) => u.itemKey === itemKey));
  if (bought + used >= CYCLE_LIMIT || heldQty >= 1) {
    return `Only one ${label} per Madden cycle, and you've already ${used >= 1 ? "used" : bought >= 1 ? "bought" : "got"} one${used < 1 && heldQty >= 1 ? " (it's in your inventory)" : ""}.`;
  }
  return null;
}
