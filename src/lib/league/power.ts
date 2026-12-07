// Power rankings (Nick, 2026-12-07): "factors in all of the season's stats… factor in previous
// seasons where applicable… history should matter through the course of every madden cycle".
//
// Two parts:
//  - Seasons (80%): this season counts half of it and the earlier seasons share the other half evenly
//    (Nick, 2026-12-07: "current season 50% 2026 25% and 2027 25%", of what seasons weigh). Each season
//    is rated the same way: schedule-adjusted margin (SRS), win %, Pythagorean win %, yards per game
//    differential, turnover margin and recent form (last 4 games, opponent-adjusted), plus playoff runs
//    and titles. A past season counts for a team only if its current user ran it then (power-users.ts);
//    otherwise its share counts as league average. No earlier seasons: this season is all of it.
//    Before Week 1: the earlier seasons are all of it.
//  - Roster (20%): Madden's team overall.
// Pure functions: power-load.ts gathers the seasons.

import type { Game, LeagueData, Team, TeamGame } from "./types";

export type PowerSeasonInput = { year: number; games: Game[]; teamGames: TeamGame[] };

export const MARGIN_CAP = 24;        // blowouts past 24 count as 24 (running up the score shouldn't pay)
export const ROSTER_SHARE = 0.2;     // team overall; the seasons share the rest
export const CURRENT_SHARE = 0.5;    // this season's part of the seasons' share (earlier seasons split the rest evenly)
const PERF_WEIGHTS = { srs: 0.35, win: 0.25, pyth: 0.15, yds: 0.1, to: 0.05, form: 0.1 } as const;
// Playoff runs, in z units on top of the season's rating.
const PLAYOFF_MADE = 0.3, PLAYOFF_WIN = 0.25, TITLE = 0.35;
// Simmed games (EA's sims and admins' /set forces) say little about how good a user is (Nick, 2026-12-07):
// they count at this weight in every stat (margin, record, points, yards, turnovers, form) and in playoff
// credit. Records shown stay as Madden has them.
export const SIM_WEIGHT = 0.25;
const gameWeight = (g: Game) => (g.simmed ? SIM_WEIGHT : 1);

/** Madden's playoff weeks (0-based): 18 Wild Card, 19 Divisional, 20 Conference, 22 Super Bowl. */
const ROUND: Record<number, string> = { 18: "Wild Card", 19: "Divisional", 20: "Conference Championship", 22: "Super Bowl" };
const ROUND_SHORT: Record<number, string> = { 18: "WC", 19: "DIV", 20: "CONF", 22: "SB" };

