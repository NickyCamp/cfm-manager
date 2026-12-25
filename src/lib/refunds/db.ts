// The refund requests (use_refunds, migration 0036). Service role only. Until the migration has been run, every call here throws
// RefundsUnavailable with one logged line: only refunds are off, and nothing else reads this table.
import type { SupabaseClient } from "@supabase/supabase-js";
import { supabaseAdmin } from "@/lib/supabase/server";
import { queueDb, rowOf, type UseTable } from "@/lib/store/queueDb";
import type { QueueRow } from "@/lib/store/queueText";
import type { RefundDb } from "./actions";
import type { Refund, RefundKind, UndoLine } from "./rules";

export const NOT_READY = "Refunds aren't switched on yet (a database update hasn't been applied). Tell the site's owner.";
export class RefundsUnavailable extends Error { name = "RefundsUnavailable"; }

type DbError = { code?: string; message?: string };
type Client = () => SupabaseClient;
type Row = Record<string, unknown>;

const missing = (e: DbError) => ["42P01", "PGRST205", "42703", "PGRST204"].includes(e.code ?? "");
const said = new Set<string>();
function unavailable(what: string, error: DbError): never {
  const line = `refunds: ${what}: ${error.message || error.code}`;
  if (!said.has(line)) { said.add(line); console.error(line); }
  throw new RefundsUnavailable(missing(error) ? NOT_READY : `Couldn't read the refunds (${what}). Try again in a minute.`);
}

export const tableOf = (kind: RefundKind): UseTable => (kind === "store" ? "store_uses" : "redemption_uses");

const COLS = "request_id, kind, use_message_id, discord_user_id, requested_by, requested_at, use_applied_at, status, pay, give_state, amount, handled_by, handled_at, reason, needs_review, note, undo, queue_message_id, completed_message_id, log_message_id";
const str = (v: unknown) => (v == null ? null : String(v));

export function refundOf(r: Row): Refund {
  return {
    requestId: String(r.request_id), kind: r.kind === "grant" ? "grant" : "store", useMessageId: String(r.use_message_id), discordUserId: String(r.discord_user_id),
    requestedBy: String(r.requested_by), requestedAt: String(r.requested_at), useAppliedAt: str(r.use_applied_at), status: r.status as Refund["status"],
    pay: (str(r.pay) as Refund["pay"]), giveState: (str(r.give_state) as Refund["giveState"]), amount: r.amount == null ? null : Number(r.amount),
    handledBy: str(r.handled_by), handledAt: str(r.handled_at), reason: str(r.reason), needsReview: Boolean(r.needs_review), note: str(r.note),
    undo: Array.isArray(r.undo) ? (r.undo as UndoLine[]) : null, queueMessageId: str(r.queue_message_id), completedMessageId: str(r.completed_message_id), logMessageId: str(r.log_message_id),
  };
}

const FIELDS: Record<keyof Refund, string> = {
  requestId: "request_id", kind: "kind", useMessageId: "use_message_id", discordUserId: "discord_user_id", requestedBy: "requested_by", requestedAt: "requested_at",
  useAppliedAt: "use_applied_at", status: "status", pay: "pay", giveState: "give_state", amount: "amount", handledBy: "handled_by", handledAt: "handled_at", reason: "reason",
  needsReview: "needs_review", note: "note", undo: "undo", queueMessageId: "queue_message_id", completedMessageId: "completed_message_id", logMessageId: "log_message_id",
};
const columns = (patch: Partial<Refund>): Row => Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined).map(([k, v]) => [FIELDS[k as keyof Refund], v]));

async function paged(what: string, page: (from: number, to: number) => PromiseLike<{ data: unknown; error: DbError | null }>): Promise<Row[]> {
  const out: Row[] = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await page(from, from + 999);
    if (error) return unavailable(what, error);
    const rows = (data || []) as Row[];
    out.push(...rows);
    if (rows.length < 1000) return out;
  }
}

