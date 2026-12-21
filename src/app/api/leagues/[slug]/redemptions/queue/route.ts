// POST /api/leagues/<slug>/redemptions/queue  { action: "apply" | "cancel", requestId, reason? }
// The commissioner marks a waiting use of a redeemed item Applied (done in Madden), or cancels it, which frees the item for the member
// (src/lib/redemptions/queue.ts). The admin comes from the session; the use's league is the URL's league, never the body's.
import { NextResponse } from "next/server";
import { isSameOriginJson } from "@/lib/store/csrf";
import { siteGrantQueue } from "@/lib/redemptions/site";

export const runtime = "nodejs";
export const maxDuration = 60;

export async function POST(req: Request, ctx: { params: Promise<{ slug: string }> }) {
  const { slug } = await ctx.params;
  // a request that changes records must come from the site's own pages: JSON with this site as its Origin (csrf.ts)
  if (!isSameOriginJson(req.headers, process.env.APP_URL)) return NextResponse.json({ ok: false, error: "That request wasn't understood." }, { status: 400 });
  const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
  if (!body) return NextResponse.json({ ok: false, error: "That request wasn't understood." }, { status: 400 });
  const r = await siteGrantQueue(slug, body);
  return NextResponse.json(r.body, { status: r.status, headers: { "cache-control": "no-store" } });
}
