// How a run treats its leagues: a crash is recorded as that league's failed sync, the other leagues still run,
// and the workflow goes red.

import { logError, stackFrames } from "../src/lib/ea/syncReport";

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

/** Every league in turn. `one` returns its result word; "failed", or a throw, marks the run as failed. */
export async function eachLeague<L extends { slug: string }>(leagues: L[], one: (lg: L) => Promise<string>): Promise<{ results: string[]; failed: boolean }> {
  const results: string[] = [];
  let failed = false;
  for (const lg of leagues) {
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
