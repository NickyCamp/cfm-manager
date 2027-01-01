// Where the league stands in the synced data, for placing a use-by week in a season and telling whether an advance has happened: the
// site's actions, the Discord commands and the cron.
import { confirmedLeagueData } from "@/lib/league/load";
import { within } from "./managers";
import { seasonOk, type SeasonNow } from "./wheel";

/** The longest a read of the league data may take. It is asked while a member's store lock is held, while a button waits for an answer and
 *  inside the cron, so a read that never answers counts as one that failed. */
export const SEASON_READ_MS = 8_000;

export type SeasonReads = { slugOf(leagueId: string): Promise<string>; data: typeof confirmedLeagueData; ms: number };
const realReads: SeasonReads = {
  slugOf: async (leagueId) => {
    const { supabaseAdmin } = await import("@/lib/supabase/server");
    const { data, error } = await supabaseAdmin().from("leagues").select("slug").eq("id", leagueId).maybeSingle();
    if (error || !data) throw new Error(error?.message || "the league wasn't found");
    return String((data as { slug: string }).slug);
  },
  data: confirmedLeagueData,
  ms: SEASON_READ_MS,
};

/** seasonNow for a caller that has the league's id. Never throws. */
export async function seasonNowOf(leagueId: string, reads: SeasonReads = realReads): Promise<SeasonNow | null> {
  try {
    // one limit for the lookup and the read together
    return await within(reads.ms, "reading the league", (async () => seasonNow(await reads.slugOf(leagueId), reads))());
  } catch (e) {
    console.error("redemptions: couldn't look up the league for its season", leagueId, (e as Error).message);
    return null;
  }
}

/** Read from storage now. null: it couldn't be (or took too long), and the copy the pages show is left as it is. Never throws. */
export async function seasonNow(slug: string, reads: Pick<SeasonReads, "data" | "ms"> = realReads): Promise<SeasonNow | null> {
  try {
    const data = await within(reads.ms, "reading the league data", reads.data(slug));
    return seasonOk(data?.season) ? { ...data.season, ...(data.pulledAt ? { pulledAt: data.pulledAt } : {}) } : null;
  } catch (e) {
    console.error("redemptions: couldn't read the league data for a use-by", slug, e);
    return null;
  }
}
