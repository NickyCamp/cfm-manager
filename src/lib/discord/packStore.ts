// Pack stats per league, in the service-role-only tables pack_users (each user's totals) and pack_pulls (every pack,
// for the all-time board). Migration 0030. They used to be a file in the public league-data bucket (packImport.ts).
//
// A failed read throws: it's never treated as "no stats", which would start the user over.
import type { SupabaseClient } from "@supabase/supabase-js";
import { supabaseAdmin } from "@/lib/supabase/server";
import { TOP_PACKS_KEPT, type PackUser, type TopPack } from "./packs";

export type Pull = { name: string; points: number; legendaries: number; bestPull: string; hits: string; at: string };

export type UserRow = {
  name: string; points: number; packs: number; best: number; legendaries: number; best_pull: string | null; last_at: string | null; imported_at: string | null;
};
export const USER_COLS = "name, points, packs, best, legendaries, best_pull, last_at, imported_at";

const WRITE_TRIES = 8;

export const toPackUser = (r: UserRow): PackUser => ({
  name: r.name, points: r.points, packs: r.packs, best: r.best, legendaries: r.legendaries, last: r.last_at || "", bestPull: r.best_pull || undefined,
});

export async function userRow(db: SupabaseClient, leagueId: string, uid: string): Promise<UserRow | null> {
  const { data, error } = await db.from("pack_users").select(USER_COLS).eq("league_id", leagueId).eq("discord_user_id", uid).maybeSingle();
  if (error) throw new Error(`Couldn't read pack stats: ${error.message}`);
  return (data as UserRow | null) ?? null;
}

/**
 * Changes one user's row without losing a change made at the same moment: a new row is inserted (and loses to one already
 * there), an existing one is updated only if its pack count is still the one that was read. Either way it reads again and
 * retries. `change` gets the current row (null: none) and returns the new one, or null to leave it alone.
 */
export async function changeUserRow(db: SupabaseClient, leagueId: string, uid: string, change: (cur: UserRow | null) => UserRow | null): Promise<UserRow | null> {
  for (let n = 0; n < WRITE_TRIES; n++) {
    const cur = await userRow(db, leagueId, uid);
    const next = change(cur);
    if (!next) return cur;
    if (!cur) {
      const { error } = await db.from("pack_users").insert({ league_id: leagueId, discord_user_id: uid, ...next });
      if (!error) return next;
      if (error.code !== "23505") throw new Error(`Couldn't save pack stats: ${error.message}`);
    } else {
      const { data, error } = await db.from("pack_users").update(next)
        .eq("league_id", leagueId).eq("discord_user_id", uid).eq("packs", cur.packs).select("packs");
      if (error) throw new Error(`Couldn't save pack stats: ${error.message}`);
      if (data?.length) return next;
    }
  }
  throw new Error("Couldn't save pack stats: they kept changing.");
}

/** The league's all-time board: highest points first, the earlier pack winning ties. */
export async function loadTopPacks(leagueId: string, db: SupabaseClient = supabaseAdmin()): Promise<TopPack[]> {
  const { data, error } = await db.from("pack_pulls").select("discord_user_id, name, points, hits, pulled_at")
    .eq("league_id", leagueId).order("points", { ascending: false }).order("pulled_at", { ascending: true }).limit(TOP_PACKS_KEPT);
  if (error) throw new Error(`Couldn't read the pack board: ${error.message}`);
  return (data || []).map((r) => ({ uid: r.discord_user_id, name: r.name, points: r.points, hits: r.hits, at: r.pulled_at }));
}

/** The board and this user's own totals (null: they haven't opened a pack). */
export async function loadPackStats(leagueId: string, uid: string, db: SupabaseClient = supabaseAdmin()): Promise<{ me: PackUser | null; top: TopPack[] }> {
  const [row, top] = await Promise.all([userRow(db, leagueId, uid), loadTopPacks(leagueId, db)]);
  return { me: row ? toPackUser(row) : null, top };
}

/**
 * Saves a pack: adds it to the user's totals and to the board. Returns the user's totals and the pack's place on the
 * board (0: not on it, or the board couldn't be written or read). Throws if the totals couldn't be saved.
 */
export async function recordPack(leagueId: string, uid: string, pull: Pull, db: SupabaseClient = supabaseAdmin()): Promise<{ user: PackUser; place: number }> {
  const row = (await changeUserRow(db, leagueId, uid, (cur) => ({
    name: pull.name,
    points: (cur?.points || 0) + pull.points,
    packs: (cur?.packs || 0) + 1,
    best: Math.max(cur?.best || 0, pull.points),
    legendaries: (cur?.legendaries || 0) + pull.legendaries,
    best_pull: pull.points > (cur?.best || 0) ? pull.bestPull : cur?.best_pull ?? null,
    last_at: pull.at,
    imported_at: cur?.imported_at ?? null,
  })))!;
  let place = 0;
  try {
    const { error } = await db.from("pack_pulls").insert({ league_id: leagueId, discord_user_id: uid, pulled_at: pull.at, name: pull.name, points: pull.points, hits: pull.hits });
    if (error) throw new Error(error.message);
    place = (await loadTopPacks(leagueId, db)).findIndex((t) => t.uid === uid && Date.parse(t.at) === Date.parse(pull.at)) + 1;
  } catch (e) {
    console.error(`pack board: ${(e as Error).message}`);
  }
  return { user: toPackUser(row), place };
}
