// Mock prediction markets (Kalshi-style) for a league: Super Bowl, conference
// and division winners, playoff spots, #1 seeds, win totals, awards, stat
// leaders and this week's games. Every price is a probability from a Monte
// Carlo simulation of the rest of the season; nothing here is real money.
//
// Model
// - Team strength: a simple rating system (points per game above average,
//   adjusted for opponents) from finished stage-1 games, margins capped at 24,
//   blended with a prior from team overall (worth K games). Home field 1.5 pts.
//   Win chance = normal CDF(rating gap / 13).
// - Rest of the regular season is simulated game by game. While games are
//   left, seeds use wins with a rating-based tiebreak (an approximation); once
//   the regular season is over the exact NFL-tiebreaker seeds from
//   playoffPicture are used. Playoffs re-seed like the NFL; real playoff
//   results are used where the game has been played.
// - Players: season totals so far + per-team-game pace × team games left
//   (injured weeks / IR removed), times one random form factor per player per
//   simulation. Awards are scored from those projected totals (MVP adds team
//   wins), with a little voter randomness until the season ends.
// - Price history: the same model rerun "as of" each finished week, using only
//   games and stat lines from before that week.
//
// Prices are deterministic for a given data file (seeded random numbers).

import { playoffPicture } from "./playoffs";
import { seasonTotals, weekTitle, type Totals } from "./derive";
import { hasBoxScore, propMarkets } from "./props";
import { suspensionPoints } from "./suspensions";
import { OFFSEASON_STAGE } from "./phase";
import type { Game, LeagueData, Player, Team } from "./types";

export const REG_LAST = 17;               // last regular-season week (0-based)
const HFA = 1.5;
const GAME_SD = 13;
const PRIOR_GAMES = 5;
const PTS_PER_OVR = 0.8;
const MARGIN_CAP = 24;
const SIMS_NOW = 4000;
const SIMS_HISTORY = 500;
const QB_MVP = 1.3;            // MVP voters lean QB

import { type Checkpoint, type Market, type MarketBook, type Outcome } from "./marketTypes";
export * from "./marketTypes";

// ---------------------------------------------------------------- random

function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
function gaussFrom(r: () => number) {
  let spare: number | null = null;
  return () => {
    if (spare != null) { const s = spare; spare = null; return s; }
    let u = 0, v = 0;
    while (u === 0) u = r();
    while (v === 0) v = r();
    const m = Math.sqrt(-2 * Math.log(u));
    spare = m * Math.sin(2 * Math.PI * v);
    return m * Math.cos(2 * Math.PI * v);
  };
}
// normal CDF (Abramowitz–Stegun 7.1.26)
function phi(x: number) {
  const t = 1 / (1 + 0.3275911 * Math.abs(x) / Math.SQRT2);
  const y = 1 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-(x * x) / 2);
  return x >= 0 ? (1 + y) / 2 : (1 - y) / 2;
}

// ---------------------------------------------------------------- cutoffs

const isReg = (g: Game) => g.stage === 1 && g.week <= REG_LAST;
const hasTeams = (g: Game) => Boolean(g.home && g.away);

/** Games with markets (Nick, 2026-12-06): the current week and the next one, so in Week 8 both Week 8 and
 *  Week 9 games are open; after the advance it's Week 9 and Week 10. Regular season and playoffs only; a next
 *  week whose matchups aren't set yet (e.g. Wild Card before seeding) adds nothing. */
export function marketWeekGames(d: LeagueData): Game[] {
  const cur = d.season;
  if (cur.stage !== 1) return [];
  return d.games.filter((g) => g.stage === 1 && (g.week === cur.week || g.week === cur.week + 1) && hasTeams(g))
    .sort((a, b) => a.week - b.week);
}
/** A game counts as played at checkpoint c when it's final and its week is before c. */
const playedAt = (g: Game, c: number) => g.stage === 1 && g.final && hasTeams(g) && g.week < c;

const CP_NOW = 99;

function checkpointLabel(c: number) {
  if (c === 0) return "Preseason";
  if (c <= 18) return `Wk ${c}`;
  if (c === 19) return "WC";
  if (c === 20) return "Div";
  if (c === 21) return "Conf";
  return "SB";
}

/** Finished checkpoints (every game before week c final) plus "Now" if the current week is part-played. */
function checkpoints(d: LeagueData): Checkpoint[] {
  const s1 = d.games.filter((g) => g.stage === 1 && hasTeams(g));
  const out: Checkpoint[] = [{ c: 0, label: "Preseason" }];
  const marks = [...Array.from({ length: 18 }, (_, i) => i + 1), 19, 20, 21, 23];
  for (const c of marks) {
    const before = s1.filter((g) => g.week < c);
    const prevC = out[out.length - 1].c;
    const inWindow = s1.filter((g) => g.week >= prevC && g.week < c);
    if (!inWindow.length || !before.every((g) => g.final)) break;
    out.push({ c, label: checkpointLabel(c) });
  }
  const last = out[out.length - 1].c;
  if (s1.some((g) => g.final && g.week >= last)) out.push({ c: CP_NOW, label: "Now" });
  return out;
}

// ---------------------------------------------------------------- ratings

function ratings(d: LeagueData, c: number) {
  const ids = d.teams.map((t) => t.id);
  const avgOvr = d.teams.reduce((a, t) => a + t.ovr, 0) / Math.max(1, d.teams.length);
  const prior = new Map(d.teams.map((t) => [t.id, (t.ovr - avgOvr) * PTS_PER_OVR]));
  const games = d.games.filter((g) => playedAt(g, c));
  const r = new Map(prior);
  for (let it = 0; it < 25; it++) {
    const sum = new Map(ids.map((id) => [id, 0])), n = new Map(ids.map((id) => [id, 0]));
    for (const g of games) {
      const m = Math.max(-MARGIN_CAP, Math.min(MARGIN_CAP, g.hs - g.as));
      const neutral = g.week === 22;
      const hfa = neutral ? 0 : HFA;
      sum.set(g.home, sum.get(g.home)! + m - hfa + (r.get(g.away) || 0));
      sum.set(g.away, sum.get(g.away)! - m + hfa + (r.get(g.home) || 0));
      n.set(g.home, n.get(g.home)! + 1);
      n.set(g.away, n.get(g.away)! + 1);
    }
    for (const id of ids) r.set(id, (sum.get(id)! + PRIOR_GAMES * prior.get(id)!) / (n.get(id)! + PRIOR_GAMES));
  }
  return r;
}

const winProb = (r: Map<number, number>, home: number, away: number, neutral = false) =>
  phi(((r.get(home) || 0) - (r.get(away) || 0) + (neutral ? 0 : HFA)) / GAME_SD);

/** The per-game model: ratings as of checkpoint c, and the home side's chance in a game. `live`: a team is weakened in
 *  the weeks a starter is suspended (/suspendbet, suspensions.ts); only the live snapshot knows about it, so the price
 *  history before the suspension stays as it was. */
function gameModel(d: LeagueData, c: number, live: boolean) {
  const R = ratings(d, c);
  const susp = live ? suspensionPoints(d) : null;
  const lossOf = (t: number, week: number) => susp?.get(t)?.get(week) || 0;
  const gameP = (h: number, a: number, week: number, neutral = false) => !susp?.size ? winProb(R, h, a, neutral)
    : phi(((R.get(h) || 0) - lossOf(h, week) - (R.get(a) || 0) + lossOf(a, week) + (neutral ? 0 : HFA)) / GAME_SD);
  return { R, gameP };
}

/** The home side's chance in every unplayed regular-season game, as the live book has it (for the playoff calculator). */
export function homeWinChances(d: LeagueData): Map<number, number> {
  const { gameP } = gameModel(d, CP_NOW, true);
  return new Map(d.games.filter((g) => isReg(g) && hasTeams(g) && !g.final).map((g) => [g.id, gameP(g.home, g.away, g.week)]));
}

