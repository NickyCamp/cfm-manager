// The one place redemptions read the store's catalog (Nick, 2026-12-31): a wheel that follows the store's OTA caps (wheel.ts storeCapped)
// takes them from it. Read only, server only. Everything else of redemptions goes by the redemption inventory (inventory.ts).
import type { SupabaseClient } from "@supabase/supabase-js";
import { loadCatalog } from "@/lib/store/catalogDoc/db";
import type { Catalog } from "@/lib/store/catalogDoc/types";
import { supabaseAdmin } from "@/lib/supabase/server";

/** The league's store catalog (the built-in one when it has saved none), or null when it can't be read: the caps are never guessed, as
 *  the store itself doesn't. Never throws. */
export async function storeCapsCatalog(leagueId: string, client: () => SupabaseClient = supabaseAdmin): Promise<Catalog | null> {
  const r = await loadCatalog(leagueId, client);
  return r.ok ? r.catalog : null;
}
