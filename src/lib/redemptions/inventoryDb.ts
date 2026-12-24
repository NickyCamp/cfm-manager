// A league's saved redemption inventory (redemption_catalogs, migration 0027). Server only. Read afresh every time, so an admin's edit
// shows at once.
//
// Fail safe (CLAUDE.md): a problem here stops at redemptions, and redemptions go on. No row, no table yet (0027 not applied), a read
// that fails or a saved document the parser refuses: redeeming goes by the built-in redemption inventory (inventoryOrDefault). The
// admin's editor is told which it was, so a failed read is never saved over.
import type { SupabaseClient } from "@supabase/supabase-js";
import { supabaseAdmin } from "@/lib/supabase/server";
import type { LoadedCatalog, SavedCatalog } from "@/lib/store/catalogDoc/db";
import type { Catalog, CatalogItem, CatalogLimit } from "@/lib/store/catalogDoc/types";
import { DEFAULT_REDEMPTION_CATALOG, parseInventory, REDEMPTION_PREFIX } from "./inventory";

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

/** The league's inventory (the built-in one when it has saved none), or null when it can't be read. Never throws. */
export async function inventoryOrNull(leagueId: string, client: () => SupabaseClient = supabaseAdmin): Promise<Catalog | null> {
  const r = await loadInventory(leagueId, client);
  return r.ok ? r.catalog : null;
}

/** What redeeming goes by: the league's inventory, or the built-in one when it can't be read. Never throws. */
export async function inventoryOrDefault(leagueId: string, client: () => SupabaseClient = supabaseAdmin): Promise<Catalog> {
  return (await inventoryOrNull(leagueId, client)) ?? DEFAULT_REDEMPTION_CATALOG;
}

// ---------- an added item stays in the document ----------
// Events grant items by key and uses are recorded under it, so a key once saved is never free again: an added item left out of a save is
// put back as deleted (archived: not offered, still usable by whoever holds one). Nothing is refused for leaving one out.

type Stored = { items?: unknown; limits?: unknown };
type Was = Partial<CatalogItem> & { key: string };

/** The added items of the stored document, read as it is (also one the parser refuses). */
function addedIn(doc: unknown): Was[] {
  const items = (doc as Stored | null | undefined)?.items;
  return (Array.isArray(items) ? (items as Was[]) : []).filter((i) => typeof i?.key === "string" && i.key.startsWith(REDEMPTION_PREFIX));
}

/** The stored item as the parser reads it, deleted; one whose settings it refuses comes back as one an admin does as written. */
function asDeleted(was: Was, group: string, order: number): CatalogItem | null {
  const read = (item: unknown): CatalogItem | null => {
    const p = parseInventory({ ...DEFAULT_REDEMPTION_CATALOG, items: [...DEFAULT_REDEMPTION_CATALOG.items, item] });
    return p.ok ? p.catalog.items.find((i) => i.key === was.key) ?? null : null;
  };
  const place = { group: DEFAULT_REDEMPTION_CATALOG.groups[0].key, order: 0, archived: true };
  const label = String(was.label || was.key).trim().slice(0, 60) || was.key;
  const item = read({ ...was, ...place })
    ?? read({ key: was.key, label, price: 0, ...place, enabled: false, holding: "site", refundable: false, effect: { kind: "manual", text: label, note: true } });
  return item && { ...item, group, order };
}

/** `next` with the added items of `before` that it leaves out put back, each in its group and limits where those are still there. */
function keepAdded(next: Catalog, before: unknown): { catalog: Catalog; note: string } {
  const have = new Set(next.items.map((i) => i.key)), groups = new Set(next.groups.map((g) => g.key));
  const stored = (before as Stored | null | undefined)?.limits;
  const wereIn = (Array.isArray(stored) ? (stored as Partial<CatalogLimit>[]) : []).filter((l) => Array.isArray(l?.keys));
  let order = Math.max(0, ...next.items.map((i) => i.order)), limits = next.limits;
  const back: CatalogItem[] = [];
  for (const was of addedIn(before)) {
    if (have.has(was.key)) continue;
    const item = asDeleted(was, typeof was.group === "string" && groups.has(was.group) ? was.group : next.groups[0].key, ++order);
    if (!item) continue; // a key no save could have written
    have.add(was.key);
    back.push(item);
    const ids = new Set(wereIn.filter((l) => l.keys!.includes(was.key)).map((l) => l.id));
    limits = limits.map((l) => (ids.has(l.id) && !l.keys.includes(was.key) ? { ...l, keys: [...l.keys, was.key] } : l));
  }
  if (!back.length) return { catalog: next, note: "" };
  const names = back.map((i) => i.label).join(", ");
  return { catalog: { ...next, items: [...next.items, ...back], limits }, note: `${names}: kept under Deleted, so events and past uses keep the name and nothing new takes its key.` };
}

/**
 * Saves the whole document. `expectedVersion`: the version the editor loaded (0: nothing was saved yet); the write only happens while
 * that is still the version. An added item left out is kept as deleted and the answer says so; a new item can't take a saved one's key
 * (`added`: the keys the editor made new). Never throws.
 */
export async function saveInventory(leagueId: string, doc: unknown, expectedVersion: number, by: string, client: () => SupabaseClient = supabaseAdmin, added: readonly string[] = []): Promise<SavedCatalog> {
  const parsed = parseInventory(doc);
  if (!parsed.ok) return { ok: false, code: "invalid", error: parsed.errors[0], errors: parsed.errors };
  const conflict: SavedCatalog = { ok: false, code: "conflict", error: CONFLICT_TEXT };
  const failed = (error: { code?: string; message?: string }): SavedCatalog => {
    if (noTable(error)) return { ok: false, code: "not_ready", error: NOT_READY_TEXT };
    console.error(`redemption inventory: couldn't save league ${leagueId}'s: ${error.message}`);
    return { ok: false, code: "unavailable", error: "The redemption items couldn't be saved; try again shortly." };
  };
  const version = expectedVersion + 1;
  const rowOf = (catalog: Catalog) => ({ catalog, version, updated_at: new Date().toISOString(), updated_by: by });
  try {
    let catalog = parsed.catalog, note = "";
    if (expectedVersion === 0) {
      const { error } = await client().from(TABLE).insert({ league_id: leagueId, ...rowOf(catalog) });
      if (error) return error.code === "23505" ? conflict : failed(error);
    } else {
      const stored = await client().from(TABLE).select("catalog, version").eq("league_id", leagueId).maybeSingle();
      if (stored.error) return failed(stored.error);
      if (!stored.data || Number(stored.data.version) !== expectedVersion) return conflict;
      const had = new Set(addedIn(stored.data.catalog).map((i) => i.key));
      const reused = catalog.items.filter((i) => had.has(i.key) && added.includes(i.key)).map((i) => `Item "${i.label}": ${i.key} was used before; pick another key.`);
      if (reused.length) return { ok: false, code: "invalid", error: reused[0], errors: reused };
      // checked again with what was put back (the maximums count it)
      const kept = keepAdded(catalog, stored.data.catalog);
      const whole = parseInventory(kept.catalog);
      if (!whole.ok) return { ok: false, code: "invalid", error: whole.errors[0], errors: whole.errors };
      catalog = whole.catalog; note = kept.note;
      const { data, error } = await client().from(TABLE).update(rowOf(catalog)).eq("league_id", leagueId).eq("version", expectedVersion).select("version");
      if (error) return failed(error);
      if (!data?.length) return conflict;
    }
    return { ok: true, catalog, version, ...(note ? { note } : {}) };
  } catch (e) {
    return failed(e as { code?: string; message?: string });
  }
}
