// The store's rules as code (Nick, 2026-12-16): the catalog, the limits, and the OTA rules. Pure: no Discord, no database.
// Used to judge limits on USES (buying early and holding is fine), by the tracker's chart now and by the site store later.
import { DEV_CAP_ITEMS, ITEMS, ITEM_BY_KEY, ONE_PER_CYCLE, ONE_PER_SEASON, type StoreItem } from "./items";

export { ITEMS, ITEM_BY_KEY, DEV_CAP_ITEMS, ONE_PER_SEASON, ONE_PER_CYCLE };

// ---------- limits ----------

/** A set of items sharing one limit (e.g. every SS/XF variant together). */
export type LimitGroup = { keys: string[]; limit: number; label: string };

/**
 * The per-season limits in `season` (1-based): Bulking Diet and Steroid 1 each; SS/XF dev upgrades (all variants together)
 * as many as the season's number (S1 1, S2 2, ...). N->S doesn't count toward it.
 */
export function seasonGroups(season: number): LimitGroup[] {
  return [
    ...ONE_PER_SEASON.map((k) => ({ keys: [k], limit: 1, label: ITEM_BY_KEY.get(k)?.label || k })),
    { keys: DEV_CAP_ITEMS, limit: season, label: "SS/XF dev upgrades" },
  ];
}

/** Amnesty (any variant, the old 50% one too): 1 per Madden cycle, across every season. */
export const CYCLE_LIMIT = 1;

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
export const OTA_RULES: Record<OtaKey, OtaRule> = {
  ota: { points: 7, perAttribute: 4, olOnly: false },
  ota_xl: { points: 7, perAttribute: null, olOnly: false },
  ol_ota: { points: 12, perAttribute: 6, olOnly: true },
  ol_ota_xl: { points: 12, perAttribute: null, olOnly: true },
};
export const isOtaKey = (k: string): k is OtaKey => Object.prototype.hasOwnProperty.call(OTA_RULES, k);

/** One OTA can be spread over at most this many players (the per-attribute limit still applies to each). */
export const OTA_MAX_PLAYERS = 2;

/** The attributes an OTA can raise (everything except THP, SPD, ACC, AGI, COD, STR and JMP). */
export const OTA_ATTRIBUTES: Record<string, string> = {
  AWR: "Awareness", BRK: "Break Tackle", BSH: "Block Shed", BSK: "Break Sack", CAR: "Carry", CAT: "Catch", CIT: "Catch In Traffic",
  DAC: "Deep Accuracy", DRR: "Deep Route Running", FMV: "Finesse Moves", IBK: "Impact Block", JUK: "Juke Move", LBK: "Lead Block",
  MAC: "Medium Accuracy", MCV: "Man Coverage", MRR: "Medium Route Running", PAC: "Play Action", PBF: "Pass Block Finesse",
  PBK: "Pass Block", PBP: "Pass Block Power", PMV: "Power Moves", POW: "Hit Power", PRS: "Press", PUR: "Pursuit",
  RBF: "Run Block Finesse", RBK: "Run Block", RBP: "Run Block Power", REC: "Play Recognition", REL: "Release",
  SAC: "Short Accuracy", SFA: "Stiff Arm", SPC: "Spectacular Catch", SPN: "Spin Move", SRR: "Short Route Running",
  STA: "Stamina", TAK: "Tackle", TOR: "Throw On Run", TRK: "Trucking", TUP: "Throw Under Pressure", ZCV: "Zone Coverage",
};

/** What an OTA can't raise (speed, strength and Throw Power come from the Steroid and the Bulking Diet). */
export const OTA_EXCLUDED: Record<string, string> = {
  THP: "Throw Power", SPD: "Speed", ACC: "Acceleration", AGI: "Agility", COD: "Change of Direction", STR: "Strength", JMP: "Jumping",
};

/** Season → the highest an OTA can take an attribute: S1 85, S2 88, S3 91, S4 95, S5 99 (and 99 after that). */
export const OTA_SEASON_CAPS = [85, 88, 91, 95, 99];
export const otaSeasonCap = (season: number): number => OTA_SEASON_CAPS[Math.min(Math.max(Math.floor(season), 1), OTA_SEASON_CAPS.length) - 1];
/** The highest rating there is: the only ceiling of an OTA granted without rating caps. */
export const MAX_RATING = 99;
/** `capped: false` (a redemption event with rating caps off): no season cap and no per-attribute limit, only the item's own points. */
export type CapOpts = { capped?: boolean };

/** Offensive linemen's positions (Madden: LT, LG, C, RG, RT; "OL" too). */
export const OL_POSITIONS = ["LT", "LG", "C", "RG", "RT", "OL"];
export const isOffensiveLine = (position: string): boolean => OL_POSITIONS.includes(position.trim().toUpperCase());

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
 */
export function checkOtaUse(item: string | StoreItem, season: number, allocations: OtaAllocation[], opts: CapOpts = {}): string[] {
  const key = typeof item === "string" ? item : item.key;
  const label = (typeof item === "string" ? ITEM_BY_KEY.get(item)?.label : item.label) || key;
  if (!isOtaKey(key)) return [`${label} isn't an OTA.`];
  const capped = opts.capped !== false;
  const rule = OTA_RULES[key], cap = capped ? otaSeasonCap(season) : MAX_RATING, perAttribute = capped ? rule.perAttribute : null, errors: string[] = [];
  if (!allocations.length) return [`Say which player gets the ${label} points.`];
  if (allocations.length > OTA_MAX_PLAYERS) errors.push(`One ${label} can be split across at most ${OTA_MAX_PLAYERS} players (this one has ${allocations.length}).`);
  if (new Set(allocations.map((a) => a.playerId)).size < allocations.length) errors.push("The same player is listed twice; put all of their points together.");
  let total = 0;
  for (const a of allocations) {
    const who = a.playerName || a.playerId, position = a.position || "";
    if (rule.olOnly && !isOffensiveLine(position)) errors.push(`${who} plays ${position.trim() || "an unknown position"}: ${label} is only for offensive linemen.`);
    // points on the same attribute (however it's spelled) are added together before any limit is checked
    const merged = new Map<string, number>();
    let any = false;
    for (const [raw, pts] of Object.entries(a.add || {})) {
      if (pts === 0) continue;
      any = true;
      const attr = raw.trim().toUpperCase();
      if (!OTA_ATTRIBUTES[attr]) { errors.push(`${raw} (${who}) can't be raised with an OTA.`); continue; }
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
      if (now + pts > cap) errors.push(`${attr} (${who}): ${now} + ${pts} = ${now + pts} is over ${capped ? `season ${season}'s cap of ${cap}` : `the highest rating there is (${cap})`}.`);
    }
  }
  if (total > rule.points) errors.push(`${label} gives ${rule.points} points; ${total} were added.`);
  return errors;
}
