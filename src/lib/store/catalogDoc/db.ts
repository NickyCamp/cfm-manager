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
import { CATALOG_UNREAD, isSiteKey } from "./lookup";
import { parseCatalog } from "./parse";
import type { Catalog, CatalogItem, CatalogLimit } from "./types";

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
  /** `note`: what the save changed on its own (a removed item somebody bought was kept), for the admin to read. */
  | { ok: true; catalog: Catalog; version: number; note?: string }
  | { ok: false; code: "invalid" | "conflict" | "not_ready" | "unavailable"; error: string; errors?: string[] };

export const CONFLICT_TEXT = "Someone else saved the store since you opened it. Reload and make your changes again.";
export const NOT_READY_TEXT = "The store's settings can't be saved yet: a database update (migration 0025) hasn't been applied.";
export const UNCHECKED_TEXT = "Couldn't check what members have bought, so nothing was saved. Try again shortly.";
const LATE_UNCHECKED_TEXT = "Couldn't check whether anyone bought a removed item while you were saving.";

// ---------- an added item somebody bought stays in the document ----------
// Members' held items are read through it, so a save that leaves one out gets it back as deleted (archived). Nothing is refused, so
// "Reset to the built-in store" and starting over from a broken document can always be saved.

type Stored = { items?: unknown; limits?: unknown };
type Was = Partial<CatalogItem> & { key: string };

/** The added items of the stored document (read as it is, also one the parser refuses) that `next` leaves out. */
function droppedItems(before: unknown, next: Catalog): Was[] {
  const items = (before as Stored | undefined)?.items;
  const have = new Set(next.items.map((i) => i.key)); // and the ones taken already: a broken document may list a key twice
  return (Array.isArray(items) ? (items as Was[]) : []).filter((i) => typeof i?.key === "string" && isSiteKey(i.key) && !have.has(i.key) && Boolean(have.add(i.key)));
}

/** Which of `items` somebody bought or used: every row counts, refunded and unconfirmed ones too. Throws when it can't be read. */
async function boughtAmong(db: SupabaseClient, leagueId: string, items: Was[]): Promise<Was[]> {
  const out: Was[] = [];
  for (const item of items) {
    for (const table of ["store_purchases", "store_uses"]) {
      const r = await db.from(table).select("message_id", { head: true, count: "exact" }).eq("league_id", leagueId).eq("item_key", item.key);
      if (r.error && !noTable(r.error)) throw new Error(r.error.message || r.error.code);
      if ((r.count ?? 0) > 0) { out.push(item); break; }
    }
  }
  return out;
}

/**
 * The added items of `next` on a key that was used before, which members' records of that key would then be read as: one the editor made
 * new (`added`) on a key the stored document has, or one the stored document lacks that somebody bought. Throws when it can't be read.
 */
async function reusedKeys(db: SupabaseClient, leagueId: string, before: unknown, next: Catalog, added: readonly string[]): Promise<Was[]> {
  const stored = (before as Stored | undefined)?.items;
  const had = new Set((Array.isArray(stored) ? (stored as Was[]) : []).map((i) => i?.key));
  const mine = next.items.filter((i) => isSiteKey(i.key));
  return [...mine.filter((i) => had.has(i.key) && added.includes(i.key)), ...(await boughtAmong(db, leagueId, mine.filter((i) => !had.has(i.key))))];
}

/** The item as the parser reads it beside the built-in store, or null when it refuses it. */
function readable(item: Record<string, unknown>): CatalogItem | null {
  const p = parseCatalog({ ...DEFAULT_CATALOG, items: [...DEFAULT_CATALOG.items, { ...item, group: DEFAULT_CATALOG.groups[0].key, archived: true }] });
  return p.ok ? p.catalog.items.find((i) => i.key === item.key) ?? null : null;
}

