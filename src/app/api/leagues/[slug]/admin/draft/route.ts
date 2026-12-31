// GET  /api/leagues/<slug>/admin/draft  → everything the admin panel's Draft tab shows
// POST /api/leagues/<slug>/admin/draft  { action: "date", date, time } | { action: "settings", ... } | { action: "order", year, owners, skips, seenAt }
// For the league's commissioner only. The admin comes from the session and the league from the URL, never the body.
import { NextResponse } from "next/server";
import { draftView, saveDraftOrder, saveDraftSettings, setDraftDateFromPanel } from "@/lib/discord/draft";
import { forgetLeagueData } from "@/lib/league/load";
import { isCommissioner, memberNames, viewer } from "@/lib/marketStore";
import { isSameOriginJson } from "@/lib/store/csrf";

export const runtime = "nodejs";
export const maxDuration = 120; // a save redraws the board

const send = (body: unknown, status = 200) => NextResponse.json(body, { status, headers: { "cache-control": "no-store" } });

async function admin(slug: string): Promise<{ id: string } | { error: string; status: number }> {
  const v = await viewer(slug);
  if (!v.userId) return { error: "Sign in first.", status: 401 };
  if (!v.leagueId || !(await isCommissioner(v.leagueId, v.userId))) return { error: "Only the league's commissioner can do that.", status: 403 };
  return { id: v.userId };
}

export async function GET(_req: Request, ctx: { params: Promise<{ slug: string }> }) {
  const { slug } = await ctx.params;
  const who = await admin(slug);
  if ("error" in who) return send({ error: who.error }, who.status);
  try {
    const view = await draftView(slug);
    return view ? send({ view }) : send({ error: "The league hasn't finished its first sync yet." }, 404);
  } catch (e) {
    console.error("draft tab", slug, e);
    return send({ error: "Couldn't load the draft just now. Try again in a minute." }, 500);
  }
}

export async function POST(req: Request, ctx: { params: Promise<{ slug: string }> }) {
  const { slug } = await ctx.params;
  if (!isSameOriginJson(req.headers, process.env.APP_URL)) return send({ error: "That request wasn't understood." }, 400);
  const who = await admin(slug);
  if ("error" in who) return send({ error: who.error }, who.status);
  const b = (await req.json().catch(() => null)) as Record<string, unknown> | null;
  if (!b) return send({ error: "Bad request." }, 400);
  forgetLeagueData(slug);
  try {
    const r = b.action === "date" ? await setDraftDateFromPanel(slug, String(b.date ?? ""), String(b.time ?? ""))
      : b.action === "settings" ? await saveDraftSettings(slug, b)
        : b.action === "order" ? await saveDraftOrder(slug, b, { id: who.id, name: (await memberNames([who.id])).get(who.id) || "Commissioner" })
          : null;
    if (!r) return send({ error: "Bad request." }, 400);
    return r.ok ? send({ ok: true, text: r.message.replace(/\*\*/g, "") }) : send({ error: r.message }, 400);
  } catch (e) {
    console.error("draft tab save", slug, e);
    return send({ error: "Something went wrong. Reload to see what was saved." }, 500);
  }
}
