// store_purchases (migration 0017): one row per purchase line in the store audit log; store_uses (migration 0018): one row per
// use reply in #self-checkout. Service role only.
// Until a migration has been run, every call here answers "no table" instead of throwing, and logs one clear error.
import type { SupabaseClient } from "@supabase/supabase-js";
import { supabaseAdmin } from "@/lib/supabase/server";
import type { Purchase } from "./parse";
import type { StoredPurchase, StoredUse } from "./report";
import type { Use } from "./uses";

let warned = false, warnedUses = false;
/** True when a database error means the table isn't there (Postgres 42P01, or PostgREST's schema-cache miss PGRST205). */
export function isMissingTable(e: { code?: string; message?: string } | null | undefined): boolean {
  if (!e) return false;
  return e.code === "42P01" || e.code === "PGRST205" || (/store_(purchases|uses)/.test(e.message || "") && /(does not exist|schema cache|could not find)/i.test(e.message || ""));
}
/** Does a database error mean a column (needs_review, refund_state, ...) isn't there? */
/** A missing table by Postgres' or PostgREST's code alone: "column store_uses.status does not exist" also reads like a missing table by its words. */
const missingByCode = (e: { code?: string }) => e.code === "42P01" || e.code === "PGRST205";
export function isMissingColumn(e: { code?: string; message?: string } | null | undefined): boolean {
  if (!e) return false;
  return e.code === "42703" || e.code === "PGRST204" || (/status|applied_by|applied_at|needs_review|review_note|refund_/.test(e.message || "") && /(column|schema cache)/i.test(e.message || ""));
}
function missing() {
  if (!warned) { warned = true; console.error("store tracker: the store_purchases table doesn't exist yet. Run supabase/migrations/0017_store_purchases.sql in the Supabase SQL editor; the store tracker is skipped until then."); }
}

function missingUses() {
  if (!warnedUses) { warnedUses = true; console.error("store tracker: the store_uses table doesn't exist yet. Run supabase/migrations/0018_store_uses.sql in the Supabase SQL editor; uses aren't counted (the charts keep counting purchases) until then."); }
}

export type DbResult<T> = { ok: true; data: T } | { ok: false; missingTable: boolean; error: string };

/** Adds rows to a table keyed (league_id, message_id); rows already there are skipped. Returns the ones that were new.
 *  If a batch is refused for a reason other than a missing table, the rows go in one at a time and a bad row is logged and skipped,
 *  so one bad row can't stall the reading cursor forever. */
async function insertRows<T>(db: SupabaseClient, table: string, what: string, warn: () => void, items: T[], toRow: (x: T) => Record<string, unknown>, idOf: (x: T) => string): Promise<DbResult<T[]>> {
  if (!items.length) return { ok: true, data: [] };
  const put = async (batch: T[]) => {
    const { data, error } = await db.from(table).upsert(batch.map(toRow), { onConflict: "league_id,message_id", ignoreDuplicates: true }).select("message_id");
    return { error, fresh: new Set((data || []).map((r) => r.message_id as string)) };
  };
  const first = await put(items);
  if (!first.error) return { ok: true, data: items.filter((p) => first.fresh.has(idOf(p))) };
  if (isMissingTable(first.error)) { warn(); return { ok: false, missingTable: true, error: first.error.message }; }
  console.error(`store tracker: a batch of ${items.length} ${what} was refused (${first.error.message}); trying them one at a time`);
  const out: T[] = [];
  for (const p of items) {
    const one = await put([p]);
    if (one.error) {
      if (isMissingTable(one.error)) { warn(); return { ok: false, missingTable: true, error: one.error.message }; }
      // only a bad row (Postgres data/integrity errors, classes 22 and 23) is skipped; an outage or timeout stops the run so the cursor stays put and it's retried
      if (!/^2[23]/.test(one.error.code || "")) return { ok: false, missingTable: false, error: one.error.message };
      console.error(`store tracker: skipped ${what.replace(/s$/, "")} message ${idOf(p)}: ${one.error.message}`);
      continue;
    }
    if (one.fresh.has(idOf(p))) out.push(p);
  }
  return { ok: true, data: out };
}

/** Adds purchases; lines already there (same message id) are skipped. Returns the ones that were new. */
export function insertPurchases(leagueId: string, ps: Purchase[], db: SupabaseClient = supabaseAdmin()): Promise<DbResult<Purchase[]>> {
  return insertRows(db, "store_purchases", "purchases", missing, ps, (p) => ({
    league_id: leagueId, message_id: p.messageId, discord_user_id: p.userId, item_key: p.itemKey, raw_name: p.rawName,
    qty: p.qty, amount: p.amount, price_mismatch: p.priceMismatch, bought_at: p.boughtAt,
  }), (p) => p.messageId);
}

/** Adds uses (from #self-checkout); replies already there are skipped. Returns the ones that were new. */
export function insertUses(leagueId: string, us: Use[], db: SupabaseClient = supabaseAdmin()): Promise<DbResult<Use[]>> {
  return insertRows(db, "store_uses", "uses", missingUses, us, (u) => ({
    league_id: leagueId, message_id: u.messageId, discord_user_id: u.userId, item_key: u.itemKey, raw_name: u.rawName,
    qty: u.qty, carried: u.carried, used_at: u.usedAt, source: "ub",
  }), (u) => u.messageId);
}

/** The purchases a table read gives, as the tracker, the limits and the amnesty check count them: a purchase that was refunded, or whose refund is going
 *  through or waiting for an admin (refund_state, migration 0020), is left out. It isn't bought or held any more. */
