// What the rules ask a catalog (pure; the browser runs it too).
import { OL_POSITIONS, RATING_NAMES, normPosition } from "./codes";
import type { Catalog, CatalogItem, CatalogLimit, DevEffect, FixedChoice, FixedEffect, LimitValue, PointsEffect } from "./types";

/** What the key of an item an admin added starts with, so it never clashes with a built-in one added later. Such an item is held on this
 *  site, not in UnbelievaBoat: the key alone says so, even when the league's catalog can't be read. */
export const SITE_PREFIX = "c_";
export const isSiteKey = (key: string): boolean => key.startsWith(SITE_PREFIX);

export const byKey = (catalog: Catalog, key: string): CatalogItem | undefined => catalog.items.find((i) => i.key === key);
export const orderedItems = (catalog: Catalog): CatalogItem[] => [...catalog.items].sort((a, b) => a.order - b.order);
/** What a list of the store's items shows: everything not archived, in order. */
export const listedItems = (catalog: Catalog): CatalogItem[] => orderedItems(catalog).filter((i) => !i.archived);
export const forSale = (item: CatalogItem): boolean => item.enabled && !item.archived;

export function pointsEffect(catalog: Catalog, key: string): PointsEffect | null {
  const e = byKey(catalog, key)?.effect;
  return e?.kind === "points" ? e : null;
}
export function devEffect(catalog: Catalog, key: string): DevEffect | null {
  const e = byKey(catalog, key)?.effect;
  return e?.kind === "dev" ? e : null;
}
export function fixedEffect(catalog: Catalog, key: string): FixedEffect | null {
  const e = byKey(catalog, key)?.effect;
  return e?.kind === "fixed" ? e : null;
}

/** The choice a fixed boost's use recorded; the only one when there is nothing to pick. */
export const chosen = (effect: FixedEffect, choice: unknown): FixedChoice | undefined =>
  effect.choices.length === 1 ? effect.choices[0] : effect.choices.find((c) => c.key === choice);

/** The rating codes a points item can raise. */
export const attributesOf = (effect: PointsEffect, catalog: Catalog): string[] => (effect.attributes === "ota" ? catalog.otaAttributes : effect.attributes);

export const positionAllows = (position: string, only: string[] | null, never: string[] | null = null): boolean => {
  const p = normPosition(position);
  return (only == null || only.includes(p)) && !never?.includes(p);
};
/** Is this list the offensive line (all of it, nothing else)? */
export const isLineOnly = (positions: string[] | null): boolean => positions != null && positions.every((p) => OL_POSITIONS.includes(p)) && excludesLine(positions);
/** Does this list name every offensive line position? */
export const excludesLine = (positions: string[] | null): boolean => positions != null && OL_POSITIONS.every((p) => positions.includes(p));

// ---------- limits ----------

/** A limit's number in `season` (1-based; before the first season "season" is 0 and a list gives its first). */
export function limitValue(value: LimitValue, season: number): number {
  if (value === "season") return season;
  return Array.isArray(value) ? value[Math.min(Math.max(season, 1), value.length) - 1] : value;
}
export const countsUses = (limit: CatalogLimit): boolean => limit.counts !== "purchases";
export const countsPurchases = (limit: CatalogLimit): boolean => limit.counts !== "uses";
/** Does a record made at `at` count toward this limit's period? (A season limit is judged by the record's season instead.) */
export const inScope = (limit: CatalogLimit, at: string, catalog: Catalog): boolean =>
  limit.scope !== "cycle" || !catalog.cycleStart || Date.parse(at) >= Date.parse(catalog.cycleStart);
/** The limit on dev upgrades (the built-in "SS/XF dev upgrades"): a season one if there is one, following the season's number first. */
export function devLimit(catalog: Catalog): CatalogLimit | undefined {
  const onDev = catalog.limits.filter((l) => l.keys.some((k) => devEffect(catalog, k)));
  const bySeason = onDev.filter((l) => l.scope === "season");
  return bySeason.find((l) => l.limit === "season") ?? bySeason[0] ?? onDev[0];
}

const keysWhere = (catalog: Catalog, test: (l: CatalogLimit) => boolean): string[] => [...new Set(catalog.limits.filter(test).flatMap((l) => l.keys))];

/** Items whose season limit is the season's number (SS/XF dev upgrades). */
export const devCapKeys = (catalog: Catalog): string[] => keysWhere(catalog, (l) => l.limit === "season");
/** Items with a limit of 1 a season all to themselves. */
export const onePerSeasonKeys = (catalog: Catalog): string[] => keysWhere(catalog, (l) => l.scope === "season" && l.limit === 1 && l.keys.length === 1);
/** The limits that don't start over each season. */
export const lastingLimits = (catalog: Catalog): CatalogLimit[] => catalog.limits.filter((l) => l.scope !== "season");
/** Items limited over the whole cycle. */
export const cycleKeys = (catalog: Catalog): string[] => keysWhere(catalog, (l) => l.scope === "cycle");
/** Items whose buy check looks at what was used and held, not only at what was bought. */
export const ownedLimitKeys = (catalog: Catalog): string[] => keysWhere(catalog, (l) => l.counts === "both");

// ---------- a fixed boost in words ----------

/** The codes' order in text: the physical ones first. (A saved document's own key order isn't kept by the database.) */
const CODE_ORDER = Object.keys(RATING_NAMES);
/** Neighbouring codes with the same change, together. */
function runs(add: Record<string, number>): { n: number; codes: string[] }[] {
  const out: { n: number; codes: string[] }[] = [];
  for (const code of CODE_ORDER) {
    const n = add[code];
    if (!n) continue;
    const last = out[out.length - 1];
    if (last && last.n === n) last.codes.push(code);
    else out.push({ n, codes: [code] });
  }
  return out;
}
const signed = (n: number) => (n > 0 ? `+${n}` : `${n}`);
const andList = (xs: string[]) => (xs.length < 2 ? xs.join("") : `${xs.slice(0, -1).join(", ")} and ${xs[xs.length - 1]}`);

/** "+10 lbs, -1 SPD, +2 STR". */
export const choiceShort = (c: FixedChoice): string =>
  [...(c.weight ? [`${signed(c.weight)} lbs`] : []), ...runs(c.add).map((r) => `${signed(r.n)} ${r.codes.join(", ")}`)].join(", ");

/** "+1 to Speed, Acceleration and Jumping". */
export const choicePhrase = (c: FixedChoice): string =>
  [...(c.weight ? [`${signed(c.weight)} lbs`] : []), ...runs(c.add).map((r) => `${signed(r.n)} ${r.codes.length > 1 ? "to " : ""}${andList(r.codes.map((x) => RATING_NAMES[x]))}`)].join(" and ");

// ---------- in words ----------

/** What a member is told when the league's saved catalog can't be read: buying, using and refunding wait for it (catalogDoc/db.ts). */
export const CATALOG_UNREAD = "The store's settings couldn't be read; try again shortly.";

/** An item's name in this catalog; `fallback` (else the key) for one it doesn't have. */
export const itemLabel = (catalog: Catalog, key: string, fallback?: string): string => byKey(catalog, key)?.label || fallback || key;

/** "A", "A and B", "A, B and C". */
export const andWords = (xs: string[]): string => andList(xs);
