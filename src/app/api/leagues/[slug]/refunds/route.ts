// POST /api/leagues/<slug>/refunds: asking for a refund of an applied use, an admin's Applied / Cancel / settle, and the admin unlock of an
// expired redeemed item (src/lib/refunds/site.ts). The person comes from the session; the league is the URL's, never the body's.
import { NextResponse } from "next/server";
import { isSameOriginJson } from "@/lib/store/csrf";
import { siteRefunds } from "@/lib/refunds/site";

export const runtime = "nodejs";
export const maxDuration = 60;

export async function POST(req: Request, ctx: { params: Promise<{ slug: string }> }) {
  const { slug } = await ctx.params;
  // a request that moves items or Tickets must come from the site's own pages (csrf.ts)
  const bad = () => NextResponse.json({ ok: false, error: "That request wasn't understood." }, { status: 400 });
  if (!isSameOriginJson(req.headers, process.env.APP_URL)) return bad();
  const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
  if (!body) return bad();
  const r = await siteRefunds(slug, body);
  return NextResponse.json(r.body, { status: r.status, headers: { "cache-control": "no-store" } });
}
