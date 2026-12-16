// The database side of the site's store (StoreDb in actions.ts): store_purchases (migration 0017) and store_uses (0018, and 0019's
// status column for uses made on the site). Service role only. A missing table or column is reported as "unavailable", never a crash.
import { supabaseAdmin } from "@/lib/supabase/server";
import { loadPurchases, loadUses, isMissingTable } from "./db";
import type { PendingUse, UseDetails } from "./eligibility";
import { StoreUnavailable, type PurchaseRow, type StoreDb, type UseRow } from "./actions";

const NOT_READY = "The store isn't ready yet (a database update hasn't been applied). Tell an admin.";

/** Does a database error mean the 0019 columns (status, ...) aren't there? */
export function isMissingColumn(e: { code?: string; message?: string } | null | undefined): boolean {
  if (!e) return false;
  return e.code === "42703" || e.code === "PGRST204" || (/status|applied_by|applied_at/.test(e.message || "") && /(column|schema cache)/i.test(e.message || ""));
}

let usesReadyAt = 0, usesReady = false;
/** Has migration 0019 been run (the status column on store_uses)? Remembered for a minute when yes, 15 seconds when no. */
export async function siteUsesReady(): Promise<boolean> {
  if (Date.now() - usesReadyAt < (usesReady ? 60_000 : 15_000)) return usesReady;
  const { error } = await supabaseAdmin().from("store_uses").select("status", { head: true, count: "exact" }).limit(1);
  usesReady = !error;
  usesReadyAt = Date.now();
  if (error && !isMissingColumn(error) && !isMissingTable(error)) console.error("store: couldn't check the store_uses status column:", error.message);
  return usesReady;
}

function unavailable(what: string, error: { code?: string; message?: string }): never {
  console.error(`store: ${what}: ${error.message || error.code}`);
  throw new StoreUnavailable(isMissingTable(error) || isMissingColumn(error) ? NOT_READY : `The store couldn't read the database (${what}). Try again in a minute.`);
}

export function siteDb(leagueId: string): StoreDb {
  const db = () => supabaseAdmin();
  return {
    async purchases(discordId) {
      const r = await loadPurchases(leagueId, discordId);
      if (!r.ok) return unavailable("purchases", { code: r.missingTable ? "42P01" : undefined, message: r.error });
      return r.data;
    },
    async uses(discordId) {
      const r = await loadUses(leagueId, discordId);
      if (!r.ok) return unavailable("uses", { code: r.missingTable ? "42P01" : undefined, message: r.error });
      return r.data;
    },
    async pending(discordId): Promise<PendingUse[]> {
      const { data, error } = await db().from("store_uses").select("item_key, details")
        .eq("league_id", leagueId).eq("discord_user_id", discordId).eq("source", "site").eq("status", "pending");
      if (error) return unavailable("waiting uses", error);
      return (data || []).map((r) => ({ itemKey: r.item_key as string, details: (r.details as UseDetails | null) ?? null }));
    },
    async addPurchase(row: PurchaseRow) {
      const { error } = await db().from("store_purchases").insert({
        league_id: leagueId, message_id: row.messageId, discord_user_id: row.discordUserId, item_key: row.itemKey, raw_name: row.rawName,
        qty: row.qty, amount: row.amount, price_mismatch: false, bought_at: row.boughtAt,
      });
      if (!error) return "ok";
      if (error.code === "23505") return "duplicate";
      return unavailable("saving the purchase", error);
    },
    async addUse(row: UseRow) {
      const { error } = await db().from("store_uses").insert({
        league_id: leagueId, message_id: row.messageId, discord_user_id: row.discordUserId, item_key: row.itemKey, raw_name: row.rawName,
        qty: row.qty, carried: row.carried, used_at: row.usedAt, source: "site", details: row.details, status: row.status,
      });
      if (!error) return "ok";
      if (error.code === "23505") return "duplicate";
      return unavailable("saving the use", error);
    },
    async drop(kind, messageId) {
      const { error } = await db().from(kind === "purchase" ? "store_purchases" : "store_uses").delete().eq("league_id", leagueId).eq("message_id", messageId);
      if (error) console.error(`store: couldn't remove the ${kind} row ${messageId}: ${error.message}`);
    },
  };
}
