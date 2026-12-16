// POST /api/leagues/<slug>/store/buy  { itemKey, requestId }
// Buys one item for the signed-in member: Tickets come out of their UnbelievaBoat balance and the item goes into their UnbelievaBoat
// inventory (src/lib/store/actions.ts buyItem). The member and their Discord account come from the session, never from the body.
import { NextResponse } from "next/server";
import { siteBuy } from "@/lib/store/site";

export const runtime = "nodejs";
export const maxDuration = 30;

export async function POST(req: Request, ctx: { params: Promise<{ slug: string }> }) {
  const { slug } = await ctx.params;
  // a cross-site form can't send JSON with this header, so a request without it isn't from the page
  if (!(req.headers.get("content-type") || "").includes("application/json")) return NextResponse.json({ ok: false, error: "That request wasn't understood." }, { status: 400 });
  const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
  if (!body) return NextResponse.json({ ok: false, error: "That request wasn't understood." }, { status: 400 });
  const r = await siteBuy(slug, body);
  return NextResponse.json(r.body, { status: r.status, headers: { "cache-control": "no-store" } });
}
