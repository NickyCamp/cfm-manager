import { NextResponse } from "next/server";
import { realFrenzyDeps, runFrenzy } from "@/lib/discord/frenzyRun";
import { checkWorkerCall } from "@/lib/workerSig";

export const runtime = "nodejs";
export const maxDuration = 300;

// The sync worker calls this after a pull: the Frenzy channels (#free-agents, #fa-signings), once /frenzysync has filled them.
// Signed with EA_TOKEN_KEY (src/lib/workerSig.ts).
export async function POST(req: Request, { params }: { params: Promise<{ slug: string }> }) {
  const started = Date.now();
  const { slug } = await params;
  if (!checkWorkerCall(slug, req.headers.get("x-cfm-ts"), req.headers.get("x-cfm-sig"))) return NextResponse.json({ error: "Not allowed." }, { status: 401 });
  // never throws; what's left when the time is up goes up with the next sync
  const r = await runFrenzy(slug, { endsAt: started + 240_000 }, realFrenzyDeps());
  return NextResponse.json({ result: r.notes.join(" ") || "Up to date." });
}
