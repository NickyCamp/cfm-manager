// EA's team-id renumbering (teamIds.ts): what the league keeps in its settings under team ids is moved onto the new
// ids in the same sync. Without it the pick tracker would replay commissioner moves and approved pick trades between ids
// no team has any more (every team would look like it owns its own picks again), results an admin forced with /set would
// name no team, and the activity counts would lose who played.

import { remapPickMoves, remapTradePicks } from "../src/lib/league/teamIds";
import type { TradePicks } from "../src/lib/league/history";
import type { PickMove } from "../src/lib/league/picks";
import type { ForcedGames } from "../src/lib/discord/forceResult";
import type { ActivityState } from "../src/lib/discord/activity";
import type { CpuGames } from "../src/lib/league/cpuGames";

/** An object keyed by team id, on the new ids. */
const rekey = <T,>(o: Record<string, T>, m: Map<number, number>) => Object.fromEntries(Object.entries(o).map(([id, v]) => [String(m.get(Number(id)) ?? id), v]));

/** settings.forcedGames (season → game → result): the winner and the teams credited as active. */
function movedForces(all: ForcedGames, m: Map<number, number>): ForcedGames {
  const r = (id: number) => m.get(id) ?? id;
  return Object.fromEntries(Object.entries(all).map(([year, games]) => [year, Object.fromEntries(Object.entries(games).map(([game, f]) => [game, {
    ...f,
    ...(f.team != null ? { team: r(f.team) } : {}),
    ...(f.activity != null ? { activity: Array.isArray(f.activity) ? f.activity.map(r) : r(f.activity) } : {}),
  }]))]));
}

/** settings.cpuGames (season → game → mark): the marked team. */
const movedCpuGames = (all: CpuGames, m: Map<number, number>): CpuGames => Object.fromEntries(Object.entries(all).map(([year, games]) =>
  [year, Object.fromEntries(Object.entries(games).map(([game, c]) => [game, { ...c, team: m.get(c.team) ?? c.team }]))]));

/** settings.activity: who played each game counted so far, and each team's last seen user, both keyed by team id. */
function movedActivity(a: ActivityState, m: Map<number, number>): ActivityState {
  return {
    ...a,
    ...(a.games ? { games: Object.fromEntries(Object.entries(a.games).map(([id, rec]) => [id, { ...rec, by: rekey(rec.by, m) }])) } : {}),
    ...(a.owners ? { owners: rekey(a.owners, m) } : {}),
  };
}

/** The settings with tradePicks, pickMoves, forcedGames, cpuGames and activity on the new team ids, or null when there's nothing to move. */
export function settingsOnNewTeamIds(s: Record<string, unknown>, m: Map<number, number>): Record<string, unknown> | null {
  if (!m.size) return null;
  const tp = s.tradePicks as TradePicks | undefined;
  const moves = s.pickMoves as PickMove[] | undefined;
  const forced = s.forcedGames as ForcedGames | undefined;
  const activity = s.activity as ActivityState | undefined;
  const cpu = s.cpuGames as CpuGames | undefined;
  if (!tp && !moves?.length && !forced && !activity && !cpu) return null;
  const out = { ...s };
  if (tp) out.tradePicks = remapTradePicks(tp, m);
  if (moves?.length) out.pickMoves = remapPickMoves(moves, m);
  if (forced) out.forcedGames = movedForces(forced, m);
  if (activity) out.activity = movedActivity(activity, m);
  if (cpu) out.cpuGames = movedCpuGames(cpu, m);
  return JSON.stringify(out) === JSON.stringify(s) ? null : out;
}