const andList = (names: string[]): string => (names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`);

/**
 * `next` with `items` of the stored document `before` put back as deleted. Each keeps its group when that is still there (else the first
 * one) and its place in the limits that are still there (by id; a removed limit isn't brought back). One whose stored settings can't be
 * read comes back as "an admin does it as written".
 */
function keepItems(next: Catalog, before: unknown, items: Was[]): { catalog: Catalog; note: string } {
  const groups = new Set(next.groups.map((g) => g.key));
  const stored = (before as Stored | undefined)?.limits;
  const wereIn = (Array.isArray(stored) ? (stored as Partial<CatalogLimit>[]) : []).filter((l) => Array.isArray(l?.keys));
  let limits = next.limits, order = Math.max(0, ...next.items.map((i) => i.order));
  const back: CatalogItem[] = [], notes: string[] = [];
  for (const was of items) {
    let item = readable(was as Record<string, unknown>);
    if (!item) {
      const label = String(was.label || was.key).trim().slice(0, 60) || was.key;
      const price = Number.isInteger(was.price) && (was.price as number) >= 0 && (was.price as number) <= 100_000_000 ? was.price : 0;
      item = readable({ key: was.key, label, price, enabled: false, order: 0, holding: "site", refundable: was.refundable === true, effect: { kind: "manual", text: label, note: true } });
      if (!item) continue; // a key no save could have written
      notes.push(`${label}'s settings couldn't be read: check them.`);
    }
    back.push({ ...item, group: typeof was.group === "string" && groups.has(was.group) ? was.group : next.groups[0].key, order: ++order });
    for (const l of wereIn.filter((l) => l.keys!.includes(was.key))) {
      if (limits.some((x) => x.id === l.id)) limits = limits.map((x) => (x.id === l.id && !x.keys.includes(was.key) ? { ...x, keys: [...x.keys, was.key] } : x));
      else notes.push(`${item.label} is no longer under the limit "${l.label || l.id}", which was removed.`);
    }
  }
  if (!back.length) return { catalog: next, note: "" };
  const one = back.length === 1;
  const kept = `${andList(back.map((i) => i.label))} ${one ? "was" : "were"} bought, so ${one ? "it was" : "they were"} kept under Deleted.`;
  return { catalog: { ...next, items: [...next.items, ...back], limits }, note: [kept, ...notes].join(" ") };
}

/**
 * Saves the whole document. `expectedVersion`: the version the editor loaded (0: nothing was saved yet). The write only happens while
 * that is still the version, so two admins can't overwrite each other. An added item somebody bought can't be left out: it is kept as
 * deleted and the answer says so. A new item can't take a key that was used before (`added`: the keys the editor made new). Never throws.
 */
export async function saveCatalog(leagueId: string, doc: unknown, expectedVersion: number, by: string, client: () => SupabaseClient = supabaseAdmin, added: readonly string[] = []): Promise<SavedCatalog> {
  const parsed = parseCatalog(doc);
  if (!parsed.ok) return { ok: false, code: "invalid", error: parsed.errors[0], errors: parsed.errors };
  const failed = (error: { code?: string; message?: string }): SavedCatalog => {
    if (noTable(error)) return { ok: false, code: "not_ready", error: NOT_READY_TEXT };
    console.error(`store catalog: couldn't save league ${leagueId}'s catalog: ${error.message}`);
    return { ok: false, code: "unavailable", error: "The store's settings couldn't be saved; try again shortly." };
  };
  const conflict: SavedCatalog = { ok: false, code: "conflict", error: CONFLICT_TEXT };
  const row = (catalog: Catalog, version: number) => ({ catalog, version, updated_at: new Date().toISOString(), updated_by: by });
  /** Writes over version `from`: false when that isn't the stored version any more. */
  const replace = async (catalog: Catalog, from: number) => {
    const { data, error } = await client().from(TABLE).update(row(catalog, from + 1)).eq("league_id", leagueId).eq("version", from).select("version");
    if (error) throw error;
    return Boolean(data?.length);
  };
  try {
    let before: unknown, dropped: Was[] = [], bought: Was[] = [], reused: Was[];
    try {
      // nothing saved yet (version 0): no stored document to read, and no added item to remove
      if (expectedVersion > 0) {
        const { data, error } = await client().from(TABLE).select("catalog, version").eq("league_id", leagueId).maybeSingle();
        if (error) throw new Error(error.message);
        if (data?.version != null && Number(data.version) !== expectedVersion) return conflict;
        before = data?.catalog;
        dropped = droppedItems(before, parsed.catalog);
        bought = await boughtAmong(client(), leagueId, dropped);
      }
      reused = await reusedKeys(client(), leagueId, before, parsed.catalog, added);
    } catch (e) {
      console.error(`store catalog: couldn't check league ${leagueId}'s added and removed items: ${(e as Error).message}`);
      return { ok: false, code: "unavailable", error: UNCHECKED_TEXT };
    }
    if (reused.length) {
      const errors = reused.map((i) => `Item "${i.label}": ${i.key} was used before; pick another key.`);
      return { ok: false, code: "invalid", error: errors[0], errors };
    }
    if (expectedVersion === 0) {
      const { error } = await client().from(TABLE).insert({ league_id: leagueId, ...row(parsed.catalog, 1) });
      if (error) return error.code === "23505" ? conflict : failed(error);
      return { ok: true, catalog: parsed.catalog, version: 1 };
    }
    const first = keepItems(parsed.catalog, before, bought);
    // checked again with what was put back (the maximums count it)
    const whole = parseCatalog(first.catalog);
    if (!whole.ok) return { ok: false, code: "invalid", error: whole.errors[0], errors: whole.errors };
    if (!(await replace(whole.catalog, expectedVersion))) return conflict;
    let catalog = whole.catalog, version = expectedVersion + 1, note = first.note;

    // a purchase made between that look and the write: look again, now that no new one can start (buying reads the catalog again
    // after writing its row, actions.ts), and keep those items too
    const rest = dropped.filter((i) => !bought.includes(i));
    if (rest.length) {
      try {
        const late = await boughtAmong(client(), leagueId, rest);
        if (late.length) {
          const second = keepItems(catalog, before, late);
          const again = parseCatalog(second.catalog);
          if (!again.ok) throw new Error(again.errors[0]);
          if (!(await replace(again.catalog, version))) throw new Error("someone else saved");
          catalog = again.catalog; version++; note = [note, second.note].filter(Boolean).join(" ");
        }
      } catch (e) {
        console.error(`store catalog: NEEDS A LOOK, league ${leagueId}: couldn't keep items bought during a save (${rest.map((i) => i.key).join(", ")}): ${(e as Error).message}`);
        note = [note, LATE_UNCHECKED_TEXT].filter(Boolean).join(" ");
      }
    }
    return { ok: true, catalog, version, ...(note ? { note } : {}) };
  } catch (e) {
    return failed(e as { code?: string; message?: string });
  }
}
