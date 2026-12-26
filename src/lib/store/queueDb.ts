// The database side of the admin queue (queue.ts QueueDb): store_uses rows made on the site (source 'site'). Service role only.
// Applied needs migration 0019 (status, needs_review); Cancel and the Discord message ids need migration 0021 (the 'cancelling' and
// 'cancelled' statuses, queue_message_id). A missing column or table is "unavailable", never a crash.
import type { SupabaseClient } from "@supabase/supabase-js";
import { allRows } from "@/lib/marketStore";
import { supabaseAdmin } from "@/lib/supabase/server";
import { isMissingColumn, isMissingTable } from "./db";
import type { UseDetails } from "./eligibility";
import { StoreUnavailable } from "./actions";
import type { QueueDb } from "./queue";
import type { Snapshot, VerifyState } from "./verify";
import { requestIdOf, type QueueRow, type UseStatus } from "./queueText";
import { siteDb } from "./siteDb";

/** The two tables with a queue of the same shape: store uses, and redeemed items' uses (migration 0024). */
export type UseTable = "store_uses" | "redemption_uses";
const NOT_READY = "The store queue isn't ready yet (a database update hasn't been applied). Tell the site's owner.";
const GRANT_NOT_READY = "The redemption queue isn't ready yet (a database update hasn't been applied). Tell the site's owner.";
const said = new Set<string>();
const sayOnce = (line: string) => { if (!said.has(line)) { said.add(line); console.error(line); } };
function unavailable(what: string, error: { code?: string; message?: string }, table: UseTable = "store_uses"): never {
  sayOnce(`${table === "store_uses" ? "store" : "redemption"} queue: ${what}: ${error.message || error.code}`);
  throw new StoreUnavailable(isMissingTable(error) || isMissingColumn(error) ? (table === "store_uses" ? NOT_READY : GRANT_NOT_READY) : `The queue couldn't read the database (${what}). Try again in a minute.`);
}

type Client = () => SupabaseClient;

const COLS = "message_id, discord_user_id, item_key, raw_name, carried, used_at, details, status, needs_review, review_note, applied_by, applied_at";
/** The columns migration 0021 adds (the Discord posts, the check against Madden); older databases don't have them. */
const NEW_COLS = "queue_message_id, completed_message_id, verify_state, verify_checks, verify_sync_at, verified_at, verify_note, before_snapshot";
const STATUSES: UseStatus[] = ["pending", "applied", "cancelling", "cancelled", "refunded"];

/** A store_uses row as the queue reads it. `queue_message_id` is absent before migration 0021. */
export function rowOf(r: Record<string, unknown>): QueueRow {
  const status = STATUSES.includes(r.status as UseStatus) ? (r.status as UseStatus) : "pending";
  const d = (r.details && typeof r.details === "object" ? r.details : { players: [] }) as UseDetails;
  const str = (v: unknown) => (v == null ? null : String(v));
  return {
    messageId: String(r.message_id), requestId: requestIdOf(String(r.message_id)), discordUserId: String(r.discord_user_id), itemKey: String(r.item_key), rawName: String(r.raw_name),
    ...(r.grant_key ? { grantKey: String(r.grant_key) } : {}),
    carried: Boolean(r.carried), usedAt: String(r.used_at), details: { ...d, players: Array.isArray(d.players) ? d.players : [] }, status,
    needsReview: Boolean(r.needs_review), reviewNote: str(r.review_note), appliedBy: str(r.applied_by), appliedAt: str(r.applied_at), queueMessageId: str(r.queue_message_id),
    completedMessageId: str(r.completed_message_id), before: r.before_snapshot && typeof r.before_snapshot === "object" ? (r.before_snapshot as Snapshot) : null,
    verifyState: ["waiting", "confirmed", "not_matched", "cant_check"].includes(String(r.verify_state)) ? (r.verify_state as VerifyState) : null,
    verifyChecks: Number(r.verify_checks ?? 0) || 0, verifySyncAt: str(r.verify_sync_at), verifiedAt: str(r.verified_at), verifyNote: str(r.verify_note),
  };
}

let cancelReadyAt = 0, cancelReady = false;
/** Has migration 0021 been run (the queue_message_id column; the status values come in the same script)? Until then Cancel changes nothing. Remembered
 *  for a minute when yes, 15 seconds when no. */
