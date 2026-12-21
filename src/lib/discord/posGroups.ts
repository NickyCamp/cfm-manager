// Position groups for /players (and /league's group box). Same groups as the site's Players tab chips.

import { RATING_KEYS, RATING_LABEL, RATING_SHORT } from "../league/ratings";

/** slots: the players a group's ranking uses, as [positions, starters, backups] (e.g. DB = 3 CBs + 1 backup, 2 safeties + 1).
 *  Ranking reworked 2026-11-30 (Nick: "the position ranks act a bit buggy"): it used to average the whole QB/RB/TE
 *  room, so a team with an elite starter and two young backups ranked below a team with one average QB. Now
 *  every group is starters (full weight) plus its first backups (a quarter weight each); the list still shows
 *  the whole room. */
export type DiscordPosGroup = { key: string; name: string; label: string; positions: string[]; slots: [string[], number, number][] };

const OL = ["LT", "LG", "C", "RG", "RT"], DL = ["LEDG", "REDG", "LE", "RE", "DT"], LB = ["SAM", "MIKE", "WILL", "LOLB", "MLB", "ROLB"];
export const DISCORD_POS_GROUPS: DiscordPosGroup[] = [
  { key: "qb", name: "QB", label: "Quarterbacks", positions: ["QB"], slots: [[["QB"], 1, 1]] },
  { key: "rb", name: "RB", label: "Running backs", positions: ["HB", "FB"], slots: [[["HB"], 1, 1]] },
  { key: "wr", name: "WR", label: "Wide receivers", positions: ["WR"], slots: [[["WR"], 3, 2]] },
  { key: "te", name: "TE", label: "Tight ends", positions: ["TE"], slots: [[["TE"], 1, 1]] },
  { key: "ol", name: "OL", label: "Offensive line", positions: OL, slots: [[OL, 5, 2]] },
  { key: "dl", name: "DL", label: "Defensive line", positions: DL, slots: [[DL, 4, 2]] },
  { key: "lb", name: "LB", label: "Linebackers", positions: LB, slots: [[LB, 3, 1]] },
  { key: "db", name: "DB", label: "Secondary", positions: ["CB", "FS", "SS"], slots: [[["CB"], 3, 1], [["FS", "SS"], 2, 1]] },
  { key: "cb", name: "CB", label: "Cornerbacks", positions: ["CB"], slots: [[["CB"], 3, 1]] },
  { key: "s", name: "S", label: "Safeties", positions: ["FS", "SS"], slots: [[["FS", "SS"], 2, 1]] },
  { key: "kp", name: "K/P", label: "Specialists", positions: ["K", "P", "LS"], slots: [[["K"], 1, 0], [["P"], 1, 0]] },
];

/** The groups that make up a whole roster, once each (DB covers CB and S), for the roster rank. */
export const ROSTER_GROUPS = DISCORD_POS_GROUPS.filter((g) => g.key !== "cb" && g.key !== "s");

const EMPTY_SLOT = 40; // an unfilled spot counts as a 40 OVR
export const BACKUP_WEIGHT = 0.25;

type Rankable = { pos: string; ovr: number; ps: boolean };

/** A team's group: starters (best OVR per slot, practice squad left out), their average, and the score the
 *  league rank uses (starters full weight, backups a quarter). */
export function groupStarters<P extends Rankable>(players: P[], g: DiscordPosGroup) {
  const starters: P[] = [], backups: P[] = [];
  let sSum = 0, sN = 0, wSum = 0, wN = 0;
  for (const [pos, count, depth] of g.slots) {
    const room = players.filter((p) => !p.ps && pos.includes(p.pos)).sort((a, b) => b.ovr - a.ovr);
    const s = room.slice(0, count), b = room.slice(count, count + depth);
    starters.push(...s); backups.push(...b);
    const sTot = s.reduce((a, p) => a + p.ovr, 0) + (count - s.length) * EMPTY_SLOT;
    const bTot = b.reduce((a, p) => a + p.ovr, 0) + (depth - b.length) * EMPTY_SLOT;
    sSum += sTot; sN += count;
    wSum += sTot + BACKUP_WEIGHT * bTot; wN += count + BACKUP_WEIGHT * depth;
  }
  return { starters, backups, avg: sN ? sSum / sN : 0, score: wN ? wSum / wN : 0 };
}

/** "3 WR + 2 backups" style note for the rank's footer. */
export function slotNote(g: DiscordPosGroup) {
  const s = g.slots.map(([pos, n]) => `${n} ${pos === g.positions ? g.name : pos.join("/")}`).join(" + ");
  const b = g.slots.reduce((a, [, , d]) => a + d, 0);
  return `${s}${b ? ` + ${b} backup${b === 1 ? "" : "s"}` : ""}`;
}

export type BoardRow<T> = { t: T; rank: number; score: number; avg: number };

/** Rank teams by score, ties (to one decimal) sharing a rank. */
function rankRows<T>(rows: { t: T; score: number; avg: number }[]): BoardRow<T>[] {
  const sorted = [...rows].sort((a, b) => b.score - a.score || b.avg - a.avg);
  const out: BoardRow<T>[] = [];
  sorted.forEach((r, k) => {
    const prev = out[k - 1];
    const tie = prev && prev.score.toFixed(1) === r.score.toFixed(1);
    out.push({ ...r, rank: tie ? prev.rank : k + 1 });
  });
  return out;
}

