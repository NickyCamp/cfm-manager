// The check against Madden, run after a league sync (Nick, 2026-12-16, store rebuild phase 5): for every applied store use not yet seen in Madden,
// compare the synced players with the snapshot taken before (verify.ts), then edit the #store-completed post and the admins' post, and flag the
// admins when a use never showed up. Hooked into the store tracker's 15-minute cron (storeTracker.ts storeTrackerCron), which already knows each
// league's last sync time: a league with nothing waiting costs one small read and no Discord call; a check that changes nothing the posts say
// makes no Discord call either.
import type { Player } from "@/lib/league/types";
import { otaSeasonCap } from "./rules";
import { seasonOf } from "./report";
import type { QueueRow } from "./queueText";
import { MAX_DAYS, nextStep, snapOf, verifyLine, verifyUse, windowOver, type PlayerSnap, type VerifyInfo } from "./verify";
import type { VerifyPatch } from "./queueDb";

export type VerifyDeps = {
  /** Applied uses of the league still waiting (an empty list when the database has no such columns yet). */
  waiting(): Promise<QueueRow[]>;
  /** The latest synced players. null: couldn't be read (nothing is changed then). */
  players(): Promise<Player[] | null>;
  /** When each season starts (the tracker's), for the OTA cap of the season a use was made in. */
  starts: string[];
  /** Saves one outcome while the row is still waiting with `expectChecks`. False when another run got there first. */
  save(messageId: string, expectChecks: number, patch: VerifyPatch): Promise<boolean>;
  /** Edits the use's posts (#store-completed and the admins' channel). Never throws. */
  refresh(messageId: string): Promise<void>;
  /** A short line in the admins' channel: the use never showed up. Never throws. */
  flag(n: { kind: "verify"; discordId: string; requestId: string; note: string }): Promise<void>;
  now(): Date;
  log(message: string): void;
};

const infoOf = (r: QueueRow): VerifyInfo => ({ state: r.verifyState, checks: r.verifyChecks, syncAt: r.verifySyncAt, note: r.verifyNote });
const same = (iso: string) => iso; // only compared, never shown

/** One league, after its sync at `syncedAt`. Returns how many uses changed. Never throws. */
export async function verifyApplied(syncedAt: string | null, deps: VerifyDeps): Promise<number> {
  let changed = 0;
  try {
    const rows = (await deps.waiting()).filter((r) => r.verifyState === "waiting" && r.status === "applied");
    if (!rows.length) return 0;
    const now = deps.now();
    const due = rows.map((row) => ({ row, step: nextStep({ appliedAt: row.appliedAt, verifyChecks: row.verifyChecks, verifySyncAt: row.verifySyncAt }, syncedAt, now) })).filter((x) => x.step !== "skip");
    if (!due.length) return 0;
    let players: Player[] | null | undefined; // read once, and only when a comparison is needed
    for (const { row, step } of due) {
      let patch: VerifyPatch;
      if (step === "expire") {
        patch = { state: "not_matched", checks: row.verifyChecks, syncAt: row.verifySyncAt, verifiedAt: null, note: `No league sync finished within ${MAX_DAYS} days of it being applied, so it couldn't be compared.` };
      } else {
        if (players === undefined) players = await deps.players().catch(() => null);
        if (!players) { deps.log("store verify: the synced players couldn't be read; nothing checked this time"); continue; }
        const now1: Record<string, PlayerSnap | null> = {};
        for (const p of row.details.players) { const x = players.find((y) => String(y.id) === p.id && !y.gone); now1[p.id] = x ? snapOf(x) : null; }
        const cap = otaSeasonCap(seasonOf(row.usedAt, deps.starts));
        const v = verifyUse(row.itemKey, row.details, row.before, cap, now1);
        const checks = row.verifyChecks + 1;
        if (v.state === "confirmed") patch = { state: "confirmed", checks, syncAt: syncedAt, verifiedAt: now.toISOString(), note: null };
        else if (v.state === "cant_check") patch = { state: "cant_check", checks, syncAt: syncedAt, verifiedAt: null, note: v.why };
        else patch = { state: windowOver({ appliedAt: row.appliedAt, verifyChecks: row.verifyChecks, verifySyncAt: row.verifySyncAt }, now) ? "not_matched" : "waiting", checks, syncAt: syncedAt, verifiedAt: null, note: v.why.join("; ") };
      }
      if (!(await deps.save(row.messageId, row.verifyChecks, patch).catch(() => false))) continue; // another run counted it
      changed++;
      // only talk to Discord when what the posts say has changed
      const was = verifyLine(infoOf(row), same), nowLine = verifyLine({ state: patch.state, checks: patch.checks, syncAt: patch.syncAt, note: patch.note }, same);
      if (was !== nowLine) await deps.refresh(row.messageId).catch(() => undefined);
      if (patch.state === "not_matched") await deps.flag({ kind: "verify", discordId: row.discordUserId, requestId: row.requestId, note: patch.note || "it wasn't seen in the synced ratings" }).catch(() => undefined);
    }
  } catch (e) {
    try { deps.log(`store verify: failed: ${(e as Error).message}`); } catch { /* logging must not throw either */ }
  }
  return changed;
}

/** The cron's side for one league: the real database, league data and Discord. */
export async function verifyLeague(league: { id: string; slug: string; lastSyncedAt: string | null; seasonStarts: string[] }): Promise<number> {
  const db = await import("./queueDb");
  const waiting = () => db.loadWaitingVerify(league.id).catch(() => [] as QueueRow[]);
  // cheap exit: nothing waiting means no league data read and no Discord call
  const rows = await waiting();
  if (!rows.length) return 0;
  const deps: VerifyDeps = {
    waiting: async () => rows,
    players: async () => (await (await import("@/lib/league/load")).getLeagueData(league.slug))?.players ?? null,
    starts: league.seasonStarts,
    save: (messageId, expect, patch) => db.saveVerify(league.id, messageId, expect, patch),
    refresh: async (messageId) => {
      const q = await import("@/lib/discord/storeQueue");
      await q.refreshQueueMessage(league.id, messageId);
      await q.refreshCompletedMessage(league.id, messageId);
    },
    flag: async (n) => { const q = await import("@/lib/discord/storeQueue"); await q.postFlagNotice(league.id, n); },
    now: () => new Date(),
    log: (m) => console.error(m),
  };
  return verifyApplied(league.lastSyncedAt, deps);
}
