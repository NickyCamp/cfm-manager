// What the calculator's incentive "Apply to ratings" has spent in this visit, kept beside the ratings it changed. Nothing
// tracks what a player took in the league before (Nick: "No budget"); these are purchases the panel itself just applied
// in front of the member, so the next plan counts from what is left and the store panel can say the ratings include them.
// Pure and small: the planner itself stays in incentivePath.ts, loaded only when it's used.
import { EML_INCENTIVES } from "./emlIncentives";

/** Purchases applied, by row key. */
export type AppliedIncentives = Readonly<Record<string, number>>;

/** His ratings as the calculator has them, and the incentive purchases applied to them. */
export type CalcSession = { ratings: number[]; applied: AppliedIncentives };

export type CalcSessionAction =
  /** A hand edit, or the rating-point path's Apply: what was already applied stays applied. */
  | { type: "edit"; ratings: number[] | ((now: number[]) => number[]) }
  /** The incentive path's Apply. */
  | { type: "incentives"; ratings: number[]; purchases: readonly { row: string; count: number }[] }
  /** Back to his own ratings, with nothing applied. */
  | { type: "reset"; ratings: number[] };

/** A player as first shown (the calculator starts one of these for each player). */
export const newSession = (ratings: number[]): CalcSession => ({ ratings, applied: {} });

export function calcSession(now: CalcSession, action: CalcSessionAction): CalcSession {
  if (action.type === "reset") return newSession(action.ratings);
  if (action.type === "edit") return { ...now, ratings: typeof action.ratings === "function" ? action.ratings(now.ratings) : action.ratings };
  const applied: Record<string, number> = { ...now.applied };
  for (const p of action.purchases) applied[p.row] = (applied[p.row] || 0) + p.count;
  return { ratings: action.ratings, applied };
}

export const hasApplied = (applied: AppliedIncentives) => Object.values(applied).some((n) => n > 0);

/** "Speed × 1, Receiving × 5", in the table's order; ofMax adds each row's player max ("Receiving × 5 of 6"). */
export const appliedText = (applied: AppliedIncentives, ofMax = false) => EML_INCENTIVES.filter((r) => (applied[r.key] || 0) > 0)
  .map((r) => `${r.label} × ${applied[r.key]}${ofMax ? ` of ${r.playerMax}` : ""}`).join(", ");
