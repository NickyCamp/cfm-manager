// A league's saved redemption inventory (redemption_catalogs, migration 0027). Server only. Read afresh every time, so an admin's edit
// shows at once.
//
// Fail safe (CLAUDE.md): a problem here stops at redemptions, and redemptions go on. No row, no table yet (0027 not applied), a read
// that fails or a saved document the parser refuses: redeeming goes by the built-in redemption inventory (inventoryOrDefault). The
// admin's editor is told which it was, so a failed read is never saved over.
import type { SupabaseClient } from "@supabase/supabase-js";
import { supabaseAdmin } from "@/lib/supabase/server";
import type { LoadedCatalog, SavedCatalog } from "@/lib/store/catalogDoc/db";
import type { Catalog } from "@/lib/store/catalogDoc/types";
import { DEFAULT_REDEMPTION_CATALOG, parseInventory } from "./inventory";

const TABLE = "redemption_catalogs";
/** By code alone: a missing column or a refused read must not look like "nothing saved". */
const noTable = (e: { code?: string }) => e.code === "42P01" || e.code === "PGRST205";
const builtIn = (): LoadedCatalog => ({ ok: true, catalog: DEFAULT_REDEMPTION_CATALOG, version: 0, saved: false });

export const UNREAD_TEXT = "Couldn't read the redemption inventory. Try again shortly.";
export const CONFLICT_TEXT = "Someone else saved the redemption items since you opened them. Reload and make your changes again.";
export const NOT_READY_TEXT = "Redemption items can't be saved yet: a database update (migration 0027) hasn't been applied.";

/** Never throws. */
export async function loadInventory(leagueId: string, client: () => SupabaseClient = supabaseAdmin): Promise<LoadedCatalog> {
  try {
    const { data, error } = await client().from(TABLE).select("catalog, version").eq("league_id", leagueId).maybeSingle();
    if (error) {
      if (noTable(error)) return builtIn();
      console.error(`redemption inventory: couldn't read league ${leagueId}'s: ${error.message}`);
      return { ok: false, error: UNREAD_TEXT };
    }
    if (!data) return builtIn();
    const parsed = parseInventory(data.catalog);
    if (!parsed.ok) {
      console.error(`redemption inventory: league ${leagueId}'s saved one is refused: ${parsed.errors.slice(0, 5).join(" ")}`);
      return { ok: false, error: UNREAD_TEXT, version: Number(data.version), errors: parsed.errors };
    }
    return { ok: true, catalog: parsed.catalog, version: Number(data.version), saved: true };
  } catch (e) {
    console.error(`redemption inventory: couldn't read league ${leagueId}'s: ${(e as Error).message}`);
    return { ok: false, error: UNREAD_TEXT };
  }
}

/** What redeeming goes by: the league's inventory, or the built-in one when it can't be read. Never throws. */
export async function inventoryOrDefault(leagueId: string, client: () => SupabaseClient = supabaseAdmin): Promise<Catalog> {
  const r = await loadInventory(leagueId, client);
  return r.ok ? r.catalog : DEFAULT_REDEMPTION_CATALOG;
}

/**
 * Saves the whole document. `expectedVersion`: the version the editor loaded (0: nothing was saved yet); the write only happens while
 * that is still the version. An item left out is gone: an event that grants it shows it as one an admin does as written, and earlier
 * uses keep the effect saved with them. Never throws.
 */
export async function saveInventory(leagueId: string, doc: unknown, expectedVersion: number, by: string, client: () => SupabaseClient = supabaseAdmin): Promise<SavedCatalog> {
  const parsed = parseInventory(doc);
  if (!parsed.ok) return { ok: false, code: "invalid", error: parsed.errors[0], errors: parsed.errors };
  const conflict: SavedCatalog = { ok: false, code: "conflict", error: CONFLICT_TEXT };
  const failed = (error: { code?: string; message?: string }): SavedCatalog => {
    if (noTable(error)) return { ok: false, code: "not_ready", error: NOT_READY_TEXT };
    console.error(`redemption inventory: couldn't save league ${leagueId}'s: ${error.message}`);
    return { ok: false, code: "unavailable", error: "The redemption items couldn't be saved; try again shortly." };
  };
  const version = expectedVersion + 1;
  const row = { catalog: parsed.catalog, version, updated_at: new Date().toISOString(), updated_by: by };
  try {
    if (expectedVersion === 0) {
      const { error } = await client().from(TABLE).insert({ league_id: leagueId, ...row });
      if (error) return error.code === "23505" ? conflict : failed(error);
    } else {
      const { data, error } = await client().from(TABLE).update(row).eq("league_id", leagueId).eq("version", expectedVersion).select("version");
      if (error) return failed(error);
      if (!data?.length) return conflict;
    }
    return { ok: true, catalog: parsed.catalog, version };
  } catch (e) {
    return failed(e as { code?: string; message?: string });
  }
}
