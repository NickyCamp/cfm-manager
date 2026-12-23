// One run at a time for the jobs that create and delete Discord channels (the Markets category,
// the weekly game channels). They take a minute or more, read the saved channel ids at the start
// and write them back at the end; two runs at once (the after-sync refresh while an admin runs
// /marketchannels, a command tapped twice) each created their own copy of every channel, and only
// one copy was remembered, so the other stayed in the server for good.
//
// The lock is a timestamp in leagues.settings, claimed with a conditional update (same idea as
// the sync request in src/lib/sync.ts). It expires by itself after LOCK_MS in case a run is cut off.
// When the settings can't be read or the claim can't be written, the job does not run: it might already be running.
import type { SupabaseClient } from "@supabase/supabase-js";
import { supabaseAdmin } from "@/lib/supabase/server";
import { SETTINGS_BUSY, settingsRevAvailable, updateSettings } from "@/lib/leagueSettingsCore";

const LOCK_MS = 11 * 60_000; // longer than the longest run (the interactions route allows 10 minutes, its maxDuration)

/** The reply when the lock couldn't be checked, so nothing ran. */
export const LOCK_UNREAD = "Couldn't check the league's settings just now, so nothing was done. Try again in a minute.";
/** The same, where it goes into a longer line. */
export const LOCK_UNCHECKED = "Couldn't check the lock. Try again.";

/** A deps' `lock` for one job, with its own answer for a lock that couldn't be checked: never the busy one, which callers may
 *  count as done elsewhere, or give up waiting on. Tests pass their own database. */
export const namedLock = (name: string, db?: () => SupabaseClient) => <T>(leagueId: string, busy: T, fn: () => Promise<T>, unread: T): Promise<T> =>
  withLeagueLock(leagueId, name, busy, fn, { unread, db });

/** `busy`: the answer while another run holds the lock. `unread`: the answer when the lock couldn't be checked (default:
 *  `busy`). `db` is for tests. */
export async function withLeagueLock<T>(leagueId: string, name: string, busy: T, fn: () => Promise<T>, o: { unread?: T; db?: () => SupabaseClient } = {}): Promise<T> {
  const key = `lock_${name}`;
  const db = (o.db ?? supabaseAdmin)();
  const refuse = (why?: string) => {
    console.error(`league lock ${name} not checked, nothing run`, leagueId, why ?? "");
    return o.unread === undefined ? busy : o.unread;
  };
  /** The job ran; its lock is left until it expires, so the next run is told it's busy till then. */
  const notReleased = (why?: string) => console.error(`league lock ${name} not released, it expires on its own`, leagueId, why ?? "");
  const guarded = await settingsRevAvailable(db);
  if (guarded === null) return refuse("couldn't check settings_rev");
  if (guarded) {
    // with migration 0011: claim and release without touching anyone else's settings change
    const mine = new Date().toISOString();
    const r = await updateSettings(db, leagueId, (s) => {
      const prev = typeof s[key] === "string" ? Date.parse(s[key] as string) : 0;
      if (prev && Date.now() - prev < LOCK_MS) return null;
      s[key] = mine;
      return s;
    });
    if (r.error === "No such league.") return fn();
    // other writes kept getting in first: the settings were read, so this is a wait, not a lock that couldn't be checked
    if (!r.ok) return r.error === SETTINGS_BUSY ? busy : refuse(r.error);
    if (!r.changed) return busy;
    try {
      return await fn();
    } finally {
      const why = await updateSettings(db, leagueId, (s) => { if (s[key] !== mine) return null; delete s[key]; return s; })
        .then((u) => (u.ok ? "" : u.error), (e: Error) => e.message);
      if (why) notReleased(why);
    }
  }
  const { data, error: re } = await db.from("leagues").select("settings").eq("id", leagueId).maybeSingle();
  if (re) return refuse(re.message);
  if (!data) return fn(); // no such league: let the job report that itself
  const settings = (data.settings || {}) as Record<string, unknown>;
  const prev = typeof settings[key] === "string" ? (settings[key] as string) : null;
  if (prev && Date.now() - Date.parse(prev) < LOCK_MS) return busy;
  const mine = new Date().toISOString();
  let claim = db.from("leagues").update({ settings: { ...settings, [key]: mine } }).eq("id", leagueId);
  claim = prev ? claim.filter(`settings->>${key}`, "eq", prev) : claim.is(`settings->>${key}`, null);
  const { data: claimed, error } = await claim.select("id");
  if (error) return refuse(error.message);
  if (!claimed?.length) return busy;
  try {
    return await fn();
  } finally {
    try {
      const { data: now, error: nowError } = await db.from("leagues").select("settings").eq("id", leagueId).maybeSingle();
      if (nowError) throw new Error(nowError.message);
      const s = { ...((now?.settings as Record<string, unknown>) || {}) };
      if (now && s[key] === mine) {
        delete s[key];
        const { error: freeError } = await db.from("leagues").update({ settings: s }).eq("id", leagueId);
        if (freeError) throw new Error(freeError.message);
      }
    } catch (e) { notReleased((e as Error).message); }
  }
}
