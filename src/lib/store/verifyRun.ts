// The check against Madden, run after a league sync (Nick, 2026-12-16, store rebuild phase 5): for every applied store use not yet seen in Madden,
// compare the synced players with the snapshot taken before (verify.ts), then edit the #store-completed post and the admins' post, and flag the
// admins when a use never showed up. Hooked into the store tracker's 15-minute cron (storeTracker.ts storeTrackerCron), which already knows each
// league's last sync time: a league with nothing waiting costs one small read and no Discord call; a check that changes nothing the posts say
// makes no Discord call either.
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Player } from "@/lib/league/types";
import { MAX_RATING, otaSeasonCap } from "./rules";
import { startsOf } from "./boostText";
import { DEFAULT_CATALOG } from "./catalogDoc/defaults";
import type { Catalog } from "./catalogDoc/types";
import { seasonOf } from "./report";
import type { QueueRow } from "./queueText";
import { earlierRedeemed, expireNote, MAX_DAYS, nextStep, readAt, riseOf, snapOf, verifyLine, verifyUse, windowOver, type EarlierUse, type PlayerRatings, type PlayerSnap, type VerifyInfo, type VerifyState } from "./verify";
import type { VerifyPatch } from "./queueDb";

export type VerifyDeps = {
  /** Applied uses of the league still waiting (an empty list when the database has no such columns yet). */
  waiting(): Promise<QueueRow[]>;
  /** The latest synced players. null: couldn't be read (nothing is changed then). */
  players(): Promise<Player[] | null>;
  /** When the data just read was pulled from EA (LeagueData.pulledAt), if known. Data pulled before a use was applied can't show it: that use isn't checked
   *  (and the sync isn't counted) until newer data is there. */
  pulledAt?(): Promise<string | null>;
  /** The cron's deadline (ms since epoch): no further use is started after it; the rest is picked up by the next run. */
  deadline?: number;
  /** When each season starts (the tracker's), for the OTA cap of the season a use was made in. */
  starts: string[];
  /** The league's catalog: its season caps. Left out: the built-in one. */
  catalog?: Catalog;
  /** Saves one outcome while the row is still waiting with `expectChecks`. False when another run got there first. */
  save(messageId: string, expectChecks: number, patch: VerifyPatch): Promise<boolean>;
  /** Edits the use's posts (#store-completed and the admins' channel). Never throws. */
  refresh(messageId: string): Promise<void>;
  /** Draws the other waiting posts on the use's players again: what they can say goes by its check. Never throws. */
  redrawOthers?(row: QueueRow): Promise<void>;
  /** A short line in the admins' channel: the use never showed up. Never throws. */
  flag(n: { kind: "verify"; discordId: string; requestId: string; note: string }): Promise<void>;
  now(): Date;
  log(message: string): void;
  /** What log lines start with: redeemed items' uses have their own (redemptions/cron.ts). */
  what?: string;
  /** The league's uses, store and redeemed, every member's, cancelled ones included: what this check's ones stack on (verify.ts
   *  earlierRedeemed), what their exact numbers count on (boostText.ts) and which saved ratings still count a use that fell away. */
  others?(): Promise<QueueRow[]>;
};

const infoOf = (r: QueueRow): VerifyInfo => ({ state: r.verifyState, checks: r.verifyChecks, syncAt: r.verifySyncAt, note: r.verifyNote });
const same = (iso: string) => iso; // only compared, never shown

/** The ratings saved with a use (details.from: the synced ones plus the member's uses still to show then), where none of the uses it could have
 *  counted has fallen away since: cancelled after this one was made (a cancelled row's appliedAt is when), or flagged. One that has leaves the
 *  ratings it raised out. */
