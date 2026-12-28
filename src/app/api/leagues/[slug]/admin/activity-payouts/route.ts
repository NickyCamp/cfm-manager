// GET  /api/leagues/<slug>/admin/activity-payouts?season=  → the season's activity and payout per user
// POST /api/leagues/<slug>/admin/activity-payouts          { op: "pay" | "mark" | "resolve" | "rates" | "streak" | "channel" | "here" | "left", ... }
// The admin panel's Activity tab, for the league's commissioner only (src/lib/activityPayouts/api.ts). The admin comes from the session
// and the league from the URL, never the body.
import { after, NextResponse } from "next/server";
import { isSameOriginJson } from "@/lib/store/csrf";
import { getPayouts, postPayouts, redrawAfter, type PayoutReply } from "@/lib/activityPayouts/api";
import { payoutPostStep } from "@/lib/discord/activity";

export const runtime = "nodejs";
export const maxDuration = 60;

const send = (r: PayoutReply) => NextResponse.json(r.body, { status: r.status, headers: { "cache-control": "no-store" } });

export async function GET(req: Request, ctx: { params: Promise<{ slug: string }> }) {
  return send(await getPayouts((await ctx.params).slug, new URL(req.url).searchParams.get("season")));
}

export async function POST(req: Request, ctx: { params: Promise<{ slug: string }> }) {
  const endsAt = Date.now() + maxDuration * 1000;
  const { slug } = await ctx.params;
  // a request that moves Tickets must come from the site's own pages: JSON with this site as its Origin (csrf.ts)
  if (!isSameOriginJson(req.headers, process.env.APP_URL)) return send({ status: 400, body: { ok: false, error: "That request wasn't understood." } });
  const reply = await postPayouts(slug, (await req.json().catch(() => null)) as Record<string, unknown> | null);
  // #activity-payouts shows the same figures: draw it again once the answer is on its way
  return send(redrawAfter(reply, after, () => payoutPostStep(slug, { endsAt })));
}
