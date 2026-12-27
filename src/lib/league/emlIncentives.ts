// EML's incentive table (Nick, 2026-12-27, from the league's incentives sheet). EML only: the calculator and the
// Abilities tab show it for leagues whose slug starts "eml" (eml27 now), never for NCL.
//
// One purchase of a row raises EVERY rating in that row by one point, for the row's cost in incentive points
// (Nick: "0.5 raises both AWR and PRC by 1; 1 raises all seven Carrier attributes by 1; 5 raises all six
// Speed-row attributes by 1"). Bulk is its own thing: one purchase is −1 SPD, +2 STR and 10 lbs (the weight isn't
// in the league data, so it's a note only).
//
// playerMax is how many purchases one player may take from the row; teamMax how many the whole team may take in a
// season (Nick: "First number = most one player can take from that row; second = most the whole team can take from
// that row in a season"). Nothing here tracks what a player or team has already spent (Nick: "No budget — show the
// cost"), so teamMax is shown as a note and never enforced.
//
// Ceilings: incentives ignore the store's season cap altogether (Nick: "Incentives ignore the store's season cap
// (e.g. S-cap 91) entirely; every other attribute can go to 99, Speed-row and THP stop at 95"). The sheet marks the
// 95 on Speed itself ("capped @ 95 speed") and on Throw Power, so those two ratings stop at 95 and the rest at 99.
import { RATING_KEYS } from "./ratings";

/** The highest an incentive can take a rating. Everything not listed stops at MAX_INCENTIVE_RATING. */
const INCENTIVE_CAPS: Record<string, number> = { speedRating: 95, throwPowerRating: 95 };
const MAX_INCENTIVE_RATING = 99;

/** The ceiling an incentive may raise one rating to. */
export const incentiveCap = (key: string): number => INCENTIVE_CAPS[key] ?? MAX_INCENTIVE_RATING;

export type IncentiveRow = {
  /** Stable id, used in UI state and test names. */
  key: string;
  label: string;
  /** Incentive points one purchase costs. */
  cost: number;
  /** Purchases one player may take from this row. */
  playerMax: number;
  /** Purchases the whole team may take from this row in a season. Shown as a note; not enforced. */
  teamMax: number;
  /** What one purchase does to each rating (Bulk lowers Speed). */
  add: Record<string, number>;
  /** Shown with the row where it does something the ratings don't say. */
  note?: string;
};

/**
 * The rows, in the sheet's order. Keys are EA's rating names (src/lib/league/ratings.ts).
 * Impact Blocking is deliberately in both Blocking and Contact (Nick: "Impact Blocking really is in Contact as well
 * as Blocking; buying either row raises it").
 */
export const EML_INCENTIVES: IncentiveRow[] = [
  {
    key: "speed", label: "Speed", cost: 5, playerMax: 1, teamMax: 1,
    add: { speedRating: 1, accelRating: 1, agilityRating: 1, changeOfDirectionRating: 1, strengthRating: 1, jumpRating: 1 },
    note: "Speed stops at 95",
  },
  { key: "throwPower", label: "Throw Power", cost: 5, playerMax: 1, teamMax: 1, add: { throwPowerRating: 1 }, note: "Throw Power stops at 95" },
  { key: "mind", label: "Mind", cost: 0.5, playerMax: 6, teamMax: 10, add: { awareRating: 1, playRecRating: 1 } },
  {
    key: "carrier", label: "Carrier", cost: 1, playerMax: 6, teamMax: 6,
    add: { carryRating: 1, bCVRating: 1, breakTackleRating: 1, truckRating: 1, stiffArmRating: 1, spinMoveRating: 1, jukeMoveRating: 1 },
  },
  {
    key: "blocking", label: "Blocking", cost: 0.5, playerMax: 6, teamMax: 10,
    add: {
      passBlockRating: 1, passBlockPowerRating: 1, passBlockFinesseRating: 1,
      runBlockRating: 1, runBlockPowerRating: 1, runBlockFinesseRating: 1,
      impactBlockRating: 1, leadBlockRating: 1,
    },
  },
  {
    key: "receiving", label: "Receiving", cost: 1, playerMax: 6, teamMax: 6,
    add: {
      routeRunShortRating: 1, routeRunMedRating: 1, routeRunDeepRating: 1,
      catchRating: 1, cITRating: 1, specCatchRating: 1, releaseRating: 1,
    },
  },
  {
    key: "qb", label: "QB", cost: 1.5, playerMax: 6, teamMax: 6,
    add: {
      throwAccShortRating: 1, throwAccMidRating: 1, throwAccDeepRating: 1,
      throwOnRunRating: 1, throwUnderPressureRating: 1, breakSackRating: 1, playActionRating: 1,
    },
  },
  {
    key: "contact", label: "Contact", cost: 1, playerMax: 6, teamMax: 6,
    add: { impactBlockRating: 1, tackleRating: 1, hitPowerRating: 1, blockShedRating: 1, finesseMovesRating: 1, powerMovesRating: 1 },
  },
  { key: "coverage", label: "Coverage", cost: 1.5, playerMax: 6, teamMax: 6, add: { pressRating: 1, manCoverRating: 1, zoneCoverRating: 1, pursuitRating: 1 } },
  { key: "kicking", label: "Kicking", cost: 0.5, playerMax: 6, teamMax: 6, add: { kickPowerRating: 1, kickAccRating: 1 } },
  { key: "health", label: "Health", cost: 0.5, playerMax: 6, teamMax: 8, add: { staminaRating: 1, toughRating: 1, injuryRating: 1 } },
  { key: "bulk", label: "Bulk", cost: 3, playerMax: 1, teamMax: 1, add: { speedRating: -1, strengthRating: 2 }, note: "+10 lbs" },
];