export async function queueCancelReady(client: Client = supabaseAdmin): Promise<boolean> {
  if (Date.now() - cancelReadyAt < (cancelReady ? 60_000 : 15_000)) return cancelReady;
  const { error } = await client().from("store_uses").select("queue_message_id", { head: true, count: "exact" }).limit(1);
  cancelReady = !error;
  cancelReadyAt = Date.now();
  if (error && !isMissingColumn(error) && !isMissingTable(error)) sayOnce(`store queue: couldn't check migration 0021's column: ${error.message}`);
  return cancelReady;
}
/** For tests: forget what was remembered. */
export const resetQueueReady = () => { cancelReadyAt = 0; cancelReady = false; };

/** Reads rows; before migration 0021 the queue_message_id column isn't there, so the same read is made without it. */
async function readRows(build: (cols: string) => PromiseLike<{ data: unknown; error: { code?: string; message?: string } | null }>, what: string, table: UseTable = "store_uses"): Promise<QueueRow[]> {
  // only redeemed uses have a grant key (0024, with the table)
  const own = table === "redemption_uses" ? `grant_key, ${COLS}` : COLS;
  let res = await build(`${own}, ${NEW_COLS}`);
  if (res.error && isMissingColumn(res.error)) res = await build(own);
  if (res.error) return unavailable(what, res.error, table);
  return ((res.data || []) as Record<string, unknown>[]).map(rowOf);
}

export function queueDb(leagueId: string, client: Client = supabaseAdmin, table: UseTable = "store_uses"): QueueDb {
  const t = () => client().from(table);
  return {
    ...siteDb(leagueId),
    async get(messageId) {
      const rows = await readRows((cols) => t().select(cols).eq("league_id", leagueId).eq("message_id", messageId).eq("source", "site").limit(1), "looking for the use", table);
      return rows[0] ?? null;
    },
    async markApplied(messageId, by, at, verify) {
      const go = (change: Record<string, unknown>) => t().update(change)
        .eq("league_id", leagueId).eq("message_id", messageId).eq("source", "site").eq("status", "pending").eq("needs_review", false).select("message_id");
      const plain = { status: "applied", applied_by: by, applied_at: at };
      // the check against Madden (migration 0021) is recorded with it when the columns are there; Applied itself never needs them
      // the snapshot is already on the row and isn't written back: the copy read before this can be older than the row's (follow.ts)
      const rich = { ...plain, verify_state: verify.state, verify_note: verify.note, verify_checks: 0 };
      let res = await go(await queueCancelReady(client).catch(() => false) ? rich : plain);
      if (res.error && isMissingColumn(res.error)) res = await go(plain);
      if (res.error) return unavailable("marking the use applied", res.error, table);
      return (res.data?.length ?? 0) === 1;
    },
    async claimCancel(messageId, note) {
      const { data, error } = await t().update({ status: "cancelling", needs_review: true, review_note: note.slice(0, 500) })
        .eq("league_id", leagueId).eq("message_id", messageId).eq("source", "site").eq("status", "pending").eq("needs_review", false)
        .is("review_note", null) // a use that was ever flagged (even settled since) is never cancelled from the queue
        .select("message_id");
      // 23514: the status check doesn't know 'cancelling' yet (migration 0021 isn't run); nothing was changed
      if (error) { if (error.code === "23514" || /store_uses_status_check/.test(error.message || "")) return "not_ready"; return unavailable("claiming the use for a cancel", error); }
      return (data?.length ?? 0) === 1 ? "ok" : "taken";
    },
    async releaseCancel(messageId) {
      const { data, error } = await t().update({ status: "pending", needs_review: false, review_note: null })
        .eq("league_id", leagueId).eq("message_id", messageId).eq("status", "cancelling").eq("needs_review", true).like("review_note", "cancel in progress%").select("message_id");
      return !error && (data?.length ?? 0) === 1;
    },
    async finishCancel(messageId, by, at, note) {
      const { data, error } = await t().update({ status: "cancelled", needs_review: false, review_note: note.slice(0, 500), applied_by: by, applied_at: at })
        .eq("league_id", leagueId).eq("message_id", messageId).eq("status", "cancelling").select("message_id");
      return !error && (data?.length ?? 0) === 1;
    },
    async flagCancel(messageId, note) {
      const { data, error } = await t().update({ needs_review: true, review_note: note.slice(0, 500) })
        .eq("league_id", leagueId).eq("message_id", messageId).eq("status", "cancelling").select("message_id");
      return !error && (data?.length ?? 0) === 1;
    },
  };
}

/** The Discord queue message of a use (migration 0021's column): saved once, and never over another message (a second post of the same use is deleted by the caller).
 *  "unsupported": the column isn't there (migration 0021 not run). "error": the database failed for another reason (transient: the caller may try again). */
