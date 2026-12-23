// Is this pull whole enough to replace what's saved? EA can answer every call and still leave things out.

import type { LeagueData } from "../src/lib/league/types";

/** A Madden league has 32 teams. Used on a league's first sync, when there's no earlier count to compare. */
export const MIN_TEAMS = 32;
/** A pull with this much fewer players (rostered and free agents) than the last one is taken as incomplete. */
export const MAX_PLAYER_DROP = 0.1;

/** What's missing from this pull, or null. `fresh` is this pull alone (before mergeHistory adds past players). */
export function incompletePull(prev: LeagueData | null, fresh: LeagueData): string | null {
  const before = prev?.teams.length || 0;
  if (before ? fresh.teams.length !== before : fresh.teams.length < MIN_TEAMS) {
    return `${fresh.teams.length} teams, expected ${before || MIN_TEAMS}`;
  }
  const rostered = new Set(fresh.players.map((p) => p.team));
  const empty = fresh.teams.filter((t) => !rostered.has(t.id)).length;
  if (empty) return `${empty} of ${fresh.teams.length} team rosters are empty or missing`;
  const had = prev?.players.filter((p) => !p.gone).length || 0;
  if (fresh.players.length < had * (1 - MAX_PLAYER_DROP)) return `${fresh.players.length} players, down from ${had}`;
  return null;
}
