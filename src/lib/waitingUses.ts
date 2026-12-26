// The side of store/follow.ts that reads and writes (outside lib/store and lib/redemptions: it reads both catalogs, each for its own table's
// uses), run at the end of the 15-minute cron (discord/storeTracker.ts storeTrackerCron), in every league.
// The cron rather than the sync worker: nothing here can fail or slow a sync, it runs after the checks against Madden (which decide what a
// waiting use counts on), and whatever it doesn't finish is picked up by the next run.
// With nothing waiting it costs one small read per table. The league's data is read once per sync for a league with waiting uses that change
// numbers, and only the queue posts whose lines changed are edited: #store-purchases and #redemption-log never are.
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Player } from "@/lib/league/types";
import { leaguesById, type League } from "@/lib/redemptions/cron";
import { loadPendingGrantUses } from "@/lib/redemptions/db";
import { inventoryOrDefault } from "@/lib/redemptions/inventoryDb";
import { grantViewOf } from "@/lib/redemptions/queue";
import { supabaseAdmin } from "@/lib/supabase/server";
import { catalogOrDefault } from "@/lib/store/catalogDoc/db";
import type { Catalog } from "@/lib/store/catalogDoc/types";
import { followable, followRatings } from "@/lib/store/follow";
import { loadPendingStoreUses, saveSnapshot, type UseTable } from "@/lib/store/queueDb";
import { viewOf, type QueueRow } from "@/lib/store/queueText";
import type { Snapshot } from "@/lib/store/verify";
import { freshLeagueData, stackedUses } from "@/lib/store/verifyRun";

export type FollowDeps = {
  client(): SupabaseClient;
  /** The league's synced data, read afresh. */
  data(slug: string): Promise<{ players: Player[]; pulledAt?: string | null } | null>;
  catalog(leagueId: string, table: UseTable): Promise<Catalog>;
  /** Edits a use's post in the admins' channel. False: it couldn't be. */
  redraw(leagueId: string, messageId: string): Promise<boolean>;
  log(message: string): void;
  /** Ms since epoch: nothing further is started after it. */
  deadline?: number;
};

/** A post that won't edit is tried this many times, then left as it is. */
const REDRAW_TRIES = 3;
/** A use made this soon after a sync may have read the data from before it (the site keeps it in memory). */
const SNAPSHOT_LAG_MS = 5 * 60_000;
/** A sync's data is pulled at most this long before leagues.last_synced_at is stamped: the worker saves it and posts to Discord in between
 *  (worker/run.ts gives a league 20 minutes). */
const SYNC_SPAN_MS = 30 * 60_000;

/** Can this data be the latest sync's? A copy from an earlier one is compared, but the sync isn't marked as seen. `seen`: the sync last compared. */
const fromSync = (pulledAt: string, synced: string, seen: string | undefined): boolean =>
  Date.parse(pulledAt) >= Date.parse(synced) - SYNC_SPAN_MS && (!seen || seen === synced || Date.parse(pulledAt) > Date.parse(seen));

const realDeps = (): FollowDeps => ({
  client: supabaseAdmin,
  data: freshLeagueData,
  catalog: (leagueId, table) => (table === "redemption_uses" ? inventoryOrDefault(leagueId) : catalogOrDefault(leagueId)),
  redraw: async (leagueId, messageId) => {
    const { withMaxWait } = await import("@/lib/discord/rest");
    // a long rate limit isn't waited out: the next run tries again
    // strict: a post whose numbers can't be worked out just now is left as it is, and stays owed
    return withMaxWait(10_000, async () => {
      if (messageId.startsWith("grant:")) return (await import("@/lib/discord/redemptionTracker")).refreshGrantPost(leagueId, messageId, undefined, { strict: true });
      const q = await import("@/lib/discord/storeQueue");
      return q.redrawQueuePost(leagueId, messageId, q.realDeps({ strict: true }));
    });
  },
  log: (m) => console.error(m),
});

const tableOf = (messageId: string): UseTable => (messageId.startsWith("grant:") ? "redemption_uses" : "store_uses");
/** A use's player lines as its queue post words them. */
const linesOf = (row: QueueRow, others: readonly QueueRow[], catalog: Catalog): string =>
  JSON.stringify((tableOf(row.messageId) === "redemption_uses" ? grantViewOf : viewOf)(row, { catalog, others }).players);