export async function saveQueueMessageId(leagueId: string, messageId: string, discordMessageId: string, client: Client = supabaseAdmin, which: "queue" | "completed" = "queue"): Promise<"saved" | "taken" | "unsupported" | "error"> {
  const col = which === "queue" ? "queue_message_id" : "completed_message_id";
  const { data, error } = await client().from("store_uses").update({ [col]: discordMessageId })
    .eq("league_id", leagueId).eq("message_id", messageId).is(col, null).select("message_id");
  if (error) {
    if (isMissingColumn(error)) { sayOnce("store queue: queue_message_id and completed_message_id aren't there yet (migration 0021): queue messages can't be edited when a use is handled"); return "unsupported"; }
    console.error(`store queue: couldn't save a queue message id: ${error.message}`); // not sayOnce: each failure is its own event
    return "error";
  }
  return (data?.length ?? 0) === 1 ? "saved" : "taken";
}

/** One use of this league by its message id (any source 'site' row), for editing its queue message. null: not there or unreadable. */
export async function loadUse(leagueId: string, messageId: string, client: Client = supabaseAdmin): Promise<QueueRow | null> {
  try { return await queueDb(leagueId, client).get(messageId); } catch { return null; }
}

export type QueueLists = {
  /** Pending, not flagged, oldest first. */
  pending: QueueRow[];
  /** The last handled (applied or cancelled), newest first. */
  history: QueueRow[];
  /** Applied in the last 30 days but never seen in Madden, newest first. null: that list couldn't be read. */
  notMatched: QueueRow[] | null;
};
export const HISTORY_LIMIT = 50;
export const PENDING_LIMIT = 200;

/** The admin page's lists. Throws StoreUnavailable when migration 0019's columns aren't there. */
export async function loadQueueLists(leagueId: string, client: Client = supabaseAdmin, table: UseTable = "store_uses"): Promise<QueueLists> {
  const t = () => client().from(table);
  const pending = await readRows((cols) => t().select(cols).eq("league_id", leagueId).eq("source", "site").eq("status", "pending").eq("needs_review", false)
    .order("used_at", { ascending: true }).limit(PENDING_LIMIT), "the waiting uses", table);
  const history = await readRows((cols) => t().select(cols).eq("league_id", leagueId).eq("source", "site").in("status", ["applied", "cancelled", "refunded"])
    .order("applied_at", { ascending: false, nullsFirst: false }).limit(HISTORY_LIMIT), "the handled uses", table);
  // applied but not seen in Madden: needs the 0021 columns, so an older database just has none
  const since = new Date(Date.now() - 30 * 86_400_000).toISOString();
  let older = false;
  const notMatched = await readRows(async (cols) => {
    const res = await t().select(cols).eq("league_id", leagueId).eq("source", "site").eq("status", "applied").eq("verify_state", "not_matched")
      .gte("applied_at", since).order("applied_at", { ascending: false }).limit(50);
    older = isMissingColumn(res.error);
    return res;
  }, "the uses not seen in Madden", table).catch(() => (older ? [] : null));
  return { pending, history, notMatched };
}

/** A member's own recent uses made with the new store, newest first. Never throws: [] when they can't be read. */
export async function loadMemberUses(leagueId: string, discordId: string, limit = 10, client: Client = supabaseAdmin, table: UseTable = "store_uses"): Promise<QueueRow[]> {
  try {
    return await readRows((cols) => client().from(table).select(cols).eq("league_id", leagueId).eq("discord_user_id", discordId).eq("source", "site")
      .order("used_at", { ascending: false }).limit(limit), "your uses", table);
  } catch { return []; }
}

// ---------- the check against Madden (verify.ts) ----------

/** Applied uses still waiting to be seen in Madden (a few at a time: only those just applied). Throws StoreUnavailable before migration 0021. */
export async function loadWaitingVerify(leagueId: string, client: Client = supabaseAdmin): Promise<QueueRow[]> {
  return readRows((cols) => client().from("store_uses").select(cols).eq("league_id", leagueId).eq("source", "site").eq("status", "applied").eq("verify_state", "waiting")
    .order("applied_at", { ascending: true }).limit(200), "the uses waiting to be checked");
}

