// What a sync report and the worker's log say about EA sign-ins. Both are public: sync_runs.report is readable by
// anyone for a public league (the league home page shows its first ** line), and the log is GitHub Actions on a public
// repo. So neither gets an EA account name or EA's reply: fixed wording, plus EA's error name and code (eaReason), and
// connections by id in the log.
// supabase/scripts/scrub_sync_report_ea_text.sql rewrites older reports to this wording: change them together.
import { SafeError } from "../safeError";
import { EaError } from "./client";
import { HIGH_LOAD } from "./constants";
import { eaReason } from "./loginRetry";

/** expired: EA turned the saved sign-in down. refresh: it couldn't be renewed for another reason (our side or EA's).
 *  removed: the connection is gone. refused: Madden didn't let it in, or EA is in trouble. noleague: it logged in, then
 *  EA refused it this league. */
export type ConnectProblem = "expired" | "refresh" | "removed" | "refused" | "noleague";

export const EA_FAILED = "EA sign-in failed. EA may be down; try again in a few minutes before reconnecting.";
export const EA_REFRESH_FAILED = "Couldn't refresh the EA sign-in (our side or EA's). Try again before reconnecting.";
export const EA_NO_LEAGUE = "The EA account signed in but couldn't open this league: check it's still in the league, or reconnect another account.";

/** The sign-in server's errors that mean our request or client secret is wrong, not the saved sign-in. */
const OUR_MISTAKES = ["invalid_client", "unauthorized_client", "invalid_request", "unsupported_grant_type", "invalid_scope"];

/** Whether EA itself turned the saved sign-in down, so that only connecting again will help. */
export function refreshRejected(e: unknown): boolean {
  if (!(e instanceof EaError)) return false; // our secrets or key, the network, a bug
  if (e.errorName === "invalid_grant") return true;
  const status = e.status ?? 0;
  if (status < 400 || status >= 500 || status === 408 || status === 429) return false;
  // Only an answer from the sign-in server itself: an empty, plain-text or web-page refusal is something in front of it.
  const detail = e.detail ?? "";
  return !OUR_MISTAKES.includes(e.errorName ?? "") && (/^\s*\{/.test(detail) || /\binvalid_grant\b/.test(detail));
}

/** Whether a sign-in failed on our side (our keys or secret, our database, a bug) rather than at EA or on the way
 *  to it. The workflow goes red for these only. */
export function ourFault(e: unknown): boolean {
  if (e instanceof EaError) return OUR_MISTAKES.includes(e.errorName ?? "");
  const err = e as { name?: unknown; message?: unknown } | null | undefined;
  // undici's two network errors, and our own time limits
  return !(err?.name === "TimeoutError" || err?.name === "AbortError" || err?.message === "fetch failed" || err?.message === "terminated");
}

/** Error names that say EA's servers are in trouble, whatever account asks. */
const EA_TROUBLE = /SYSTEM|TIMEOUT|UNAVAILABLE|OVERLOAD|DATABASE|^ERR_DB|SERVER|INTERNAL|CONNECT/;

/** After a good login the league didn't open: about this account (EA named an error for it), or EA's trouble? */
export function leagueProblem(e: unknown): "noleague" | "refused" {
  if (!(e instanceof EaError) || !e.errorName) return "refused"; // no answer, or one that couldn't be read
  return EA_TROUBLE.test(e.errorName) || e.errorCode === HIGH_LOAD || (e.status ?? 0) >= 500 ? "refused" : "noleague";
}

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
  /** The team of the member whose account it is, when it isn't the league's main one and the team is known. */
  team?: string | null;
  /** EA's reply, only for its error name and code. */
  detail?: string;
}): string {
  const next = f.trying ? " Trying another account." : "";
  // a team's abbreviation only: team_abbr is typed by hand, so anything else is left out
  const whose = !f.leagueAccount && /^[A-Za-z0-9]{2,4}$/.test(f.team ?? "") ? ` (the ${f.team} manager's)` : "";
  if (f.problem === "expired") {
    const who = f.leagueAccount ? "The league's main EA account" : f.asked ? "The EA account of the member who asked" : "A backup EA account";
    return `- **${who}${whose} needs reconnecting. Connect EA again to keep syncing with it.**${next}`;
  }
  if (f.problem === "refresh") return `- **${EA_REFRESH_FAILED}**${next}`;
  if (f.problem === "removed") return `- **${f.leagueAccount ? "The EA account for this league was removed. Connect EA again." : "That EA account was removed."}**${next}`;
  const reason = eaReason(f.detail);
  const what = f.problem === "noleague" ? EA_NO_LEAGUE : EA_FAILED;
  return `- **Couldn't reach the league${f.otherAccount ? ` with that EA account${whose}` : ""}:** ${what}${reason ? ` (EA returned ${reason}.)` : ""}${next}`;
}

/** The report's lines when the sign-in couldn't be renewed partway through a pull. One EA turned down has been marked
 *  expired, so it says to reconnect, and that line comes first (the league page shows the report's first bold line). */
export function renewalFailLines(e: unknown, who: { leagueAccount: boolean; asked?: boolean; otherAccount: boolean; team?: string | null }): string[] {
  const what = `The EA sign-in couldn't be renewed partway through the pull, so it wasn't saved:`;
  if (!refreshRejected(e)) return [`- **${what}** ${logError(e)}`];
  return [connectFailLine({ ...who, problem: "expired", trying: false }), `- ${what} ${logError(e)}`];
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
    // the sign-in server names its error in "error", which eaReason doesn't read: the code word only (lower case, no spaces)
    const signIn = /^[a-z_]{1,40}$/.test(e.errorName ?? "") ? e.errorName : "";
    const reason = signIn || eaReason(e.detail);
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
