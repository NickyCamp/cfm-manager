// Where the league stands in the synced data, for placing a wheel's use-by week in a season: the site's actions, the Discord commands and
// the cron.
import { confirmedLeagueData } from "@/lib/league/load";
import { seasonOk, type SeasonNow } from "./wheel";

/** Read from storage now. null: it couldn't be, and the copy the pages show is left as it is. Never throws. */
export async function seasonNow(slug: string): Promise<SeasonNow | null> {
  try {
    const data = await confirmedLeagueData(slug);
    return seasonOk(data?.season) ? data.season : null;
  } catch (e) {
    console.error("redemptions: couldn't read the league data for a wheel", slug, e);
    return null;
  }
}
