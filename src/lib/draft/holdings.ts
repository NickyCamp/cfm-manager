// The public Draft tab's list of each team and the picks it holds (the board above it is sheet.ts). The order is #draftskips'
// (board.ts); the owners are the pick tracker's, so a trade, fix or undo shows here at once. #draftskips keeps an admin's
// saved order until the next save; only the picks that admin fixed with "No trade" stand over the tracker here. The numbers
// an admin typed in from Madden stand over the estimates. Pure.
import type { PickLedger } from "../league/picks";
import { draftOrder } from "../league/playoffs";
import type { LeagueData, Team } from "../league/types";
import { buildBoard } from "./board";
import { checkedNote, shownNumbers } from "./numbers";
import type { DraftState } from "./state";

export type HeldPick = { round: number; orig: Team; pick: number | null };

/** Team id → the picks it holds in `year`'s draft. Null: neither a saved order nor the pick tracker to go on (without
 *  the tracker the saved order is shown as it is). `numbered`: this draft's order is known (from the standings), so picks
 *  have their numbers; numbers typed in from Madden show either way. */
export function holdings(d: LeagueData, o: { year: number; ledger: PickLedger | null; state: DraftState; numbered: boolean }): Map<number, HeldPick[]> | null {
  const saved = o.state.verified?.year === o.year ? o.state.verified : null;
  if (!saved && !o.ledger) return null;
  const teams = new Map(d.teams.map((t) => [t.id, t]));
  const out = new Map<number, HeldPick[]>(d.teams.map((t) => [t.id, []]));
  const state = o.ledger ? { ...o.state, verified: undefined } : o.state;
  const fixed = o.ledger ? saved?.fixed ?? {} : {};
  const rows = buildBoard(d, { year: o.year, ledger: o.ledger, state, activity: null }).rounds.flat();
  const typed = saved?.numbers ?? {};
  const shown = shownNumbers(rows, typed);
  for (const r of [...rows].sort((a, b) => a.round - b.round || (typed[a.key] ?? a.est) - (typed[b.key] ?? b.est))) {
    const owner = teams.get(fixed[r.key] ?? r.owner.id) ?? r.owner;
    out.get(owner.id)?.push({ round: r.round, orig: r.orig, pick: typed[r.key] ?? (o.numbered ? shown.get(r.key)! : null) });
  }
  return out;
}

/** The line over a draft's picks: numbers checked against Madden, else how firm the estimates are ("": none shown). */
export function numbersLabel(d: LeagueData, o: { year: number; state: DraftState }): string {
  const saved = o.state.verified?.year === o.year ? o.state.verified : null;
  return checkedNote(saved?.numbers, d.teams.length * 7) || (o.year === d.season.year + 1 ? pickNumbersNote(d) : "");
}

/** What the next draft's pick numbers are worth: they come from the standings, so they move until the Super Bowl is played. */
export function pickNumbersNote(d: LeagueData): string {
  if (d.games.some((g) => g.stage === 1 && g.week === 22 && g.final)) return "Final order.";
  const { pic } = draftOrder(d);
  if (pic.regularSeasonDone) return "Projected: the playoffs can still change the order.";
  return pic.throughWeek ? `Projected: if the season ended today, through Week ${pic.throughWeek}.` : "Projected: no games played yet, so these numbers will change.";
}
