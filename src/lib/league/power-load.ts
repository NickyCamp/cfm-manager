// Gathers every season a league has kept and builds its power rankings (power.ts).
// Used by the Power Rankings tab and the Discord /power picture.

import { cache } from "react";
import { getLeagueData, getLeagueSeasons, getSeasonStats } from "./load";
import { powerRankings, type PowerRankings, type PowerSeasonInput } from "./power";
import { historyOwners, type ActivityLike } from "./power-users";
import { leagueBySlug } from "@/lib/discord/links";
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
  const [lg, curStats, ...pastStats] = await Promise.all([
    process.env.LOCAL_LEAGUE_DATA ? null : leagueBySlug(slug).catch(() => null),
    getSeasonStats(slug, year), ...years.map((y) => getSeasonStats(slug, y)),
  ]);
  const current: PowerSeasonInput = {
    year,
    games: mergeGames(arc?.seasons[String(year)]?.games ?? [], d.games),
    teamGames: mergeTeamGames(curStats?.teamGames ?? [], d.teamGames),
  };
  const past = years.map((y, i) => {
    const season = arc!.seasons[String(y)];
    // CPU teams that season: only known once seasons save their users (2026-12-07 on)
    const known = season.teams.some((t) => t.user);
    return { year: y, games: season.games, teamGames: pastStats[i]?.teamGames ?? [], ...(known ? { cpu: new Set(season.teams.filter((t) => !t.user).map((t) => t.id)) } : {}) };
  });
  // who ran each team when: history counts only the current user's seasons
  const owners = historyOwners(d, arc?.seasons, (lg?.settings?.activity as ActivityLike | undefined) ?? null);
  return { current, past, owners };
}

/** The league's power rankings right now, or null before its first sync. */
export const getPowerRankings = cache(async (slug: string): Promise<PowerRankings | null> => {
  const d = await getLeagueData(slug);
  if (!d) return null;
  const { current, past, owners } = await powerInputs(slug, d);
  return powerRankings(d, current, past, owners);
});
