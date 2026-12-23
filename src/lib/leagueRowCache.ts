// Keeps a copy of each league row (with its big settings blob) on this server instance and only
// downloads settings again when they've actually changed.
//
// Why (2026-12-09): a single bet made the site and bot read NCL's whole settings blob (~97 KB)
// 15-20 times — ~8,400 full reads a day, the biggest source of uncached Supabase egress. Now each
// read asks only for the row's settings_rev (a few bytes); if it matches the copy we hold, the copy
// is used. settings_rev is bumped by a database trigger on every settings change
// (supabase/migrations/0011_league_settings_rev.sql), so a copy is never stale, whichever instance
// or script changed the settings.
//
// Callers get their own clone, so changing what they get back never touches the stored copy.
// No Next.js imports here: leagueSettingsCore (shared with the sync worker) uses it.
import type { SupabaseClient } from "@supabase/supabase-js";

export type LeagueRow = { id: string; slug: string; name: string; is_public: boolean; settings: Record<string, unknown> };
type Held = LeagueRow & { settings_rev: number };

const FULL = "id, slug, name, is_public, settings, settings_rev";
const byId = new Map<string, Held>();
let revWorks = true; // false if the settings_rev column is missing (then always read in full)

type Filter = { col: string; val: string };

const give = (h: Held): LeagueRow => ({ id: h.id, slug: h.slug, name: h.name, is_public: h.is_public, settings: structuredClone(h.settings || {}) });

/** `strict`: a read that fails throws, for a caller that mustn't take it for "no such league". Either way it's logged. */
type ReadOpts = { strict?: boolean };

async function readFull(db: SupabaseClient, f: Filter, o: ReadOpts = {}): Promise<LeagueRow | null> {
  const sel = revWorks ? FULL : "id, slug, name, is_public, settings";
  const { data, error } = await db.from("leagues").select(sel).eq(f.col, f.val).limit(1).maybeSingle();
  if (error && revWorks && /settings_rev/.test(error.message || "")) { revWorks = false; return readFull(db, f, o); }
  if (error) {
    // the column only: the sync worker's logs are public
    console.error(`league row read failed (by ${f.col}): ${error.message}`);
    if (o.strict) throw new Error(error.message);
  }
  if (!data) return null;
  const h = data as unknown as Held;
  if (revWorks) byId.set(h.id, h);
  return give(h);
}

/** One league row looked up by a column (id, slug, or a settings path such as settings->discord->>guildId). */
export async function cachedLeagueRow(db: SupabaseClient, col: string, val: string, o: ReadOpts = {}): Promise<LeagueRow | null> {
  if (!revWorks) return readFull(db, { col, val }, o);
  const { data, error } = await db.from("leagues").select("id, settings_rev").eq(col, val).limit(1).maybeSingle();
  if (error) {
    if (/settings_rev/.test(error.message || "")) revWorks = false;
    return readFull(db, { col, val }, o);
  }
  if (!data) return null;
  const held = byId.get(data.id as string);
  if (held && held.settings_rev === (data.settings_rev as number)) return give(held);
  return readFull(db, { col: "id", val: data.id as string }, o);
}

/**
 * Settings plus their revision for a write (leagueSettingsCore.updateSettings). Uses the held copy
 * when its revision is current; the write itself is still conditional on the revision.
 * null: there's no such league. Throws when the read fails, which must never look like that (the league lock
 * runs a job for a league that isn't there).
 */
export async function cachedSettingsWithRev(db: SupabaseClient, leagueId: string): Promise<{ settings: Record<string, unknown>; settings_rev: number } | null> {
  const { data, error } = await db.from("leagues").select("settings_rev").eq("id", leagueId).maybeSingle();
  if (error) throw new Error(error.message);
  if (!data) return null;
  const held = byId.get(leagueId);
  if (held && held.settings_rev === (data.settings_rev as number)) return { settings: structuredClone(held.settings || {}), settings_rev: held.settings_rev };
  const { data: full, error: fe } = await db.from("leagues").select(FULL).eq("id", leagueId).maybeSingle();
  if (fe) throw new Error(fe.message);
  if (!full) return null;
  const h = full as unknown as Held;
  byId.set(h.id, h);
  return { settings: structuredClone(h.settings || {}), settings_rev: h.settings_rev };
}

/** After a successful conditional write we know the new settings; the trigger made the rev +1. */
export function rememberWrite(leagueId: string, settings: Record<string, unknown>, prevRev: number) {
  const held = byId.get(leagueId);
  if (held && held.settings_rev === prevRev) byId.set(leagueId, { ...held, settings: structuredClone(settings), settings_rev: prevRev + 1 });
  else byId.delete(leagueId);
}
