// What a sync report and the worker's log say about EA sign-ins. Both are public: sync_runs.report is readable by
// anyone for a public league (the league home page shows its first ** line), and the log is GitHub Actions on a public
// repo. So neither gets an EA account name or EA's reply: fixed wording, plus EA's error name and code (eaReason), and
// connections by id in the log.
// supabase/scripts/scrub_sync_report_ea_text.sql rewrites older reports to the same wording: change them together.
import { EaError } from "./client";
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

const word = (v: unknown) => (typeof v === "string" && /^[A-Za-z0-9_]{1,60}$/.test(v) ? v : "");

/**
 * An error as the worker's log may show it. An error around EA can carry its reply (EaError.detail, a JSON parser
 * quoting what it couldn't read): an EaError gives our own wording and EA's error name and code, anything else only
 * what kind of error it is.
 */
export function logError(e: unknown): string {
  if (e instanceof EaError) {
    const reason = eaReason(e.detail);
    return reason ? `${e.message} (EA returned ${reason}.)` : e.message;
  }
  const err = e as { name?: unknown; code?: unknown; cause?: { code?: unknown } } | null | undefined;
  return [word(err?.name) || "unknown error", word(err?.cause?.code) || word(err?.code)].filter(Boolean).join(" ");
}

/** Where an error was thrown: the stack's lines of code, without the message above them. */
export const stackFrames = (e: unknown): string =>
  e instanceof Error ? (e.stack || "").split("\n").filter((l) => /^\s+at .*:\d+:\d+\)?$/.test(l)).join("\n") : "";

/** The sync used an account other than the league's main one. */
export const otherAccountLine = (asked: boolean) => `- Synced with another EA account (${asked ? "the member who asked" : "backup"}).`;
