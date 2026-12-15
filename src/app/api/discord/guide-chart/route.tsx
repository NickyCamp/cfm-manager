// GET /api/discord/guide-chart?k=flow|payout|ladder&m=tickets|prize|play&cut=5
// The charts in the Markets' #how-it-works channel (src/lib/discord/marketGuide.ts). No league data in them,
// so the links aren't signed. The channel's posts draw the same charts themselves and attach them
// (marketChannels.ts fillGuide); this link is the fallback when that drawing fails.
import { guideChartFromParams, renderGuideChart } from "@/lib/discord/guideImage";

export const runtime = "nodejs";
export const maxDuration = 30;

export async function GET(req: Request) {
  const spec = guideChartFromParams(new URL(req.url).searchParams);
  if (!spec) return new Response("Not found", { status: 404 });
  return renderGuideChart(spec);
}