/** Preseason expected wins from the overall-based prior over the full schedule (sets the win-total lines). */
function preseasonWins(d: LeagueData) {
  const r = ratings(d, 0);
  const e = new Map(d.teams.map((t) => [t.id, 0]));
  for (const g of d.games) {
    if (!isReg(g) || !hasTeams(g)) continue;
    const p = winProb(r, g.home, g.away);
    e.set(g.home, e.get(g.home)! + p);
    e.set(g.away, e.get(g.away)! + 1 - p);
  }
  return e;
}

const half = (x: number) => Math.floor(x) + 0.5;
/** Regular-season games on a team's full schedule. */
const SCHEDULE_GAMES = 17;

/** d.winLines with this season's win-total lines added for every team that has none yet. A line is set once and
 *  never replaced (`saved`: the last sync's), since team overalls, and so the computed line, keep moving. None is set
 *  before a team's whole schedule is known, or once the regular season is over (it would be hindsight). */
export function freezeWinLines(d: LeagueData, saved: LeagueData["winLines"] = d.winLines): LeagueData["winLines"] {
  const year = String(d.season.year);
  const lines = { ...saved?.[year] };
  const reg = d.games.filter((g) => isReg(g) && hasTeams(g));
  if (d.season.stage < OFFSEASON_STAGE && reg.some((g) => !g.final) && d.teams.every((t) => t.ovr > 0)) {
    const exp = preseasonWins(d);
    for (const t of d.teams) {
      if (lines[String(t.id)] != null || reg.filter((g) => g.home === t.id || g.away === t.id).length < SCHEDULE_GAMES) continue;
      lines[String(t.id)] = half(exp.get(t.id)!);
    }
  }
  return Object.keys(lines).length ? { ...saved, [year]: lines } : saved;
}

// ---------------------------------------------------------------- players

type LeadKey = "py" | "ry" | "rcy" | "sk" | "int";
const LEADS: { key: LeadKey; title: string; unit: string }[] = [
  { key: "py", title: "Passing yards leader", unit: "pass yds" },
  { key: "ry", title: "Rushing yards leader", unit: "rush yds" },
  { key: "rcy", title: "Receiving yards leader", unit: "rec yds" },
  { key: "sk", title: "Sack leader", unit: "sacks" },
  { key: "int", title: "Interceptions leader", unit: "INT" },
];
const STAT_KEYS = ["py", "ptd", "pint", "ry", "rtd", "rfum", "rc", "rcy", "rctd", "tk", "sk", "int", "ff", "fr", "pd", "dtd", "sfty", "fga", "fgm", "xpm", "pnt20", "pntnet"] as const;
type S = Record<(typeof STAT_KEYS)[number], number>;

const passOf = (s: S) => s.py * 0.04 + s.ptd * 4 - s.pint * 2;
const scrimOf = (s: S) => s.ry * 0.1 + s.rtd * 6 + s.rcy * 0.1 + s.rctd * 6 + s.rc * 0.5 - s.rfum * 2;
const defScore = (s: S) => s.tk + s.sk * 8 + s.int * 10 + s.ff * 6 + s.fr * 4 + s.pd * 2.5 + s.dtd * 12 + s.sfty * 6;

// ---------------------------------------------------------------- awards (Nick, 2026-11-16)
// Madden's own awards: MVP and Coach of the Year for the whole league; every other award is
// given per conference: OPOY, DPOY, OROY, DROY, and a Player of the Year for every position
// (offensive line together, defensive line together, linebackers together, safeties together, none for FB or LS). EA's export doesn't carry the
// winners, so a commissioner enters each one on the Admin page (leagues.settings.awards) and the
// market settles on that. The formulas below only set the starting prices.
const OFF_POS = new Set(["QB", "HB", "FB", "WR", "TE"]);
const LB_POS = ["LOLB", "MLB", "ROLB", "LB", "SAM", "MIKE", "WILL"];
const DEF_POS = new Set(["LE", "RE", "LEDG", "REDG", "DT", "EDGE", ...LB_POS, "CB", "FS", "SS"]);  // Madden 27 spells the ends LEDG/REDG
const OL_POS = new Set(["LT", "LG", "C", "RG", "RT"]);
type StatCol = [keyof Totals, string];
const OFF_COLS: StatCol[] = [["py", "pass yds"], ["ptd", "pass TD"], ["ry", "rush yds"], ["rcy", "rec yds"], ["rtd", "rush TD"], ["rctd", "rec TD"]];
const DEF_COLS: StatCol[] = [["tk", "tkl"], ["sk", "sk"], ["int", "INT"]];
type AwardBase = {
  id: string; title: string; short: string; pos: Set<string>; rookie?: boolean; perConf: boolean; cat: "awards" | "posawards";
  lin: (s: S) => number;     // stat part (linear, so the simulation can scale the rest of the season by form)
  ovrW?: number;             // + overall × this (offensive line: no stats to go on)
  winW?: number;             // + team wins × this
  qbMult?: boolean;          // MVP voters lean QB
  formula: string; cols: StatCol[];
  posLabel?: string;         // who can win it, in words
};
const OFF_F = "0.04 per passing yard, 4 per passing TD, −2 per INT, 0.1 per rushing/receiving yard, 6 per rushing/receiving TD, 0.5 per catch, −2 per fumble";
const DEF_F = "tackles + 8 per sack + 10 per INT + 6 per forced fumble + 4 per recovery + 2.5 per pass defended + 12 per TD + 6 per safety";
const pos1 = (id: string, title: string, pos: string[], f: Partial<AwardBase> & Pick<AwardBase, "lin" | "formula" | "cols">): AwardBase =>
  ({ id, title: `${title} of the Year`, short: `${title} of the Year`, pos: new Set(pos), perConf: true, cat: "posawards", posLabel: title === "Safety" ? "FS/SS" : title === "Kicker" ? "K" : title === "Punter" ? "P" : title, ...f });
const offPos = { lin: scrimOf, formula: "0.1 per rushing/receiving yard, 6 per rushing/receiving TD, 0.5 per catch, −2 per fumble", cols: OFF_COLS.slice(2) };
const defPos = { lin: defScore, formula: DEF_F, cols: DEF_COLS };
const olPos = { lin: () => 0, ovrW: 1, winW: 0.5, formula: "overall rating + half a point per team win (EA's export has no blocking stats)", cols: [] as StatCol[] };
const AWARD_BASES: AwardBase[] = [
  { id: "mvp", title: "Most Valuable Player", short: "MVP", pos: OFF_POS, perConf: false, cat: "awards", lin: (s) => passOf(s) + scrimOf(s), qbMult: true, winW: 8, formula: `${OFF_F}; QBs ×${QB_MVP}, plus 8 per team win`, cols: OFF_COLS },
  { id: "opoy", title: "Offensive Player of the Year", short: "OPOY", pos: OFF_POS, perConf: true, cat: "awards", lin: (s) => passOf(s) * 0.7 + scrimOf(s), formula: OFF_F.replace("passing yard", "passing yard (passing ×0.7)"), cols: OFF_COLS },
  { id: "dpoy", title: "Defensive Player of the Year", short: "DPOY", pos: DEF_POS, perConf: true, cat: "awards", lin: defScore, formula: DEF_F, cols: DEF_COLS },
  { id: "oroy", title: "Offensive Rookie of the Year", short: "OROY", pos: OFF_POS, rookie: true, perConf: true, cat: "awards", lin: (s) => passOf(s) * 0.8 + scrimOf(s), formula: OFF_F.replace("passing yard", "passing yard (passing ×0.8)"), cols: OFF_COLS },
  { id: "droy", title: "Defensive Rookie of the Year", short: "DROY", pos: DEF_POS, rookie: true, perConf: true, cat: "awards", lin: defScore, formula: DEF_F, cols: DEF_COLS },
  pos1("qb", "QB", ["QB"], { lin: (s) => passOf(s) + scrimOf(s), winW: 3, formula: `${OFF_F}, plus 3 per team win`, cols: OFF_COLS.slice(0, 3) }),
  pos1("hb", "HB", ["HB"], offPos),
  pos1("wr", "WR", ["WR"], offPos),
  pos1("te", "TE", ["TE"], offPos),
  pos1("ol", "OL", ["LT", "LG", "C", "RG", "RT"], { ...olPos, posLabel: "LT/LG/C/RG/RT" }),
  pos1("dl", "DL", ["LEDG", "REDG", "LE", "RE", "EDGE", "DT"], { ...defPos, posLabel: "LEDG/REDG/DT" }),
  pos1("lb", "LB", LB_POS, defPos),
  pos1("cb", "CB", ["CB"], defPos),
  pos1("s", "Safety", ["FS", "SS"], defPos),
  pos1("k", "Kicker", ["K"], { lin: (s) => s.fgm * 5 - s.fga * 2 + s.xpm, formula: "3 per field goal made, −2 per miss, 1 per extra point", cols: [["fgm", "FG"], ["fga", "FGA"], ["xpm", "XP"]] }),
  pos1("p", "Punter", ["P"], { lin: (s) => s.pntnet * 0.05 + s.pnt20 * 2, formula: "0.05 per net punting yard, 2 per punt inside the 20", cols: [["pnt", "punts"], ["pnt20", "in 20"]] }),
];
export type AwardDef = AwardBase & { key: string; conf: string | null; fullTitle: string };

