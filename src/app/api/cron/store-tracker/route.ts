// GET /api/cron/store-tracker — Vercel cron every 15 minutes (vercel.json). For every league with /storetracker set up:
// reads the new messages in UnbelievaBoat's store audit log, counts the purchases, and edits the current season's chart
// in #store-tracker when something new was counted (src/lib/discord/storeTracker.ts). The same run checks applied store
// and redeemed uses against the synced ratings and redraws redemption posts once a close or use-by date passes (src/lib/redemptions/cron.ts).
import { NextResponse } from "next/server";
import { storeTrackerCron } from "@/lib/discord/storeTracker";

export const runtime = "nodejs";
export const maxDuration = 300;

export async function GET(req: Request) {
  const secret = process.env.CRON_SECRET;
  const ok = secret
    ? req.headers.get("authorization") === `Bearer ${secret}`
    : (req.headers.get("user-agent") || "").startsWith("vercel-cron/");
  if (!ok) return NextResponse.json({ error: "Not allowed." }, { status: 401 });
  // a crashed run is logged and answered 500, so Vercel shows it failed; the other crons are separate requests
  try {
    return NextResponse.json({ leagues: await storeTrackerCron() });
  } catch (e) {
    console.error("store tracker cron failed", e);
    return NextResponse.json({ error: "The store tracker run failed; see the logs." }, { status: 500 });
  }
}
