// Gathers every user vs user game a league has kept, for /rivalry (rivalry.ts).
// One league is one Madden cycle: only this league's seasons, never another league's, even when the same
// people play in both (Nick, 2026-12-07).
//
// Who ran each side of each game, best source first:
//  1. This season: the activity tracker's record of the game (who it counted for, handoffs and forces included).
//  2. Mid-season user changes (Admin → Activity changes, seed handoffs): games before the change are the old user's.
//  3. Weeks a team was a CPU (seed cpuWeeks, Admin → Activity CPU): nobody's.
//  4. The archived season's user (saved from 2026-12-07 on).
//  5. Earlier seasons: the team's current user if he ran it then (power-users.ts historyOwners), otherwise the
//     departed user on the league's activity sheet for that team and season.
// A side with no known user leaves the game out (counted in `unknown`).

import { cache } from "react";
import { getLeagueData, getLeagueSeasons, getSeasonStats } from "./load";
import { historyOwners, type ActivityLike } from "./power-users";
import { gameResult, isSim, simHow, type RivalGame, type RivalPerson } from "./rivalry";
import { leagueBySlugStrict } from "@/lib/discord/links";
import type { ActivityState } from "@/lib/discord/activity";
import type { Game, LeagueData, Team, TeamGame } from "./types";

type Forced = Record<string, { kind: "win" | "loss" | "sim" | "dc" | "played"; team?: number; activity?: number | number[] }>;
type Row = { name: string; team: string; ea?: string | null; misses: number[]; games?: number[]; left?: boolean };

export type Rivalries = { year: number; people: RivalPerson[]; games: RivalGame[]; unknown: number; years: number[] };

const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, "");
const isTeam = (t: Pick<Team, "abbr" | "name" | "city">, x: string) => { const n = norm(x); return !!n && (n === norm(t.abbr) || n === norm(t.name) || n === norm(`${t.city}${t.name}`)); };
const keyOf = (u: string) => u.toLowerCase();
const UNKNOWN = "?";

/** Past seasons' /set results onto archived games (load.ts only does this for the current season). */
function overlay(games: Game[], f: Forced | undefined): Game[] {
  if (!f) return games;
  return games.map((g) => {
    const x = f[String(g.id)];
    if (!x || g.stage !== 1) return g;
    if (x.kind === "dc") return { ...g, disconnect: true, ...(x.team != null ? { disconnectWinner: x.team } : {}) };
    if (x.kind === "played") return { ...g, simmed: false };
    return { ...g, forced: { kind: x.kind, team: x.team }, simmed: true };
  });
}

function mergeGames(under: Game[], over: Game[]): Game[] {
  const m = new Map(under.map((g) => [g.id, g]));
  for (const g of over) { const was = m.get(g.id); if (was?.final && !g.final) continue; m.set(g.id, g); }
  return [...m.values()];
}

export const getRivalries = cache(async (slug: string): Promise<Rivalries | null> => {
  const d = await getLeagueData(slug);
  if (!d) return null;
  const arc = await getLeagueSeasons(slug);
  const year = d.season.year;
  let years = [...new Set([...Object.keys(arc?.seasons ?? {}).map(Number).filter((y) => y && y <= year), year])].sort((a, b) => a - b);
  let unread = false;
  const lg = process.env.LOCAL_LEAGUE_DATA ? null
    : await leagueBySlugStrict(slug).catch((e: Error) => { console.error("rivalry: couldn't read the league's settings", slug, e.message); unread = true; return null; });
  // without the settings nobody knows who ran a team or which games were forced: past seasons are left out
  if (unread) years = [year];
  const stats = await Promise.all(years.map((y) => getSeasonStats(slug, y).catch(() => null)));
  const act = (lg?.settings?.activity as ActivityState | undefined) ?? null;
  const forcedAll = (lg?.settings?.forcedGames as Record<string, Forced> | undefined) ?? {};
  return buildRivalries(d, years.map((y, i) => {
    const s = arc?.seasons[String(y)];
    const games = y === year ? mergeGames(overlay(s?.games ?? [], forcedAll[String(y)]), d.games) : overlay(s?.games ?? [], forcedAll[String(y)]);
    const tg = y === year ? [...(stats[i]?.teamGames ?? []), ...d.teamGames] : stats[i]?.teamGames ?? [];
    return { year: y, games, teamGames: tg, users: new Map((s?.teams ?? []).filter((t) => t.user).map((t) => [t.id, t.user!])) };
  }), act);
});

type SeasonIn = { year: number; games: Game[]; teamGames: TeamGame[]; users: Map<number, string> };

