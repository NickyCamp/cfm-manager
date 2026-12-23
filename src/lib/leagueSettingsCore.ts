// Safe changes to leagues.settings (one JSON blob holding every per-league option: Discord link,
// bet caps, house rules, awards, channel ids, sync request, locks...).
//
// Before 2026-11-16 every writer read the whole blob, changed its own key and wrote the whole blob
// back. Two writers a moment apart (a page visit recording a sync request while an admin saved a bet
// cap) meant the second one put back the first one's old copy and that change was gone.
//
// Now every writer goes through updateSettings(): read settings + settings_rev, change, and write
// only if settings_rev is still what was read; otherwise read again and redo the change. The
// database bumps settings_rev on every settings change (supabase/migrations/0011_league_settings_rev.sql),
// so even a writer that doesn't use this helper is noticed.
//
// Until that migration has run, the column doesn't exist: the helper then works the old way
// (plain read, change, write) so nothing breaks, just without the protection.
//
// No Next.js imports here: the sync worker (plain Node) uses it with its own client.
import type { SupabaseClient } from "@supabase/supabase-js";
import { cachedSettingsWithRev, rememberWrite } from "./leagueRowCache";

export type Settings = Record<string, unknown>;
/** Return the new settings, or null to leave them alone (nothing to change, or a claim someone else holds). */
export type Mutate = (current: Settings) => Settings | null;
export type SettingsResult = { ok: boolean; changed: boolean; settings: Settings | null; error?: string };
/** The error when other writes kept getting in first: nothing failed to read. */
export const SETTINGS_BUSY = "The league's settings kept changing; try again.";
/** The error when it couldn't be told whether writes can be guarded: nothing was written. */
export const SETTINGS_UNCHECKED = "Couldn't check the league's settings just now, so nothing was saved. Try again in a minute.";

let revColumn: boolean | null = null; // null = not checked yet on this server instance
let revCheckedAt = 0;
const missingColumn = (e: { code?: string; message?: string } | null) => Boolean(e && (e.code === "42703" || /settings_rev/.test(e.message || "")));

/** Has the settings_rev migration run? (Rechecked every few minutes while the answer is no.) null: it couldn't be
 *  asked. That isn't remembered, and nothing may be written on it: an unguarded write can undo someone else's. */
export async function settingsRevAvailable(db: SupabaseClient): Promise<boolean | null> {
  if (revColumn === true || (revColumn === false && Date.now() - revCheckedAt < 5 * 60_000)) return revColumn;
  const check = async () => (await db.from("leagues").select("settings_rev").limit(1)).error;
  let error = await check();
  if (error && !missingColumn(error)) {
    // one quick retry: most of these are a single dropped request, and a "no" here means nothing gets saved
    await new Promise((r) => setTimeout(r, 200));
    error = await check();
  }
  if (error && !missingColumn(error)) {
    console.error("league settings: couldn't check settings_rev", error.message);
    return null;
  }
  revColumn = !error;
  revCheckedAt = Date.now();
  return revColumn;
}

export async function updateSettings(db: SupabaseClient, leagueId: string, mutate: Mutate, extra: Record<string, unknown> = {}): Promise<SettingsResult> {
  const withRev = await settingsRevAvailable(db);
  if (withRev === null) return { ok: false, changed: false, settings: null, error: SETTINGS_UNCHECKED };
  for (let attempt = 0; attempt < 8; attempt++) {
    // With settings_rev, the held copy is reused when current (leagueRowCache.ts): only a few bytes are read.
    let row: { settings: Settings | null; settings_rev?: number };
    if (withRev) {
      const got = await cachedSettingsWithRev(db, leagueId).catch((e: Error) => { console.error("league settings read", leagueId, e.message); return undefined; });
      if (got === undefined) return { ok: false, changed: false, settings: null, error: "Couldn't read the league's settings." };
      if (!got) return { ok: false, changed: false, settings: null, error: "No such league." };
      row = got;
    } else {
      const { data, error } = await db.from("leagues").select("settings").eq("id", leagueId).maybeSingle();
      if (error) return { ok: false, changed: false, settings: null, error: error.message };
      if (!data) return { ok: false, changed: false, settings: null, error: "No such league." };
      row = data as unknown as { settings: Settings | null };
    }
    const current: Settings = { ...(row.settings || {}) };
    const next = mutate(structuredClone(current));
    if (!next) return { ok: true, changed: false, settings: current };
    let q = db.from("leagues").update({ ...extra, settings: next }).eq("id", leagueId);
    if (withRev) q = q.eq("settings_rev", row.settings_rev ?? 0);
    const { data: done, error: ue } = await q.select("id");
    if (ue) return { ok: false, changed: false, settings: current, error: ue.message };
    if (done?.length) {
      if (withRev) rememberWrite(leagueId, next, row.settings_rev ?? 0);
      return { ok: true, changed: true, settings: next };
    }
    // someone else changed the settings in between: read again and redo the change
    await new Promise((r) => setTimeout(r, 20 + Math.random() * 60 * (attempt + 1)));
  }
  return { ok: false, changed: false, settings: null, error: SETTINGS_BUSY };
}

/** Sets (or with undefined, removes) one top-level key. */
export function setKey(db: SupabaseClient, leagueId: string, key: string, value: unknown) {
  return updateSettings(db, leagueId, (s) => { if (value === undefined) delete s[key]; else s[key] = value; return s; });
}
