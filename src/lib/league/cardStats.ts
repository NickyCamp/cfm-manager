// Which ratings and season numbers go on the back of a player's trading card. By default every
// card shows the athletic core (speed, acceleration, strength), then the ratings that matter for
// the player's position, and up to four season numbers. Whoever can edit a card can pick others
// (saved with the card's layout, cardLayout.ts). Client-safe (the card builder previews with it).
import { RATING_KEYS, RATING_LABEL, RATING_SHORT, type RatingKey } from "./ratings";
import type { Player } from "./types";
import { passerRating } from "./passer";
import type { Totals } from "./derive"; // the type only: derive.ts itself must stay out of the browser

const CORE: RatingKey[] = ["speedRating", "accelRating", "strengthRating"];

const GROUP: Record<string, string> = {
  QB: "QB", HB: "HB", FB: "FB", WR: "WR", TE: "TE",
  LT: "OL", LG: "OL", C: "OL", RG: "OL", RT: "OL",
  LEDG: "EDGE", REDG: "EDGE", LE: "EDGE", RE: "EDGE", DT: "DT",
  SAM: "LB", MIKE: "LB", WILL: "LB", LOLB: "LB", MLB: "LB", ROLB: "LB",
  CB: "CB", FS: "S", SS: "S", K: "K", P: "K",
};

// Kickers, punters and long snappers rate differently. (Season ranks still pool K with P.)
const ratingGroup = (pos: string) => (pos === "P" || pos === "LS" ? pos : GROUP[pos] ?? "");

// At most 9 a position: with the core and HT / WT / AGE that is five rows on a tall card.
const BY_GROUP: Record<string, RatingKey[]> = {
  QB: ["throwPowerRating", "throwAccShortRating", "throwAccMidRating", "throwAccDeepRating", "throwOnRunRating", "throwUnderPressureRating", "playActionRating", "breakSackRating"],
  HB: ["carryRating", "bCVRating", "breakTackleRating", "truckRating", "stiffArmRating", "jukeMoveRating", "spinMoveRating", "changeOfDirectionRating", "catchRating"],
  FB: ["leadBlockRating", "impactBlockRating", "runBlockRating", "passBlockRating", "carryRating", "truckRating", "breakTackleRating", "catchRating"],
  WR: ["catchRating", "cITRating", "specCatchRating", "routeRunShortRating", "routeRunMedRating", "routeRunDeepRating", "releaseRating", "jumpRating", "changeOfDirectionRating"],
  TE: ["catchRating", "cITRating", "specCatchRating", "routeRunShortRating", "routeRunMedRating", "routeRunDeepRating", "releaseRating", "runBlockRating", "passBlockRating"],
  OL: ["passBlockRating", "passBlockPowerRating", "passBlockFinesseRating", "runBlockRating", "runBlockPowerRating", "runBlockFinesseRating", "impactBlockRating", "leadBlockRating", "awareRating"],
  EDGE: ["powerMovesRating", "finesseMovesRating", "blockShedRating", "tackleRating", "hitPowerRating", "pursuitRating", "playRecRating"],
  DT: ["powerMovesRating", "blockShedRating", "finesseMovesRating", "tackleRating", "hitPowerRating", "pursuitRating", "playRecRating"],
  LB: ["tackleRating", "hitPowerRating", "pursuitRating", "playRecRating", "blockShedRating", "zoneCoverRating", "manCoverRating", "powerMovesRating", "finesseMovesRating"],
  CB: ["manCoverRating", "zoneCoverRating", "pressRating", "playRecRating", "changeOfDirectionRating", "catchRating", "jumpRating", "tackleRating"],
  S: ["zoneCoverRating", "manCoverRating", "pressRating", "playRecRating", "tackleRating", "hitPowerRating", "pursuitRating", "blockShedRating", "catchRating"],
  K: ["kickPowerRating", "kickAccRating", "awareRating"],
  P: ["kickPowerRating", "kickAccRating", "awareRating", "tackleRating"],
  LS: ["longSnapRating", "passBlockRating", "runBlockRating", "impactBlockRating", "tackleRating", "pursuitRating", "awareRating"],
};

