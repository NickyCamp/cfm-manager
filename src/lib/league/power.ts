// Power rankings (Nick, 2026-12-07): "factors in all of the season's stats… factor in previous
// seasons where applicable… history should matter through the course of every madden cycle".
//
// Two parts:
//  - Seasons (80%): this season counts half of it and the earlier seasons share the other half evenly
//    (Nick, 2026-12-07: "current season 50% 2026 25% and 2027 25%", of what seasons weigh). Each season
//    is rated the same way, on who you beat and lost to (rateSeason: wins and losses only, each weighed by
//    the opponent's own rating; games with a CPU team don't count; simmed games don't count).
//    A past season counts for a team only if its current user ran it then (power-users.ts);
//    otherwise its share counts as league average. No earlier seasons: this season is all of it.
//    Before Week 1: the earlier seasons are all of it.
//  - Roster (20%): Madden's team overall.
// Pure functions: power-load.ts gathers the seasons.

import type { Game, LeagueData, Team, TeamGame } from "./types";

/** cpu: teams that were CPU-run that season (wins over them count CPU_WIN_WEIGHT); missing = unknown. */
export type PowerSeasonInput = { year: number; games: Game[]; teamGames: TeamGame[]; cpu?: Set<number> };

export const ROSTER_SHARE = 0.2;     // team overall; the seasons share the rest
export const CURRENT_SHARE = 0.5;    // this season's part of the seasons' share (earlier seasons split the rest evenly)
// Simmed games (EA's sims and admins' /set forces) say nothing about how good a user is (Nick, 2026-12-07:
// "Sims shouldn't count at all"): they're left out of every rating. Records shown stay as Madden has them.
const PRIOR_GAMES = 4;        // a season's results outweigh what was known before it (history + roster) after this many games

/** Madden's playoff weeks (0-based): 18 Wild Card, 19 Divisional, 20 Conference, 22 Super Bowl. */
const ROUND: Record<number, string> = { 18: "Wild Card", 19: "Divisional", 20: "Conference Championship", 22: "Super Bowl" };
const ROUND_SHORT: Record<number, string> = { 18: "WC", 19: "DIV", 20: "CONF", 22: "SB" };

/** One counted result: an opponent, how it went (1 win, 0.5 tie, 0 loss) and how much it counts. */
export type PowerResult = { opp: number; res: number; w: number; week: number; us: number; them: number; simmed: boolean };

export type TeamSeason = {
  id: number;
  gp: number;                            // counted games: played (not simmed), vs user teams (a CPU team's: vs users)
  all: number;                           // every final, CPU games included
  cpuGames: number;                      // games against CPU teams: not counted
  sims: number;                          // simmed games vs users: not counted
  wgp: number;                           // counted games (weights kept for the solver; all 1 now)
  w: number; l: number; t: number;       // regular season, every game (as Madden shows it)
  pw: number; pl: number;                // playoffs
  uw: number; ul: number; ut: number;    // counted games (vs users), regular season + playoffs
  pf: number; pa: number;                // every game
  rating: number;                        // results-only strength, 0–1 (0.5 = average), see rateSeason
  sos: number;                           // average rating of counted opponents
  results: PowerResult[];                // counted games, in order
  made: boolean;
  champ: boolean;
  finish: string;                        // "Won Super Bowl", "Lost Divisional", "" (missed / not yet)
  perf: number;                          // z of rating across the season's teams
  score: number;                         // = perf
  rank: number;                          // by score among the season's teams
};

const fin = (g: Game) => g.final && g.home > 0 && g.away > 0 && g.stage === 1;

function zScores(vals: Map<number, number>): Map<number, number> {
  const xs = [...vals.values()];
  if (!xs.length) return new Map();
  const mean = xs.reduce((a, b) => a + b, 0) / xs.length;
  const sd = Math.sqrt(xs.reduce((a, b) => a + (b - mean) ** 2, 0) / xs.length);
  return new Map([...vals].map(([k, v]) => [k, sd > 1e-9 ? (v - mean) / sd : 0]));
}

/**
 * One season rated on who you beat (Nick, 2026-12-07: "weight should come from who they beat rather than
 * individual stats, beating a better player with better win percentages should matter more than beating
 * bad players"; "stats over cpu teams should be disregarded entirely").
 * Wins and losses only (no margins, yards or other stats), each against the opponent's own rating, which
 * comes from his results the same way: the Colley method (the old BCS computer rating),
 *   rating = (A·p + wins − losses over 2 + sum of opponents' ratings) / (A + games),
 * solved together for every team. p is what's known before the season (history + roster, `prior`, as a
 * chance 0–1; 0.5 without one) and A how many games it's worth (PRIOR_GAMES; Colley's own is 2 at 0.5).
 * A user's games against CPU teams (`input.cpu`) don't count at all (a CPU team is rated on its games
 * against users only); simmed games don't count either.
 * Regular season and playoffs. `through`: only games up to this week (the week-by-week trend).
 */
