// One-off: moves /pack stats out of the public league-data bucket into pack_users / pack_pulls and deletes the old
// files (src/lib/discord/packImport.ts). Run after migration 0030 is applied and the new code is live. Safe to re-run.
//
// Env: NEXT_PUBLIC_SUPABASE_URL (or SUPABASE_URL), SUPABASE_SERVICE_ROLE_KEY.
// Run: npx tsx scripts/discord/move-pack-stats.ts (needs the service key). Already run on 2026-12-23; safe to re-run.
import { createClient } from "@supabase/supabase-js";
import { movePackStats } from "../../src/lib/discord/packImport";

async function main() {
  const url = process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) throw new Error("Supabase URL and service-role key are required.");
  const db = createClient(url, key, { auth: { persistSession: false } });
  if (!(await movePackStats(db, console.log))) process.exitCode = 1;
}

main().catch((e) => { console.error((e as Error).message); process.exitCode = 1; });
