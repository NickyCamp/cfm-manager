// Reads one player's saved rating, trait and ability changes (table player_changes, migration 0023).
// Service role only. One player at a time: never the whole table (Supabase egress). Until the migration has
// been run, or when the database is out of reach, this answers "nothing saved" so the page still shows the log.
import { supabaseAdmin } from "@/lib/supabase/server";
import { missingByCode, type ChangeRow } from "@/lib/league/playerChanges";

/** Most syncs read for one player (a season is a few dozen). */
const MAX_ROWS = 400;
let warned = false;

export async function playerChangeRows(leagueId: string, playerId: number): Promise<ChangeRow[]> {
  if (process.env.LOCAL_LEAGUE_DATA || !process.env.SUPABASE_SERVICE_ROLE_KEY) return [];
  try {
    const { data, error } = await supabaseAdmin().from("player_changes")
      .select("player_id, at, wk_year, wk_stage, wk_week, wk_title, ratings, traits, abilities")
      .eq("league_id", leagueId).eq("player_id", playerId)
      .order("at", { ascending: false }).limit(MAX_ROWS);
    if (error) {
      if (missingByCode(error)) {
        if (!warned) { warned = true; console.error("player changes: the player_changes table doesn't exist yet. Run supabase/migrations/0023_player_changes.sql in the Supabase SQL editor; the Changes tab shows only the transaction log until then."); }
      } else console.error("player changes load failed", error.message);
      return [];
    }
    return (data || []) as ChangeRow[];
  } catch (e) {
    console.error("player changes load failed", (e as Error).message);
    return [];
  }
}
