// GET /api/leagues/<slug>/redemptions/catalog  → { ok, catalog, version, saved }
// PUT /api/leagues/<slug>/redemptions/catalog  { catalog, version } → { ok, catalog, version }
// The league's redemption inventory, for its commissioner only (src/lib/redemptions/inventoryApi.ts). The admin comes from the session and
// the league from the URL, never the body.
import { NextResponse } from "next/server";
import { isSameOriginJson } from "@/lib/store/csrf";
import type { CatalogReply } from "@/lib/store/catalogApi";
import { getInventory, putInventory } from "@/lib/redemptions/inventoryApi";

export const runtime = "nodejs";

const send = (r: CatalogReply) => NextResponse.json(r.body, { status: r.status, headers: { "cache-control": "no-store" } });

export async function GET(_req: Request, ctx: { params: Promise<{ slug: string }> }) {
  return send(await getInventory((await ctx.params).slug));
}

export async function PUT(req: Request, ctx: { params: Promise<{ slug: string }> }) {
  const { slug } = await ctx.params;
  // a request that changes records must come from the site's own pages: JSON with this site as its Origin (csrf.ts)
  if (!isSameOriginJson(req.headers, process.env.APP_URL)) return send({ status: 400, body: { ok: false, error: "That request wasn't understood." } });
  return send(await putInventory(slug, (await req.json().catch(() => null)) as Record<string, unknown> | null));
}