export function rateSeason(input: PowerSeasonInput, teamIds: number[], through?: number, prior?: Map<number, number>): Map<number, TeamSeason> {
  const games = input.games.filter((g) => fin(g) && (through == null || g.week <= through)).sort((a, b) => a.week - b.week || a.id - b.id);
  const ids = new Set(teamIds);
  for (const g of games) { ids.add(g.home); ids.add(g.away); }
  const rows = new Map<number, TeamSeason>();
  for (const id of ids) {
    rows.set(id, { id, gp: 0, all: 0, cpuGames: 0, sims: 0, wgp: 0, w: 0, l: 0, t: 0, pw: 0, pl: 0, uw: 0, ul: 0, ut: 0, pf: 0, pa: 0,
      rating: 0.5, sos: 0.5, results: [], made: false, champ: false, finish: "", perf: 0, score: 0, rank: 0 });
  }
  const cpu = input.cpu ?? new Set<number>();
  const lastPlayoff = new Map<number, { week: number; won: boolean }>();
  for (const g of games) {
    for (const [me, op, us, them] of [[g.home, g.away, g.hs, g.as], [g.away, g.home, g.as, g.hs]] as const) {
      const r = rows.get(me)!;
      r.all++; r.pf += us; r.pa += them;
      const res = us > them ? 1 : us === them ? 0.5 : 0;
      if (g.week >= 18) {
        if (us > them) r.pw++; else r.pl++;
        r.made = true;
        const was = lastPlayoff.get(me);
        if (!was || g.week >= was.week) lastPlayoff.set(me, { week: g.week, won: us > them });
      } else if (res === 1) r.w++; else if (res === 0) r.l++; else r.t++;
      // a user's games against CPU teams don't count; a CPU team is rated only on its games against users
      if (cpu.has(op)) { r.cpuGames++; continue; }
      // simmed games (EA sims, /set forces) don't count at all (Nick, 2026-12-07)
      if (g.simmed) { r.sims++; continue; }
      const w = 1;
      r.gp++; r.wgp += w;
      if (res === 1) r.uw++; else if (res === 0) r.ul++; else r.ut++;
      r.results.push({ opp: op, res, w, week: g.week, us, them, simmed: Boolean(g.simmed) });
    }
  }
  // Colley ratings, solved by repeated substitution (converges: each row is diagonally dominant).
  const A = prior ? PRIOR_GAMES : 2;
  const base = (id: number) => (prior ? prior.get(id) ?? 0.5 : 0.5);
  for (let it = 0; it < 200; it++) {
    let moved = 0;
    for (const r of rows.values()) {
      let net = 0, opp = 0;
      for (const x of r.results) { net += x.w * (x.res - 0.5); opp += x.w * rows.get(x.opp)!.rating; }
      const next = (A * base(r.id) + net + opp) / (A + r.wgp);
      moved = Math.max(moved, Math.abs(next - r.rating));
      r.rating = next;
    }
    if (moved < 1e-7) break;
  }
  for (const r of rows.values()) {
    const tw = r.results.reduce((a, x) => a + x.w, 0);
    r.sos = tw ? r.results.reduce((a, x) => a + x.w * rows.get(x.opp)!.rating, 0) / tw : 0.5;
    const lp = lastPlayoff.get(r.id);
    r.champ = Boolean(lp && lp.week === 22 && lp.won);
    r.finish = r.champ ? "Won Super Bowl" : lp ? (lp.won ? `Won ${ROUND[lp.week] ?? "playoff game"}` : `Lost ${ROUND[lp.week] ?? "playoffs"}`) : "";
  }
  // Standardized across the teams that have a rating from games (or a prior): CPU teams without user games sit at 0.
  const rated = [...rows.values()].filter((r) => r.gp || prior?.has(r.id));
  const perf = zScores(new Map(rated.map((r) => [r.id, r.rating])));
  for (const r of rows.values()) { r.perf = perf.get(r.id) ?? 0; r.score = r.perf; }
  [...rows.values()].filter((r) => r.gp).sort((a, b) => b.score - a.score).forEach((r, i) => { r.rank = i + 1; });
  return rows;
}