export function refundDb(leagueId: string, client: Client = supabaseAdmin): RefundDb {
  const t = () => client().from("use_refunds");
  return {
    async get(requestId) {
      const { data, error } = await t().select(COLS).eq("league_id", leagueId).eq("request_id", requestId).maybeSingle();
      if (error) return unavailable("looking for the refund", error);
      return data ? refundOf(data as unknown as Row) : null;
    },
    async liveFor(useMessageId) {
      const { data, error } = await t().select(COLS).eq("league_id", leagueId).eq("use_message_id", useMessageId).neq("status", "cancelled").maybeSingle();
      if (error) return unavailable("looking for the use's refund", error);
      return data ? refundOf(data as unknown as Row) : null;
    },
    async add(row) {
      const { error } = await t().insert({ league_id: leagueId, ...columns(row) });
      if (!error) return "ok";
      if (error.code === "23505") return "duplicate";
      return unavailable("saving the refund request", error);
    },
    async update(requestId, from, patch) {
      const { data, error } = await t().update(columns(patch)).eq("league_id", leagueId).eq("request_id", requestId).in("status", [...from]).select("request_id");
      if (error) return unavailable("saving the refund", error);
      return (data?.length ?? 0) === 1;
    },
    async claimGive(requestId) {
      const { data, error } = await t().update({ pay: "item", give_state: "giving" }).eq("league_id", leagueId).eq("request_id", requestId)
        .eq("status", "applying").is("give_state", null).select("request_id");
      if (error) return unavailable("claiming the item's return", error);
      return (data?.length ?? 0) === 1;
    },
    use: (kind, messageId) => queueDb(leagueId, client, tableOf(kind)).get(messageId),
    async markRefunded(kind, messageId, by, at) {
      // a redeemed use flagged by the check against Madden is settled by the refund: it is no longer in Madden by design
      const patch: Row = { status: "refunded", applied_by: by, applied_at: at, ...(kind === "grant" ? { needs_review: false } : {}) };
      const { data, error } = await client().from(tableOf(kind)).update(patch)
        .eq("league_id", leagueId).eq("message_id", messageId).eq("status", "applied").select("message_id");
      if (error) return unavailable("marking the use refunded", error);
      return (data?.length ?? 0) === 1;
    },
  };
}

/** One member's refunds, or the league's (`discordId` left out), oldest first. */
export async function loadRefunds(leagueId: string, o: { discordId?: string; open?: boolean } = {}, client: Client = supabaseAdmin): Promise<Refund[]> {
  const rows = await paged("the refunds", (from, to) => {
    let q = client().from("use_refunds").select(COLS).eq("league_id", leagueId);
    if (o.discordId) q = q.eq("discord_user_id", o.discordId);
    if (o.open) q = q.in("status", ["pending", "applying"]);
    return q.order("requested_at").order("request_id").range(from, to);
  });
  return rows.map(refundOf);
}

/** Saves a post's Discord id once, never over another ("taken": a second post, which the caller deletes). */
export async function saveRefundPost(leagueId: string, requestId: string, which: "queueMessageId" | "completedMessageId" | "logMessageId", discordMessageId: string, client: Client = supabaseAdmin): Promise<"saved" | "taken" | "error"> {
  const col = FIELDS[which];
  const { data, error } = await client().from("use_refunds").update({ [col]: discordMessageId }).eq("league_id", leagueId).eq("request_id", requestId).is(col, null).select("request_id");
  if (error) { console.error(`refunds: couldn't save a message id: ${error.message}`); return "error"; }
  return (data?.length ?? 0) === 1 ? "saved" : "taken";
}

/** One of a member's uses, with what a redeemed one is spent from. */
export type MemberUse = { row: QueueRow; /** false: a store use made in UnbelievaBoat itself (no player is recorded). */ site: boolean; redemptionId: string | null; optionItemId: string | null; eventId: string | null; qty: number };

/** Every use one member made, from one table, newest first. */
export async function loadAllMemberUses(leagueId: string, discordId: string, table: UseTable, client: Client = supabaseAdmin): Promise<MemberUse[]> {
  const rows = await paged("the member's uses", (from, to) => client().from(table).select("*").eq("league_id", leagueId).eq("discord_user_id", discordId)
    .order("used_at", { ascending: false }).order("message_id").range(from, to));
  return rows.map((r) => ({
    row: rowOf(r), site: r.source == null || r.source === "site", redemptionId: str(r.redemption_id), optionItemId: str(r.option_item_id), eventId: str(r.event_id), qty: Number(r.qty ?? 1) || 1,
  }));
}

/** Uses of one table by message id, a batch at a time (refunds' list reads). Throws when a batch can't be read: a missing use is never
 *  mistaken for one that isn't there. */
export async function loadUsesByIds(leagueId: string, table: UseTable, ids: readonly string[], client: Client = supabaseAdmin): Promise<Map<string, QueueRow>> {
  const out = new Map<string, QueueRow>();
  const unique = [...new Set(ids)];
  for (let i = 0; i < unique.length; i += 200) {
    const { data, error } = await client().from(table).select("*").eq("league_id", leagueId).in("message_id", unique.slice(i, i + 200));
    if (error) return unavailable(`the refunds' uses (${table})`, error);
    for (const r of (data || []) as Row[]) out.set(String(r.message_id), rowOf(r));
  }
  return out;
}

/** Every applied use of one table (the store's made on the site), newest applied first: the admin pages' list of former managers' uses. */
export async function loadAppliedUses(leagueId: string, table: UseTable, client: Client = supabaseAdmin): Promise<QueueRow[]> {
  const rows = await paged("the applied uses", (from, to) => {
    let q = client().from(table).select("*").eq("league_id", leagueId).eq("status", "applied");
    if (table === "store_uses") q = q.eq("source", "site");
    return q.order("applied_at", { ascending: false }).order("message_id").range(from, to);
  });
  return rows.map(rowOf);
}