/** Every award market for this league: MVP, then each conference's awards (keys like award-opoy-afc, award-qb-nfc). */
export function awardDefs(d: Pick<LeagueData, "teams">): AwardDef[] {
  const confs = [...new Set(d.teams.map((t) => t.conference).filter(Boolean))].sort();
  const out: AwardDef[] = [];
  for (const b of AWARD_BASES) {
    if (!b.perConf) { out.push({ ...b, key: `award-${b.id}`, conf: null, fullTitle: b.short === b.title ? b.title : `${b.title} (${b.short})` }); continue; }
    for (const cf of confs) out.push({ ...b, key: `award-${b.id}-${cf.toLowerCase()}`, conf: cf, fullTitle: b.cat === "posawards" ? `${cf.toUpperCase()} ${b.title}` : `${cf.toUpperCase()} ${b.title} (${b.short})` });
  }
  return out;
}
const posText = (a: Pick<AwardBase, "pos" | "posLabel">) => a.posLabel ?? (a.pos === DEF_POS ? "defensive player" : [...a.pos].join("/"));
/** League-wide award keys from before 2026-11-16 (OPOY…DROY weren't split by conference). */
const LEGACY_AWARD = /^award-(opoy|dpoy|oroy|droy)$/;

type Cand = { id: number; team: number; pos: string; cur: S; rest: S };

// ---------------------------------------------------------------- one snapshot

type Snap = {
  team: Map<number, { po: number; div: number; seed1: number; conf: number; sb: number; wins: number; over: number }>;
  awards: Record<string, Map<number, number>>;
  leads: Record<LeadKey, Map<number, number>>;
  coy: Map<number, number>;           // team id → chance its coach wins
  games: Map<number, number>;         // game id → home win chance
  regDone: boolean;
};

