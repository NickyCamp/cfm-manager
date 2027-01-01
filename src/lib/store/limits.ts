// How much of each limit a member has used (pure). The limits are the catalog's: each says what it counts (uses, purchases or both), when
// it starts over (each season, each Madden cycle, never) and its number. Built in: 1 Bulking Diet and 1 Steroid per season and as many
// SS/XF dev upgrades as the season's number, all judged on USES (buying early and holding is fine, Nick 2026-12-16), and 1 amnesty per
// Madden cycle, which can't be bought either while one is bought, used or held.
// Uses on a season's start day count for the previous season while it has room (report.ts placeUses).
import { placePurchases, placeUses, seasonOf, type StoredPurchase, type StoredUse } from "./report";
import { seasonGroups } from "./rules";
import { DEFAULT_CATALOG } from "./catalogDoc/defaults";
import { byKey, countsPurchases, countsUses, forSale, inScope, lastingLimits, limitValue, ownedLimitKeys } from "./catalogDoc/lookup";
import type { Catalog, CatalogLimit, LimitScope } from "./catalogDoc/types";
import type { Room } from "./quantity";

export type LimitRow = {
  label: string; used: number; limit: number; /** The item keys that count toward it. */ keys: string[]; scope: LimitScope;
  /** Only on a limit that counts purchases alone: `used` is then what was bought. */
  counts?: "purchases";
};

/** A marker no stored use or purchase has: the one being checked. */
const NEW = "__new__";

const sumQty = (xs: { qty: number }[]) => xs.reduce((a, x) => a + x.qty, 0);

/** How a limit's period reads in a row's name. */
const ROW_SUFFIX: Record<LimitScope, string> = { season: "", cycle: " (per Madden cycle)", ever: " (ever)" };
const PERIOD: Record<LimitScope, string> = { season: "per season", cycle: "per Madden cycle", ever: "ever" };

/**
 * Each limit with what the member has used. `uses`: the member's uses, all seasons (any status, waiting ones too). Seasons before the
 * first start give no rows. Season rows are for the season `now` is in; the others (the amnesty's) are the whole cycle, or ever.
 * A limit that counts purchases alone has a row only when `purchases` (the member's, all seasons) is given.
 */
export function limitRows(starts: string[], now: Date | string | number, uses: StoredUse[], catalog: Catalog = DEFAULT_CATALOG, purchases?: StoredPurchase[]): { season: number; rows: LimitRow[] } {
  const season = seasonOf(now, starts);
  if (season < 1) return { season, rows: [] };
  const used = placeUses(starts, uses, catalog), bought = purchases ? placePurchases(starts, purchases, catalog) : null;
  const rows = [...catalog.limits.filter((l) => l.scope === "season"), ...lastingLimits(catalog)].flatMap((l): LimitRow[] => {
    const inPeriod = (r: { itemKey: string; season: number }, at: string) => l.keys.includes(r.itemKey) && (l.scope === "season" ? r.season === season : inScope(l, at, catalog));
    let count: number;
    if (countsUses(l)) count = sumQty(used.filter((u) => inPeriod(u, u.usedAt)));
    else if (bought) count = sumQty(bought.filter((p) => inPeriod(p, p.boughtAt)));
    else return [];
    return [{ label: `${l.label}${ROW_SUFFIX[l.scope]}`, limit: limitValue(l.limit, season), keys: l.keys, scope: l.scope, used: count, ...(countsUses(l) ? {} : { counts: "purchases" as const }) }];
  });
  return { season, rows };
}

/**
 * Would one more use of `itemKey` right now break a limit? Returns the reason in plain words, or null when it's fine. The new use is
 * placed like any other: on a season's start day it goes to the previous season while that has room, else the new one.
 * `qty`: how many are used at once (a redemption's Mini Steroid / Special Bulk can spend several).
 * `noSeasonOk` (redemptions): with no season started, the season limits are skipped and only the lasting ones are checked.
 */
