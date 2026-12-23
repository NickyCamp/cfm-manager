// How a run treats its leagues: a crash is recorded as that league's failed sync, the other leagues still run,
// and the workflow goes red.

import { logError, stackFrames, type ConnectProblem } from "../src/lib/ea/syncReport";

/** No league is started once a run has gone this long. The job stops at 120 minutes, and the last league started
 *  still needs time for its pull (20 minutes at most, pull.ts) and posts. */
export const RUN_BUDGET_MS = 95 * 60_000;

/** A league's sync result. "needs EA reconnect" is a failed sync for the league, but nothing is wrong with the run. */
export type Outcome = "synced" | "unchanged" | "failed" | "needs EA reconnect";

/** True when every account tried can only be fixed by someone connecting EA again (or there's none to try).
 *  A refused login or a sign-in that couldn't be renewed may be our fault or EA's, so those are real errors. */
export const onlyReconnect = (problems: Iterable<ConnectProblem>): boolean =>
  [...problems].every((p) => p === "expired" || p === "removed" || p === "noleague");

/** Least recently attempted first (never attempted before all), so a league a run had no time for goes first next
 *  time. `lastRun` gives when its newest sync started; one that can't be read keeps its place at the front. */
export async function longestWaitingFirst<L>(leagues: L[], lastRun: (lg: L) => Promise<string | null>): Promise<L[]> {
  const at = await Promise.all(leagues.map(async (lg) => Date.parse((await lastRun(lg).catch(() => null)) || "") || 0));
  return leagues.map((lg, i) => ({ lg, i })).sort((a, b) => at[a.i] - at[b.i] || a.i - b.i).map((x) => x.lg);
}

/** How long after its last pull an unchanged league is pulled again (trades and signings don't move the key). */
export const STALE_HOURS = 20;

/** Whether an automatic sync can skip the pull. A failed last sync never skips: its moves aren't saved yet. */
export function nothingNew(lg: { last_sync_key: string | null; last_synced_at: string | null; last_sync_status?: string | null }, syncKey: string, now = Date.now()): boolean {
  const staleHours = lg.last_synced_at ? (now - Date.parse(lg.last_synced_at)) / 3.6e6 : Infinity;
  return lg.last_sync_status !== "failed" && lg.last_sync_key === syncKey && staleHours < STALE_HOURS;
}

/** Runs a league's sync; any throw is recorded through `finish` as a failed run. */
export async function recordingCrashes<T>(body: () => Promise<T>, finish: () => Promise<T>, log: (s: string) => void): Promise<T> {
  try {
    return await body();
  } catch (e) {
    console.error(stackFrames(e));
    // never the error as it came: it can carry EA's reply, and the report and log are public
    log(`- **The sync stopped on an error:** ${logError(e)}. The next sync tries again.`);
    return finish();
  }
}

/** Every league in turn. `one` returns its result word; "failed", or a throw, marks the run as failed. Once
 *  `budgetMs` has passed, the leagues left are skipped (not a failure). */
export async function eachLeague<L extends { slug: string }>(
  leagues: L[], one: (lg: L) => Promise<string>, { budgetMs = RUN_BUDGET_MS, now = Date.now } = {},
): Promise<{ results: string[]; failed: boolean }> {
  const results: string[] = [];
  let failed = false;
  const start = now();
  for (const lg of leagues) {
    if (now() - start >= budgetMs) {
      results.push(`${lg.slug}: skipped, the run's ${budgetMs / 60_000} minutes were up (it syncs next run)`);
      console.log(`[${lg.slug}] Skipped: the run's time was up. It syncs next run.`);
      continue;
    }
    try {
      const result = await one(lg);
      if (result === "failed") failed = true;
      results.push(`${lg.slug}: ${result}`);
    } catch (e) {
      // never the error itself: a crash while pulling can carry EA's reply, and this log is public
      failed = true;
      results.push(`${lg.slug}: crashed (${logError(e)})`);
      console.error(`[${lg.slug}] ${logError(e)}\n${stackFrames(e)}`);
    }
  }
  return { results, failed };
}