export type TeamSeason = {
  id: number;
  gp: number;
  sims: number;                          // simmed games (counted at SIM_WEIGHT)
  wgp: number;                           // games, simmed ones counted at SIM_WEIGHT
  w: number; l: number; t: number;       // regular season
  pw: number; pl: number;                // playoffs
  pf: number; pa: number;                // every counted game
  mov: number;                           // capped margin per game
  sos: number;                           // average opponent SRS
  srs: number;
  pyth: number;                          // Pythagorean win %
  winPct: number;
  yds: number | null;                    // yards per game minus yards allowed per game
  to: number | null;                     // takeaways minus giveaways per game
  form: number;                          // last 4 games, opponent-adjusted margin
  made: boolean;
  champ: boolean;
  finish: string;                        // "Won Super Bowl", "Lost Divisional", "Missed playoffs", "In progress"
  perf: number;                          // z of the weighted stat mix
  score: number;                         // perf + playoff bonus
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
 * One season rated: every team in `teamIds` gets a row (0 games = all zeros, score 0).
 * `through`: only games up to this week (stage 1), for the week-by-week trend.
 */
export function rateSeason(input: PowerSeasonInput, teamIds: number[], through?: number): Map<number, TeamSeason> {
  const games = input.games.filter((g) => fin(g) && (through == null || g.week <= through)).sort((a, b) => a.week - b.week || a.id - b.id);
  const ids = new Set(teamIds);
  for (const g of games) { ids.add(g.home); ids.add(g.away); }
  const rows = new Map<number, TeamSeason>();
  for (const id of ids) {
    rows.set(id, { id, gp: 0, sims: 0, wgp: 0, w: 0, l: 0, t: 0, pw: 0, pl: 0, pf: 0, pa: 0, mov: 0, sos: 0, srs: 0, pyth: 0.5, winPct: 0.5, yds: null, to: null, form: 0, made: false, champ: false, finish: "", perf: 0, score: 0, rank: 0 });
  }
  const opps = new Map<number, { opp: number; m: number; week: number; w: number }[]>();
  const tg = new Map(input.teamGames.map((x) => [`${x.g}:${x.t}`, x]));
  // [value, weight] pairs
  const yds = new Map<number, [number, number][]>(), tos = new Map<number, [number, number][]>();
  const wins = new Map<number, number>(), wpf = new Map<number, number>(), wpa = new Map<number, number>();
  const pwins = new Map<number, number>();
  const lastPlayoff = new Map<number, { week: number; won: boolean }>();
  for (const g of games) {
    for (const [me, op, us, them] of [[g.home, g.away, g.hs, g.as], [g.away, g.home, g.as, g.hs]] as const) {
      const r = rows.get(me)!;
      const gw = gameWeight(g);
      r.gp++; r.wgp += gw; r.pf += us; r.pa += them;
      if (g.simmed) r.sims++;
      wins.set(me, (wins.get(me) ?? 0) + gw * (us > them ? 1 : us === them ? 0.5 : 0));
      wpf.set(me, (wpf.get(me) ?? 0) + gw * us);
      wpa.set(me, (wpa.get(me) ?? 0) + gw * them);
      if (g.week >= 18 && us > them) pwins.set(me, (pwins.get(me) ?? 0) + gw);
      const playoff = g.week >= 18;
      if (playoff) {
        if (us > them) r.pw++; else r.pl++;
        r.made = true;
        const was = lastPlayoff.get(me);
        if (!was || g.week >= was.week) lastPlayoff.set(me, { week: g.week, won: us > them });
      } else if (us > them) r.w++; else if (us < them) r.l++; else r.t++;
      const m = Math.max(-MARGIN_CAP, Math.min(MARGIN_CAP, us - them));
      if (!opps.has(me)) opps.set(me, []);
      opps.get(me)!.push({ opp: op, m, week: g.week, w: gw });
      const mine = tg.get(`${g.id}:${me}`), theirs = tg.get(`${g.id}:${op}`);
      if (mine && theirs) {
        if (!yds.has(me)) yds.set(me, []);
        yds.get(me)!.push([mine.yds - theirs.yds, gw]);
      }
      if (mine) {
        if (!tos.has(me)) tos.set(me, []);
        tos.get(me)!.push([(mine.takeaways ?? 0) - (mine.turnovers ?? 0), gw]);
      }
    }
  }
  const avg = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);
  const wavg = (xs: [number, number][]) => { const w = xs.reduce((a, [, b]) => a + b, 0); return w ? xs.reduce((a, [v, b]) => a + v * b, 0) / w : 0; };
  for (const r of rows.values()) {
    const list = opps.get(r.id) ?? [];
    r.mov = wavg(list.map((x) => [x.m, x.w]));
    r.srs = r.mov;
    r.winPct = r.wgp ? (wins.get(r.id) ?? 0) / r.wgp : 0.5;
    const e = 2.37, f = wpf.get(r.id) ?? 0, a = wpa.get(r.id) ?? 0;
    r.pyth = f + a > 0 ? f ** e / (f ** e + a ** e) : 0.5;
    r.yds = yds.has(r.id) ? wavg(yds.get(r.id)!) : null;
    r.to = tos.has(r.id) ? wavg(tos.get(r.id)!) : null;
  }
  // Simple Rating System: rating = average margin + average opponent rating, solved by iteration.
  for (let it = 0; it < 60; it++) {
    const next = new Map<number, number>();
    for (const r of rows.values()) {
      const list = opps.get(r.id) ?? [];
      next.set(r.id, list.length ? r.mov + wavg(list.map((x) => [rows.get(x.opp)!.srs, x.w])) : 0);
    }
    const played = [...rows.values()].filter((r) => r.gp);
    const mean = avg(played.map((r) => next.get(r.id)!));
    for (const r of rows.values()) r.srs = r.gp ? next.get(r.id)! - mean : 0;
  }
  for (const r of rows.values()) {
    const list = opps.get(r.id) ?? [];
    r.sos = avg(list.map((x) => rows.get(x.opp)!.srs));
    r.form = wavg(list.slice(-4).map((x) => [x.m + rows.get(x.opp)!.srs, x.w]));
    const lp = lastPlayoff.get(r.id);
    r.champ = Boolean(lp && lp.week === 22 && lp.won);
    r.finish = r.champ ? "Won Super Bowl" : lp ? (lp.won ? `Won ${ROUND[lp.week] ?? "playoff game"}` : `Lost ${ROUND[lp.week] ?? "playoffs"}`) : "";
  }
  // The stat mix: each piece standardized across teams that played, then weighted.
  const played = [...rows.values()].filter((r) => r.gp);
  const pick = (f: (r: TeamSeason) => number | null) => new Map(played.filter((r) => f(r) != null).map((r) => [r.id, f(r) as number]));
  const parts: [number, Map<number, number>][] = [
    [PERF_WEIGHTS.srs, zScores(pick((r) => r.srs))],
    [PERF_WEIGHTS.win, zScores(pick((r) => r.winPct))],
    [PERF_WEIGHTS.pyth, zScores(pick((r) => r.pyth))],
    [PERF_WEIGHTS.yds, zScores(pick((r) => r.yds))],
    [PERF_WEIGHTS.to, zScores(pick((r) => r.to))],
    [PERF_WEIGHTS.form, zScores(pick((r) => r.form))],
  ];
  const raw = new Map<number, number>();
  for (const r of played) {
    let s = 0, w = 0;
    for (const [wt, z] of parts) if (z.has(r.id)) { s += wt * z.get(r.id)!; w += wt; }
    raw.set(r.id, w ? s / w : 0);
  }
  const perf = zScores(raw);
  for (const r of rows.values()) {
    r.perf = perf.get(r.id) ?? 0;
    r.score = r.perf + (r.made ? PLAYOFF_MADE : 0) + (pwins.get(r.id) ?? 0) * PLAYOFF_WIN + (r.champ ? TITLE : 0);
  }
  [...rows.values()].filter((r) => r.gp).sort((a, b) => b.score - a.score).forEach((r, i) => { r.rank = i + 1; });
  return rows;
}

