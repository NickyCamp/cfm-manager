// GET /api/discord/guide-chart?k=flow|payout|ladder&m=tickets|prize|play&cut=5
// The charts in the Markets' #how-it-works channel (src/lib/discord/marketGuide.ts). No league data in them,
// so the links aren't signed.
import { renderFlow, renderLadder, renderPayout } from "@/lib/discord/guideImage";

export const runtime = "nodejs";
export const maxDuration = 30;

export async function GET(req: Request) {
  const q = new URL(req.url).searchParams;
  const k = q.get("k");
  const m = q.get("m") === "prize" ? "prize" : q.get("m") === "tickets" ? "tickets" : "play";
  const cut = Math.max(0, Math.min(50, Number(q.get("cut")) || 0)) / 100;
  if (k === "ladder") return renderLadder();
  if (k === "payout") return renderPayout(m, cut);
  if (k === "flow") return renderFlow(m);
  return new Response("Not found", { status: 404 });
}
