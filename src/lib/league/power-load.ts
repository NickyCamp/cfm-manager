// Gathers every season a league has kept and builds its power rankings (power.ts).
// Used by the Power Rankings tab and the Discord /power picture.

import { cache } from "react";
import { getLeagueData, getLeagueSeasons, getSeasonStats } from "./load";
import { powerRankings, type PowerRankings, type PowerSeasonInput } from "./power";
import { historyOwners, type ActivityLike } from "./power-users";
import { applyForced, type ForcedGames } from "./simSeen";
import { leagueBySlugStrict } from "@/lib/discord/links";
import type { Game, LeagueData, TeamGame } from "./types";

function mergeGames(under: Game[], over: Game[]): Game[] {
  const m = new Map(under.map((g) => [g.id, g]));
  for (const g of over) {
    const was = m.get(g.id);
    if (was?.final && !g.final) continue; // offseason pulls can list a final as unplayed
    m.set(g.id, g);
  }
  return [...m.values()];
}

function mergeTeamGames(under: TeamGame[], over: TeamGame[]): TeamGame[] {
  const m = new Map(under.map((x) => [`${x.g}:${x.t}`, x]));
  for (const x of over) m.set(`${x.g}:${x.t}`, x);
  return [...m.values()];
}

/** This season (the archived copy merged with the live data) and every earlier season. */
export async function powerInputs(slug: string, d: LeagueData): Promise<{ current: PowerSeasonInput; past: PowerSeasonInput[]; owners: ReturnType<typeof historyOwners> }> {
  const arc = await getLeagueSeasons(slug);
  const year = d.season.year;
  const years = Object.keys(arc?.seasons ?? {}).map(Number).filter((y) => y && y < year);
  // without the league's settings nobody knows who ran a team or which past games were forced: past seasons are left out
  let unread = false;
  const [lg, curStats, ...pastStats] = await Promise.all([
    process.env.LOCAL_LEAGUE_DATA ? null : leagueBySlugStrict(slug).catch((e: Error) => { console.error("power: couldn't read the league's settings", slug, e.message); unread = true; return null; }),
    getSeasonStats(slug, year), ...years.map((y) => getSeasonStats(slug, y)),
  ]);
  // /set results onto archived games (load.ts only does this for the current season's live data)
  const forced = lg?.settings?.forcedGames as Record<string, ForcedGames> | undefined;
  const overlaid = (games: Game[], y: number) => { const out = games.map((g) => ({ ...g })); applyForced(out, forced?.[String(y)]); return out; };
  const current: PowerSeasonInput = {
    year,
    games: mergeGames(overlaid(arc?.seasons[String(year)]?.games ?? [], year), d.games),
    teamGames: mergeTeamGames(curStats?.teamGames ?? [], d.teamGames),
  };
  const past = unread ? [] : years.map((y, i) => {
    const season = arc!.seasons[String(y)];
    // CPU teams that season: only known once seasons save their users (2026-12-07 on)
    const known = season.teams.some((t) => t.user);
    return { year: y, games: overlaid(season.games, y), teamGames: pastStats[i]?.teamGames ?? [], ...(known ? { cpu: new Set(season.teams.filter((t) => !t.user).map((t) => t.id)) } : {}) };
  });
  // who ran each team when: history counts only the current user's seasons
  const owners = unread ? new Map() : historyOwners(d, arc?.seasons, (lg?.settings?.activity as ActivityLike | undefined) ?? null);
  return { current, past, owners };
}

/** The league's power rankings right now, or null before its first sync. */
export const getPowerRankings = cache(async (slug: string): Promise<PowerRankings | null> => {
  const d = await getLeagueData(slug);
  if (!d) return null;
  const { current, past, owners } = await powerInputs(slug, d);
  return powerRankings(d, current, past, owners);
});
