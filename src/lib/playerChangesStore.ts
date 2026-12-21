// Reads one player's saved rating, trait and ability changes (table player_changes, migration 0023).
// Service role only. One player at a time: never the whole table (Supabase egress). Until the migration has
// been run, or when the database is out of reach, this answers "nothing saved" so the page still shows the log.
import { supabaseAdmin } from "@/lib/supabase/server";
import { missingByCode, type ChangeRow } from "@/lib/league/playerChanges";

/** Most syncs read for one player: a few hundred a season, so several seasons fit. Still one player, never the table. */
const MAX_ROWS = 2000;
/** The API returns at most 1,000 rows a request, so longer histories are read in pages. */
const PAGE = 1000;
let warned = false;

export async function playerChangeRows(leagueId: string, playerId: number): Promise<ChangeRow[]> {
  if (process.env.LOCAL_LEAGUE_DATA || !process.env.SUPABASE_SERVICE_ROLE_KEY) return [];
  try {
    const out: ChangeRow[] = [];
    for (let from = 0; from < MAX_ROWS; from += PAGE) {
      const { data, error } = await supabaseAdmin().from("player_changes")
        .select("player_id, at, wk_year, wk_stage, wk_week, wk_title, ratings, traits, abilities")
        .eq("league_id", leagueId).eq("player_id", playerId)
        .order("at", { ascending: false }).range(from, Math.min(from + PAGE, MAX_ROWS) - 1);
      if (error) {
        if (missingByCode(error)) {
          if (!warned) { warned = true; console.error("player changes: the player_changes table doesn't exist yet. Run supabase/migrations/0023_player_changes.sql in the Supabase SQL editor; the Changes tab shows only the transaction log until then."); }
        } else console.error("player changes load failed", error.message);
        return out;
      }
      out.push(...((data || []) as ChangeRow[]));
      if (!data || data.length < PAGE) break;
    }
    return out;
  } catch (e) {
    console.error("player changes load failed", (e as Error).message);
    return [];
  }
}