/** Pure: the league's user vs user games and everyone who played in them. */
export function buildRivalries(d: LeagueData, seasons: SeasonIn[], act: ActivityState | null): Rivalries {
  const year = d.season.year;
  const sheet = (act?.admin?.sheet ?? act?.seed) as { seasons: string[]; count?: number; gamesPerSeason: number; rows: Row[] } | undefined;
  const owners = historyOwners(d, Object.fromEntries(seasons.filter((s) => s.year < year).map((s) => [String(s.year), { year: s.year, savedAt: "", weeks: [], games: s.games,
    teams: d.teams.map((t) => ({ id: t.id, abbr: t.abbr, city: t.city, name: t.name, primary: t.primary, ...(s.users.get(t.id) ? { user: s.users.get(t.id) } : {}) })) }])), act as ActivityLike | null);
  // which sheet column covers a season (the same reading as power-users.ts)
  const botYears = [act?.season, ...Object.keys(act?.history ?? {}).map(Number)].filter((y): y is number => Number.isFinite(y) && !!y);
  const firstBot = botYears.length ? Math.min(...botYears) : undefined;
  const cols = sheet?.seasons.length ?? 0, count = sheet?.count ?? cols;
  const covers = (k: number, y: number) => firstBot != null && (cols === count ? firstBot - cols + k === y : y < firstBot);

  const teamById = new Map(d.teams.map((t) => [t.id, t]));
  /** Who ran each team in a season before the bot, from the league's sheet. A row's team is where that person
   *  is (or was last), not always where he played that season (EML: Duffman's row says TB, but his Season 1
   *  was on BUF), so it's a matching: current users who played that season keep their team, departed users go to
   *  theirs, then a lone leftover person goes to the lone team left without one. Null: no sheet column for it. */
  const assigned = new Map<number, Map<number, string> | null>();
  const assignYear = (y: number): Map<number, string> | null => {
    if (assigned.has(y)) return assigned.get(y)!;
    const k = sheet ? sheet.seasons.findIndex((_, i) => covers(i, y)) : -1;
    if (!sheet || k < 0) { assigned.set(y, null); return null; }
    const gamesIn = (r: Row) => (r.misses.length > k ? r.games?.[k] ?? sheet.gamesPerSeason : 0);
    const rows = sheet.rows.filter((r) => gamesIn(r) > 0);
    const out = new Map<number, string>(), used = new Set<Row>();
    const label = (r: Row) => r.ea || `name:${r.name.replace(/\*$/, "")}`;
    const rowOf = (t: Team) => sheet.rows.find((r) => (r.ea && r.ea.toLowerCase() === t.user.toLowerCase()) || (act?.seed?.teamNames?.[t.abbr] && norm(r.name) === norm(act.seed.teamNames[t.abbr])));
    // 1. current users who ran their team then
    for (const t of d.teams) {
      if (!t.user) continue;
      const o = owners.get(t.id);
      if (o && o.from > y) continue;
      const r = rowOf(t);
      if (r && !r.left && gamesIn(r) === 0) continue; // his row says he didn't play that season
      out.set(t.id, t.user);
      if (r) used.add(r);
    }
    // 2. departed users, then anyone else, on the team their row names
    for (const r of [...rows.filter((x) => x.left), ...rows.filter((x) => !x.left)]) {
      if (used.has(r)) continue;
      const t = d.teams.find((x) => isTeam(x, r.team));
      if (t && !out.has(t.id)) { out.set(t.id, label(r)); used.add(r); }
    }
    // 3. one person left over and one user team left without anyone: his
    const restRows = rows.filter((r) => !used.has(r));
    const restTeams = d.teams.filter((t) => t.user && !out.has(t.id));
    if (restRows.length === 1 && restTeams.length === 1) out.set(restTeams[0].id, label(restRows[0]));
    assigned.set(y, out);
    return out;
  };
  const changes = act?.admin?.changes ?? [];
  const handoffs = act?.seed?.handoffs ?? [];
  const cpuWeek = (t: Team, y: number, w: number) =>
    (act?.seed?.cpuWeeks ?? []).some((c) => c.team === t.abbr && c.year === y && c.week === w)
    || (act?.admin?.cpu ?? []).some((c) => c.team === t.abbr && c.year === y && w >= c.from && (c.to == null || w <= c.to));

  function userAt(s: SeasonIn, g: Game, id: number): string | undefined {
    const t = teamById.get(id);
    if (!t) return s.users.get(id);
    const w = g.week;
    // 1. the activity tracker's record of this game (this season)
    if (s.year === year && act?.season === year) {
      const rec = act.games?.[String(g.id)];
      if (rec) return rec.by[String(id)]?.u || undefined;
    }
    if (w < 18 && cpuWeek(t, s.year, w)) return undefined;
    // 2. a mid-season change: the user in charge that week
    const ch = changes.filter((c) => c.team === t.abbr && c.year === s.year);
    const now = ch.filter((c) => c.week <= w).sort((a, b) => b.week - a.week)[0];
    const next = ch.filter((c) => c.week > w).sort((a, b) => a.week - b.week)[0];
    if (w < 18 && next?.before) return next.before;
    if (now?.ea) return now.ea;
    if (now) return `name:${now.name}`;
    const h = handoffs.find((x) => x.team === t.abbr && x.year === s.year && w < 18 && w < x.week);
    if (h) return h.before;
    // 3. the archived season's user, or this season's
    if (s.year === year) return t.user || s.users.get(id) || act?.owners?.[String(id)] || undefined;
    const saved = s.users.get(id);
    if (saved) return saved;
    // 4. earlier seasons: the sheet's matching for that season, else the current user if he ran it then
    const fromSheet = assignYear(s.year);
    if (fromSheet) return fromSheet.get(id) ?? (t.user ? UNKNOWN : undefined);
    const o = owners.get(id);
    if (t.user && (!o || o.from <= s.year)) return t.user;
    return t.user ? UNKNOWN : undefined; // someone else ran it and nothing says who
  }

  const games: RivalGame[] = [];
  let unknown = 0;
  const seen = new Map<string, { tag: string; team?: string; year: number; week: number }>();
  const note = (u: string, t: number, y: number, w: number) => {
    const k = keyOf(u), was = seen.get(k);
    if (!was || y > was.year || (y === was.year && w >= was.week)) seen.set(k, { tag: u.startsWith("name:") ? u.slice(5) : u, team: teamById.get(t)?.abbr, year: y, week: w });
  };
  for (const s of seasons) {
    const tg = new Map(s.teamGames.map((x) => [`${x.g}:${x.t}`, x]));
    for (const g of s.games) {
      if (g.stage !== 1 || !g.final || !g.home || !g.away) continue;
      if (!isSim(g) && g.hs === 0 && g.as === 0) continue; // never really played
      const hu = userAt(s, g, g.home), au = userAt(s, g, g.away);
      if (!hu || !au) continue; // a CPU side: not a rivalry game
      if (hu === UNKNOWN || au === UNKNOWN) { unknown++; continue; }
      if (keyOf(hu) === keyOf(au)) continue;
      note(hu, g.home, s.year, g.week); note(au, g.away, s.year, g.week);
      games.push({
        id: g.id, year: s.year, week: g.week,
        home: { team: g.home, user: keyOf(hu), pts: g.hs, tg: tg.get(`${g.id}:${g.home}`) },
        away: { team: g.away, user: keyOf(au), pts: g.as, tg: tg.get(`${g.id}:${g.away}`) },
        res: gameResult(g), sim: isSim(g), how: simHow(g),
      });
    }
  }

  // People: every current user (the gamertags Madden shows), then everyone else seen in a game.
  const nameOf = (k: string): string | undefined => {
    if (k.startsWith("name:")) return undefined;
    const disp = act?.admin?.display?.[k];
    if (disp) return disp;
    const n = act?.admin?.names?.[k] ?? sheet?.rows.find((r) => r.ea && r.ea.toLowerCase() === k)?.name?.replace(/\*$/, "");
    if (n) return n;
    const abbr = d.teams.find((t) => t.user.toLowerCase() === k)?.abbr;
    return abbr ? act?.seed?.teamNames?.[abbr] : undefined;
  };
  const people: RivalPerson[] = [];
  for (const t of [...d.teams].sort((a, b) => a.user.localeCompare(b.user))) {
    if (!t.user) continue;
    const k = keyOf(t.user);
    if (people.some((p) => p.key === k)) continue;
    const n = nameOf(k);
    people.push({ key: k, tag: t.user, team: t.abbr, current: true, ...(n && n.toLowerCase() !== k ? { name: n } : {}) });
  }
  for (const [k, v] of seen) {
    if (people.some((p) => p.key === k)) continue;
    const n = nameOf(k);
    people.push({ key: k, tag: v.tag, team: v.team, current: false, ...(n && n.toLowerCase() !== k ? { name: n } : {}) });
  }
  return { year, people, games, unknown, years: [...new Set(games.map((g) => g.year))].sort((a, b) => a - b) };
}

/** Finds a person by gamertag, name, or the team he runs now. */
export function findPerson(r: Rivalries, d: LeagueData, q: string): RivalPerson | undefined {
  const n = norm(q);
  if (!n) return undefined;
  const lk = q.toLowerCase();
  return r.people.find((p) => p.key === lk)
    ?? r.people.find((p) => norm(p.tag) === n || (p.name && norm(p.name) === n))
    ?? (() => { const t = d.teams.find((x) => x.user && isTeam(x, q)); return t ? r.people.find((p) => p.key === t.user.toLowerCase()) : undefined; })()
    ?? r.people.find((p) => norm(`${p.tag} ${p.name ?? ""}`).includes(n));
}
