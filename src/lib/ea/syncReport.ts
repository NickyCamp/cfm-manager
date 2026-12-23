// What a sync report and the worker's log say about EA sign-ins. Both are public: sync_runs.report is readable by
// anyone for a public league (the league home page shows its first ** line), and the log is GitHub Actions on a public
// repo. So neither gets an EA account name or EA's reply: fixed wording, plus EA's error name and code (eaReason), and
// connections by id in the log.
// supabase/scripts/scrub_sync_report_ea_text.sql rewrites older reports to this wording: change them together.
import { SafeError } from "../safeError";
import { EaError } from "./client";
import { eaReason } from "./loginRetry";

/** expired: the saved sign-in no longer refreshes. removed: the connection is gone. refused: Madden wouldn't log it in.
 *  noleague: it logged in, then this league couldn't be opened. */
export type ConnectProblem = "expired" | "removed" | "refused" | "noleague";

export const EA_FAILED = "EA sign-in failed. EA may be down; try again in a few minutes, or connect EA again if it keeps happening.";
export const EA_NO_LEAGUE = "The EA account signed in but couldn't open this league: check it's still in the league, or reconnect another account.";

export function connectFailLine(f: {
  problem: ConnectProblem;
  /** The account that failed is the league's main one. */
  leagueAccount: boolean;
  /** It belongs to the member who asked for this sync. */
  asked?: boolean;
  /** More than the league's own account is in play, so say which attempt this was. */
  otherAccount: boolean;
  /** Another account is tried next. */
  trying: boolean;
  /** EA's reply, only for its error name and code. */
  detail?: string;
}): string {
  const next = f.trying ? " Trying another account." : "";
  if (f.problem === "expired") {
    const who = f.leagueAccount ? "The league's main EA account" : f.asked ? "The EA account of the member who asked" : "A backup EA account";
    return `- **${who} needs reconnecting. Connect EA again to keep syncing with it.**${next}`;
  }
  if (f.problem === "removed") return `- **${f.leagueAccount ? "The EA account for this league was removed. Connect EA again." : "That EA account was removed."}**${next}`;
  const reason = eaReason(f.detail);
  const what = f.problem === "noleague" ? EA_NO_LEAGUE : EA_FAILED;
  return `- **Couldn't reach the league${f.otherAccount ? " with that EA account" : ""}:** ${what}${reason ? ` (EA returned ${reason}.)` : ""}${next}`;
}

const word = (v: unknown) => (typeof v === "string" && /^[A-Za-z0-9_]{1,60}$/.test(v) ? v : "");
/** Messages Node writes that carry no data: a failed connection, and a saved sign-in the key doesn't open. */
const PLAIN_MESSAGES = ["fetch failed", "Unsupported state or unable to authenticate data"];

/**
 * An error as the worker's log may show it. An error around EA can carry its reply (EaError.detail, a JSON parser
 * quoting what it couldn't read), so messages are printed only when we know who wrote them: ours (SafeError, and
 * EaError with EA's error name and code) and the two plain ones above. Anything else gives its kind and code.
 */
export function logError(e: unknown): string {
  if (e instanceof EaError) {
    const reason = eaReason(e.detail);
    return reason ? `${e.message} (EA returned ${reason}.)` : e.message;
  }
  if (e instanceof SafeError) return e.message.slice(0, 200);
  const err = e as { name?: unknown; message?: unknown; code?: unknown; cause?: { code?: unknown } } | null | undefined;
  const kind = word(err?.name) || "unknown error";
  const code = word(err?.cause?.code) || word(err?.code);
  const message = PLAIN_MESSAGES.find((m) => m === err?.message);
  return `${kind}${message ? `: ${message}` : ""}${code ? ` (${code})` : ""}`;
}

/** Where an error was thrown: the stack's lines of code, without the message above them. */
export const stackFrames = (e: unknown): string =>
  e instanceof Error ? (e.stack || "").split("\n").filter((l) => /^\s+at .*:\d+:\d+\)?$/.test(l)).join("\n") : "";

/** The sync used an account other than the league's main one. */
export const otherAccountLine = (asked: boolean) => `- Synced with another EA account (${asked ? "the member who asked" : "backup"}).`;