/** Every rating any incentive row can raise. */
export const INCENTIVE_RATINGS: ReadonlySet<string> = new Set(
  EML_INCENTIVES.flatMap((r) => Object.entries(r.add).filter(([, n]) => n > 0).map(([k]) => k)),
);

/** The rows that raise a rating (Impact Blocking: Blocking and Contact; Strength: Speed and Bulk). */
export const rowsRaising = (key: string): IncentiveRow[] => EML_INCENTIVES.filter((r) => (r.add[key] ?? 0) > 0);

/**
 * What is wrong with an incentive table, if anything: an unknown rating in a row or a ceiling, a cost that isn't a
 * multiple of 0.5 (the planners count in halves and would round it away), a max that isn't a whole number above zero,
 * or two rows sharing a key. Takes its data so a test can feed it a broken table.
 */
export function incentiveTableProblems(rows: readonly IncentiveRow[] = EML_INCENTIVES, caps: Record<string, number> = INCENTIVE_CAPS): string[] {
  const known = new Set<string>(RATING_KEYS);
  const bad: string[] = [];
  const seen = new Set<string>();
  for (const key of Object.keys(caps)) if (!known.has(key)) bad.push(`a ceiling names an unknown rating "${key}"`);
  for (const row of rows) {
    if (seen.has(row.key)) bad.push(`two rows share the key "${row.key}"`);
    seen.add(row.key);
    for (const [key, n] of Object.entries(row.add)) {
      if (!known.has(key)) bad.push(`${row.label} names an unknown rating "${key}"`);
      if (!Number.isInteger(n) || n === 0) bad.push(`${row.label} moves ${key} by ${n}, which isn't a whole number of points`);
    }
    if (!Object.keys(row.add).length) bad.push(`${row.label} raises nothing`);
    // The planners treat a row that may be bought more than once as pure gain, so a repeatable row that lowers a
    // rating would make them quote a wrong plan or a wrong refusal rather than fail. Bulk is the only row that
    // lowers anything, and it is bought at most once.
    if (row.playerMax > 1 && Object.values(row.add).some((n) => n < 0)) bad.push(`${row.label} lowers a rating and may be bought ${row.playerMax} times; only a once-only row may lower one`);
    if (!(row.cost > 0) || Math.abs(row.cost * 2 - Math.round(row.cost * 2)) > 1e-9) bad.push(`${row.label} costs ${row.cost}, which isn't a multiple of 0.5`);
    for (const [what, max] of [["player", row.playerMax], ["team", row.teamMax]] as const) {
      if (!Number.isInteger(max) || max < 1) bad.push(`${row.label}'s ${what} max is ${max}, which isn't a whole number above zero`);
    }
  }
  return bad;
}

// Checked once, here, rather than thrown at import: a mistake in a later edit of the table must switch the incentives
// off, never take a page down with it. isEmlSlug is what every caller gates on, so a bad table leaves the archetype
// calculator and both leagues' team pages working with no incentive tick, line or figure on them.
const TABLE_PROBLEMS = incentiveTableProblems();
if (TABLE_PROBLEMS.length) console.error(`EML incentives are off, the table is wrong: ${TABLE_PROBLEMS.join("; ")}`);

/** A league whose incentives this is: eml27 today, eml28 and later by the same rule. NCL never matches, nor does any league while the table above is wrong. */
export const isEmlSlug = (slug: string): boolean => TABLE_PROBLEMS.length === 0 && /^eml/i.test(slug);