/** A team's best wins and worst losses of a season, by the opponent's rating. */
export function keyResults(rows: Map<number, TeamSeason>, id: number, n = 3) {
  const r = rows.get(id);
  if (!r) return { best: [], worst: [] };
  const withOpp = r.results.map((x) => ({ ...x, oppRating: rows.get(x.opp)!.rating }));
  return {
    best: withOpp.filter((x) => x.res === 1).sort((a, b) => b.oppRating - a.oppRating).slice(0, n),
    worst: withOpp.filter((x) => x.res === 0).sort((a, b) => a.oppRating - b.oppRating).slice(0, n),
  };
}

export type PowerPart = { z: number; rank: number };
export type PowerHistory = { year: number; w: number; l: number; t: number; pw: number; pl: number; uw: number; ul: number; ut: number; rating: number; rank: number; finish: string; champ: boolean; weight: number };
export type PowerRow = {
  team: Team;
  rank: number;
  prev: number | null;     // rank before the latest week's games
  z: number;
  score: number;           // 1–99 for display (50 = league average)
  tier: string;
  current: PowerPart & { season: TeamSeason | null; key: ReturnType<typeof keyResults> };
  history: PowerPart & { seasons: PowerHistory[]; titles: number; playoffs: number; owner: string /* why earlier seasons don't count, "" if they all do */ };
  roster: PowerPart & { ovr: number };
  trend: { label: string; rank: number }[];
  note: string;
};
export type PowerRankings = {
  year: number;
  asOf: string;            // "after Week 13", "Preseason", "after the Super Bowl"
  weights: { current: number; history: number; roster: number };
  gamesPlayed: number;     // average per team, this season
  simmedGames: number;     // simmed games this season (not counted)
  historyYears: number[];  // newest first
  rows: PowerRow[];
};

export const TIERS: [min: number, label: string][] = [[1.0, "Elite"], [0.4, "Contenders"], [-0.2, "In the hunt"], [-0.8, "Middle of the pack"], [-Infinity, "Rebuilding"]];
export const tierOf = (z: number) => TIERS.find(([min]) => z >= min)![1];
export const displayScore = (z: number) => Math.max(1, Math.min(99, Math.round(50 + 16 * z)));

/** "Week 13", "Wild Card"… for a 0-based stage-1 week. */
export function weekName(w: number) {
  return ROUND[w] ?? `Week ${w + 1}`;
}
/** "W13", "WC"… (chart labels). */
export const weekShort = (w: number) => ROUND_SHORT[w] ?? `W${w + 1}`;

function weightsFor(gp: number, hasHistory: boolean) {
  const seasons = 1 - ROSTER_SHARE;
  if (!gp) return hasHistory ? { current: 0, history: seasons, roster: ROSTER_SHARE } : { current: 0, history: 0, roster: 1 };
  return hasHistory
    ? { current: seasons * CURRENT_SHARE, history: seasons * (1 - CURRENT_SHARE), roster: ROSTER_SHARE }
    : { current: seasons, history: 0, roster: ROSTER_SHARE };
}

type Ranked = { id: number; z: number }[];

function combine(teams: Team[], cur: Map<number, TeamSeason>, hist: Map<number, number>, roster: Map<number, number>, hasHistory: boolean) {
  const played = teams.map((t) => cur.get(t.id)?.wgp ?? 0); // simmed games build less confidence too
  const gp = played.length ? played.reduce((a, b) => a + b, 0) / played.length : 0;
  const w = weightsFor(gp, hasHistory);
  const curZ = zScores(new Map(teams.map((t) => [t.id, cur.get(t.id)?.score ?? 0])));
  const out: Ranked = teams.map((t) => ({
    id: t.id,
    z: w.current * (curZ.get(t.id) ?? 0) + w.history * (hist.get(t.id) ?? 0) + w.roster * (roster.get(t.id) ?? 0),
  }));
  out.sort((a, b) => b.z - a.z);
  return { ranked: out, gp, weights: w, curZ };
}

/**
 * The rankings. `current`: this season's games and team stats (the archive's copy merged with the
 * live data). `past`: every earlier season kept for the league.
 */
/**
 * History belongs to the user (Nick, 2026-12-07: the Saints' new user didn't win their Super Bowl).
 * `historyFrom`: team id → the first past season its current user ran it (power-users.ts); earlier
 * seasons don't count for that team. Infinity = no history (a new user or a CPU team). Missing = every season.
 */
export type HistoryOwners = Map<number, { from: number; why: string }>;