/** Waiting uses of every league that have a snapshot from when they were made (follow.ts). Throws before migration 0021. */
export async function loadPendingStoreUses(client: Client = supabaseAdmin): Promise<{ leagueId: string; row: QueueRow }[]> {
  const data = await allRows<unknown>((from, to) => client().from("store_uses").select(`league_id, ${COLS}, ${NEW_COLS}`).eq("source", "site").eq("status", "pending")
    .not("before_snapshot", "is", null).order("used_at").order("league_id").order("message_id").range(from, to));
  return (data as Record<string, unknown>[]).map((r) => ({ leagueId: String(r.league_id), row: rowOf(r) }));
}

/** Saves a waiting use's snapshot, only while it is still waiting: one applied or cancelled meanwhile keeps what it had. True when saved. */
export async function saveSnapshot(leagueId: string, messageId: string, before: Snapshot, client: Client = supabaseAdmin, table: UseTable = "store_uses"): Promise<boolean> {
  const { data, error } = await client().from(table).update({ before_snapshot: before })
    .eq("league_id", leagueId).eq("message_id", messageId).eq("status", "pending").select("message_id");
  if (error) throw new Error(`couldn't save the ratings of use ${messageId}: ${error.message}`);
  return (data?.length ?? 0) === 1;
}

export type VerifyPatch = { state: VerifyState; checks: number; syncAt: string | null; verifiedAt: string | null; note: string | null };
/** Saves one check's outcome, only while the row is still 'waiting' with the check count we read (two overlapping runs can't both count one sync). True when saved.
 *  A redeemed item's use that never showed up is also flagged for an admin on the row (needs_review and the note). Store uses aren't: needs_review there
 *  stops the member buying and using. */
export async function saveVerify(leagueId: string, messageId: string, expectChecks: number, patch: VerifyPatch, client: Client = supabaseAdmin, table: UseTable = "store_uses"): Promise<boolean> {
  const note = patch.note ? patch.note.slice(0, 500) : null;
  const flag = table === "redemption_uses" && patch.state === "not_matched" ? { needs_review: true, review_note: note } : {};
  const { data, error } = await client().from(table)
    .update({ verify_state: patch.state, verify_checks: patch.checks, verify_sync_at: patch.syncAt, verified_at: patch.verifiedAt, verify_note: note, ...flag })
    // only while it is still applied: a use refunded (or cancelled) since the check read it keeps no outcome or flag
    .eq("league_id", leagueId).eq("message_id", messageId).eq("status", "applied").eq("verify_state", "waiting").eq("verify_checks", expectChecks).select("message_id");
  if (error) { sayOnce(`${table === "store_uses" ? "store" : "redemption"} queue: couldn't save a check against Madden: ${error.message}`); return false; }
  return (data?.length ?? 0) === 1;
}

/** Every use of the league in one table, cancelled ones included: what the check against Madden stacks on, and what tells it which uses fell
 *  away. A failed read is logged and thrown (unavailable), with the table and the database's words as `detail`. No redemption_uses table
 *  (migration 0024): none. */
export async function loadCheckUses(leagueId: string, table: UseTable, client: Client = supabaseAdmin): Promise<QueueRow[]> {
  let failed: { code?: string; message: string } | null = null;
  const data = await allRows<unknown>(async (from, to) => {
    let q = client().from(table).select(`${COLS}, ${NEW_COLS}`).eq("league_id", leagueId);
    if (table === "store_uses") q = q.eq("source", "site");
    const res = await q.order("used_at").order("message_id").range(from, to);
    failed = res.error; // allRows keeps only the message, and the code says whether the table is there
    return res;
  }).catch((e: Error) => { failed ??= { message: e.message }; return null; });
  if (!data) {
    const error = failed as unknown as { code?: string; message: string };
    if (table === "redemption_uses" && (error.code === "42P01" || error.code === "PGRST205")) return [];
    try { return unavailable("the uses a check stacks on", error, table); } catch (e) {
      throw Object.assign(e as Error, { detail: `${table}: ${error.message || error.code}` });
    }
  }
  return (data as Record<string, unknown>[]).map(rowOf);
}

/** The league's site uses that aren't cancelled: what a fixed boost's exact numbers depend on (boostText.ts). Every one of them. Refunded
 *  ones are among them: the synced data may still hold what was taken back off. */
export async function loadStackableStoreUses(leagueId: string, client: Client = supabaseAdmin): Promise<QueueRow[]> {
  const data = await allRows<unknown>((from, to) => client().from("store_uses").select(`${COLS}, ${NEW_COLS}`).eq("league_id", leagueId).eq("source", "site")
    .in("status", ["pending", "applied", "cancelling", "refunded"]).order("used_at").order("message_id").range(from, to));
  return (data as Record<string, unknown>[]).map(rowOf);
}