/** One league's waiting uses against its latest sync. `pending`: its waiting uses with a snapshot. Returns how many posts were drawn again. */
async function followLeague(league: League, pending: QueueRow[], deps: FollowDeps): Promise<number> {
  const synced = league.lastSyncedAt;
  const due = (r: QueueRow) => Boolean(synced && r.before?.at === "use" && r.before.sync !== synced && Date.parse(synced) > Date.parse(r.usedAt) - SNAPSHOT_LAG_MS);
  const owed = (r: QueueRow) => Boolean(r.before?.redraw);
  if (!pending.some((r) => due(r) || owed(r))) return 0;
  const catalogs = new Map<UseTable, Catalog>();
  for (const table of ["store_uses", "redemption_uses"] as const) catalogs.set(table, await deps.catalog(league.id, table));
  const catalogOf = (r: QueueRow) => catalogs.get(tableOf(r.messageId))!;
  // a dev upgrade or an item done as written shows no numbers: the data isn't read for one
  const compare = followable(pending, catalogOf).some(due);
  /** Posts to draw again, with the snapshot as saved. */
  const draw = new Map<string, Snapshot>(pending.filter(owed).map((r) => [r.messageId, r.before!]));
  if (compare) {
    const all = await stackedUses(league.id, league.seasonStarts, deps.client);
    const data = await deps.data(league.slug);
    if (!data?.pulledAt) deps.log(`waiting uses ${league.slug}: the synced data couldn't be read; compared next run`);
    else {
      const { snapshots, stale } = followRatings(all, data.players, data.pulledAt, catalogOf);
      if (stale.size) deps.log(`waiting uses ${league.slug}: the synced data (pulled ${data.pulledAt}) is older than some uses' ratings; compared next run`);
      let behind = false;
      const next = all.map((r) => (snapshots.has(r.messageId) ? { ...r, before: snapshots.get(r.messageId)! } : r));
      for (const [i, row] of all.entries()) {
        const snapshot = snapshots.get(row.messageId);
        if (!snapshot) continue;
        try {
          const changed = Boolean(row.queueMessageId) && linesOf(row, all, catalogOf(row)) !== linesOf(next[i], next, catalogOf(row));
          const latest = fromSync(data.pulledAt, synced!, row.before?.sync);
          behind ||= !latest;
          const save: Snapshot = { ...snapshot, ...(latest && !stale.has(row.messageId) ? { sync: synced! } : {}), ...(changed ? { redraw: REDRAW_TRIES } : {}) };
          if (JSON.stringify(save) === JSON.stringify(row.before)) continue;
          if (!(await saveSnapshot(league.id, row.messageId, save, deps.client, tableOf(row.messageId)))) continue; // applied or cancelled meanwhile
          if (save.redraw) draw.set(row.messageId, save);
        } catch (e) { deps.log(`waiting uses ${league.slug}: use ${row.requestId}: ${(e as Error).message}`); }
      }
      if (behind) deps.log(`waiting uses ${league.slug}: the synced data (pulled ${data.pulledAt}) is from before the latest sync (${synced}); compared again next run`);
    }
  }
  let drawn = 0;
  for (const [messageId, snapshot] of draw) {
    if (Date.now() >= (deps.deadline ?? Infinity)) { deps.log(`waiting uses ${league.slug}: out of time; the other posts are drawn next run`); break; }
    try {
      const ok = await deps.redraw(league.id, messageId).catch((e: Error) => { deps.log(`waiting uses ${league.slug}: couldn't redraw the post of use ${messageId}: ${e.message}`); return false; });
      const left = ok ? 0 : snapshot.redraw! - 1;
      if (ok) drawn++;
      else if (!left) deps.log(`waiting uses ${league.slug}: gave up on the post of use ${messageId}: it may show old numbers (the site's queue has the current ones)`);
      // (a field left undefined isn't saved)
      await saveSnapshot(league.id, messageId, { ...snapshot, redraw: left || undefined }, deps.client, tableOf(messageId));
    } catch (e) { deps.log(`waiting uses ${league.slug}: use ${messageId}: ${(e as Error).message}`); }
  }
  return drawn;
}

/** One run over every league. Never throws; says what it did, by league. */
export async function followCron(o: Partial<FollowDeps> = {}): Promise<Record<string, string>> {
  const deps: FollowDeps = { ...realDeps(), ...o };
  const out: Record<string, string> = {};
  try {
    const waiting: { leagueId: string; row: QueueRow }[] = [];
    // one table that can't be read doesn't stop the other's
    for (const [name, load] of [["store", loadPendingStoreUses], ["redeemed", loadPendingGrantUses]] as const) {
      try { waiting.push(...(await load(deps.client))); } catch (e) { deps.log(`waiting uses: couldn't read the ${name} ones: ${(e as Error).message}`); }
    }
    if (!waiting.length) return out;
    const byLeague = new Map<string, QueueRow[]>();
    for (const w of waiting) byLeague.set(w.leagueId, [...(byLeague.get(w.leagueId) ?? []), w.row]);
    for (const league of await leaguesById(deps, [...byLeague.keys()])) {
      if (Date.now() >= (deps.deadline ?? Infinity)) { deps.log("waiting uses: out of time; the other leagues are done next run"); break; }
      try {
        const n = await followLeague(league, byLeague.get(league.id)!, deps);
        if (n) out[`${league.slug} waiting`] = `Redrew ${n} waiting post${n === 1 ? "" : "s"} for changed ratings.`;
      } catch (e) { deps.log(`waiting uses ${league.slug} failed: ${(e as Error).message}`); }
    }
  } catch (e) { deps.log(`waiting uses failed: ${(e as Error).message}`); }
  return out;
}
