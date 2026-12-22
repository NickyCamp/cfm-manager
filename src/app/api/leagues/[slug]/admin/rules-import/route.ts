import { NextResponse } from "next/server";
import { leagueBySlug } from "@/lib/discord/links";
import { dc } from "@/lib/discord/rest";
import { rulesImportRequest, type RulesImportDeps } from "@/lib/discord/rulesImport";
import { rulesImportDb } from "@/lib/discord/rulesImportDb";
import { isCommissioner, viewer } from "@/lib/marketStore";
import { supabaseAdmin } from "@/lib/supabase/server";

// Admin → Rules: GET the imported Discord rules, POST { categoryId? } to import them again. Commissioner only.
export const maxDuration = 300; // a long rules category takes many Discord requests

const deps: RulesImportDeps = {
  viewer,
  isCommissioner,
  league: leagueBySlug,
  get: (path) => dc("GET", path, undefined, undefined, { maxWaitMs: 30_000 }),
  store: rulesImportDb(supabaseAdmin),
  now: () => new Date(),
};

type Ctx = { params: Promise<{ slug: string }> };

export async function GET(_req: Request, { params }: Ctx) {
  const r = await rulesImportRequest(deps, (await params).slug, { method: "GET" });
  return NextResponse.json(r.body, { status: r.status, headers: { "cache-control": "no-store" } });
}

export async function POST(req: Request, { params }: Ctx) {
  // JSON only: another site can't send this content type with the visitor's cookie without a CORS preflight.
  const body = req.headers.get("content-type")?.includes("application/json") ? await req.json().catch(() => null) : null;
  const r = await rulesImportRequest(deps, (await params).slug, { method: "POST", body });
  return NextResponse.json(r.body, { status: r.status });
}
