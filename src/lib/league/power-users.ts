// Whose history is it? (Nick, 2026-12-07: "History should be tied to the user, so in the saints case he
// is the new user and was not the user for the Super Bowl win.")
// For each team, the first past season its current user ran it; seasons before that were someone else's
// and don't count in its power ranking. Sources, newest knowledge wins (the latest start year):
//  - each archived season's user (seasons.ts saves it from 2026-12-07 on),
//  - the activity tracker: departed users' rows on the league's sheet (left: true), a team handed to a new
//    name (seed teamNames, e.g. NCL Saints → Lee), mid-season handoffs and Admin → Activity user changes.
// No data for a season = assume the same user. A CPU team has no user, so no history.
// Not handled: a user who moved teams doesn't bring his old team's seasons with him.

import type { HistoryOwners } from "./power";
import type { ArchivedSeason } from "./seasons";
import type { LeagueData, Team } from "./types";

/** The parts of the activity tracker's saved state (discord/activity.ts ActivityState) used here. */
export type ActivityLike = {
  season?: number;
  history?: Record<string, unknown>;
  seed?: {
    seasons: string[]; count?: number; gamesPerSeason: number;
    rows: { name: string; team: string; misses: number[]; games?: number[]; left?: boolean }[];
    teamNames?: Record<string, string>;
    handoffs?: { team: string; year: number; week: number }[];
  };
  admin?: {
    sheet?: { seasons: string[]; count?: number; gamesPerSeason: number; rows: { name: string; team: string; misses: number[]; games?: number[]; left?: boolean }[] };
    changes?: { team: string; year: number; week: number; name: string }[];
  };
};

const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, "");
const isTeam = (t: Team, x: string) => { const n = norm(x); return !!n && (n === norm(t.abbr) || n === norm(t.name) || n === norm(`${t.city}${t.name}`)); };

export function historyOwners(d: LeagueData, seasons: Record<string, ArchivedSeason> | undefined, act: ActivityLike | null | undefined): HistoryOwners {
  const out: HistoryOwners = new Map();
  const pastYears = Object.keys(seasons ?? {}).map(Number).filter((y) => y && y < d.season.year).sort((a, b) => a - b);
  const sheet = act?.admin?.sheet ?? act?.seed;
  // The bot's first tracked season; the sheet's columns are the seasons just before it.
  const botYears = [act?.season, ...Object.keys(act?.history ?? {}).map(Number)].filter((y): y is number => Number.isFinite(y) && !!y);
  const firstBot = botYears.length ? Math.min(...botYears) : undefined;
  const cols = sheet?.seasons.length ?? 0, count = sheet?.count ?? cols;
  /** The last league year a sheet column covers (one column can hold several seasons, e.g. EML's "Seasons 1–2"). */
  const colYear = (k: number) => (firstBot == null ? undefined : cols === count ? firstBot - cols + k : firstBot - 1);

  for (const t of d.teams) {
    if (!t.id) continue;
    if (!t.user) { out.set(t.id, { from: Infinity, why: "CPU team: no user, so no history" }); continue; }
    let from = -Infinity, why = "";
    const later = (y: number, reason: string) => { if (y > from) { from = y; why = reason; } };
    // 1. Archived seasons that saved who ran the team
    for (const y of pastYears) {
      const u = seasons![String(y)].teams.find((x) => x.id === t.id)?.user;
      if (u && u.toLowerCase() !== t.user.toLowerCase()) later(y + 1, `${u} ran the team in ${y}`);
    }
    // 2. The sheet: a departed user's seasons on this team
    for (const r of sheet?.rows ?? []) {
      if (!r.left || !isTeam(t, r.team)) continue;
      r.misses.forEach((_, k) => {
        const games = r.games?.[k] ?? sheet!.gamesPerSeason;
        const y = colYear(k);
        if (games > 0 && y != null) later(y + 1, `${r.name.replace(/\*$/, "")} ran the team before`);
      });
    }
    // 3. A team handed to a new name when tracking started (NCL: Saints → Lee)
    for (const [team, name] of Object.entries(act?.seed?.teamNames ?? {})) {
      if (isTeam(t, team) && firstBot != null) later(firstBot, `${name} took over in ${firstBot}`);
    }
    // 4. Mid-season handoffs and admin user changes: only full seasons under the new user count
    for (const h of act?.seed?.handoffs ?? []) if (isTeam(t, h.team)) later(h.week > 0 ? h.year + 1 : h.year, `new user in ${h.year}`);
    for (const c of act?.admin?.changes ?? []) if (isTeam(t, c.team)) later(c.week > 0 ? c.year + 1 : c.year, `${c.name} took over in ${c.year}`);
    if (Number.isFinite(from)) out.set(t.id, { from, why: `Seasons before ${from} were another user's (${why})` });
  }
  return out;
}
