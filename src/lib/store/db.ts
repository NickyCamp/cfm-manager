// store_purchases (migration 0017): one row per purchase line in the store audit log. Service role only.
// Until the migration has been run, every call here answers "no table" instead of throwing, and logs one clear error.
import type { SupabaseClient } from "@supabase/supabase-js";
import { supabaseAdmin } from "@/lib/supabase/server";
import type { Purchase } from "./parse";
import type { StoredPurchase } from "./report";

let warned = false;
/** True when a database error means the table isn't there (Postgres 42P01, or PostgREST's schema-cache miss PGRST205). */
export function isMissingTable(e: { code?: string; message?: string } | null | undefined): boolean {
  if (!e) return false;
  return e.code === "42P01" || e.code === "PGRST205" || (/store_purchases/.test(e.message || "") && /(does not exist|schema cache|could not find)/i.test(e.message || ""));
}
function missing() {
  if (!warned) { warned = true; console.error("store tracker: the store_purchases table doesn't exist yet. Run supabase/migrations/0017_store_purchases.sql in the Supabase SQL editor; the store tracker is skipped until then."); }
}

export type DbResult<T> = { ok: true; data: T } | { ok: false; missingTable: boolean; error: string };

/** Adds purchases; lines already there (same message id) are skipped. Returns the ones that were new.
 *  If a batch is refused for a reason other than a missing table, the rows go in one at a time and a bad row is logged and skipped,
 *  so one bad row can't stall the reading cursor forever. */
export async function insertPurchases(leagueId: string, ps: Purchase[], db: SupabaseClient = supabaseAdmin()): Promise<DbResult<Purchase[]>> {
  if (!ps.length) return { ok: true, data: [] };
  const row = (p: Purchase) => ({
    league_id: leagueId, message_id: p.messageId, discord_user_id: p.userId, item_key: p.itemKey, raw_name: p.rawName,
    qty: p.qty, amount: p.amount, price_mismatch: p.priceMismatch, bought_at: p.boughtAt,
  });
  const put = async (batch: Purchase[]) => {
    const { data, error } = await db.from("store_purchases").upsert(batch.map(row), { onConflict: "league_id,message_id", ignoreDuplicates: true }).select("message_id");
    return { error, fresh: new Set((data || []).map((r) => r.message_id as string)) };
  };
  const first = await put(ps);
  if (!first.error) return { ok: true, data: ps.filter((p) => first.fresh.has(p.messageId)) };
  if (isMissingTable(first.error)) { missing(); return { ok: false, missingTable: true, error: first.error.message }; }
  console.error(`store tracker: a batch of ${ps.length} purchases was refused (${first.error.message}); trying them one at a time`);
  const out: Purchase[] = [];
  for (const p of ps) {
    const one = await put([p]);
    if (one.error) {
      if (isMissingTable(one.error)) { missing(); return { ok: false, missingTable: true, error: one.error.message }; }
      // only a bad row (Postgres data/integrity errors, classes 22 and 23) is skipped; an outage or timeout stops the run so the cursor stays put and it's retried
      if (!/^2[23]/.test(one.error.code || "")) return { ok: false, missingTable: false, error: one.error.message };
      console.error(`store tracker: skipped purchase message ${p.messageId} (${p.rawName}): ${one.error.message}`);
      continue;
    }
    if (one.fresh.has(p.messageId)) out.push(p);
  }
  return { ok: true, data: out };
}

/** Every purchase of a league (a page of 1,000 at a time). */
export async function loadPurchases(leagueId: string): Promise<DbResult<StoredPurchase[]>> {
  const out: StoredPurchase[] = [];
  const db = supabaseAdmin();
  for (let from = 0; ; from += 1000) {
    const { data, error } = await db.from("store_purchases")
      .select("discord_user_id, item_key, raw_name, qty, amount, price_mismatch, bought_at")
      .eq("league_id", leagueId).order("bought_at", { ascending: true }).order("message_id", { ascending: true }).range(from, from + 999);
    if (error) {
      if (isMissingTable(error)) { missing(); return { ok: false, missingTable: true, error: error.message }; }
      return { ok: false, missingTable: false, error: error.message };
    }
    for (const r of data || []) {
      out.push({ discordUserId: r.discord_user_id as string, itemKey: r.item_key as string, rawName: r.raw_name as string, qty: Number(r.qty), amount: Number(r.amount), priceMismatch: Boolean(r.price_mismatch), boughtAt: r.bought_at as string });
    }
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
