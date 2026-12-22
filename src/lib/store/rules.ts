// The store's rules as code (Nick, 2026-12-16): the limits and the OTA rules, read from a catalog document (catalogDoc/; the built-in
// one unless a league's own is passed). Pure: no Discord, no database.
// Used to judge limits on USES (buying early and holding is fine), by the tracker's chart now and by the site store later.
import { DEV_CAP_ITEMS, ITEMS, ITEM_BY_KEY, ONE_PER_CYCLE, ONE_PER_SEASON, type StoreItem } from "./items";
import { MAX_RATING, OL_POSITIONS, OTA_ATTRIBUTES, OTA_EXCLUDED, OTA_MAX_PLAYERS, normPosition } from "./catalogDoc/codes";
import { DEFAULT_CATALOG } from "./catalogDoc/defaults";
import { attributesOf, byKey, countsPurchases, countsUses, isLineOnly, limitValue, pointsEffect, positionAllows } from "./catalogDoc/lookup";
import type { Catalog } from "./catalogDoc/types";

export { ITEMS, ITEM_BY_KEY, DEV_CAP_ITEMS, ONE_PER_SEASON, ONE_PER_CYCLE };
export { MAX_RATING, OL_POSITIONS, OTA_ATTRIBUTES, OTA_EXCLUDED, OTA_MAX_PLAYERS };

// ---------- limits ----------

/** A set of items sharing one limit (e.g. every SS/XF variant together). */
export type LimitGroup = { keys: string[]; limit: number; label: string };

/**
 * The per-season limits in `season` (1-based). Built in: Bulking Diet and Steroid 1 each; SS/XF dev upgrades (all variants together)
 * as many as the season's number (S1 1, S2 2, ...). N->S doesn't count toward it.
 */
export function seasonGroups(season: number, catalog: Catalog = DEFAULT_CATALOG, counting?: "uses" | "purchases"): LimitGroup[] {
  return catalog.limits
    .filter((l) => l.scope === "season" && (counting !== "uses" || countsUses(l)) && (counting !== "purchases" || countsPurchases(l)))
    .map((l) => ({ keys: l.keys, limit: limitValue(l.limit, season), label: l.label }));
}

/** Amnesty (any variant, the old 50% one too): 1 per Madden cycle, across every season. (The built-in figure; a catalog has its own.) */
export const CYCLE_LIMIT = DEFAULT_CATALOG.limits.find((l) => l.scope === "cycle")!.limit as number;

// ---------- OTA rules ----------

export type OtaKey = "ota" | "ota_xl" | "ol_ota" | "ol_ota_xl";
export type OtaRule = {
  /** Attribute points one OTA gives. */
  points: number;
  /** Most points on one attribute of one player; null: no limit (the XL versions). */
  perAttribute: number | null;
  /** Only for offensive linemen. */
  olOnly: boolean;
};
/** The built-in OTAs' rules. A catalog's own are read with pointsEffect (catalogDoc/lookup.ts). */
export const OTA_RULES = Object.fromEntries(DEFAULT_CATALOG.items.flatMap((i) => (i.effect.kind === "points"
  ? [[i.key, { points: i.effect.points, perAttribute: i.effect.perAttribute, olOnly: isLineOnly(i.effect.positions) }]] : []))) as Record<OtaKey, OtaRule>;
export const isOtaKey = (k: string): k is OtaKey => Object.prototype.hasOwnProperty.call(OTA_RULES, k);

/** Season → the highest an OTA can take an attribute: S1 85, S2 88, S3 91, S4 95, S5 99 (and 99 after that). */
export const OTA_SEASON_CAPS = DEFAULT_CATALOG.seasonCaps;
/** Two signatures, so it can still be handed to `map` (whose index is not a catalog). */
type SeasonCap = { (season: number): number; (season: number, catalog: Catalog): number };
export const otaSeasonCap: SeasonCap = (season: number, catalog?: Catalog): number => {
  const caps = (typeof catalog === "object" ? catalog : DEFAULT_CATALOG).seasonCaps;
  return caps[Math.min(Math.max(Math.floor(season), 1), caps.length) - 1];
};
/** `capped: false`: no season cap and no per-attribute limit, only the item's own points. `seasonCap: false` (a redemption in a league with
 *  no season calendar): no season cap; the per-attribute limit still applies. */
