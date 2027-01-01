// Where the league stands in the synced data, for placing a use-by week in a season and telling whether an advance has happened: the
// site's actions, the Discord commands and the cron.
import { confirmedLeagueData } from "@/lib/league/load";
import { seasonOk, type SeasonNow } from "./wheel";

/** seasonNow for a caller that has the league's id. Never throws. */
export async function seasonNowOf(leagueId: string): Promise<SeasonNow | null> {
  try {
    const { supabaseAdmin } = await import("@/lib/supabase/server");
    const { data, error } = await supabaseAdmin().from("leagues").select("slug").eq("id", leagueId).maybeSingle();
    if (error || !data) throw new Error(error?.message || "the league wasn't found");
    return await seasonNow(String((data as { slug: string }).slug));
  } catch (e) {
    console.error("redemptions: couldn't look up the league for its season", leagueId, (e as Error).message);
    return null;
  }
}

/** Read from storage now. null: it couldn't be, and the copy the pages show is left as it is. Never throws. */
export async function seasonNow(slug: string): Promise<SeasonNow | null> {
  try {
    const data = await confirmedLeagueData(slug);
    return seasonOk(data?.season) ? { ...data.season, ...(data.pulledAt ? { pulledAt: data.pulledAt } : {}) } : null;
  } catch (e) {
    console.error("redemptions: couldn't read the league data for a use-by", slug, e);
    return null;
  }
}