export type PowerPart = { z: number; rank: number };
export type PowerHistory = { year: number; w: number; l: number; t: number; pw: number; pl: number; srs: number; rank: number; finish: string; champ: boolean; weight: number };
export type PowerRow = {
  team: Team;
  rank: number;
  prev: number | null;     // rank before the latest week's games
  z: number;
  score: number;           // 1–99 for display (50 = league average)
  tier: string;
  current: PowerPart & { season: TeamSeason | null };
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
  simmedGames: number;     // simmed games this season (counted at SIM_WEIGHT)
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

  // This season, now and after each week played (the trend line and this week's movement).
  const weeks = [...new Set(current.games.filter(fin).map((g) => g.week))].sort((a, b) => a - b);
  const cur = rateSeason(current, ids);
  const now = combine(teams, cur, histZ, rosterZ, hasHistory);
  const rankAt = (ranked: Ranked) => new Map(ranked.map((r, i) => [r.id, i + 1]));
  const trend = new Map<number, { label: string; rank: number }[]>(ids.map((id) => [id, []]));
  const start = rankAt(combine(teams, new Map(), histZ, rosterZ, hasHistory).ranked);
  for (const id of ids) trend.get(id)!.push({ label: "PRE", rank: start.get(id)! });
  let prev: Map<number, number> | null = weeks.length ? start : null;
  weeks.forEach((wk, i) => {
    const at = i === weeks.length - 1 ? rankAt(now.ranked) : rankAt(combine(teams, rateSeason(current, ids, wk), histZ, rosterZ, hasHistory).ranked);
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
      return x?.gp && counts(t.id, h.year) ? [{ year: h.year, w: x.w, l: x.l, t: x.t, pw: x.pw, pl: x.pl, srs: x.srs, rank: x.rank, finish: x.finish || "Missed playoffs", champ: x.champ, weight: h.weight }] : [];
    });
    const row: PowerRow = {
      team: t,
      rank: i + 1,
      prev: prev?.get(t.id) ?? null,
      z: r.z,
      score: displayScore(r.z),
      tier: tierOf(r.z),
      current: { z: now.curZ.get(t.id) ?? 0, rank: curRank.get(t.id) ?? 0, season: season?.gp ? season : null },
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
  if (s && best((x) => x.srs) === r.team.id && s.gp >= 3) return "Best schedule-adjusted margin in the league";
  if (s && r.team.rec.streak >= 4) return `Won ${r.team.rec.streak} straight`;
  if (s && r.team.rec.streak <= -4) return `Lost ${-r.team.rec.streak} straight`;
  if (s && best((x) => x.yds) === r.team.id && s.gp >= 3) return "Best yardage differential in the league";
  if (s && best((x) => x.to) === r.team.id && s.gp >= 3) return "Best turnover margin in the league";
  if (s && r.prev != null && r.prev - r.rank >= 4) return `Up ${r.prev - r.rank} spots this week`;
  if (s && r.prev != null && r.rank - r.prev >= 4) return `Down ${r.rank - r.prev} spots this week`;
  if (lastChamp === r.team.id) return "Defending champions";
  if (r.history.titles >= 2) return `${r.history.titles} titles this cycle`;
  if (s && best((x) => x.sos) === r.team.id && s.gp >= 3) return "Toughest schedule so far";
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
