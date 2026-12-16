// POST /api/leagues/<slug>/store/resolve  { kind, requestId, note? }
// A league admin marks a purchase or use that was left "needs review" as resolved (src/lib/store/resolve.ts), after checking the member's
// UnbelievaBoat balance and inventory by hand. The admin comes from the session; the row's league is the URL's league, never the body's.
import { NextResponse } from "next/server";
import { isSameOriginJson } from "@/lib/store/csrf";
import { siteResolve } from "@/lib/store/site";

export const runtime = "nodejs";
export const maxDuration = 60;

export async function POST(req: Request, ctx: { params: Promise<{ slug: string }> }) {
  const { slug } = await ctx.params;
  // a request that changes store records must come from the site's own pages: JSON with this site as its Origin (csrf.ts)
  if (!isSameOriginJson(req.headers, process.env.APP_URL)) return NextResponse.json({ ok: false, error: "That request wasn't understood." }, { status: 400 });
  const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
  if (!body) return NextResponse.json({ ok: false, error: "That request wasn't understood." }, { status: 400 });
  const r = await siteResolve(slug, body);
  return NextResponse.json(r.body, { status: r.status, headers: { "cache-control": "no-store" } });
}
