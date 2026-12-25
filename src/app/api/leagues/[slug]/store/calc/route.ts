// GET /api/leagues/<slug>/store/calc?player=<id>
// The signed-in member's own store data for the archetype calculator: items they hold (redeemed ones too), Tickets, limits and the player's ratings, for a
// player on their own team (src/lib/store/site.ts loadCalcMine). Read-only; nothing moves. The member comes from the session.
import { NextResponse } from "next/server";
import { loadCalcMine } from "@/lib/store/site";

export const runtime = "nodejs";
export const maxDuration = 30;

export async function GET(req: Request, ctx: { params: Promise<{ slug: string }> }) {
  const { slug } = await ctx.params;
  const id = Number(new URL(req.url).searchParams.get("player"));
  if (!Number.isInteger(id) || id <= 0) return NextResponse.json({ ok: false, error: "That request wasn't understood." }, { status: 400, headers: { "cache-control": "no-store" } });
  const { status, ...body } = await loadCalcMine(slug, id);
  return NextResponse.json(body, { status, headers: { "cache-control": "no-store" } });
}