export type CapOpts = { capped?: boolean; seasonCap?: boolean };

export const isOffensiveLine = (position: string): boolean => OL_POSITIONS.includes(normPosition(position));

/** One player an OTA is spent on: who, their position, their current ratings, and the points added per attribute. */
export type OtaAllocation = {
  playerId: string;
  /** How to name the player in the errors, when it's better than the id. */
  playerName?: string;
  position: string;
  /** The player's current rating per attribute (the attributes being raised at least). */
  ratings: Record<string, number>;
  /** Points to add per attribute. */
  add: Record<string, number>;
};

/**
 * Checks one OTA use of `item` in `season`. Returns what is wrong in plain words; an empty list means it's allowed.
 * Rules: the points (at most 7, or 12 for OL-OTAs) are spread over 1 or 2 players; no attribute gets more than the item's
 * per-attribute limit (+4 OTA, +6 OL-OTA, none for the XL versions); only the listed attributes; no rating goes above the
 * season's cap; OL-OTAs only on offensive linemen. With `capped: false` the last two caps are off (ratings still stop at 99).
 * The numbers, ratings and positions are the item's own in `catalog`.
 */
export function checkOtaUse(item: string | StoreItem, season: number, allocations: OtaAllocation[], opts: CapOpts = {}, catalog: Catalog = DEFAULT_CATALOG): string[] {
  const key = typeof item === "string" ? item : item.key;
  const label = (typeof item === "string" ? byKey(catalog, item)?.label : item.label) || key;
  const rule = pointsEffect(catalog, key);
  if (!rule) return [`${label} isn't an OTA.`];
  const capped = opts.capped !== false, seasonCapped = capped && rule.seasonCap && opts.seasonCap !== false;
  const cap = seasonCapped ? otaSeasonCap(season, catalog) : MAX_RATING, perAttribute = capped ? rule.perAttribute : null, errors: string[] = [];
  const allowed = new Set(attributesOf(rule, catalog));
  if (!allocations.length) return [`Say which player gets the ${label} points.`];
  if (allocations.length > rule.maxPlayers) errors.push(`One ${label} can be split across at most ${rule.maxPlayers} player${rule.maxPlayers === 1 ? "" : "s"} (this one has ${allocations.length}).`);
  if (new Set(allocations.map((a) => a.playerId)).size < allocations.length) errors.push("The same player is listed twice; put all of their points together.");
  let total = 0;
  for (const a of allocations) {
    const who = a.playerName || a.playerId, position = a.position || "";
    if (!positionAllows(position, rule.positions)) errors.push(`${who} plays ${position.trim() || "an unknown position"}: ${label} is only for ${isLineOnly(rule.positions) ? "offensive linemen" : rule.positions!.join(", ")}.`);
    // points on the same attribute (however it's spelled) are added together before any limit is checked
    const merged = new Map<string, number>();
    let any = false;
    for (const [raw, pts] of Object.entries(a.add || {})) {
      if (pts === 0) continue;
      any = true;
      const attr = raw.trim().toUpperCase();
      if (!allowed.has(attr)) { errors.push(`${raw} (${who}) can't be raised with an OTA.`); continue; }
      if (!Number.isInteger(pts) || pts < 1) { errors.push(`${attr} (${who}): points must be a whole number, 1 or more.`); continue; }
      merged.set(attr, (merged.get(attr) || 0) + pts);
    }
    if (!any) errors.push(`${who} has no points added.`);
    const rating = (attr: string) => { for (const [k, v] of Object.entries(a.ratings || {})) if (k.trim().toUpperCase() === attr) return v; return undefined; };
    for (const [attr, pts] of merged) {
      total += pts;
      if (perAttribute != null && pts > perAttribute) errors.push(`${attr} (${who}): +${pts} is over the +${perAttribute} limit per attribute for ${label}.`);
      const now = rating(attr);
      if (typeof now !== "number" || !Number.isFinite(now)) { errors.push(`${attr} (${who}): the current rating is missing.`); continue; }
      if (now + pts > cap) errors.push(`${attr} (${who}): ${now} + ${pts} = ${now + pts} is over ${seasonCapped ? `season ${season}'s cap of ${cap}` : `the highest rating there is (${cap})`}.`);
    }
  }
  if (total > rule.points) errors.push(`${label} gives ${rule.points} points; ${total} were added.`);
  return errors;
}
