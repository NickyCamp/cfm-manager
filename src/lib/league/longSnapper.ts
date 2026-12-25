// Which players a store item was used on, for the player audit's exceptions: Long Snapper School (a rookie
// moved to LS) and Rookie Name (a rookie renamed). Read only, from the store's and redemptions' use tables.
// Optional: null (couldn't read) just makes the audit ask an admin.
// Only uses made on the site or with /store name the player (details.players).
import type { SupabaseClient } from "@supabase/supabase-js";
import type { LeagueHistory } from "./history";
import { missingByCode } from "./playerChanges";

/** Worth a read: has anyone been moved to LS? */
export const hasLongSnapperMoves = (h: LeagueHistory | null) => Boolean(h?.events.some((e) => e.kind === "position" && e.move?.[1] === "LS"));
/** Worth a read: has anyone been renamed? */
export const hasRenames = (h: LeagueHistory | null) => Boolean(h?.renames?.length);

type Row = { details?: { players?: { id?: string | number }[] } | null; status?: string | null };

export const longSnapperPlayers = (db: SupabaseClient, leagueId: string) => usedOn(db, leagueId, "long_snapper");
export const rookieNamePlayers = (db: SupabaseClient, leagueId: string) => usedOn(db, leagueId, "rookie_name");

async function usedOn(db: SupabaseClient, leagueId: string, itemKey: "long_snapper" | "rookie_name"): Promise<Set<number> | null> {
  const out = new Set<number>();
  const read = async (table: "store_uses" | "redemption_uses") => {
    for (let from = 0; ; from += 1000) {
      const { data, error } = await db.from(table).select("details, status").eq("league_id", leagueId).eq("item_key", itemKey)
        .order("used_at", { ascending: true }).order("message_id", { ascending: true }).range(from, from + 999);
      if (error && missingByCode(error)) return; // a league or database without this table has no uses
      if (error) throw new Error(`${table}: ${error.message}`);
      for (const r of (data || []) as Row[]) {
        if (r.status === "cancelled" || r.status === "cancelling" || r.status === "refunded") continue;
        for (const p of Array.isArray(r.details?.players) ? r.details.players : []) if (Number(p?.id)) out.add(Number(p.id));
      }
      if ((data || []).length < 1000) return;
    }
  };
  try {
    await read("store_uses");
    await read("redemption_uses"); // redemption grants count too
  } catch (e) {
    console.error(`audit: couldn't read ${itemKey} uses`, (e as Error).message);
    return null;
  }
  return out;
}
