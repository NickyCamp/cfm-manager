// The public Draft tab (Nick, 2026-12-31): each team and the picks it holds, nothing else. The same order and owners as
// #draftskips (board.ts): the admin's saved order when there is one for this draft, else the pick tracker's. Pure.
import type { PickLedger } from "../league/picks";
import type { LeagueData, Team } from "../league/types";
import { buildBoard } from "./board";
import type { DraftState } from "./state";

export type HeldPick = { round: number; orig: Team; pick: number | null };

/** Team id → the picks it holds in `year`'s draft. Null: neither a saved order nor the pick tracker to go on.
 *  `numbered`: this draft's order is known (from the standings), so picks have their numbers. */
export function holdings(d: LeagueData, o: { year: number; ledger: PickLedger | null; state: DraftState; numbered: boolean }): Map<number, HeldPick[]> | null {
  const saved = o.state.verified?.year === o.year;
  if (!saved && !o.ledger) return null;
  const out = new Map<number, HeldPick[]>(d.teams.map((t) => [t.id, []]));
  for (const r of buildBoard(d, { year: o.year, ledger: o.ledger, state: o.state, activity: null }).rounds.flat()) {
    out.get(r.owner.id)?.push({ round: r.round, orig: r.orig, pick: o.numbered ? r.pick : null });
  }
  return out;
}