export function purchasesFromRows(rows: Record<string, unknown>[]): StoredPurchase[] {
  const out: StoredPurchase[] = [];
  for (const r of rows) {
    if (r.refund_state != null) continue;
    out.push({ discordUserId: r.discord_user_id as string, itemKey: r.item_key as string, rawName: r.raw_name as string, qty: Number(r.qty), amount: Number(r.amount), priceMismatch: Boolean(r.price_mismatch), boughtAt: r.bought_at as string });
  }
  return out;
}

/** Until migration 0020 is run the refund_state column isn't there: remembered for 30 s, so the tracker doesn't ask twice per read. */
let noRefundColumnUntil = 0;

/** Every purchase of a league (a page of 1,000 at a time), or only one member's (`discordId`). A purchase that was refunded, or whose refund
 *  is going through or waiting for an admin (migration 0020), is left out: it isn't bought or held any more (the tracker, the limits and
 *  the amnesty check all read purchases here). */
export async function loadPurchases(leagueId: string, discordId?: string): Promise<DbResult<StoredPurchase[]>> {
  const out: StoredPurchase[] = [];
  const db = supabaseAdmin();
  for (let from = 0; ; from += 1000) {
    const page = async (withRefunds: boolean) => {
      let q = db.from("store_purchases")
        .select(`discord_user_id, item_key, raw_name, qty, amount, price_mismatch, bought_at${withRefunds ? ", refund_state" : ""}`)
        .eq("league_id", leagueId);
      if (discordId) q = q.eq("discord_user_id", discordId);
      return q.order("bought_at", { ascending: true }).order("message_id", { ascending: true }).range(from, from + 999);
    };
    let res = await page(Date.now() >= noRefundColumnUntil);
    if (res.error && Date.now() >= noRefundColumnUntil && isMissingColumn(res.error) && !isMissingTable(res.error)) {
      noRefundColumnUntil = Date.now() + 30_000;
      res = await page(false);
    }
    const { data, error } = res;
    if (error) {
      if (isMissingTable(error)) { missing(); return { ok: false, missingTable: true, error: error.message }; }
      return { ok: false, missingTable: false, error: error.message };
    }
    out.push(...purchasesFromRows((data || []) as unknown as Record<string, unknown>[]));
    if ((data || []).length < 1000) break;
  }
  return { ok: true, data: out };
}

/** Is the table there? (a cheap read: no rows come back). */
export async function storeTableExists(): Promise<boolean> {
  const { error } = await supabaseAdmin().from("store_purchases").select("message_id", { head: true, count: "exact" }).limit(1);
  if (error && isMissingTable(error)) { missing(); return false; }
  return true;
}

/** Statuses of a use that no longer count as a use (admin queue, migration 0021): a cancelled use gave its item back, a cancel that is
 *  claimed but not finished (outcome unknown, flagged for an admin) is not counted either, and nor is a refunded one (migration 0036). */
export const NOT_A_USE = ["cancelling", "cancelled", "refunded"] as const;
export const countsAsUse = (status: unknown): boolean => !NOT_A_USE.includes(String(status ?? "") as (typeof NOT_A_USE)[number]);

/** Until migration 0019 is run the status column isn't there: remembered for 30 s so a read doesn't ask twice. */
let noStatusColumnUntil = 0;

/** Every use of a league (a page of 1,000 at a time), or only one member's (`discordId`). Cancelled and cancelling uses are left out: this is
 *  the one read behind the limits, the waiting-points check, the refund counts and the tracker's charts. */
export async function loadUses(leagueId: string, discordId?: string, db: SupabaseClient = supabaseAdmin()): Promise<DbResult<StoredUse[]>> {
  const out: StoredUse[] = [];
  for (let from = 0; ; from += 1000) {
    const page = async (withStatus: boolean) => {
      let q = db.from("store_uses")
        .select("discord_user_id, item_key, raw_name, qty, carried, used_at")
        .eq("league_id", leagueId);
      if (withStatus) q = q.not("status", "in", `(${NOT_A_USE.join(",")})`);
      if (discordId) q = q.eq("discord_user_id", discordId);
      return q.order("used_at", { ascending: true }).order("message_id", { ascending: true }).range(from, from + 999);
    };
    let res = await page(Date.now() >= noStatusColumnUntil);
    // before migration 0019 there is no status column (and no cancelled use): read as before
    if (res.error && Date.now() >= noStatusColumnUntil && isMissingColumn(res.error) && !missingByCode(res.error)) {
      noStatusColumnUntil = Date.now() + 30_000;
      res = await page(false);
    }
    const { data, error } = res;
    if (error) {
      if (isMissingTable(error)) { missingUses(); return { ok: false, missingTable: true, error: error.message }; }
      return { ok: false, missingTable: false, error: error.message };
    }
    for (const r of data || []) {
      out.push({ discordUserId: r.discord_user_id as string, itemKey: r.item_key as string, rawName: r.raw_name as string, qty: Number(r.qty), carried: Boolean(r.carried), usedAt: r.used_at as string });
    }
    if ((data || []).length < 1000) break;
  }
  return { ok: true, data: out };
}

/** Is the uses table there? (a cheap read: no rows come back). */
export async function usesTableExists(): Promise<boolean> {
  const { error } = await supabaseAdmin().from("store_uses").select("message_id", { head: true, count: "exact" }).limit(1);
  if (error && isMissingTable(error)) { missingUses(); return false; }
  return true;
}