function snapshot(d: LeagueData, c: number, sims: number, lines: Map<number, number>, expWins: Map<number, number>, now: boolean): Snap {
  const { R, gameP } = gameModel(d, c, now);
  const teams = d.teams;
  const idx = new Map(teams.map((t, i) => [t.id, i]));
  const N = teams.length;

  // regular season so far
  const baseW = new Float64Array(N);
  const played = new Int32Array(N);
  const rest: Game[] = [];
  for (const g of d.games) {
    if (!isReg(g) || !hasTeams(g)) continue;
    const h = idx.get(g.home), a = idx.get(g.away);
    if (h == null || a == null) continue;
    if (playedAt(g, c)) {
      played[h]++; played[a]++;
      if (g.hs > g.as) baseW[h] += 1; else if (g.as > g.hs) baseW[a] += 1; else { baseW[h] += 0.5; baseW[a] += 0.5; }
    } else rest.push(g);
  }
  const restP = rest.map((g) => gameP(g.home, g.away, g.week));
  const restH = rest.map((g) => idx.get(g.home)!), restA = rest.map((g) => idx.get(g.away)!);
  const regDone = rest.length === 0 && played.some((x) => x > 0);

  // exact seeds once the regular season is over (as of c)
  let fixedSeeds: Map<string, number[]> | null = null;
  if (regDone) {
    const dc = c >= CP_NOW ? d : { ...d, games: d.games.map((g) => (g.stage === 1 && g.week >= c ? { ...g, final: false } : g)) };
    const pic = playoffPicture(dc);
    fixedSeeds = new Map(Object.entries(pic.conf).map(([cf, seeds]) => [cf, seeds.slice(0, 7).map((s) => s.c.id)]));
    // Madden's Wild Card field wins over ours: a team it has in takes the lowest seed it left out, so it's priced
    const wc = new Set(d.games.filter((g) => g.stage === 1 && g.week === REG_LAST + 1 && hasTeams(g)).flatMap((g) => [g.home, g.away]));
    for (const [cf, seeds] of fixedSeeds) {
      const missing = teams.filter((t) => t.conference === cf && wc.has(t.id) && !seeds.includes(t.id)).map((t) => t.id);
      for (let k = seeds.length - 1; k > 0 && missing.length; k--) if (!wc.has(seeds[k])) seeds[k] = missing.pop()!;
    }
  }
  // real playoff results (as of c)
  const realPO = new Map<string, number>();
  for (const g of d.games) {
    if (g.stage !== 1 || g.week <= REG_LAST || !playedAt(g, c)) continue;
    realPO.set(`${g.week}:${Math.min(g.home, g.away)}:${Math.max(g.home, g.away)}`, g.hs > g.as ? g.home : g.away);
  }

  const confs = [...new Set(teams.map((t) => t.conference))].sort();
  const divsByConf = new Map(confs.map((cf) => [cf, [...new Set(teams.filter((t) => t.conference === cf).map((t) => t.division))].sort()]));
  const divTeams = new Map<string, number[]>();
  teams.forEach((t, i) => { if (!divTeams.has(t.division)) divTeams.set(t.division, []); divTeams.get(t.division)!.push(i); });

  // player candidates
  const players = new Map(d.players.map((p) => [p.id, p]));
  const playedIds = new Set(d.games.filter((g) => playedAt(g, c) && isReg(g)).map((g) => g.id));
  const totals = seasonTotals(d, (l) => playedIds.has(l.g));
  const remaining = new Int32Array(N);
  for (const g of rest) { remaining[idx.get(g.home)!]++; remaining[idx.get(g.away)!]++; }
  const cands: Cand[] = [];
  for (const [pid, t] of totals) {
    const p = players.get(pid);
    if (!p) continue;
    const ti = idx.get(t.team);
    const tp = ti == null ? 0 : played[ti];
    let left = ti == null ? 0 : remaining[ti];
    if (now) {
      if (p.team !== t.team) left = p.team && idx.has(p.team) ? remaining[idx.get(p.team)!] : 0;
      if (p.gone || p.team === 0 || p.ir) left = 0;
      else if (p.injury > 0) left = Math.max(0, left - p.injury);
      // suspended for some of his team's remaining games (/suspendbet): he won't add stats in those
      if (left > 0 && d.suspended) left = Math.max(0, left - rest.filter((g) => (g.home === p.team || g.away === p.team) && d.suspended![String(g.week)]?.includes(p.id)).length);
    }
    const cur = {} as S, restS = {} as S;
    for (const k of STAT_KEYS) {
      cur[k] = (t as Totals)[k] || 0;
      restS[k] = tp > 0 ? (cur[k] / tp) * left : 0;
    }
    cands.push({ id: pid, team: p.team && idx.has(p.team) && now ? p.team : t.team, pos: p.pos, cur, rest: restS });
  }
  // offensive linemen have no stat lines: every one on a team is a candidate (scored on overall)
  for (const p of d.players) {
    if (!OL_POS.has(p.pos) || totals.has(p.id) || p.gone || !idx.has(p.team)) continue;
    const z = Object.fromEntries(STAT_KEYS.map((k) => [k, 0])) as S;
    cands.push({ id: p.id, team: p.team, pos: p.pos, cur: z, rest: { ...z } });
  }
  const expected = (cd: Cand) => { const s = {} as S; for (const k of STAT_KEYS) s[k] = cd.cur[k] + cd.rest[k]; return s; };
  const expTeamW = (team: number) => { const i = idx.get(team); return i == null ? 0 : baseW[i] + remaining[i] / 2; };
  const defs = awardDefs(d);
  // in the offseason Madden has already counted this season's rookies a year
  const rookieYears = d.season.stage === 2 ? 1 : 0;
  const confOf = (team: number) => { const i = idx.get(team); return i == null ? "" : teams[i].conference; };
  const mult = (a: AwardDef, cd: Cand) => (a.qbMult && cd.pos === "QB" ? QB_MVP : 1);
  const baseOf = (a: AwardDef, cd: Cand) => (a.ovrW ? (players.get(cd.id)?.ovr || 0) * a.ovrW : 0);
  const awardCands = new Map<string, Cand[]>();
  for (const a of defs) {
    const pool = cands.filter((cd) => a.pos.has(cd.pos) && (!a.rookie || players.get(cd.id)?.yearsPro === rookieYears) && (!a.conf || confOf(cd.team) === a.conf));
    const scored = pool.map((cd) => ({ cd, s: a.lin(expected(cd)) * mult(a, cd) + baseOf(a, cd) + (a.winW || 0) * expTeamW(cd.team) })).filter((x) => x.s > 0);
    scored.sort((x, y) => y.s - x.s);
    awardCands.set(a.key, scored.slice(0, a.cat === "posawards" ? 15 : 25).map((x) => x.cd));
  }
  const leadCands = new Map<LeadKey, Cand[]>();
  for (const l of LEADS) {
    const scored = cands.map((cd) => ({ cd, s: cd.cur[l.key] + cd.rest[l.key] })).filter((x) => x.s > 0).sort((x, y) => y.s - x.s);
    leadCands.set(l.key, scored.slice(0, 20).map((x) => x.cd));
  }
  const candList = [...new Map([...awardCands.values(), ...leadCands.values()].flat().map((cd) => [cd.id, cd])).values()];
  const cPos = new Map(candList.map((cd, i) => [cd.id, i]));
  // Madden's Coach of the Year can go to any coach, CPU ones too
  const coyTeams = teams.map((t, i) => ({ t, i }));
  // per award: each contender's score so far, rest-of-season part (scaled by form) and fixed part
  const awardComp = new Map(defs.map((a) => [a.key, awardCands.get(a.key)!.map((cd) => {
    const m = mult(a, cd);
    return { k: cPos.get(cd.id)!, id: cd.id, cur: a.lin(cd.cur) * m + baseOf(a, cd), rest: a.lin(cd.rest) * m, winW: a.winW || 0, ti: idx.get(cd.team) };
  })]));
  // form spread: wide early (small samples), tighter as games pile up
  const formSd = candList.map((cd) => { const ti = idx.get(cd.team); const tp = ti == null ? 0 : played[ti]; return 0.2 + 0.5 / (1 + tp / 3); });
  const leadIdx = new Map(LEADS.map((l) => [l.key, leadCands.get(l.key)!.map((cd) => cPos.get(cd.id)!)]));

  // counters
  const cnt = { po: new Float64Array(N), div: new Float64Array(N), seed1: new Float64Array(N), conf: new Float64Array(N), sb: new Float64Array(N), wins: new Float64Array(N), over: new Float64Array(N) };
  const awardCnt = Object.fromEntries(defs.map((a) => [a.key, new Map<number, number>()])) as Record<string, Map<number, number>>;
  const leadCnt = Object.fromEntries(LEADS.map((l) => [l.key, new Map<number, number>()])) as Record<LeadKey, Map<number, number>>;
  const coyCnt = new Map<number, number>();
  const inc = (m: Map<number, number>, k: number) => m.set(k, (m.get(k) || 0) + 1);

  const rand = rng(0x5eed ^ (c * 7919) ^ (sims * 31));
  const gauss = gaussFrom(rand);
  const W = new Float64Array(N);
  const form = new Float64Array(candList.length);
  const tb = new Float64Array(N);
  const ratingArr = teams.map((t) => R.get(t.id) || 0);

  const playGame = (week: number, hi: number, ai: number, neutral: boolean) => {
    const h = teams[hi].id, a = teams[ai].id;
    const real = realPO.get(`${week}:${Math.min(h, a)}:${Math.max(h, a)}`);
    if (real != null) return real === h ? hi : ai;
    return rand() < gameP(h, a, week, neutral) ? hi : ai;
  };

  for (let s = 0; s < sims; s++) {
    W.set(baseW);
    for (let k = 0; k < rest.length; k++) { if (rand() < restP[k]) W[restH[k]]++; else W[restA[k]]++; }
    for (let i = 0; i < N; i++) {
      cnt.wins[i] += W[i];
      if (W[i] > (lines.get(teams[i].id) ?? 99)) cnt.over[i]++;
      tb[i] = W[i] + ratingArr[i] * 0.004 + rand() * 0.002;
    }
    // seeds
    const champs: number[] = [];
    for (const cf of confs) {
      let seeds: number[];
      if (fixedSeeds) seeds = (fixedSeeds.get(cf) || []).map((id) => idx.get(id)!);
      else {
        const winners = divsByConf.get(cf)!.map((dv) => divTeams.get(dv)!.reduce((b, i) => (tb[i] > tb[b] ? i : b)));
        winners.sort((x, y) => tb[y] - tb[x]);
        const others = teams.map((_, i) => i).filter((i) => teams[i].conference === cf && !winners.includes(i)).sort((x, y) => tb[y] - tb[x]);
        seeds = [...winners, ...others.slice(0, 3)];
      }
      seeds.forEach((i, k) => { cnt.po[i]++; if (k < 4) cnt.div[i]++; if (k === 0) cnt.seed1[i]++; });
      // bracket
      if (seeds.length < 7) { champs.push(seeds[0]); continue; }
      const seedOf = new Map(seeds.map((i, k) => [i, k]));
      const bySeed = (arr: number[]) => arr.sort((x, y) => seedOf.get(x)! - seedOf.get(y)!);
      const wc = [playGame(18, seeds[1], seeds[6], false), playGame(18, seeds[2], seeds[5], false), playGame(18, seeds[3], seeds[4], false)];
      const r2 = bySeed([seeds[0], ...wc]);
      const dv = [playGame(19, r2[0], r2[3], false), playGame(19, r2[1], r2[2], false)];
      const r3 = bySeed(dv);
      const ch = playGame(20, r3[0], r3[1], false);
      cnt.conf[ch]++;
      champs.push(ch);
    }
    if (champs.length === 2) cnt.sb[playGame(22, champs[0], champs[1], true)]++;

    // players: every score is linear in the stats, so each candidate's
    // components are precomputed (so far + rest of season) and scaled by form.
    for (let k = 0; k < candList.length; k++) form[k] = Math.max(0, 1 + formSd[k] * gauss());
    for (const a of defs) {
      let best = -1, bestS = -Infinity;
      for (const c of awardComp.get(a.key)!) {
        let sc = c.cur + c.rest * form[c.k] + (c.ti == null ? 0 : W[c.ti]) * c.winW;
        // Madden's vote stays uncertain until it's announced, even after the last game
        sc *= 1 + 0.06 * gauss();
        if (sc > bestS) { bestS = sc; best = c.id; }
      }
      if (best >= 0) inc(awardCnt[a.key], best);
    }
    for (const l of LEADS) {
      let best = -1, bestS = -Infinity;
      for (const k of leadIdx.get(l.key)!) {
        const cd = candList[k];
        const v = cd.cur[l.key] + cd.rest[l.key] * form[k];
        if (v > bestS) { bestS = v; best = cd.id; }
      }
      if (best >= 0) inc(leadCnt[l.key], best);
    }
    if (coyTeams.length) {
      let best = -1, bestS = -Infinity;
      for (const { t, i } of coyTeams) {
        // wins above the preseason line, with voter noise (Madden's vote isn't in the export)
        const sc = W[i] - (expWins.get(t.id) || 0) + 0.8 * gauss() + ratingArr[i] * 1e-4;
        if (sc > bestS) { bestS = sc; best = t.id; }
      }
      inc(coyCnt, best);
    }
  }

  const team = new Map(teams.map((t, i) => [t.id, {
    po: cnt.po[i] / sims, div: cnt.div[i] / sims, seed1: cnt.seed1[i] / sims, conf: cnt.conf[i] / sims, sb: cnt.sb[i] / sims,
    wins: cnt.wins[i] / sims, over: cnt.over[i] / sims,
  }]));
  const norm = (m: Map<number, number>) => new Map([...m].map(([k, v]) => [k, v / sims]));
  const games = new Map<number, number>();
  for (const g of d.games) {
    if (g.stage !== 1 || !hasTeams(g)) continue;
    games.set(g.id, gameP(g.home, g.away, g.week, g.week === 22));
  }
  return {
    team,
    awards: Object.fromEntries(defs.map((a) => [a.key, norm(awardCnt[a.key])])) as Snap["awards"],
    leads: Object.fromEntries(LEADS.map((l) => [l.key, norm(leadCnt[l.key])])) as Snap["leads"],
    coy: norm(coyCnt),
    games,
    regDone,
  };
}