export function limitErrorForUse(starts: string[], now: Date | string | number, uses: StoredUse[], itemKey: string, qty = 1, catalog: Catalog = DEFAULT_CATALOG, noSeasonOk = false): string | null {
  const current = seasonOf(now, starts);
  if (current < 1 && !noSeasonOk) return "No season has started yet, so nothing can be used.";
  for (const l of lastingLimits(catalog)) {
    if (!countsUses(l) || !l.keys.includes(itemKey)) continue;
    const used = sumQty(uses.filter((u) => l.keys.includes(u.itemKey) && inScope(l, u.usedAt, catalog)));
    const limit = limitValue(l.limit, Math.max(current, 1)), name = l.label.toLowerCase();
    if (used >= limit) {
      const what = limit === 1 ? `${/^[aeiou]/.test(name) ? "an" : "a"} ${name}` : `${used} of ${limit} ${name}`;
      return l.scope === "cycle" ? `You've already used ${what} this Madden cycle (the limit is ${limit}).` : `You've already used ${what} (the limit is ${limit}, ever).`;
    }
    if (used + qty > limit) return `Only ${limit - used} of ${limit} ${name} left ${l.scope === "cycle" ? "this Madden cycle" : "(ever)"}, and this would use ${qty}.`;
  }
  if (current < 1) return null;
  const usedAt = new Date(now).toISOString();
  // placeUses works per member: the uses given are one member's, so they are all treated as the same person as the new one
  const placed = placeUses(starts, [...uses.map((u) => ({ ...u, discordUserId: "" })), { discordUserId: "", itemKey, rawName: NEW, qty, carried: false, usedAt }], catalog);
  // on a start day a use of more than one can be split over two seasons: each part is checked in its own
  const added = placed.filter((u) => u.rawName === NEW);
  if (!added.length) return "That use falls before the first season.";
  for (const mine of added) for (const g of seasonGroups(mine.season, catalog, "uses")) {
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

/** Does the buy check of `itemKey` look at what was used? Only under a limit counting both (the amnesty): everything else can be bought
 *  whatever has been used. */
export const buyNeedsUses = (itemKey: string, catalog: Catalog = DEFAULT_CATALOG): boolean => ownedLimitKeys(catalog).includes(itemKey);

/** What a member holds now: of the item being bought, or of every item by key (a limit shared by several items counts them all). */
export type HeldNow = number | Record<string, number>;
/** When the purchase is made, for limits that go by season. */
export type BuyTime = { starts: string[]; now: Date | string | number };

/**
 * Can the member buy `qty` of `itemKey` (1 when left out)? Not when it is no longer sold (or isn't in the catalog), or when a limit
 * counting purchases is full: for "purchases" what was bought in the period, for "both" what was bought, used or is held. Built in that
 * is only the amnesty (1 per cycle, any variant): everything else can be bought any time and held. Returns the reason, saying how many
 * more fit when some do, or null. `purchases`, `uses`: the member's, all seasons. A league's own catalog needs `when` too, for its
 * season limits.
 */
export function buyBlock(itemKey: string, purchases: StoredPurchase[], uses: StoredUse[], held: HeldNow): string | null;
export function buyBlock(itemKey: string, purchases: StoredPurchase[], uses: StoredUse[], held: HeldNow, catalog: Catalog, when: BuyTime, qty?: number): string | null;
export function buyBlock(itemKey: string, purchases: StoredPurchase[], uses: StoredUse[], held: HeldNow, catalog: Catalog = DEFAULT_CATALOG, when?: BuyTime, qty = 1): string | null {
  return buyRoom(itemKey, purchases, uses, held, catalog, when, qty).block;
}

/** How a limit's period ends "You can buy 2 more ...". */
const MORE: Record<LimitScope, string> = { season: " this season", cycle: " this Madden cycle", ever: "" };

/**
 * How many of `most` of `itemKey` can be bought at once: as many as single buys in a row would be allowed, each counting the ones before
 * it (bought and, under a "both" limit, held). So an early buy or a start-day buy that spans two seasons has both seasons' room.
 * `block`: why no more than `room` fit; null when all of `most` do.
 */
export function buyRoom(itemKey: string, purchases: StoredPurchase[], uses: StoredUse[], held: HeldNow, catalog: Catalog, when: BuyTime | undefined, most: number): Room {
  // an item that is archived, turned off or not in the catalog is never sold, whoever asks
  const item = byKey(catalog, itemKey);
  if (!item || !forSale(item)) return { room: 0, block: `${item?.label || itemKey} is no longer sold.` };
  const limits = catalog.limits.filter((l) => countsPurchases(l) && l.keys.includes(itemKey));
  if (!limits.length) return { room: most, block: null };
  const bought = [...purchases];
  let holding = held;
  /** The seasons the units that fit land in, by limit. */
  const seasons = new Map<CatalogLimit, Set<number>>();
  for (let n = 0; n < most; n++) {
    const full = fullLimit(itemKey, limits, bought, uses, holding, catalog, when, seasons);
    if (full) {
      const { l, limit } = full;
      const over = l.scope === "season" && (seasons.get(l)?.size ?? 0) > 1;
      return { room: n, block: n ? `You can buy ${n} more${over ? "" : MORE[l.scope]} (the ${l.label.toLowerCase()} limit is ${limit} ${PERIOD[l.scope]}).` : full.block };
    }
    bought.push({ discordUserId: "", itemKey, rawName: item.label, qty: 1, amount: item.price, priceMismatch: false, boughtAt: new Date(when?.now ?? Date.now()).toISOString() });
    holding = typeof holding === "number" ? holding + 1 : { ...holding, [itemKey]: (holding[itemKey] || 0) + 1 };
  }
  return { room: most, block: null };
}

/** The first of `limits` with no room for one more, and why in plain words; null when all have room. `seasons`: filled with the season
 *  one more would count in, for each limit that has room. */
function fullLimit(itemKey: string, limits: CatalogLimit[], purchases: StoredPurchase[], uses: StoredUse[], held: HeldNow, catalog: Catalog, when: BuyTime | undefined, seasons: Map<CatalogLimit, Set<number>>): { l: CatalogLimit; limit: number; block: string } | null {
  const season = when ? seasonOf(when.now, when.starts) : 0;
  for (const l of limits) {
    const records = periodRecords(l, itemKey, purchases, uses, catalog, when);
    if (!records) continue;
    const bought = sumQty(records.bought), used = sumQty(records.used);
    const holding = typeof held === "number" ? held : l.keys.reduce((a, k) => a + (held[k] || 0), 0);
    // a use spends something bought or held, so the two are never added together
    const count = l.counts === "both" ? Math.max(bought, used + holding) : bought;
    const limit = limitValue(l.limit, Math.max(season, records.season));
    if (count < limit) { seasons.set(l, (seasons.get(l) ?? new Set()).add(records.season)); continue; }
    const name = l.label.toLowerCase(), period = PERIOD[l.scope];
    const how = l.counts === "purchases" || (used < 1 && bought >= 1) ? "bought" : used >= 1 ? "used" : "got";
    if (limit > 1) return { l, limit, block: `The ${name} limit is ${limit} ${period}, and you've already ${l.counts === "both" ? "bought or used" : "bought"} ${count}.` };
    return { l, limit, block: `Only one ${name} ${period}, and you've already ${how} one${l.counts === "both" && used < 1 && holding >= 1 ? " (it's in your inventory)" : ""}.` };
  }
  return null;
}

/** The member's purchases and uses in a limit's period, and the season the new purchase would count in. Null: no season to count in. */
function periodRecords(l: CatalogLimit, itemKey: string, purchases: StoredPurchase[], uses: StoredUse[], catalog: Catalog, when?: BuyTime): { season: number; bought: StoredPurchase[]; used: StoredUse[] } | null {
  const mine = (r: { itemKey: string }) => l.keys.includes(r.itemKey);
  if (l.scope !== "season") {
    return { season: when ? seasonOf(when.now, when.starts) : 1, bought: purchases.filter((p) => mine(p) && inScope(l, p.boughtAt, catalog)), used: uses.filter((u) => mine(u) && inScope(l, u.usedAt, catalog)) };
  }
  if (!when || seasonOf(when.now, when.starts) < 1) return null;
  // the new purchase is placed like any other: on a season's start day it goes to the previous season while that has room
  const one = { discordUserId: "", itemKey, rawName: NEW, qty: 1, amount: 0, priceMismatch: false, boughtAt: new Date(when.now).toISOString() };
  const placed = placePurchases(when.starts, [...purchases.map((p) => ({ ...p, discordUserId: "" })), one], catalog);
  const season = placed.find((p) => p.rawName === NEW)!.season;
  const used = placeUses(when.starts, uses.map((u) => ({ ...u, discordUserId: "" })), catalog);
  return { season, bought: placed.filter((p) => p.rawName !== NEW && p.season === season && mine(p)), used: used.filter((u) => u.season === season && mine(u)) };
}
