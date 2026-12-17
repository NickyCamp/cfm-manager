// POST /api/leagues/<slug>/store/refund  { itemKey, requestId }
// Refunds one item the signed-in member bought in the new store: it leaves their UnbelievaBoat inventory, then the Tickets that purchase
// cost go back to their balance (src/lib/store/actions.ts refundItem). The member and their Discord account come from the session, never from the body.
import { NextResponse } from "next/server";
import { isSameOriginJson } from "@/lib/store/csrf";
import { siteRefund } from "@/lib/store/site";

export const runtime = "nodejs";
export const maxDuration = 60;

export async function POST(req: Request, ctx: { params: Promise<{ slug: string }> }) {
  const { slug } = await ctx.params;
  // a request that moves Tickets must come from the site's own pages: JSON with this site as its Origin (csrf.ts)
  if (!isSameOriginJson(req.headers, process.env.APP_URL)) return NextResponse.json({ ok: false, error: "That request wasn't understood." }, { status: 400 });
  const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
  if (!body) return NextResponse.json({ ok: false, error: "That request wasn't understood." }, { status: 400 });
  const r = await siteRefund(slug, body);
  return NextResponse.json(r.body, { status: r.status, headers: { "cache-control": "no-store" } });
}