// ---------------------------------------------------------------- the book

// Keyed by the data file's build time (the loader hands out a fresh object every
// minute even when nothing changed), a few leagues at a time.
const cache = new Map<string, MarketBook>();

/** A game an admin forced with /set (or marked a disconnect, Nick 2026-11-19): no trading, every stake comes back. */
export const DC_STATUS = "Disconnect (admin): void, every stake comes back";
export const FORCED_STATUS = "Forced result (admin): void, every stake comes back";

/** Everything the book depends on. Same key = same book (the simulation's random numbers are seeded). */
export function marketBookKey(d: LeagueData): string {
  // /set changes these without a new data file (and a load can miss them), and the book closes those games
  const off = d.games.filter((g) => g.forced || g.disconnect).map((g) => `${g.id}${g.disconnect ? "d" : "f"}`).join(",");
  return `${off}|${JSON.stringify(d.winLines?.[String(d.season.year)] || {})}|${d.builtAt}|${d.pulledAt}|${d.players.length}|${d.games.length}|${d.teams.map((t) => t.id).join(",")}|${JSON.stringify(d.awardResults || {})}|${JSON.stringify(d.suspended || {})}|${d.propCal?.updatedAt || ""}`;
}

function remember(key: string, book: MarketBook) {
  cache.set(key, book);
  while (cache.size > 6) cache.delete(cache.keys().next().value!);
}

export function marketBook(d: LeagueData): MarketBook {
  const key = marketBookKey(d);
  const hit = cache.get(key);
  if (hit) return hit;
  const book = buildBook(d);
  remember(key, book);
  return book;
}

/** Whether this instance already holds the book for this data (no simulation needed). */
export const hasMarketBook = (d: LeagueData) => cache.has(marketBookKey(d));
/** Seed this instance's cache with a book built elsewhere for the same data (marketBookCache.ts). */
export function primeMarketBook(d: LeagueData, book: MarketBook) { remember(marketBookKey(d), book); }


const tname = (t: Team) => `${t.city} ${t.name}`;
const pname = (p: Player | undefined) => (p ? `${p.first} ${p.last}` : "Unknown player");