/** Every rating, grouped for the card builder's picker. */
export const RATING_PICK_GROUPS: { label: string; keys: RatingKey[] }[] = [
  { label: "Athletic", keys: ["speedRating", "accelRating", "strengthRating", "agilityRating", "changeOfDirectionRating", "jumpRating", "staminaRating", "toughRating", "injuryRating"] },
  { label: "Mental", keys: ["awareRating", "playRecRating", "confRating"] },
  { label: "Passing", keys: ["throwPowerRating", "throwAccRating", "throwAccShortRating", "throwAccMidRating", "throwAccDeepRating", "throwOnRunRating", "throwUnderPressureRating", "playActionRating", "breakSackRating"] },
  { label: "Ball carrier", keys: ["carryRating", "bCVRating", "breakTackleRating", "truckRating", "stiffArmRating", "jukeMoveRating", "spinMoveRating"] },
  { label: "Receiving", keys: ["catchRating", "cITRating", "specCatchRating", "routeRunShortRating", "routeRunMedRating", "routeRunDeepRating", "releaseRating"] },
  { label: "Blocking", keys: ["passBlockRating", "passBlockPowerRating", "passBlockFinesseRating", "runBlockRating", "runBlockPowerRating", "runBlockFinesseRating", "impactBlockRating", "leadBlockRating"] },
  { label: "Defense", keys: ["tackleRating", "hitPowerRating", "pursuitRating", "blockShedRating", "powerMovesRating", "finesseMovesRating", "manCoverRating", "zoneCoverRating", "pressRating"] },
  { label: "Special teams", keys: ["kickPowerRating", "kickAccRating", "kickRetRating", "longSnapRating"] },
];

/** How many picked ratings a card shows (Nick: tall 12, horizontal 15). 12 is the longest default list, so starting
 *  your own list from the default never drops a rating. */
export const backRatingMax = (horizontal?: boolean) => (horizontal ? 15 : 12);

export type CardStat = { abbr: string; label: string; value: number; core: boolean };

/** The ratings a position's card back shows when nothing was picked. */
export const defaultBackRatings = (pos: string): RatingKey[] => [...CORE, ...(BY_GROUP[ratingGroup(pos)] ?? ["awareRating"])];

const ratingStats = (ratings: number[], keys: RatingKey[]): CardStat[] =>
  keys.map((k) => ({ abbr: RATING_SHORT[k] ?? "", label: RATING_LABEL[k] ?? k, value: ratings[RATING_KEYS.indexOf(k)] ?? 0, core: CORE.includes(k) }));

export function cardStats(p: Player): CardStat[] {
  return p.ratings ? ratingStats(p.ratings, defaultBackRatings(p.pos)) : [];
}

/** The ratings on this card's back: the picked ones (the first 12 tall, 15 horizontal), else the default `stats`. */
export function shownRatings(p: { stats: CardStat[]; ratings?: number[]; layout?: { horizontal: boolean; backRatings: RatingKey[] } }): CardStat[] {
  const picks = p.layout?.backRatings;
  if (!picks?.length || !p.ratings) return p.stats;
  return ratingStats(p.ratings, picks.slice(0, backRatingMax(p.layout!.horizontal)));
}

// ---------- card back: this season's numbers ----------

export type SeasonItem = { label: string; value: string; rank?: string };

const ordinal = (n: number) => { const t = ["th", "st", "nd", "rd"], v = n % 100; return n + (t[(v - 20) % 10] || t[v] || t[0]); };

type SeasonStat = {
  key: string;
  label: string;  // on the card
  name: string;   // in the card builder
  value: (t: Totals) => number;               // what's ranked
  text?: (t: Totals) => string;               // what's shown (default: the value)
  qualifies?: (t: Totals) => boolean;         // rates: enough attempts to be ranked
  unranked?: boolean;                         // less is better: the number only, no "1st" for the most
};

const n = (v: number) => v.toLocaleString("en-US");
const per = (a: number, b: number) => (b ? a / b : 0);
const count = (key: string, label: string, name: string, value: (t: Totals) => number): SeasonStat => ({ key, label, name, value });
const rate = (key: string, label: string, name: string, value: (t: Totals) => number, qualifies: (t: Totals) => boolean, suffix = ""): SeasonStat =>
  ({ key, label, name, value, qualifies, text: (t) => value(t).toFixed(1) + suffix });
const bad = (key: string, label: string, name: string, value: (t: Totals) => number): SeasonStat => ({ key, label, name, value, unranked: true });
const passer = (t: Totals) => t.pa >= 50;

