// GET /api/discord/guide-chart?k=flow|payout|ladder&m=tickets|prize|play&cut=5
// The charts in the Markets' #how-it-works channel (src/lib/discord/marketGuide.ts). No league data in them,
// so the links aren't signed.
import { renderFlow, renderLadder, renderPayout } from "@/lib/discord/guideImage";
import { prizeRulesOf } from "@/lib/marketMode";

export const runtime = "nodejs";
export const maxDuration = 30;

export async function GET(req: Request) {
  const q = new URL(req.url).searchParams;
  const k = q.get("k");
  const m = q.get("m") === "prize" ? "prize" : q.get("m") === "tickets" ? "tickets" : "play";
  const cut = Math.max(0, Math.min(50, Number(q.get("cut")) || 0)) / 100;
  // Option B rules from the link (/prizerules): weekly balance, cap, scale, top; checked and defaulted by prizeRulesOf
  const rules = prizeRulesOf({ prizeRules: { start: Math.min(1_000_000, Number(q.get("s")) || 0) || undefined, cap: Math.min(1_000_000, Number(q.get("cap")) || 0) || undefined, curve: q.get("cv") || undefined, top: q.get("top") == null ? undefined : Number(q.get("top")) } });
  if (k === "ladder") return renderLadder(rules);
  if (k === "payout") return renderPayout(m, cut);
  if (k === "flow") return renderFlow(m, rules);
  return new Response("Not found", { status: 404 });
}