export function powerRankings(d: LeagueData, current: PowerSeasonInput, past: PowerSeasonInput[], owners: HistoryOwners = new Map()): PowerRankings {
  const teams = d.teams.filter((t) => t.id > 0);
  const ids = teams.map((t) => t.id);
  const pastSorted = past.filter((p) => p.year < current.year && p.games.some(fin)).sort((a, b) => b.year - a.year);

  // History: each season rated on its own; each counts the same share.
  const histRows: { year: number; rows: Map<number, TeamSeason>; weight: number }[] = pastSorted.map((p) => ({
    year: p.year, rows: rateSeason(p, ids), weight: 1 / pastSorted.length,
  }));
  // Each season centered on its league average, so a season that doesn't count for a team (another
  // user's, or one it didn't play) is exactly average for it.
  const counts = (teamId: number, year: number) => year >= (owners.get(teamId)?.from ?? -Infinity);
  const centered = histRows.map((h) => {
    const played = [...h.rows.values()].filter((r) => r.gp);
    const mean = played.length ? played.reduce((a, r) => a + r.score, 0) / played.length : 0;
    return { ...h, val: (id: number) => { const r = h.rows.get(id); return r?.gp ? r.score - mean : null; } };
  });
  const histZ = new Map<number, number>();
  const withHistory = new Set<number>();
  for (const t of teams) {
    let s = 0;
    for (const h of centered) {
      const v = h.val(t.id);
      if (v == null || !counts(t.id, h.year)) continue;
      s += h.weight * v; withHistory.add(t.id);
    }
    histZ.set(t.id, s);
  }
  const hasHistory = histRows.length > 0;
  const rosterZ = zScores(new Map(teams.map((t) => [t.id, t.ovr])));
  // What's known before this season's games: history (the current user's) and roster, for opponent strength.
  const histStd = zScores(new Map([...histZ].filter(([id]) => withHistory.has(id))));
  const priorZ = zScores(new Map(teams.map((t) => [t.id, (hasHistory ? 0.5 * (histStd.get(t.id) ?? 0) : 0) + (hasHistory ? 0.5 : 1) * (rosterZ.get(t.id) ?? 0)])));
  // as a rating (0–1, like rateSeason's): about 0.27–0.73 across ±2 standard deviations
  const prior = new Map([...priorZ].map(([id, z]) => [id, 1 / (1 + Math.exp(-0.5 * z))]));
  const curIn: PowerSeasonInput = { ...current, cpu: current.cpu ?? new Set(teams.filter((t) => !t.user).map((t) => t.id)) };

  // This season, now and after each week played (the trend line and this week's movement).
  const weeks = [...new Set(current.games.filter(fin).map((g) => g.week))].sort((a, b) => a - b);
  const cur = rateSeason(curIn, ids, undefined, prior);
  const now = combine(teams, cur, histZ, rosterZ, hasHistory);
  const rankAt = (ranked: Ranked) => new Map(ranked.map((r, i) => [r.id, i + 1]));
  const trend = new Map<number, { label: string; rank: number }[]>(ids.map((id) => [id, []]));
  const start = rankAt(combine(teams, new Map(), histZ, rosterZ, hasHistory).ranked);
  for (const id of ids) trend.get(id)!.push({ label: "PRE", rank: start.get(id)! });
  let prev: Map<number, number> | null = weeks.length ? start : null;
  weeks.forEach((wk, i) => {
    const at = i === weeks.length - 1 ? rankAt(now.ranked) : rankAt(combine(teams, rateSeason(curIn, ids, wk, prior), histZ, rosterZ, hasHistory).ranked);
    for (const id of ids) trend.get(id)!.push({ label: weekShort(wk), rank: at.get(id)! });
    if (i === weeks.length - 2) prev = at;
  });

  const lastWeek = weeks.at(-1);
  const asOf = lastWeek == null
    ? (d.season.stage === 0 ? "Preseason" : "Before Week 1")
    : lastWeek === 22 ? "after the Super Bowl" : `after ${weekName(lastWeek)}`;

  const byId = new Map(teams.map((t) => [t.id, t]));
  const rank = (m: Map<number, number>) => new Map([...m].sort((a, b) => b[1] - a[1]).map(([id], i) => [id, i + 1]));
  const curRank = rank(now.curZ), histRank = rank(new Map([...histZ].filter(([id]) => withHistory.has(id)))), rosterRank = rank(rosterZ);
  const champ0 = histRows[0] ? [...histRows[0].rows.values()].find((r) => r.champ)?.id : undefined;
  const lastChamp = champ0 != null && counts(champ0, histRows[0].year) ? champ0 : undefined;

  const rows: PowerRow[] = now.ranked.map((r, i) => {
    const t = byId.get(r.id)!;
    const season = cur.get(t.id) ?? null;
    const seasons: PowerHistory[] = histRows.flatMap((h) => {
      const x = h.rows.get(t.id);
      return x?.gp && counts(t.id, h.year) ? [{ year: h.year, w: x.w, l: x.l, t: x.t, pw: x.pw, pl: x.pl, uw: x.uw, ul: x.ul, ut: x.ut, rating: x.rating, rank: x.rank, finish: x.finish || "Missed playoffs", champ: x.champ, weight: h.weight }] : [];
    });
    const row: PowerRow = {
      team: t,
      rank: i + 1,
      prev: prev?.get(t.id) ?? null,
      z: r.z,
      score: displayScore(r.z),
      tier: tierOf(r.z),
      current: { z: now.curZ.get(t.id) ?? 0, rank: curRank.get(t.id) ?? 0, season: season?.all ? season : null, key: keyResults(cur, t.id) },
      history: { z: histZ.get(t.id) ?? 0, rank: histRank.get(t.id) ?? 0, seasons, owner: owners.get(t.id)?.why ?? "", titles: seasons.filter((s) => s.champ).length, playoffs: seasons.filter((s) => s.finish !== "Missed playoffs").length },
      roster: { z: rosterZ.get(t.id) ?? 0, rank: rosterRank.get(t.id) ?? 0, ovr: t.ovr },
      trend: trend.get(t.id)!,
      note: "",
    };
    row.note = noteFor(row, cur, lastChamp, current.year);
    return row;
  });

  return {
    year: current.year,
    asOf,
    weights: now.weights,
    gamesPlayed: teams.length ? teams.reduce((a, t) => a + (cur.get(t.id)?.gp ?? 0), 0) / teams.length : 0,
    simmedGames: current.games.filter((g) => fin(g) && g.simmed).length,
    historyYears: histRows.map((h) => h.year),
    rows,
  };
}