function buildBook(d: LeagueData): MarketBook {
  const cps = checkpoints(d);
  const exp0 = preseasonWins(d);
  // the saved lines (freezeWinLines); a team without one shows today's figure, which nothing trades or settles on
  const saved = d.winLines?.[String(d.season.year)] ?? {};
  const lines = new Map([...exp0].map(([id, w]) => [id, saved[String(id)] ?? half(w)]));
  const snaps = cps.map((cp, i) => snapshot(d, cp.c, i === cps.length - 1 ? SIMS_NOW : SIMS_HISTORY, lines, exp0, cp.c === CP_NOW || i === cps.length - 1));
  const prevIdx = snaps.length - 2;
  const teamsById = new Map(d.teams.map((t) => [t.id, t]));
  const players = new Map(d.players.map((p) => [p.id, p]));
  const games = d.games;

  const regGames = games.filter((g) => isReg(g) && hasTeams(g));
  const regDone = regGames.length > 0 && regGames.every((g) => g.final);
  const regRecord = (id: number) => {
    const r = { w: 0, l: 0, t: 0, left: 0 };
    for (const g of regGames) {
      if (g.home !== id && g.away !== id) continue;
      if (!g.final) { r.left++; continue; }
      const mine = g.home === id ? g.hs : g.as, theirs = g.home === id ? g.as : g.hs;
      if (mine > theirs) r.w++; else if (mine < theirs) r.l++; else r.t++;
    }
    return r;
  };
  const poGame = (week: number, pred?: (g: Game) => boolean) => games.find((g) => g.stage === 1 && g.week === week && hasTeams(g) && (!pred || pred(g)));
  const winnerOf = (g: Game | undefined) => (g && g.final ? (g.hs > g.as ? g.home : g.away) : 0);
  // playoff losers so far = out of the postseason markets
  const poLosers = new Set<number>();
  for (const g of games) if (g.stage === 1 && g.week > REG_LAST && g.final && hasTeams(g)) poLosers.add(g.hs > g.as ? g.away : g.home);
  // our tiebreakers can differ from Madden's seeding: nobody is out on seeding until its playoff matchups are in the data,
  // and a team it has put in one is in
  const inPlayoffs = games.filter((g) => g.stage === 1 && g.week > REG_LAST && hasTeams(g)).flatMap((g) => [g.home, g.away]);
  const seeded = regDone && inPlayoffs.length
    ? new Set([...inPlayoffs, ...Object.values(playoffPicture(d).conf).flatMap((s) => s.slice(0, 7).map((x) => x.c.id))]) : null;
  // until then a team we don't seed is priced as out though Madden may have it in: no trading on the champion markets
  const pauseForMatchups = (m: Market) => { if (regDone && !inPlayoffs.length) { m.closed = true; m.status = "Paused until the playoff matchups are in"; } };

  const series = (get: (s: Snap) => number | undefined) => snaps.map((s) => { const v = get(s); return v == null ? null : v; });
  const mk = (id: string, label: string, hist: (number | null)[], extra: Partial<Outcome> = {}): Outcome => {
    const p = hist[hist.length - 1] ?? 0;
    const prev = prevIdx >= 0 ? hist[prevIdx] ?? null : null;
    return { id, label, p, prev, history: hist, state: "open", ...extra };
  };
  const teamOutcome = (t: Team, get: (s: Snap) => number | undefined, sub?: string) =>
    mk(String(t.id), tname(t), series(get), { team: t.id, sub: sub ?? (t.user || "CPU") });
  const settle = (m: Market, winners: Set<string>) => {
    m.settled = true;
    m.status = "Settled";
    for (const o of m.outcomes) { o.state = winners.has(o.id) ? "won" : "lost"; o.p = o.state === "won" ? 1 : 0; }
  };
  const sortOutcomes = (m: Market) => m.outcomes.sort((a, b) => (b.state === "won" ? 1 : 0) - (a.state === "won" ? 1 : 0) || (a.state === "lost" ? 1 : 0) - (b.state === "lost" ? 1 : 0) || b.p - a.p || a.label.localeCompare(b.label));

  const markets: Market[] = [];
  const confs = [...new Set(d.teams.map((t) => t.conference))].sort();
  const confShort = (cf: string) => cf.toUpperCase();
  const regRule = "Settles when the last regular-season game is final.";
  const modelRule = "Prices start from CFM Manager's season simulation and move with members' bets.";

  // ---- this week's and next week's games
  const cur = d.season;
  const weekGames = marketWeekGames(d);
  for (const g of weekGames) {
    const h = teamsById.get(g.home), a = teamsById.get(g.away);
    if (!h || !a) continue;
    const hp = series((s) => s.games.get(g.id));
    const m: Market = {
      key: `game-${g.id}`, gameId: g.id, cat: "games", title: `${a.name} at ${h.name}`, subtitle: `${weekTitle(d, g.stage, g.week)} · who wins?`, kind: "exclusive",
      settled: false, status: g.final ? "Settled" : "Open until kickoff",
      rules: `Settles on the final score of ${a.city} ${a.name} at ${h.city} ${h.name}; a tie is void and every stake comes back. Trading stops at the kickoff time set for the game, or as soon as EA reports it played (checked live on every trade). ${g.week === 22 ? "Neutral site." : "Home field is worth about 1.5 points in the model."} ${modelRule}`,
      outcomes: [
        mk(String(a.id), tname(a), hp.map((x) => (x == null ? null : 1 - x)), { team: a.id, sub: a.user || "CPU" }),
        mk(String(h.id), tname(h), hp, { team: h.id, sub: h.user || "CPU" }),
      ],
    };
    if (g.forced || g.disconnect) { m.closed = true; m.forced = true; m.status = g.disconnect ? DC_STATUS : FORCED_STATUS; }
    else if (g.final && g.hs === g.as) { m.closed = true; m.status = "Tie: void, every stake comes back"; }
    else if (g.final) settle(m, new Set([String(g.hs > g.as ? g.home : g.away)]));
    markets.push(m);
  }

  // ---- per-game player props for the same games
  if (cur.stage === 1) {
    const props = [...new Set(weekGames.map((g) => g.week))]
      .flatMap((w) => propMarkets(d, weekGames.filter((g) => g.week === w), weekTitle(d, 1, w)));
    for (const m of props) {
      const fg = weekGames.find((g) => g.id === m.gameId);
      if (!fg?.forced && !fg?.disconnect) continue;
      Object.assign(m, { closed: true, forced: true, settled: false, status: fg.disconnect ? DC_STATUS : FORCED_STATUS });
      for (const o of m.outcomes) o.state = "open";
    }
    const nCp = snaps.length;
    for (const m of props) for (const o of m.outcomes) o.history = [...Array(nCp - 1).fill(null), o.p];
    markets.push(...props);
  }

  // ---- Super Bowl
  {
    const sbG = poGame(22);
    const m: Market = {
      key: "sb", cat: "champion", title: `Super Bowl ${d.season.year} champion`, subtitle: "Who lifts the trophy?", kind: "exclusive",
      settled: false, status: "Open", rules: `Settles on the winner of the Super Bowl. ${modelRule}`,
      outcomes: d.teams.map((t) => teamOutcome(t, (s) => s.team.get(t.id)?.sb)),
    };
    const w = winnerOf(sbG);
    if (w) settle(m, new Set([String(w)]));
    else for (const o of m.outcomes) if (poLosers.has(o.team!) || (seeded && !seeded.has(o.team!))) { o.state = "lost"; o.p = 0; }
    pauseForMatchups(m);
    markets.push(m);
  }

  // ---- conference champions
  for (const cf of confs) {
    const m: Market = {
      key: `conf-${cf.toLowerCase()}`, cat: "conference", title: `${confShort(cf)} champion`, subtitle: `Wins the ${confShort(cf)} Championship Game`, kind: "exclusive",
      settled: false, status: "Open", rules: `Settles on the winner of the ${confShort(cf)} Championship Game. ${modelRule}`,
      outcomes: d.teams.filter((t) => t.conference === cf).map((t) => teamOutcome(t, (s) => s.team.get(t.id)?.conf)),
    };
    const g = poGame(20, (x) => teamsById.get(x.home)?.conference === cf);
    const w = winnerOf(g);
    if (w) settle(m, new Set([String(w)]));
    else for (const o of m.outcomes) if (poLosers.has(o.team!) || (seeded && !seeded.has(o.team!))) { o.state = "lost"; o.p = 0; }
    pauseForMatchups(m);
    markets.push(m);
  }

  // ---- divisions, playoffs, #1 seed, win totals
  const pic = regDone ? playoffPicture(d) : null;
  const divs = [...new Set(d.teams.map((t) => t.division))].sort();
  for (const dv of divs) {
    const ts = d.teams.filter((t) => t.division === dv);
    const m: Market = {
      key: `div-${dv.toLowerCase().replace(/\s+/g, "-")}`, cat: "division", title: `${dv} winner`, subtitle: "Division title, NFL tiebreakers", kind: "exclusive",
      settled: false, status: regDone ? "Settled" : "Closes after Week 18", rules: `Settles on the ${dv} winner using the NFL's tiebreaking procedures (same as the Playoffs page). ${regRule} ${modelRule}`,
      outcomes: ts.map((t) => teamOutcome(t, (s) => s.team.get(t.id)?.div)),
    };
    if (pic) {
      const winner = pic.divRows.get(dv)?.[0]?.c.id;
      if (winner) settle(m, new Set([String(winner)]));
    }
    markets.push(m);

    const wm: Market = {
      key: `wins-${dv.toLowerCase().replace(/\s+/g, "-")}`, cat: "wins", title: `${dv} win totals`, subtitle: "Over the preseason line? Each team is its own yes/no", kind: "independent",
      settled: false, status: regDone ? "Settled" : "Open", rules: `Each line is set once a season from team overall and schedule, saved, and never moves. Yes wins if the team finishes the regular season with more wins than the line (ties count half). Each team settles when its last regular-season game is final. ${modelRule}`,
      outcomes: ts.map((t) => { const r = regRecord(t.id); return teamOutcome(t, (s) => s.team.get(t.id)?.over, `Over ${lines.get(t.id)} wins · ${r.w}-${r.l}${r.t ? `-${r.t}` : ""} now`); }),
    };
    for (const o of wm.outcomes) {
      const r = regRecord(o.team!);
      const wins = r.w + r.t / 2, left = r.left;
      const line = saved[String(o.team)];
      if (line == null) continue;
      if (left === 0 || wins > line || wins + left < line) { o.state = wins > line ? "won" : "lost"; o.p = o.state === "won" ? 1 : 0; }
    }
    if (wm.outcomes.every((o) => o.state !== "open")) { wm.settled = true; wm.status = "Settled"; }
    else if (ts.some((t) => saved[String(t.id)] == null)) {
      wm.closed = true;
      wm.status = regDone ? "Closed: no line was saved for this season, so it doesn't settle" : "Closed until the next league sync saves the lines";
    }
    markets.push(wm);
  }
  for (const cf of confs) {
    const ts = d.teams.filter((t) => t.conference === cf);
    const po: Market = {
      key: `po-${cf.toLowerCase()}`, cat: "playoffs", title: `${confShort(cf)} playoff teams`, subtitle: "Makes the 7-team field? Each team is its own yes/no", kind: "independent",
      settled: false, status: regDone ? "Settled" : "Closes after Week 18", rules: `Yes wins if the team is one of the 7 ${confShort(cf)} playoff seeds (NFL tiebreakers). ${regRule} ${modelRule}`,
      outcomes: ts.map((t) => teamOutcome(t, (s) => s.team.get(t.id)?.po)),
    };
    const s1: Market = {
      key: `seed1-${cf.toLowerCase()}`, cat: "playoffs", title: `${confShort(cf)} #1 seed`, subtitle: "First-round bye and home field", kind: "exclusive",
      settled: false, status: regDone ? "Settled" : "Closes after Week 18", rules: `Settles on the ${confShort(cf)}'s #1 playoff seed (NFL tiebreakers). ${regRule} ${modelRule}`,
      outcomes: ts.map((t) => teamOutcome(t, (s) => s.team.get(t.id)?.seed1)),
    };
    if (pic) {
      const seeds = (pic.conf[cf] || []).slice(0, 7).map((s) => String(s.c.id));
      settle(po, new Set(seeds));
      settle(s1, new Set(seeds.slice(0, 1)));
    }
    markets.push(po, s1);
  }

  // ---- awards and leaders
  const playerOutcomes = (get: (s: Snap) => Map<number, number>, subOf: (p: Player | undefined) => string) => {
    const ids = new Set<number>();
    for (const s of snaps) for (const [id, v] of get(s)) if (v > 0) ids.add(id);
    return [...ids].map((id) => {
      const p = players.get(id);
      return mk(String(id), pname(p), series((s) => { const m = get(s); return m.size ? (m.get(id) ?? 0) : undefined; }), { player: id, team: p?.team || undefined, sub: subOf(p) });
    });
  };
  const totalsNow = seasonTotals(d);
  const subFor = (p: Player | undefined, keys: [keyof Totals, string][]) => {
    if (!p) return "";
    const t = totalsNow.get(p.id);
    const team = teamsById.get(p.team);
    const stat = t ? keys.filter(([k]) => t[k]).map(([k, l]) => `${t[k]} ${l}`).join(" · ") : "";
    return [`${p.pos}${team ? ` · ${team.abbr}` : ""}`, stat].filter(Boolean).join(" · ");
  };
  // Settled only on Madden's own winner, entered by a commissioner (d.awardResults, from
  // leagues.settings.awards). Betting stops when the regular season ends.
  const results = d.awardResults || {};
  const awardRule = (what: string) => `Settles on Madden's in-game ${what}, which a commissioner enters on the Admin page once Madden hands it out (EA's export doesn't include awards). Betting closes when the last regular-season game is final.`;
  const extraPlayer = (id: string, len: number): Outcome | null => {
    const p = players.get(Number(id));
    if (!p) return null;
    const t = teamsById.get(p.team);
    return { id, label: pname(p), sub: `${p.pos}${t ? ` · ${t.abbr}` : ""}`, team: p.team || undefined, player: p.id, p: 0, prev: null, history: Array(len).fill(null), state: "open" };
  };
  const finishAward = (m: Market, winner: string | undefined, make: (id: string, len: number) => Outcome | null) => {
    if (winner) {
      if (!m.outcomes.some((o) => o.id === winner)) { const o = make(winner, snaps.length); if (o) m.outcomes.push(o); }
      settle(m, new Set([winner]));
      m.status = "Settled: Madden's winner";
    } else if (regDone) { m.closed = true; m.status = "Closed: waiting for Madden's winner"; }
  };
  for (const a of awardDefs(d)) {
    const m: Market = {
      key: a.key, cat: a.cat, title: a.fullTitle,
      subtitle: [a.conf ? `${a.conf.toUpperCase()} players` : "Whole league", a.cat === "posawards" ? posText(a) : `${a.pos === DEF_POS ? "defense" : "offense"}${a.rookie ? ", rookies only" : ""}`].join(" · "),
      kind: "exclusive", settled: false, status: regDone ? "Closed" : "Closes after Week 18",
      rules: `${awardRule(`${a.fullTitle} winner`)} Any ${a.rookie ? "rookie " : ""}${posText(a)}${a.conf ? ` on an ${a.conf.toUpperCase()} team` : ""} can be bet on. Starting prices come from CFM Manager's simulation scoring regular-season stats: ${a.formula}. ${modelRule}`,
      outcomes: playerOutcomes((s) => s.awards[a.key] || new Map(), (p) => subFor(p, a.cols)),
    };
    finishAward(m, results[a.key], extraPlayer);
    if (m.outcomes.length) markets.push(m);
  }
  {
    const ids = new Set<number>();
    for (const s of snaps) for (const [id, v] of s.coy) if (v > 0) ids.add(id);
    const m: Market = {
      key: "award-coy", cat: "awards", title: "Coach of the Year", subtitle: "Whole league · any team's coach", kind: "exclusive",
      settled: false, status: regDone ? "Closed" : "Closes after Week 18",
      rules: `${awardRule("Coach of the Year")} Bet on a team: it wins if that team's coach takes the award. Starting prices favour teams beating their preseason win total line by the most. ${modelRule}`,
      outcomes: [...ids].map((id) => { const t = teamsById.get(id)!; return mk(String(id), t.user || tname(t), series((s) => s.coy.get(id) ?? 0), { team: id, sub: `${t.user ? tname(t) : "CPU"} · line ${lines.get(id)}` }); }),
    };
    finishAward(m, results["award-coy"], (id, len) => { const t = teamsById.get(Number(id)); return t ? { id, label: t.user || tname(t), sub: tname(t), team: t.id, p: 0, prev: null, history: Array(len).fill(null), state: "open" } : null; });
    if (m.outcomes.length) markets.push(m);
  }
  // a final game's stats can arrive after its score: no leader until every one is in (a forced game has none)
  const noStats = regGames.filter((g) => !g.forced && !hasBoxScore(d, g.id));
  const abbr = (id: number) => teamsById.get(id)?.abbr ?? "?";
  const waiting = `Closed: waiting for the box score${noStats.length === 1 ? "" : "s"} of ${noStats.slice(0, 3).map((g) => `Week ${g.week + 1} ${abbr(g.away)} @ ${abbr(g.home)}`).join(", ")}${noStats.length > 3 ? ` and ${noStats.length - 3} more` : ""}`;
  for (const l of LEADS) {
    const m: Market = {
      key: `lead-${l.key}`, cat: "leaders", title: l.title, subtitle: "Regular-season total", kind: "exclusive",
      settled: false, status: regDone ? "Settled" : "Closes after Week 18",
      rules: `Settles on the league leader in regular-season ${l.unit} (same numbers as the Leaders page), once every game's box score is in. Ties: the first listed wins. ${modelRule}`,
      outcomes: playerOutcomes((s) => s.leads[l.key], (p) => subFor(p, [[l.key, l.unit]])),
    };
    if (regDone && noStats.length) { m.closed = true; m.status = waiting; }
    else if (regDone) {
      let best: Outcome | null = null, bv = -1;
      for (const o of m.outcomes) { const v = totalsNow.get(Number(o.id))?.[l.key] || 0; if (v > bv) { bv = v; best = o; } }
      settle(m, new Set(best ? [best.id] : []));
    }
    if (m.outcomes.length) markets.push(m);
  }

  for (const m of markets) {
    for (const o of m.outcomes) if (o.state !== "open") o.history[o.history.length - 1] = o.p;
    if (m.cat !== "props") sortOutcomes(m); // props stay grouped by player
  }
  return {
    markets,
    checkpoints: cps,
    sinceLabel: prevIdx >= 0 ? labelLong(cps[prevIdx]) : null,
    season: d.season.year,
    asOfTitle: `${d.season.year} ${d.season.title}`,
  };
}

