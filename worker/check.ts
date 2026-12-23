// Is this pull whole enough to replace what's saved? EA can answer every call and still leave things out.

import type { LeagueData } from "../src/lib/league/types";

/** A Madden league has 32 teams. Used on a league's first sync, when there's no earlier count to compare. */
export const MIN_TEAMS = 32;
/** A pull with this much fewer rostered players (practice squads included) than the last one is taken as incomplete.
 *  Free agents aren't counted: Madden clears them out in bulk, and that mustn't stop a league syncing. */
export const MAX_PLAYER_DROP = 0.1;

const rosteredCount = (d: LeagueData) => d.players.filter((p) => p.team && !p.gone).length;

/** What's missing from this pull, or null. `fresh` is this pull alone (before mergeHistory adds past players). */
export function incompletePull(prev: LeagueData | null, fresh: LeagueData): string | null {
  const before = prev?.teams.length || 0;
  if (before ? fresh.teams.length !== before : fresh.teams.length < MIN_TEAMS) {
    return `${fresh.teams.length} teams, expected ${before || MIN_TEAMS}`;
  }
  const rostered = new Set(fresh.players.map((p) => p.team));
  const empty = fresh.teams.filter((t) => !rostered.has(t.id)).length;
  if (empty) return `${empty} of ${fresh.teams.length} team rosters are empty or missing`;
  const had = prev ? rosteredCount(prev) : 0, now = rosteredCount(fresh);
  if (now < had * (1 - MAX_PLAYER_DROP)) return `${now} rostered players, down from ${had}`;
  return null;
}
