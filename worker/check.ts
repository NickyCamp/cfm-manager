// Is this pull whole enough to replace what's saved? EA can answer every call and still leave things out.

import type { LeagueData } from "../src/lib/league/types";

/** A Madden league has 32 teams. The least a league's first sync needs, when there's no earlier count to compare. */
export const MIN_TEAMS = 32;
/** A pull that's missing more than this share of the last sync's rostered players (practice squads included)
 *  altogether, from the rosters and the free agents alike, is taken as incomplete. A player who was cut or whose
 *  contract ran out is still in the pull as a free agent, and a free-agent purge removes players who weren't on a
 *  team, so neither the end of a season nor a purge stops a league syncing. */
export const MAX_MISSING_SHARE = 0.1;

/** What's missing from this pull, or null. `fresh` is this pull alone (before mergeHistory adds past players);
 *  `prev` must already be on this pull's team ids. */
export function incompletePull(prev: LeagueData | null, fresh: LeagueData): string | null {
  const before = prev?.teams.length || MIN_TEAMS;
  if (fresh.teams.length < before) return `${fresh.teams.length} teams, expected ${before}`;
  const had = prev?.players.filter((p) => p.team && !p.gone) || [];
  // A team that had nobody last time may still have nobody (a fantasy draft that hasn't happened yet).
  const rostered = new Set(fresh.players.map((p) => p.team)), filled = new Set(had.map((p) => p.team));
  const empty = fresh.teams.filter((t) => !rostered.has(t.id) && filled.has(t.id)).length;
  if (empty) return `${empty} of ${fresh.teams.length} team rosters are empty or missing`;
  const here = new Set(fresh.players.map((p) => p.id));
  const lost = had.filter((p) => !here.has(p.id)).length;
  if (lost > had.length * MAX_MISSING_SHARE) return `${lost} of the last sync's ${had.length} rostered players are missing from it`;
  return null;
}