function labelLong(cp: Checkpoint) {
  if (cp.c === 0) return "preseason";
  if (cp.c <= 18) return `Week ${cp.c}`;
  return ({ 19: "the Wild Card round", 20: "the Divisional round", 21: "the Conference round", 23: "the Super Bowl" } as Record<number, string>)[cp.c] || cp.label;
}


// ---------------------------------------------------------------- awards: any player (Nick, 2026-11-14)
// Award markets list the simulation's contenders, but any eligible player can be bet on. A player
// who isn't listed is added as his own outcome at a small starting chance (AWARD_EXTRA_P) the
// first time someone looks him up or bets on him; once bet on, his pool keeps him in the market.
export const AWARD_EXTRA_P = 0.002;
/** A player award (any player can be bet on); Coach of the Year is on teams. */
export const isAwardMarket = (key: string) => /^award-[a-z]+(-[a-z]+)?$/.test(key) && key !== "award-coy";
export const awardDef = (d: Pick<LeagueData, "teams">, key: string) => awardDefs(d).find((a) => a.key === key);

/** Can this player win the award? On a team in the award's conference, at its position(s), a rookie for the ROY awards. */
export function awardEligible(d: LeagueData, marketKey: string, p: Player | undefined): boolean {
  const a = awardDef(d, marketKey);
  if (!a || !p || p.team === 0 || p.gone) return false;
  if (a.rookie && p.yearsPro !== 0) return false;
  if (a.conf && d.teams.find((t) => t.id === p.team)?.conference !== a.conf) return false;
  return a.pos.has(p.pos);
}

