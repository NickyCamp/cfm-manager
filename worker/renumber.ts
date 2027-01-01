// EA's team-id renumbering (teamIds.ts): what the league keeps in its settings under team ids is moved onto the new
// ids in the same sync. Without it the pick tracker would replay commissioner moves and approved pick trades between ids
// no team has any more (every team would look like it owns its own picks again), results an admin forced with /set would
// name no team, and the activity counts would lose who played.

import { remapPickMoves, remapProposalPicks, remapTradePicks } from "../src/lib/league/teamIds";
import type { TradePicks } from "../src/lib/league/history";
import type { PickMove } from "../src/lib/league/picks";
import type { ForcedGames } from "../src/lib/discord/forceResult";
import type { ActivityState } from "../src/lib/discord/activity";
import type { DraftState } from "../src/lib/draft/state";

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

/** `o` with each value changed by `f`; anything that isn't an object is left as it is. */
const each = (o: unknown, f: (v: unknown) => unknown): unknown =>
  (o && typeof o === "object" && !Array.isArray(o) ? Object.fromEntries(Object.entries(o).map(([k, v]) => [k, f(v)])) : o);

/** settings.cpuGames (season → game → mark): the marked team. An unreadable entry mustn't stop the sync's save. */
const movedCpuGames = (all: unknown, m: Map<number, number>) => each(all, (games) => each(games, (c) => {
  const team = (c as { team?: unknown } | null)?.team;
  return typeof team === "number" ? { ...(c as object), team: m.get(team) ?? team } : c;
}));

/** settings.activity: who played each game counted so far, and each team's last seen user, both keyed by team id. */
function movedActivity(a: ActivityState, m: Map<number, number>): ActivityState {
  return {
    ...a,
    ...(a.games ? { games: Object.fromEntries(Object.entries(a.games).map(([id, rec]) => [id, { ...rec, by: rekey(rec.by, m) }])) } : {}),
    ...(a.owners ? { owners: rekey(a.owners, m) } : {}),
    ...(a.byes?.teams ? { byes: { ...a.byes, teams: rekey(a.byes.teams, m) } } : {}),
  };
}

/** settings.draft: answers by team id, the saved pick order's "<round>-<team>" picks and their owners (and the ones fixed with no trade, and the typed pick numbers), the finished draft's kept order and the recap's teams. */
function movedDraft(d: DraftState, m: Map<number, number>): DraftState {
  const id = (t: number) => m.get(t) ?? t;
  const picks = <T,>(o: Record<string, T>, value: (v: T) => T) => Object.fromEntries(Object.entries(o).map(([k, v]) => {
    const [round, orig] = k.split("-");
    return [`${round}-${id(Number(orig))}`, value(v)];
  }));
  return {
    ...d,
    ...(d.answers ? { answers: rekey(d.answers, m) } : {}),
    ...(d.verified ? { verified: { ...d.verified, owners: picks(d.verified.owners ?? {}, id), skips: picks(d.verified.skips ?? {}, (v) => v), fixed: picks(d.verified.fixed ?? {}, id), ...(d.verified.numbers ? { numbers: picks(d.verified.numbers, (v) => v) } : {}) } } : {}),
    ...(d.last?.order ? { last: { ...d.last, order: { owners: picks(d.last.order.owners ?? {}, id), ...(d.last.order.numbers ? { numbers: picks(d.last.order.numbers, (v) => v) } : {}) } } } : {}),
    ...(d.recap ? { recap: { ...d.recap, todo: d.recap.todo.map(id), posts: rekey(d.recap.posts, m) } } : {}),
  };
}

/** The settings with tradePicks, pickMoves, forcedGames, cpuGames, activity and draft on the new team ids, or null when there's nothing to move. */
export function settingsOnNewTeamIds(s: Record<string, unknown>, m: Map<number, number>): Record<string, unknown> | null {
  if (!m.size) return null;
  const tp = s.tradePicks as TradePicks | undefined;
  const moves = s.pickMoves as PickMove[] | undefined;
  const done = s.proposalPicks as Record<string, string> | undefined;
  const forced = s.forcedGames as ForcedGames | undefined;
  const activity = s.activity as ActivityState | undefined;
  const cpu = s.cpuGames;
  const draft = s.draft as DraftState | undefined;
  if (!tp && !moves?.length && !done && !forced && !activity && !cpu && !draft) return null;
  const out = { ...s };
  if (tp) out.tradePicks = remapTradePicks(tp, m);
  if (moves?.length) out.pickMoves = remapPickMoves(moves, m);
  if (done) out.proposalPicks = remapProposalPicks(done, m);
  if (forced) out.forcedGames = movedForces(forced, m);
  if (activity) out.activity = movedActivity(activity, m);
  if (cpu) out.cpuGames = movedCpuGames(cpu, m);
  if (draft) out.draft = movedDraft(draft, m);
  return JSON.stringify(out) === JSON.stringify(s) ? null : out;
}
