// GET /api/cron/draft — Vercel cron every 5 minutes (vercel.json). Sends the draft reminders whose time has passed (so one
// lands at most 5 minutes late, never early) and tries again what failed. One small query, and it returns at once when no
// league owes anything (src/lib/discord/draft.ts draftCron).
import { NextResponse } from "next/server";
import { refuseCron } from "@/lib/cronAuth";
import { draftCron } from "@/lib/discord/draft";
import { supabaseAdmin } from "@/lib/supabase/server";

export const runtime = "nodejs";
export const maxDuration = 120;

export async function GET(req: Request) {
  const refused = refuseCron(req);
  if (refused) return refused;
  try {
    const { data, error } = await supabaseAdmin().from("leagues").select("slug, draft:settings->draft").not("settings->draft", "is", null);
    if (error) throw new Error(error.message);
    return NextResponse.json({ leagues: await draftCron((data || []) as unknown as { slug: string; draft: unknown }[]) });
  } catch (e) {
    console.error("draft cron failed", e);
    return NextResponse.json({ error: "The draft run failed; see the logs." }, { status: 500 });
  }
}
