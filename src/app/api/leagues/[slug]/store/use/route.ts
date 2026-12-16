// POST /api/leagues/<slug>/store/use  { ubItemId, requestId, players: [{ id, add? }], choice?, note? }
// Uses an item the member holds on players of their own team: takes it from their UnbelievaBoat inventory and records a pending use
// for an admin to apply in Madden (src/lib/store/actions.ts consumeItem).
import { NextResponse } from "next/server";
import { siteUse } from "@/lib/store/site";

export const runtime = "nodejs";
export const maxDuration = 30;

export async function POST(req: Request, ctx: { params: Promise<{ slug: string }> }) {
  const { slug } = await ctx.params;
  // a cross-site form can't send JSON with this header, so a request without it isn't from the page
  if (!(req.headers.get("content-type") || "").includes("application/json")) return NextResponse.json({ ok: false, error: "That request wasn't understood." }, { status: 400 });
  const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
  if (!body) return NextResponse.json({ ok: false, error: "That request wasn't understood." }, { status: 400 });
  const r = await siteUse(slug, body);
  return NextResponse.json(r.body, { status: r.status, headers: { "cache-control": "no-store" } });
}
