import { NextResponse } from "next/server";
import { realDraftDeps } from "@/lib/discord/draft";
import { runDraft } from "@/lib/discord/draftRun";
import { forgetLeagueData } from "@/lib/league/load";
import { checkWorkerCall } from "@/lib/workerSig";

export const maxDuration = 120;

// The sync worker calls this after each pull: the draft channels (trades on the draft board, users who changed). It never
// posts the draft classes: a whole class is held for /draftsync. Signed with EA_TOKEN_KEY (src/lib/workerSig.ts).
export async function POST(req: Request, { params }: { params: Promise<{ slug: string }> }) {
  const started = Date.now();
  const { slug } = await params;
  if (!checkWorkerCall(slug, req.headers.get("x-cfm-ts"), req.headers.get("x-cfm-sig"))) return NextResponse.json({ error: "Not allowed." }, { status: 401 });
  forgetLeagueData(slug);
  // never throws; what's left when the time is up is picked up by the 5-minute cron
  const r = await runDraft(slug, { from: "sync", endsAt: started + 90_000 }, realDraftDeps());
  return NextResponse.json({ result: r.notes.join(" ") || "Up to date." });
}
