// What a sync report says about EA sign-ins. sync_runs.report is readable by anyone for a public league (the league
// home page shows its first ** line), so no EA account name and no error text goes in it: fixed wording, plus EA's
// error name and code (eaReason). The worker's log has the rest, by connection id.
// supabase/scripts/scrub_sync_report_ea_text.sql rewrites older reports to the same wording: change them together.
import { eaReason } from "./loginRetry";

/** expired: the saved sign-in no longer refreshes. removed: the connection is gone. refused: Madden said no. */
export type ConnectProblem = "expired" | "removed" | "refused";

export const EA_EXPIRED = "An EA sign-in for this league needs reconnecting. Connect EA again to keep syncing with it.";
export const EA_FAILED = "EA sign-in failed. EA may be down; try again in a few minutes.";

export function connectFailLine(f: {
  problem: ConnectProblem;
  /** The account that failed is the league's main one. */
  leagueAccount: boolean;
  /** More than the league's own account is in play, so say which attempt this was. */
  otherAccount: boolean;
  /** Another account is tried next. */
  trying: boolean;
  /** EA's reply, only for its error name and code. */
  detail?: string;
}): string {
  const next = f.trying ? " Trying another account." : "";
  if (f.problem === "expired") return `- **${EA_EXPIRED}**${next}`;
  if (f.problem === "removed") return `- **${f.leagueAccount ? "The EA account for this league was removed. Connect EA again." : "That EA account was removed."}**${next}`;
  const reason = eaReason(f.detail);
  return `- **Couldn't reach the league${f.otherAccount ? " with that EA account" : ""}:** ${EA_FAILED}${reason ? ` (EA returned ${reason}.)` : ""}${next}`;
}

/** The sync used an account other than the league's main one. */
export const otherAccountLine = (asked: boolean) => `- Synced with another EA account (${asked ? "the member who asked" : "backup"}).`;