/** Who can win it, in words: "a rookie QB/HB/FB/WR/TE on an AFC team". */
export function awardWho(d: Pick<LeagueData, "teams">, key: string) {
  const a = awardDef(d, key);
  return a ? `${a.rookie ? "a rookie " : "a "}${posText(a)}${a.conf ? ` on an ${a.conf.toUpperCase()} team` : " on a team"}` : "an eligible player";
}

/** Who a commissioner can pick as an award's winner (Admin page). Looser than betting: by the time
 *  Madden hands awards out the league may be in the offseason, where rookies already count a year
 *  and players have moved or retired, so the conference comes from the team he played for this
 *  season and last year's rookies count. Most likely winners first. */
export function awardChoices(d: LeagueData, book: MarketBook, key: string, limit = 80): { id: string; label: string }[] {
  const teams = new Map(d.teams.map((t) => [t.id, t]));
  const m = book.markets.find((x) => x.key === key);
  const chance = new Map((m?.outcomes || []).map((o) => [o.id, o.p]));
  if (key === "award-coy") {
    return d.teams.map((t) => ({ id: String(t.id), label: `${tname(t)}${t.user ? ` (${t.user})` : " (CPU)"}`, p: chance.get(String(t.id)) ?? -1 }))
      .sort((a, b) => b.p - a.p || a.label.localeCompare(b.label)).map(({ id, label }) => ({ id, label }));
  }
  const a = awardDef(d, key);
  if (!a) return [];
  const played = seasonTotals(d);
  const off = d.season.stage === 2;
  const out: { id: string; label: string; s: number }[] = [];
  for (const p of d.players) {
    if (!a.pos.has(p.pos)) continue;
    if (a.rookie && !(p.yearsPro === 0 || (off && p.yearsPro === 1 && played.has(p.id)))) continue;
    const team = teams.get(played.get(p.id)?.team || p.team);
    if (a.conf && team?.conference !== a.conf) continue;
    const c = chance.get(String(p.id));
    out.push({ id: String(p.id), label: `${pname(p)} · ${p.pos}${team ? ` · ${team.abbr}` : ""}`, s: (c ?? -1) * 1000 + (played.has(p.id) ? 100 : 0) + p.ovr });
  }
  return out.sort((x, y) => y.s - x.s).slice(0, limit).map(({ id, label }) => ({ id, label }));
}

/** Old league-wide OPOY/DPOY/OROY/DROY bets: an outcome wins if he won it in either conference
 *  (null until both conferences' winners are in). */
export function legacyAwardResult(book: MarketBook, key: string, outcome: string): "won" | "lost" | null {
  const lm = LEGACY_AWARD.exec(key);
  if (!lm) return null;
  const ms = book.markets.filter((m) => m.key.startsWith(`award-${lm[1]}-`));
  if (!ms.length || !ms.every((m) => m.settled)) return null;
  return ms.some((m) => m.outcomes.some((o) => o.id === outcome && o.state === "won")) ? "won" : "lost";
}
/** The winners of an old league-wide award key, once both conferences' winners are entered. */
export function legacyAwardWinners(d: LeagueData, key: string): Set<string> | null {
  const lm = LEGACY_AWARD.exec(key);
  if (!lm) return null;
  const keys = awardDefs(d).filter((a) => a.id === lm[1]).map((a) => a.key);
  const w = keys.map((k) => d.awardResults?.[k]);
  return keys.length && w.every(Boolean) ? new Set(w as string[]) : null;
}
export const LEGACY_AWARD_KEYS = ["award-opoy", "award-dpoy", "award-oroy", "award-droy"];

/** Eligible players for an award whose name matches the search (best matches first, at most `limit`). */
export function searchAwardPlayers(d: LeagueData, marketKey: string, query: string, limit = 10): Player[] {
  const q = query.toLowerCase().replace(/[^a-z0-9 ]/g, "").trim();
  if (!q) return [];
  const words = q.split(/\s+/);
  const scored: { p: Player; s: number }[] = [];
  for (const p of d.players) {
    if (!awardEligible(d, marketKey, p)) continue;
    const name = `${p.first} ${p.last}`.toLowerCase().replace(/[^a-z0-9 ]/g, "");
    if (!words.every((w) => name.includes(w))) continue;
    scored.push({ p, s: (name === q ? 100 : 0) + (p.last.toLowerCase() === q ? 50 : 0) + p.ovr / 10 });
  }
  return scored.sort((a, b) => b.s - a.s).slice(0, limit).map((x) => x.p);
}

/** The book with these unlisted players added to their award markets ([market key, player id] pairs). */
export function withAwardPlayers(book: MarketBook, d: LeagueData, want: Iterable<[string, string]>): MarketBook {
  const add = new Map<string, Set<string>>();
  for (const [k, o] of want) if (isAwardMarket(k)) { if (!add.has(k)) add.set(k, new Set()); add.get(k)!.add(o); }
  if (!add.size) return book;
  const players = new Map(d.players.map((p) => [String(p.id), p]));
  const teams = new Map(d.teams.map((t) => [t.id, t]));
  return {
    ...book,
    markets: book.markets.map((m) => {
      const ids = add.get(m.key);
      if (!ids) return m;
      const have = new Set(m.outcomes.map((o) => o.id));
      const len = m.outcomes[0]?.history.length || 1;
      const extra: Outcome[] = [];
      for (const id of ids) {
        const p = players.get(id);
        if (have.has(id) || !awardEligible(d, m.key, p)) continue;
        const pp = m.settled ? 0 : AWARD_EXTRA_P;
        extra.push({
          id, label: pname(p), sub: `${p!.pos}${teams.get(p!.team) ? ` · ${teams.get(p!.team)!.abbr}` : ""} · not in the simulation's top contenders`,
          team: p!.team || undefined, player: p!.id, p: pp, prev: null, history: [...Array(Math.max(0, len - 1)).fill(null), pp], state: m.settled ? "lost" : "open",
        });
      }
      return extra.length ? { ...m, outcomes: [...m.outcomes, ...extra] } : m;
    }),
  };
}
