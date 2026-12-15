// GET /api/leagues/<slug>/markets/chart/<market key>[?w=<week>] — odds-over-time PNG for Discord.
// Public, like the market pages. Season-long markets only. The #market-feed post draws the same picture itself
// and attaches it (src/lib/discord/oddsChartData.ts); this link is the fallback when that drawing fails.
import { getLeagueData } from "@/lib/league/load";
import { chartable, drawOddsChart, oddsChartSource } from "@/lib/discord/oddsChartData";

export const runtime = "nodejs";
export const maxDuration = 30;

export async function GET(_req: Request, { params }: { params: Promise<{ slug: string; key: string }> }) {
  const { slug, key } = await params;
  const d = await getLeagueData(slug);
  if (!d) return new Response("Not found", { status: 404 });
  const { markets, ctx } = await oddsChartSource(slug, d);
  const m = markets.find((x) => x.key === key);
  if (!m || !chartable(m)) return new Response("Not found", { status: 404 });
  return drawOddsChart(d, m, ctx);
}
