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

/** The old file, or null if there isn't one. Anything else that goes wrong throws. */
async function readOld(db: SupabaseClient, slug: string): Promise<PackStats | null> {
  const listed = await db.storage.from(BUCKET).list(`${slug}/discord`, { limit: 100, search: "packs.json" });
  if (listed.error) throw new Error(`couldn't list its files: ${listed.error.message}`);
  if (!listed.data.some((f) => f.name === "packs.json")) return null;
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
  const rows = top.filter((t) => t.uid).map((t) => ({ league_id: leagueId, discord_user_id: t.uid, pulled_at: at(t.at), name: t.name, points: t.points, hits: t.hits }));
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

/** Returns false if any league's file is still in the public bucket because something went wrong. */
export async function movePackStats(db: SupabaseClient, log: (s: string) => void, now = new Date().toISOString()): Promise<boolean> {
  let ok = true;
  for (const slug of await folders(db)) {
    try {
      const stats = await readOld(db, slug);
      if (!stats) continue;
      const league = await db.from("leagues").select("id").eq("slug", slug).maybeSingle();
      if (league.error) throw new Error(`couldn't read the league: ${league.error.message}`);
      if (!league.data) throw new Error("no league has this address, so the file was left where it is");
      const n = await save(db, league.data.id as string, stats, now);
      const { error } = await db.storage.from(BUCKET).remove([`${slug}/discord/packs.json`]);
      if (error) throw new Error(`saved, but couldn't delete the public file: ${error.message}`);
      log(`${slug}: moved ${n.users} users and ${n.pulls} board packs; public file deleted.`);
    } catch (e) {
      ok = false;
      log(`${slug}: ${(e as Error).message}`);
    }
  }
  return ok;
}
