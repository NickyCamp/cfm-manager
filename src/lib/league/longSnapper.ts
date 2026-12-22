// Which players a Long Snapper School use was made on, for the player audit's LS exception. Read only, from
// the store's and redemptions' use tables. Optional: null (couldn't read) just makes the audit ask an admin.
// Only uses made on the site or with /store name the player (details.players).
import type { SupabaseClient } from "@supabase/supabase-js";
import type { LeagueHistory } from "./history";

/** Worth a read: has anyone been moved to LS? */
export const hasLongSnapperMoves = (h: LeagueHistory | null) => Boolean(h?.events.some((e) => e.kind === "position" && e.move?.[1] === "LS"));

type Row = { details?: { players?: { id?: string | number }[] } | null; status?: string | null };

export async function longSnapperPlayers(db: SupabaseClient, leagueId: string): Promise<Set<number> | null> {
  const out = new Set<number>();
  const read = async (table: "store_uses" | "redemption_uses") => {
    for (let from = 0; ; from += 1000) {
      const { data, error } = await db.from(table).select("details, status").eq("league_id", leagueId).eq("item_key", "long_snapper")
        .order("used_at", { ascending: true }).order("message_id", { ascending: true }).range(from, from + 999);
      if (error) throw new Error(`${table}: ${error.message}`);
      for (const r of (data || []) as Row[]) {
        if (r.status === "cancelled" || r.status === "cancelling") continue;
        for (const p of Array.isArray(r.details?.players) ? r.details.players : []) if (Number(p?.id)) out.add(Number(p.id));
      }
      if ((data || []).length < 1000) return;
    }
  };
  try {
    await read("store_uses");
  } catch (e) {
    console.error("audit: couldn't read Long Snapper School uses", (e as Error).message);
    return null;
  }
  // redemption grants count too; a league or database without redemptions just has none
  await read("redemption_uses").catch((e) => console.error("audit: couldn't read redemption uses", (e as Error).message));
  return out;
}