/** A team's rank by this season's rating alone. */
function rankIn(cur: Map<number, TeamSeason>, id: number) {
  return [...cur.values()].filter((x) => x.gp).sort((a, b) => b.rating - a.rating).findIndex((x) => x.id === id) + 1 || 99;
}

/** One short line on what stands out for a team. */
function noteFor(r: PowerRow, cur: Map<number, TeamSeason>, lastChamp: number | undefined, year: number): string {
  const s = r.current.season;
  const all = [...cur.values()].filter((x) => x.gp);
  const best = (f: (x: TeamSeason) => number | null, dir = 1) => {
    const xs = all.filter((x) => f(x) != null).sort((a, b) => dir * ((f(b) as number) - (f(a) as number)));
    return xs[0]?.id;
  };
  if (s?.champ) return `${year} champions`;
  if (s && s.pw > 0) return `${s.finish} · ${s.pw}-${s.pl} in the playoffs`;
  const top = r.current.key.best[0];
  if (s && top && rankIn(cur, top.opp) <= 3 && s.gp >= 2) return `Beat the No. ${rankIn(cur, top.opp)} team${s.uw > 1 ? `, ${s.uw} user wins` : ""}`;
  if (s && r.team.rec.streak >= 4) return `Won ${r.team.rec.streak} straight`;
  if (s && r.team.rec.streak <= -4) return `Lost ${-r.team.rec.streak} straight`;
  if (s && best((x) => x.sos) === r.team.id && s.gp >= 3) return "Toughest schedule of user opponents";
  if (s && r.prev != null && r.prev - r.rank >= 4) return `Up ${r.prev - r.rank} spots this week`;
  if (s && r.prev != null && r.rank - r.prev >= 4) return `Down ${r.rank - r.prev} spots this week`;
  if (lastChamp === r.team.id) return "Defending champions";
  if (r.history.titles >= 2) return `${r.history.titles} titles this cycle`;
  if (r.roster.rank === 1) return "Highest-rated roster in the league";
  if (r.history.owner && !r.history.seasons.length && r.team.user) return "New user: no league history yet";
  return "";
}

/** A team color that shows on the dark theme: the primary, or the secondary when the primary is near black. */
export function lineColor(t: Pick<Team, "primary" | "secondary">) {
  const lum = (hex: string) => {
    const n = parseInt((hex || "#888888").replace("#", ""), 16);
    return 0.299 * ((n >> 16) & 255) + 0.587 * ((n >> 8) & 255) + 0.114 * (n & 255);
  };
  if (lum(t.primary) >= 70) return t.primary;
  return lum(t.secondary) >= 70 ? t.secondary : "#b8c0d8";
}