function promisedOf(row: QueueRow, all: readonly QueueRow[], catalog: Catalog): PlayerRatings {
  const at = Date.parse(row.usedAt);
  const fellAway = all.filter((o) => o.discordUserId === row.discordUserId && o.messageId !== row.messageId && !(Date.parse(o.usedAt) > at)
    && (o.verifyState === "not_matched" || o.status === "cancelling" || o.status === "refunded" || (o.status === "pending" && o.needsReview)
      || (o.status === "cancelled" && !(o.appliedAt && Date.parse(o.appliedAt) <= at))));
  return Object.fromEntries(row.details.players.map((p) => {
    const raised = new Set(fellAway.filter((o) => o.details.players?.some((x) => x.id === p.id))
      .flatMap((o) => Object.entries(riseOf(o.itemKey, o.details, p.id, catalog)).filter(([, n]) => n > 0).map(([code]) => code)));
    return [p.id, Object.fromEntries(Object.entries(row.details.from?.[p.id] ?? {}).filter(([code]) => !raised.has(code)))];
  }));
}

/** The member's refunded uses made before `row` whose rise its snapshot may still hold: taken back off in Madden after the data the snapshot
 *  came from was pulled (or when that isn't known). One refunded before that pull is already out of the snapshot. */
function refundedUnder(row: QueueRow, mine: readonly QueueRow[]): QueueRow[] {
  // the oldest of its players' values (one not read again is from the use)
  const at = Date.parse(row.usedAt), pulled = Math.min(...(row.details.players ?? []).map((p) => Date.parse(readAt(row.before, p.id) ?? "")));
  return mine.filter((r) => r.status === "refunded" && r.messageId !== row.messageId
    && (Date.parse(r.usedAt) < at || (Date.parse(r.usedAt) === at && r.messageId < row.messageId))
    // a refunded row's appliedAt is when the refund was applied
    && !(r.appliedAt && Number.isFinite(pulled) && Date.parse(r.appliedAt) <= pulled));
}

/** "certain": a sync had seen the refunded use before `row` was made, so its snapshot holds the rise. Else it can't be told. */
const undoneHow = (row: QueueRow, r: QueueRow): "certain" | "maybe" =>
  r.verifyState === "confirmed" && r.verifySyncAt && Date.parse(r.verifySyncAt) <= Date.parse(row.usedAt) ? "certain" : "maybe";

