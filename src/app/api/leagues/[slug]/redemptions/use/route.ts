// POST /api/leagues/<slug>/redemptions/use  { eventId, optionItemId, requestId, players: [{ id, add? }], choice?, note?, units? }
// The signed-in member uses a redeemed item on players of their own team: a pending use for an admin to apply in Madden
// (src/lib/redemptions/use.ts). Nothing moves in UnbelievaBoat.
import { NextResponse } from "next/server";
import { isSameOriginJson } from "@/lib/store/csrf";
import { siteGrantUse } from "@/lib/redemptions/site";

export const runtime = "nodejs";
export const maxDuration = 60;

export async function POST(req: Request, ctx: { params: Promise<{ slug: string }> }) {
  const { slug } = await ctx.params;
  // a request that changes records must come from the site's own pages: JSON with this site as its Origin (csrf.ts)
  if (!isSameOriginJson(req.headers, process.env.APP_URL)) return NextResponse.json({ ok: false, error: "That request wasn't understood." }, { status: 400 });
  const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
  if (!body) return NextResponse.json({ ok: false, error: "That request wasn't understood." }, { status: 400 });
  const r = await siteGrantUse(slug, body);
  return NextResponse.json(r.body, { status: r.status, headers: { "cache-control": "no-store" } });
}