/** Every team's rank in one group. */
export function groupBoard<T extends { id: number }>(teams: T[], playersOf: (id: number) => Rankable[], g: DiscordPosGroup) {
  return rankRows(teams.map((t) => { const s = groupStarters(playersOf(t.id), g); return { t, score: s.score, avg: s.avg }; }));
}

/** Whole-roster rank (Nick, 2026-11-30: "a team rank for the full roster"): each group's score weighted by its
 *  number of starters (QB 1, RB 1, WR 3, TE 1, OL 5, DL 4, LB 3, DB 5, K/P 2), plus every group's own rank. */
export function rosterBoard<T extends { id: number }>(teams: T[], playersOf: (id: number) => Rankable[]) {
  const weight = (g: DiscordPosGroup) => g.slots.reduce((a, [, n]) => a + n, 0);
  const boards = ROSTER_GROUPS.map((g) => ({ g, board: groupBoard(teams, playersOf, g) }));
  const totals = teams.map((t) => {
    let sum = 0, avg = 0, n = 0;
    for (const { g, board } of boards) {
      const r = board.find((x) => x.t.id === t.id)!;
      sum += r.score * weight(g); avg += r.avg * weight(g); n += weight(g);
    }
    return { t, score: sum / n, avg: avg / n };
  });
  return { board: rankRows(totals), groups: boards };
}

// ---------- /players sort: any rating, best to worst or worst to best (Nick, 2026-11-18) ----------


export type PlayerSort = { key: string; label: string; short: string; dir: "desc" | "asc" };

/** "ovr", height (inches), weight (lb) and age (Nick, 2026-12-21), and every EA rating, for the rating box's autocomplete. */
export const SORT_RATINGS: { key: string; label: string; short: string }[] = [
  { key: "ovr", label: "Overall", short: "OVR" },
  { key: "height", label: "Height", short: "HT" },
  { key: "weight", label: "Weight", short: "WT" },
  { key: "age", label: "Age", short: "AGE" },
  ...RATING_KEYS.map((k) => ({ key: k as string, label: RATING_LABEL[k] || k, short: RATING_SHORT[k] || k })),
];

const squash = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, "");

/** A picked autocomplete value (key) or typed text ("speed", "SPD", "throw power") → the rating; undefined if no match. */
export function findSortRating(raw: string) {
  const q = squash(raw);
  if (!q) return SORT_RATINGS[0];
  return SORT_RATINGS.find((r) => squash(r.key) === q || squash(r.short) === q || squash(r.label) === q)
    || SORT_RATINGS.find((r) => squash(r.label).startsWith(q));
}

/** Autocomplete list for the rating box (Discord shows 25 at most). */
export function sortRatingChoices(typed: string) {
  const q = squash(typed);
  return SORT_RATINGS
    .filter((r) => !q || squash(r.label).includes(q) || squash(r.short).startsWith(q))
    .slice(0, 25)
    .map((r) => ({ name: `${r.label} (${r.short})`, value: r.key }));
}

/** The player's value for a sort rating; null when this build has no ratings (or height/weight/age) for him. */
export function sortValue(p: { ovr: number; height?: number; weight?: number; age?: number; ratings?: number[] }, key: string): number | null {
  if (key === "ovr") return p.ovr;
  if (key === "height") return p.height || null;
  if (key === "weight") return p.weight || null;
  if (key === "age") return p.age || null;
  return ratingValue(p, key);
}

// Height, weight and age have no best or worst: "Tallest 25", "heaviest first", "without a weight".
const BODY_WORDS: Record<string, { most: string; least: string; noun: string }> = {
  height: { most: "Tallest", least: "Shortest", noun: "a height" },
  weight: { most: "Heaviest", least: "Lightest", noun: "a weight" },
  age: { most: "Oldest", least: "Youngest", noun: "an age" },
};
/** "Top"/"Bottom" for a rating, "Tallest"/"Shortest" for height, "Heaviest"/"Lightest" for weight, "Oldest"/"Youngest" for age. */
export function sortRankWord(s?: { key: string; dir: "asc" | "desc" }) {
  const b = s && BODY_WORDS[s.key];
  return b ? (s.dir === "asc" ? b.least : b.most) : s?.dir === "asc" ? "Bottom" : "Top";
}
/** "best to worst" / "worst to best", or "tallest first" / "youngest first" for height, weight and age. */
export function sortOrderWords(s?: { key: string; dir: "asc" | "desc" }) {
  const b = s && BODY_WORDS[s.key];
  return b ? `${(s.dir === "asc" ? b.least : b.most).toLowerCase()} first` : s?.dir === "asc" ? "worst to best" : "best to worst";
}
/** What a left-out player lacks: "ratings", "a height", "a weight" or "an age". */
export const sortMissingWord = (key?: string) => (key && BODY_WORDS[key]?.noun) || "ratings";

function ratingValue(p: { ratings?: number[] }, key: string): number | null {
  const k = (RATING_KEYS as readonly string[]).indexOf(key);
  const v = k >= 0 ? p.ratings?.[k] : undefined;
  return typeof v === "number" ? v : null;
}
