// GET /api/cron/sync — daily Vercel cron (vercel.json). Backstop so every
// league is checked at least once a day even if nobody visits it and GitHub's
// own schedule skips. "auto" only pulls from EA for leagues that moved.
import { NextResponse } from "next/server";
import { triggerSync } from "@/lib/dispatch";
import { refuseCron } from "@/lib/cronAuth";

export const runtime = "nodejs";

export async function GET(req: Request) {
  const refused = refuseCron(req);
  if (refused) return refused;
  const started = await triggerSync("", "auto");
  return NextResponse.json({ started });
}
