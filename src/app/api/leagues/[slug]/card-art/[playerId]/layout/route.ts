// PUT /api/leagues/<slug>/card-art/<playerId>/layout  { layout: { frame: true, ovr: false, ... } } (or { reset: true })
// Card builder: which built-in layers this card shows, and what its back lists. Same rule as changing the art:
// the player's team owner (matched by EA name) or the league commissioner.
import { NextResponse } from "next/server";
import { cardArtAccess } from "@/lib/cardArtStore";
import { saveCardLayout } from "@/lib/cardLayoutStore";
import { backPicksError, normalizeLayout } from "@/lib/league/cardLayout";
import { uniqueSlotPicks } from "@/lib/league/cardStats";
import { getLeagueData } from "@/lib/league/load";

export const runtime = "nodejs";
type Ctx = { params: Promise<{ slug: string; playerId: string }> };

export async function PUT(req: Request, ctx: Ctx) {
  const { slug, playerId } = await ctx.params;
  const id = Number(playerId);
  if (!Number.isFinite(id) || id <= 0) return NextResponse.json({ error: "Bad player id." }, { status: 400 });
  const p = (await getLeagueData(slug).catch(() => null))?.players.find((x) => x.id === id);
  if (!p) return NextResponse.json({ error: "Player not found." }, { status: 404 });
  const access = await cardArtAccess(slug, p.gone ? undefined : p.team || undefined);
  if (!access.canEdit) return NextResponse.json({ error: access.why || "Sign in to change this card." }, { status: 403 });
  const body = (await req.json().catch(() => null)) as { layout?: unknown; reset?: boolean } | null;
  // without a layout there's nothing to save: normalizing nothing would wipe the card's settings
  if (!body || (!body.reset && (!body.layout || typeof body.layout !== "object" || Array.isArray(body.layout)))) return NextResponse.json({ error: "Nothing was sent." }, { status: 400 });
  const bad = body.reset ? null : backPicksError(body.layout);
  if (bad) return NextResponse.json({ error: bad }, { status: 400 });
  try {
    const layout = body.reset ? null : normalizeLayout(body.layout);
    // the position's defaults count too: a pick another slot already shows isn't saved
    if (layout) layout.backStats = uniqueSlotPicks(p.pos, layout.backStats);
    await saveCardLayout(slug, id, layout);
  } catch (e) {
    console.error("save card layout", slug, id, e);
    return NextResponse.json({ error: "Couldn't save the card layout. Try again." }, { status: 502 });
  }
  return NextResponse.json({ ok: true });
}
