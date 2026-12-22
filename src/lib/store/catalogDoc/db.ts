// A league's saved catalog in the database (store_catalogs, migration 0025). Server only: not exported from ./index, which the browser loads.
// Read afresh every time (no cache), so an admin's edit shows at once.
//
// Fail safe (CLAUDE.md: a new feature's failure stops only that feature, never a live one):
//  - no row, or no table yet (0025 not applied): the built-in catalog, as before the catalog existed;
//  - a read that fails, or a stored document the parser refuses: ok false. Buying, using and refunding stop then (actions.ts
//    CATALOG_UNREAD), because they would move Tickets or items by rules that may not be the league's. The tracker's reading of the
//    logs waits too (new lines left unread, the cursor not moved: the built-in names and prices would read them wrong, and a line is
//    read once), and the guide isn't redrawn. Everything else (the tracker's charts, the Madden check, redemptions, pages) goes on
//    with the built-in catalog (catalogOrDefault).
import type { SupabaseClient } from "@supabase/supabase-js";
import { supabaseAdmin } from "@/lib/supabase/server";
import { DEFAULT_CATALOG } from "./defaults";
import { CATALOG_UNREAD } from "./lookup";
import { parseCatalog } from "./parse";
import type { Catalog } from "./types";

export type LoadedCatalog =
  /** `version` 0 and `saved` false: nothing saved yet, this is the built-in catalog. */
  | { ok: true; catalog: Catalog; version: number; saved: boolean }
  /** `version` and `errors`: a stored document the parser refuses, so a save can still replace it. */
  | { ok: false; error: string; version?: number; errors?: string[] };

const TABLE = "store_catalogs";
/** By code alone: a missing column or a refused read must not look like "nothing saved". */
const noTable = (e: { code?: string }) => e.code === "42P01" || e.code === "PGRST205";
const builtIn = (): LoadedCatalog => ({ ok: true, catalog: DEFAULT_CATALOG, version: 0, saved: false });

/**
 * A document saved before the code gained a built-in item gets it here (at the end of its group, with its group and limits), so a
 * release never makes a league's saved catalog unreadable. Only on reading: a save must hold every built-in item (parse.ts), and the
 * editor saves what it was given. Anything not in the expected shape is left as it is, for the parser to refuse.
 */
function withBuiltIns(doc: unknown): unknown {
  const d = doc as Partial<Catalog> | null;
  if (!d || !Array.isArray(d.items) || !Array.isArray(d.groups) || !Array.isArray(d.limits)) return doc;
  const have = new Set(d.items.map((i) => i?.key));
  const missing = DEFAULT_CATALOG.items.filter((i) => !have.has(i.key));
  if (!missing.length) return doc;
  const added = new Set(missing.map((i) => i.key));
  const groups = DEFAULT_CATALOG.groups.filter((g) => missing.some((i) => i.group === g.key) && !d.groups!.some((x) => x?.key === g.key));
  let order = Math.max(0, ...d.items.map((i) => Number(i?.order) || 0));
  const limits = [...d.limits];
  for (const l of DEFAULT_CATALOG.limits) {
    // only the added items: a limit the league dropped doesn't come back over the items it already had
    const keys = l.keys.filter((k) => added.has(k));
    if (!keys.length) continue;
    const at = limits.findIndex((x) => x?.id === l.id);
    if (at < 0) limits.push({ ...l, keys });
    else if (Array.isArray(limits[at].keys)) limits[at] = { ...limits[at], keys: [...new Set([...limits[at].keys, ...keys])] };
  }
  return { ...d, groups: [...d.groups, ...groups], items: [...d.items, ...missing.map((i) => ({ ...i, order: ++order }))], limits };
}

/** Never throws. */
export async function loadCatalog(leagueId: string, client: () => SupabaseClient = supabaseAdmin): Promise<LoadedCatalog> {
  try {
    const { data, error } = await client().from(TABLE).select("catalog, version").eq("league_id", leagueId).maybeSingle();
    if (error) {
      if (noTable(error)) return builtIn();
      console.error(`store catalog: couldn't read league ${leagueId}'s catalog: ${error.message}`);
      return { ok: false, error: CATALOG_UNREAD };
    }
    if (!data) return builtIn();
    const parsed = parseCatalog(withBuiltIns(data.catalog));
    if (!parsed.ok) {
      console.error(`store catalog: league ${leagueId}'s saved catalog is refused: ${parsed.errors.slice(0, 5).join(" ")}`);
      return { ok: false, error: CATALOG_UNREAD, version: Number(data.version), errors: parsed.errors };
    }
    return { ok: true, catalog: parsed.catalog, version: Number(data.version), saved: true };
  } catch (e) {
    console.error(`store catalog: couldn't read league ${leagueId}'s catalog: ${(e as Error).message}`);
    return { ok: false, error: CATALOG_UNREAD };
  }
}

/** For everything but buying, using and refunding: the league's catalog, or the built-in one when it can't be read. Never throws. */
export async function catalogOrDefault(leagueId: string, client: () => SupabaseClient = supabaseAdmin): Promise<Catalog> {
  const r = await loadCatalog(leagueId, client);
  return r.ok ? r.catalog : DEFAULT_CATALOG;
}

export type SavedCatalog =
  | { ok: true; catalog: Catalog; version: number }
  | { ok: false; code: "invalid" | "conflict" | "not_ready" | "unavailable"; error: string; errors?: string[] };

export const CONFLICT_TEXT = "Someone else saved the store since you opened it. Reload and make your changes again.";
export const NOT_READY_TEXT = "The store's settings can't be saved yet: a database update (migration 0025) hasn't been applied.";

/**
 * Saves the whole document. `expectedVersion`: the version the editor loaded (0: nothing was saved yet). The write only happens while
 * that is still the version, so two admins can't overwrite each other. Never throws.
 */
export async function saveCatalog(leagueId: string, doc: unknown, expectedVersion: number, by: string, client: () => SupabaseClient = supabaseAdmin): Promise<SavedCatalog> {
  const parsed = parseCatalog(doc);
  if (!parsed.ok) return { ok: false, code: "invalid", error: parsed.errors[0], errors: parsed.errors };
  const failed = (error: { code?: string; message?: string }): SavedCatalog => {
    if (noTable(error)) return { ok: false, code: "not_ready", error: NOT_READY_TEXT };
    console.error(`store catalog: couldn't save league ${leagueId}'s catalog: ${error.message}`);
    return { ok: false, code: "unavailable", error: "The store's settings couldn't be saved; try again shortly." };
  };
  const conflict: SavedCatalog = { ok: false, code: "conflict", error: CONFLICT_TEXT };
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
    return failed({ message: (e as Error).message });
  }
}