/** Every season stat a card can show, all from the stat lines Madden exports (no blocking or return stats). */
export const SEASON_STAT_GROUPS: { label: string; stats: SeasonStat[] }[] = [
  { label: "General", stats: [count("gp", "GP", "Games played", (t) => t.gp), count("scrimTd", "Tot TD", "Rushing + receiving TDs", (t) => t.rtd + t.rctd)] },
  { label: "Passing", stats: [
    count("passYds", "Pass yds", "Passing yards", (t) => t.py),
    count("passTd", "Pass TD", "Passing TDs", (t) => t.ptd),
    bad("passInt", "INT thr", "Interceptions thrown", (t) => t.pint),
    rate("compPct", "Comp%", "Completion %", (t) => per(t.pc, t.pa) * 100, passer, "%"),
    count("passComp", "Comp", "Completions", (t) => t.pc),
    count("passAtt", "Att", "Pass attempts", (t) => t.pa),
    rate("ypa", "Yds/att", "Yards per attempt", (t) => per(t.py, t.pa), passer),
    rate("passerRating", "Rating", "Passer rating", passerRating, passer),
    count("passLong", "Long pass", "Longest pass", (t) => t.plng),
    bad("sacked", "Sacked", "Times sacked", (t) => t.psk),
  ] },
  { label: "Rushing", stats: [
    count("rushYds", "Rush yds", "Rushing yards", (t) => t.ry),
    rate("ypc", "YPC", "Yards per carry", (t) => per(t.ry, t.ra), (t) => t.ra >= 50),
    count("carries", "Carries", "Carries", (t) => t.ra),
    count("rushTd", "Rush TD", "Rushing TDs", (t) => t.rtd),
    count("rushLong", "Long run", "Longest run", (t) => t.rlng),
    count("brokenTkl", "Brk tkl", "Broken tackles", (t) => t.rbt),
    bad("fumbles", "Fumbles", "Fumbles", (t) => t.rfum),
  ] },
  { label: "Receiving", stats: [
    count("rec", "Rec", "Receptions", (t) => t.rc),
    count("recYds", "Rec yds", "Receiving yards", (t) => t.rcy),
    count("recTd", "Rec TD", "Receiving TDs", (t) => t.rctd),
    rate("ypr", "Yds/rec", "Yards per catch", (t) => per(t.rcy, t.rc), (t) => t.rc >= 20),
    count("yac", "YAC", "Yards after catch", (t) => t.rcyac),
    bad("drops", "Drops", "Drops", (t) => t.rcdrop),
    count("recLong", "Long rec", "Longest catch", (t) => t.rclng),
  ] },
  { label: "Defense", stats: [
    count("tkl", "Tkl", "Tackles", (t) => t.tk),
    count("sacks", "Sacks", "Sacks", (t) => t.sk),
    count("int", "Def INT", "Interceptions", (t) => t.int),
    count("pd", "PD", "Passes defended", (t) => t.pd),
    count("ff", "FF", "Forced fumbles", (t) => t.ff),
    count("fr", "FR", "Fumble recoveries", (t) => t.fr),
    count("defTd", "Def TD", "Defensive TDs", (t) => t.dtd),
    count("safeties", "Safety", "Safeties", (t) => t.sfty),
  ] },
  { label: "Kicking", stats: [
    { ...count("fg", "FG", "Field goals made / tried", (t) => t.fgm), text: (t) => `${t.fgm}/${t.fga}` },
    rate("fgPct", "FG%", "Field goal %", (t) => per(t.fgm, t.fga) * 100, (t) => t.fga >= 10, "%"),
    count("fgLong", "Long", "Longest field goal", (t) => t.fglng),
    { ...count("xp", "XP", "Extra points made / tried", (t) => t.xpm), text: (t) => `${t.xpm}/${t.xpa}` },
  ] },
  { label: "Punting", stats: [
    count("punts", "Punts", "Punts", (t) => t.pnt),
    rate("puntAvg", "Avg", "Punting average", (t) => per(t.pnty, t.pnt), (t) => t.pnt >= 15),
    rate("netAvg", "Net avg", "Net punting average", (t) => per(t.pntnet, t.pnt), (t) => t.pnt >= 15),
    count("in20", "In 20", "Punts inside the 20", (t) => t.pnt20),
    count("puntLong", "Long punt", "Longest punt", (t) => t.pntlng),
    bad("touchbacks", "TB", "Punt touchbacks", (t) => t.pnttb),
    bad("puntsBlocked", "Blocked", "Punts blocked", (t) => t.pntblk),
  ] },
];
const SEASON_STATS = new Map(SEASON_STAT_GROUPS.flatMap((g) => g.stats).map((s) => [s.key, s]));
export const isSeasonStat = (key: string) => SEASON_STATS.has(key);

