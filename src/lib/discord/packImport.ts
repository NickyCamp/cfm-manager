// One-off: moves the old pack stats, league-data/<slug>/discord/packs.json (a public bucket), into pack_users and
// pack_pulls (migration 0030), then deletes each file. Run it with scripts/discord/move-pack-stats.ts once the code
// that writes the tables is live.
//
// Safe to re-run: a user's old totals are added once (pack_users.imported_at), on top of any pack they've opened since
// the deploy; a board entry already there is skipped; and a file is deleted only after everything in it was saved.
// The log gets league slugs and counts only: the workflow's log is public.
import type { SupabaseClient } from "@supabase/supabase-js";
import type { PackStats, PackUser, TopPack } from "./packs";
import { changeUserRow } from "./packStore";

const BUCKET = "league-data";
const EPOCH = "1970-01-01T00:00:00.000Z";
const at = (s: string | undefined) => (s && Number.isFinite(Date.parse(s)) ? s : EPOCH);

async function hasOld(db: SupabaseClient, slug: string): Promise<boolean> {
  const listed = await db.storage.from(BUCKET).list(`${slug}/discord`, { limit: 100, search: "packs.json" });
  if (listed.error) throw new Error(`couldn't list its files: ${listed.error.message}`);
  return listed.data.some((f) => f.name === "packs.json");
}

async function readOld(db: SupabaseClient, slug: string): Promise<PackStats> {
  const { data, error } = await db.storage.from(BUCKET).download(`${slug}/discord/packs.json`);
  if (error || !data) throw new Error(`couldn't download the file: ${error?.message ?? "nothing came back"}`);
  let stats: PackStats;
  try { stats = JSON.parse(await data.text()) as PackStats; } catch { throw new Error("the file isn't readable JSON"); }
  if (!stats?.users) throw new Error("the file has no users");
  return stats;
}

async function save(db: SupabaseClient, leagueId: string, stats: PackStats, now: string) {
  const users = Object.entries(stats.users).filter(([uid]) => uid);
  for (const [uid, old] of users) await addUser(db, leagueId, uid, old, now);
  // Older files only kept each user's best pack: that's their entry on the board.
  const top: TopPack[] = stats.top ?? users.filter(([, u]) => u.best).map(([uid, u]) => ({ uid, name: u.name, points: u.best, hits: u.bestPull || "", at: u.last }));
  // the board holds one entry per user and time: of two, the higher one stays
  const entries = new Map<string, { league_id: string; discord_user_id: string; pulled_at: string; name: string; points: number; hits: string }>();
  for (const t of top.filter((t) => t.uid)) {
    const key = `${t.uid} ${Date.parse(at(t.at))}`, kept = entries.get(key);
    if (!kept || t.points > kept.points) entries.set(key, { league_id: leagueId, discord_user_id: t.uid, pulled_at: at(t.at), name: t.name, points: t.points, hits: t.hits });
  }
  const rows = [...entries.values()];
  if (!rows.length) return { users: users.length, pulls: 0 };
  const { error } = await db.from("pack_pulls").upsert(rows, { onConflict: "league_id,discord_user_id,pulled_at", ignoreDuplicates: true });
  if (error) throw new Error(`couldn't save the board: ${error.message}`);
  return { users: users.length, pulls: rows.length };
}

async function addUser(db: SupabaseClient, leagueId: string, uid: string, old: PackUser, now: string) {
  await changeUserRow(db, leagueId, uid, (cur) => {
    if (cur?.imported_at) return null;
    const oldBest = old.best || 0, oldIsBest = !cur || oldBest >= cur.best;
    return {
      name: cur?.name || old.name,
      points: (old.points || 0) + (cur?.points || 0),
      packs: (old.packs || 0) + (cur?.packs || 0),
      best: Math.max(oldBest, cur?.best || 0),
      legendaries: (old.legendaries || 0) + (cur?.legendaries || 0),
      best_pull: oldIsBest ? old.bestPull ?? null : cur.best_pull,
      last_at: cur?.last_at ?? (old.last ? at(old.last) : null),
      imported_at: now,
    };
  });
}

/** Every folder at the top of the bucket (one per league). */
async function folders(db: SupabaseClient): Promise<string[]> {
  const out: string[] = [];
  for (let offset = 0; ; offset += 100) {
    const { data, error } = await db.storage.from(BUCKET).list("", { limit: 100, offset });
    if (error) throw new Error(`Couldn't list the ${BUCKET} bucket: ${error.message}`);
    out.push(...data.filter((f) => !f.id).map((f) => f.name));
    if (data.length < 100) return out;
  }
}

/**
 * Returns false if a league's file is still in the public bucket because something went wrong. A file in a folder no
 * league has can't be moved: it's left, and listed in a warning, without failing the run.
 */
export async function movePackStats(db: SupabaseClient, log: (s: string) => void, now = new Date().toISOString()): Promise<boolean> {
  let ok = true;
  const unclaimed: string[] = [];
  for (const slug of await folders(db)) {
    try {
      if (!(await hasOld(db, slug))) continue;
      const league = await db.from("leagues").select("id").eq("slug", slug).maybeSingle();
      if (league.error) throw new Error(`couldn't read the league: ${league.error.message}`);
      if (!league.data) { unclaimed.push(slug); continue; }
      const n = await save(db, league.data.id as string, await readOld(db, slug), now);
      const { error } = await db.storage.from(BUCKET).remove([`${slug}/discord/packs.json`]);
      if (error) throw new Error(`saved, but couldn't delete the public file: ${error.message}`);
      log(`${slug}: moved ${n.users} users and ${n.pulls} board packs; public file deleted.`);
    } catch (e) {
      ok = false;
      log(`${slug}: ${(e as Error).message}`);
    }
  }
  // ::warning:: makes it show on the workflow run
  if (unclaimed.length) log(`::warning::No league has these addresses, so their packs.json was left in the public bucket: ${unclaimed.join(", ")}`);
  return ok;
}
