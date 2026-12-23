// EA's team-id renumbering (teamIds.ts): what the league keeps in its settings under team ids is moved onto the new
// ids in the same sync, or the pick tracker would replay commissioner moves and approved pick trades between ids no
// team has any more, and every team would look like it owns its own picks again.

import { remapPickMoves, remapTradePicks } from "../src/lib/league/teamIds";
import type { TradePicks } from "../src/lib/league/history";
import type { PickMove } from "../src/lib/league/picks";

/** The settings with tradePicks and pickMoves on the new team ids, or null when there's nothing to move. */
export function settingsOnNewTeamIds(s: Record<string, unknown>, m: Map<number, number>): Record<string, unknown> | null {
  if (!m.size) return null;
  const tp = s.tradePicks as TradePicks | undefined;
  const moves = s.pickMoves as PickMove[] | undefined;
  if (!tp && !moves?.length) return null;
  const out = { ...s };
  if (tp) out.tradePicks = remapTradePicks(tp, m);
  if (moves?.length) out.pickMoves = remapPickMoves(moves, m);
  return JSON.stringify(out) === JSON.stringify(s) ? null : out;
}