/** The default season slots by position: the stat, and its label where the position's own reads shorter. */
type Slot = { key: string; label: string };
const slot = (key: string, label?: string): Slot => ({ key, label: label ?? SEASON_STATS.get(key)!.label });
const GP = slot("gp");
const PASSING = [GP, slot("passYds"), slot("passTd", "TD"), slot("passInt", "INT")];
const RUSHING = [GP, slot("rushYds"), slot("ypc"), slot("scrimTd", "TD")];
const CATCHING = [GP, slot("rec"), slot("recYds"), slot("recTd", "TD")];
const COVERAGE = [GP, slot("tkl"), slot("int", "INT"), slot("pd")];
const FRONT = [GP, slot("tkl"), slot("sacks"), slot("ff")];
const SLOTS: Record<string, Slot[]> = {
  QB: PASSING, HB: RUSHING, FB: RUSHING, WR: CATCHING, TE: CATCHING, CB: COVERAGE, S: COVERAGE, EDGE: FRONT, DT: FRONT, LB: FRONT,
  K: [GP, slot("fg"), slot("fgLong"), slot("xp")],
  P: [GP, slot("punts"), slot("puntAvg"), slot("in20")],
};
/** A position's season slots. Linemen and long snappers have only games played (Madden exports no blocking stats). */
export const defaultSeasonSlots = (pos: string): Slot[] => SLOTS[pos === "P" ? "P" : GROUP[pos] ?? ""] ?? [GP];
export const MAX_SEASON_SLOTS = 4;

/** The picks without any that would list a stat twice on a position's card: a pick another slot already shows goes
 *  back to its slot's default (of two picks of one stat, the later). */
export function uniqueSlotPicks(pos: string, picks: string[]): string[] {
  const slots = defaultSeasonSlots(pos), out = [...picks];
  const shows = (i: number) => out[i] || slots[i].key;
  // dropping a pick brings its default back, which another pick may be showing: go again until nothing changes
  for (let again = true; again;) {
    again = false;
    for (let i = slots.length - 1; i >= 0; i--) {
      if (out[i] && slots.some((_, j) => j !== i && shows(j) === out[i])) { out[i] = ""; again = true; }
    }
  }
  while (out.length && !out[out.length - 1]) out.pop();
  return out;
}

/** One player's season numbers, each with his rank among his position group (QBs among QBs, as on the dev tracker;
 *  1st = most, and stats where less is better aren't ranked; rates only count players with enough attempts). undefined
 *  before he has played. posOf: player id → position. */
function statItems(p: Player, all: Map<number, Totals>, posOf: Map<number, string>) {
  const t = all.get(p.id);
  if (!t || !t.gp) return undefined;
  const myGroup = GROUP[p.pos] ?? p.pos;
  const rows = [...all.entries()].filter(([id]) => { const pos = posOf.get(id) || ""; return (GROUP[pos] ?? pos) === myGroup; }).map(([, x]) => x);
  return (key: string, label?: string): SeasonItem => {
    const s = SEASON_STATS.get(key)!;
    const mine = s.value(t), value = s.text ? s.text(t) : n(mine);
    const item = { label: label ?? s.label, value };
    const qualifies = s.qualifies ?? (() => true);
    if (key === "gp" || s.unranked || !(mine > 0) || !qualifies(t)) return item;
    const better = rows.filter((x) => qualifies(x) && s.value(x) > mine).length;
    const tied = rows.filter((x) => qualifies(x) && s.value(x) === mine).length > 1;
    return { ...item, rank: `${tied ? "T-" : ""}${ordinal(better + 1)}` };
  };
}

/** Up to four regular-season numbers for the card back, picked by position. */
export function seasonCardStats(p: Player, all: Map<number, Totals>, posOf: Map<number, string>): SeasonItem[] {
  const item = statItems(p, all, posOf);
  return item ? defaultSeasonSlots(p.pos).map((s) => item(s.key, s.label)) : [{ label: "GP", value: String(all.get(p.id)?.gp ?? 0) }];
}

/** Every stat a slot can be swapped for (key → number and rank). Empty before he has played. */
export function seasonStatChoices(p: Player, all: Map<number, Totals>, posOf: Map<number, string>): Record<string, SeasonItem> {
  const item = statItems(p, all, posOf);
  return item ? Object.fromEntries([...SEASON_STATS.keys()].map((k) => [k, item(k)])) : {};
}

/** The season numbers on this card's back: each slot its picked stat, else the position's default. */
export function shownSeason(season: { items: SeasonItem[]; choices?: Record<string, SeasonItem> }, picks?: string[]): SeasonItem[] {
  return season.items.map((it, i) => (picks?.[i] && season.choices?.[picks[i]]) || it);
}