/** One league, after its sync at `syncedAt`. Returns how many uses changed. Never throws. */
export async function verifyApplied(syncedAt: string | null, deps: VerifyDeps): Promise<number> {
  let changed = 0;
  const what = deps.what ?? "store verify";
  try {
    const rows = (await deps.waiting()).filter((r) => r.verifyState === "waiting" && r.status === "applied");
    if (!rows.length) return 0;
    const now = deps.now();
    const due = rows.map((row) => ({ row, step: nextStep({ appliedAt: row.appliedAt, verifyChecks: row.verifyChecks, verifySyncAt: row.verifySyncAt }, syncedAt, now) })).filter((x) => x.step !== "skip");
    if (!due.length) return 0;
    // stacked uses are checked in the order they were made, so one flagged in this run no longer counts under the later ones (`others` was read before)
    if (deps.others) due.sort((a, b) => Date.parse(a.row.usedAt) - Date.parse(b.row.usedAt) || a.row.messageId.localeCompare(b.row.messageId));
    const settledOut = new Map<string, VerifyState>();
    let stuck = 0, stuckWhy = ""; // uses left unchecked too long because the other uses can't be read
    let players: Player[] | null | undefined; // read once, and only when a comparison is needed
    let pulledAt: string | null = null;
    for (const { row, step } of due) {
      if (deps.now().getTime() >= (deps.deadline ?? Infinity)) { deps.log(`${what}: out of time; the rest is checked next run`); break; }
      let patch: VerifyPatch;
      if (step === "expire") {
        patch = { state: "not_matched", checks: row.verifyChecks, syncAt: row.verifySyncAt, verifiedAt: null, note: expireNote(row.verifyChecks) };
      } else {
        if (players === undefined) { players = await deps.players().catch(() => null); pulledAt = players ? await (deps.pulledAt?.() ?? Promise.resolve(null)).catch(() => null) : null; }
        if (!players) { deps.log(`${what}: the synced players couldn't be read; nothing checked this time`); continue; }
        // data pulled before the use was applied can't show it (a stale copy): not a check, so no check is used up
        if (pulledAt && row.appliedAt && Date.parse(pulledAt) < Date.parse(row.appliedAt)) { deps.log(`${what}: the synced data (pulled ${pulledAt}) is older than use ${row.requestId} (applied ${row.appliedAt}); not checked yet`); continue; }
        const now1: Record<string, PlayerSnap | null> = {};
        for (const p of row.details.players) { const x = players.find((y) => String(y.id) === p.id && !y.gone); now1[p.id] = x ? snapOf(x) : null; }
        // a redeemed item with no season cap (redemptions/cron.ts) only stops at the highest rating there is; one saved with its cap
        // (a wheel's, by the store's caps) goes by that
        const capOf = (r: QueueRow) => r.details.ratingCap ?? (r.ratingCapped === false ? MAX_RATING : otaSeasonCap(seasonOf(r.usedAt, deps.starts), deps.catalog ?? DEFAULT_CATALOG));
        let all: QueueRow[] | undefined;
        if (deps.others) {
          // without them a stacked use could pass on another's rise, so it isn't checked (and no check is used up)
          try { all = (await deps.others()).map((r) => { const state = settledOut.get(r.messageId); return state ? { ...r, verifyState: state } : r; }); } catch (e) {
            const why = (e as { detail?: string }).detail ?? (e as Error).message;
            deps.log(`${what}: the other uses couldn't be read (${why}); use ${row.requestId} not checked this time`);
            if (row.appliedAt && now.getTime() - Date.parse(row.appliedAt) > MAX_DAYS * 86_400_000) { stuck++; stuckWhy = why; }
            continue;
          }
        }
        // the member's own; a waiting one still flagged for an admin may never be applied, so nothing has to show on top of it, and an applied one
        // with no check recorded was applied before there were checks: it is long in the data
        const mine = (all ?? []).filter((r) => r.discordUserId === row.discordUserId && !(r.status === "pending" && r.needsReview) && !(r.status === "applied" && r.verifyState == null));
        const earlier: EarlierUse[] = [
          ...earlierRedeemed(row, mine).map((r) => ({ itemKey: r.itemKey, details: r.details, before: r.before, cap: capOf(r), applied: r.status === "applied" })),
          ...refundedUnder(row, mine).map((r) => ({ itemKey: r.itemKey, details: r.details, before: r.before, cap: capOf(r), undone: undoneHow(row, r), undoneAt: r.appliedAt })),
        ];
        // what the posts told the admin to type, where that is certain
        const certain = Object.fromEntries(row.details.players.flatMap((p) => {
          const starts = startsOf(row, p.id, all, deps.catalog ?? DEFAULT_CATALOG);
          return starts ? [[p.id, starts]] : [];
        }));
        // without the other uses nothing says whether a saved rating still counts one that fell away
        const promised = all ? promisedOf(row, all, deps.catalog ?? DEFAULT_CATALOG) : {};
        const v = verifyUse(row.itemKey, row.details, row.before, capOf(row), now1, earlier, deps.catalog, { certain, promised });
        const checks = row.verifyChecks + 1;
        if (v.state === "confirmed") patch = { state: "confirmed", checks, syncAt: syncedAt, verifiedAt: deps.now().toISOString(), note: null }; // after the data was read
        else if (v.state === "cant_check") patch = { state: "cant_check", checks, syncAt: syncedAt, verifiedAt: null, note: v.why };
        else patch = { state: windowOver({ appliedAt: row.appliedAt, verifyChecks: row.verifyChecks, verifySyncAt: row.verifySyncAt }, now) ? "not_matched" : "waiting", checks, syncAt: syncedAt, verifiedAt: null, note: v.why.join("; ") };
      }
      if (!(await deps.save(row.messageId, row.verifyChecks, patch).catch(() => false))) continue; // another run counted it
      changed++;
      if (patch.state === "not_matched" || patch.state === "cant_check") settledOut.set(row.messageId, patch.state);
      // only talk to Discord when what the posts say has changed
      const was = verifyLine(infoOf(row), same), nowLine = verifyLine({ state: patch.state, checks: patch.checks, syncAt: patch.syncAt, note: patch.note }, same);
      if (was !== nowLine) await deps.refresh(row.messageId).catch(() => undefined);
      // the other posts go by the check itself, which can move while the line stays as it was
      if (patch.state !== row.verifyState || patch.checks !== row.verifyChecks) await deps.redrawOthers?.(row).catch(() => undefined);
      if (patch.state === "not_matched") await deps.flag({ kind: "verify", discordId: row.discordUserId, requestId: row.requestId, note: patch.note || "it wasn't seen in the synced ratings" }).catch(() => undefined);
    }
    if (stuck) deps.log(`${what}: NEEDS AN ADMIN: ${stuck} applied use${stuck === 1 ? " has" : "s have"} gone unchecked for more than ${MAX_DAYS} days because the other uses can't be read (${stuckWhy})`);
  } catch (e) {
    try { deps.log(`${what}: failed: ${(e as Error).message}`); } catch { /* logging must not throw either */ }
  }
  return changed;
}

