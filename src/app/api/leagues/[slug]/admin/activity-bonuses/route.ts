// GET  /api/leagues/<slug>/admin/activity-bonuses?season=  → the weeks that earned a bonus, and who has been paid
// POST /api/leagues/<slug>/admin/activity-bonuses          { op: "pay" | "mark" | "resolve" | "early" | "rates" | "schedule" | "news", ... }
// The admin panel's Activity tab, for the league's commissioner only (src/lib/activityPayouts/bonusApi.ts). The admin comes from the
// session and the league from the URL, never the body.
import { after, NextResponse } from "next/server";
import { isSameOriginJson } from "@/lib/store/csrf";
import { getBonuses, postBonuses } from "@/lib/activityPayouts/bonusApi";
import { redrawAfter, type PayoutReply } from "@/lib/activityPayouts/api";
import { bonusNewsStep } from "@/lib/discord/activity";

export const runtime = "nodejs";
export const maxDuration = 60;

const send = (r: PayoutReply) => NextResponse.json(r.body, { status: r.status, headers: { "cache-control": "no-store" } });

export async function GET(req: Request, ctx: { params: Promise<{ slug: string }> }) {
  return send(await getBonuses((await ctx.params).slug, new URL(req.url).searchParams.get("season")));
}

export async function POST(req: Request, ctx: { params: Promise<{ slug: string }> }) {
  const endsAt = Date.now() + maxDuration * 1000;
  const { slug } = await ctx.params;
  // a request that moves Tickets must come from the site's own pages: JSON with this site as its Origin (csrf.ts)
  if (!isSameOriginJson(req.headers, process.env.APP_URL)) return send({ status: 400, body: { ok: false, error: "That request wasn't understood." } });
  const input = (await req.json().catch(() => null)) as Record<string, unknown> | null;
  const reply = await postBonuses(slug, input);
  // a confirmed early advance is announced, and a payment or mark shows on the post, once the answer is on its way. A payment's
  // redraws its own week's post and no other
  const one = input?.op === "pay" || input?.op === "mark" || input?.op === "resolve";
  const only = one ? { season: Number(input.season), week: Number(input.week ?? reply.body.week) } : undefined;
  return send(redrawAfter(reply, after, () => bonusNewsStep(slug, { endsAt, only })));
}
