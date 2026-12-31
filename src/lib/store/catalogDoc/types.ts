// The catalog document: the store's items and rules as data (store_catalogs.catalog). No row for a league means DEFAULT_CATALOG.
import type { DevStepName } from "./codes";

/** Points to spend on ratings (an OTA). */
export type PointsEffect = {
  kind: "points";
  points: number;
  /** Most points on one attribute of one player; null: no limit. */
  perAttribute: number | null;
  /** How many players one item can be split across (1 to 10). The site and the bot can only ask for 2 so far. */
  maxPlayers: number;
  /** "ota": the catalog's otaAttributes; else its own list of rating codes. */
  attributes: "ota" | string[];
  /** Only players at these positions; null: anyone. */
  positions: string[] | null;
  /** The season's rating cap applies. */
  seasonCap: boolean;
  /** The season whose cap applies, whatever season the use is in: set only on a wheel reward that follows the store's caps
   *  (redemptions/wheel.ts storeCapped). Never part of a saved catalog. */
  capSeason?: number;
};

/** One way to spend a fixed boost. */
export type FixedChoice = {
  /** Recorded with the use (UseDetails.choice) when there is more than one choice. */
  key: string;
  label: string;
  /** Rating code -> change. A loss is negative; the Madden check only looks for the rises. */
  add: Record<string, number>;
  /** Pounds the player gains. */
  weight?: number;
  /** The Madden check looks for the weight too (the store's Bulking Diet doesn't, by choice). */
  checkWeight?: boolean;
};

/** A fixed rating boost (Steroid, Bulking Diet). */
export type FixedEffect = {
  kind: "fixed";
  choices: FixedChoice[];
  /** Several units can be split across the choices in one use. Saved and checked, but nothing reads it yet. */
  multi?: boolean;
};

/** One step up in dev trait. */
export type DevEffect = {
  kind: "dev";
  /** The traits it can be used on. */
  from: DevStepName[];
  /** Only players at these positions; null: anyone. */
  positions: string[] | null;
  /** Never players at these positions. */
  excludePositions: string[] | null;
};

/** An admin does it as written: no Madden check. */
export type ManualEffect = {
  kind: "manual";
  text: string;
  /** The member has to say what they want done. */
  note: boolean;
};

export type ItemEffect = PointsEffect | FixedEffect | DevEffect | ManualEffect;
export type EffectKind = ItemEffect["kind"];

export type CatalogItem = {
  key: string;
  label: string;
  group: string;
  /** Tickets per unit. */
  price: number;
  description?: string;
  /** Off: not sold. The planners still use the ones a member holds. */
  enabled: boolean;
  /** Put away: not sold, listed or planned (the calculator does still plan a held stat upgrade of the league's own). Held ones can
   *  still be used, and old records keep their name. */
  archived: boolean;
  /** Position within the catalog, smallest first. */
  order: number;
  /** Where a bought one is held: UnbelievaBoat's inventory (the built-in items) or the site (custom ones). */
  holding: "ub" | "site";
  /** One of the store's original items (its UnbelievaBoat name rules are in items.ts). */
  builtin?: boolean;
  refundable: boolean;
  effect: ItemEffect;
};

export type CatalogGroup = { key: string; label: string };

/** A number; "season": as many as the season's number; a list: season 1's, season 2's, ... (later seasons keep the last). */
export type LimitValue = number | "season" | number[];
/** When a limit starts over: each season, each Madden cycle (catalog.cycleStart), or never. */
export type LimitScope = "season" | "cycle" | "ever";
/** What a limit counts: items used (checked when using), items bought (checked when buying), or both (checked at both; for buying,
 *  what was bought, used or is held now). */
export type LimitCounts = "uses" | "purchases" | "both";

/** A set of items sharing one limit. No limit: no entry. */
export type CatalogLimit = {
  id: string;
  /** The name members see. */
  label: string;
  keys: string[];
  scope: LimitScope;
  counts: LimitCounts;
  limit: LimitValue;
};

export type Catalog = {
  groups: CatalogGroup[];
  items: CatalogItem[];
  limits: CatalogLimit[];
  /** The highest an OTA takes a rating in season 1, 2, ...; later seasons keep the last. */
  seasonCaps: number[];
  /** The rating codes an OTA can raise. */
  otaAttributes: string[];
  /** A limited item bought this many days or fewer before the next season can count in it. */
  earlyBuyDays: number;
  /** A use (or purchase) on a season's first day counts in the season before while that one has room. */
  startDayCarryback: boolean;
  /** When this Madden cycle began (ISO date): "cycle" limits count nothing older. Absent: everything on record. */
  cycleStart?: string;
};
