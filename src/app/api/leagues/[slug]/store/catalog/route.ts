// GET /api/leagues/<slug>/store/catalog  → { ok, catalog, version, saved }
// PUT /api/leagues/<slug>/store/catalog  { catalog, version } → { ok, catalog, version }
// The league's store settings, for its commissioner only (src/lib/store/catalogApi.ts). The admin comes from the session and the league
// from the URL, never the body.
import { NextResponse } from "next/server";
import { isSameOriginJson } from "@/lib/store/csrf";
import { getStoreCatalog, putStoreCatalog, type CatalogReply } from "@/lib/store/catalogApi";

export const runtime = "nodejs";
export const maxDuration = 60; // the guide is drawn and posted after the answer

const send = (r: CatalogReply) => NextResponse.json(r.body, { status: r.status, headers: { "cache-control": "no-store" } });

export async function GET(_req: Request, ctx: { params: Promise<{ slug: string }> }) {
  return send(await getStoreCatalog((await ctx.params).slug));
}

export async function PUT(req: Request, ctx: { params: Promise<{ slug: string }> }) {
  const { slug } = await ctx.params;
  // a request that changes records must come from the site's own pages: JSON with this site as its Origin (csrf.ts)
  if (!isSameOriginJson(req.headers, process.env.APP_URL)) return send({ status: 400, body: { ok: false, error: "That request wasn't understood." } });
  return send(await putStoreCatalog(slug, (await req.json().catch(() => null)) as Record<string, unknown> | null));
}