/** What the league's uses stack on: every use of both tables (cancelled ones too, which the stacking leaves out itself). A redeemed use made
 *  with no season calendar had no season cap. */
export async function stackedUses(leagueId: string, starts: string[], client?: () => SupabaseClient): Promise<QueueRow[]> {
  const { loadCheckUses } = await import("./queueDb");
  const [store, grants] = await Promise.all([loadCheckUses(leagueId, "store_uses", client), loadCheckUses(leagueId, "redemption_uses", client)]);
  return [...store, ...grants.map((r) => ({ ...r, ratingCapped: seasonOf(r.usedAt, starts) >= 1 }))];
}

/** The league's data read again from storage. It is memoized for a minute (in memory, and the storage file's own check): the tracker may have read it
 *  just before, from before the sync this check is for, so both copies are dropped and a check isn't spent on stale ratings. */
export async function freshLeagueData(slug: string) {
  const [{ forgetLeagueData, getLeagueData }, { forgetStorageObject }] = await Promise.all([import("@/lib/league/load"), import("@/lib/storageCache")]);
  forgetLeagueData(slug);
  forgetStorageObject("league-data", `${slug}/data.json.gz`);
  return getLeagueData(slug);
}

/** The cron's side for one league: the real database, league data and Discord. */
export async function verifyLeague(league: { id: string; slug: string; lastSyncedAt: string | null; seasonStarts: string[]; deadline?: number }): Promise<number> {
  const db = await import("./queueDb");
  const waiting = () => db.loadWaitingVerify(league.id).catch(() => [] as QueueRow[]);
  // cheap exit: nothing waiting means no league data read and no Discord call
  const rows = await waiting();
  if (!rows.length) return 0;
  let data: ReturnType<typeof freshLeagueData> | undefined;
  const freshData = () => (data ??= freshLeagueData(league.slug));
  // a catalog that can't be read is the built-in one here: the check goes on
  const { catalogOrDefault } = await import("./catalogDoc/db");
  // the league's uses, read once and only when one is compared
  let uses: Promise<QueueRow[]> | undefined;
  const deps: VerifyDeps = {
    others: () => (uses ??= stackedUses(league.id, league.seasonStarts)),
    catalog: await catalogOrDefault(league.id),
    waiting: async () => rows,
    players: async () => (await freshData())?.players ?? null,
    pulledAt: async () => (await freshData())?.pulledAt ?? null,
    deadline: league.deadline,
    starts: league.seasonStarts,
    save: (messageId, expect, patch) => db.saveVerify(league.id, messageId, expect, patch),
    refresh: async (messageId) => {
      const q = await import("@/lib/discord/storeQueue");
      await q.refreshQueueMessage(league.id, messageId);
      await q.refreshCompletedMessage(league.id, messageId);
    },
    redrawOthers: async (row) => (await import("./queueSite")).redrawStoreOthers(league.id, row),
    flag: async (n) => { const q = await import("@/lib/discord/storeQueue"); await q.postFlagNotice(league.id, n); },
    now: () => new Date(),
    log: (m) => console.error(m),
  };
  return verifyApplied(league.lastSyncedAt, deps);
}
