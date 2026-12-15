import { after, NextResponse } from "next/server";
import { refreshMarketGuide } from "@/lib/discord/marketChannels";
import { setLeagueSetting } from "@/lib/leagueSettings";
import { isCommissioner, viewer } from "@/lib/marketStore";

// The guide refresh after the reply (after()) now draws its charts too: three at 15 s at most, plus the Discord edits.
export const maxDuration = 60;

// POST { tickets: boolean, field: "cash" | "bank" } — the league's commissioner turns betting in
// UnbelievaBoat Tickets on or off (leagues.settings.tickets). See /l/<slug>/markets/setup.
export async function POST(req: Request, { params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  const v = await viewer(slug);
  if (!v.userId) return NextResponse.json({ error: "Sign in first." }, { status: 401 });
  if (!v.leagueId || !(await isCommissioner(v.leagueId, v.userId))) return NextResponse.json({ error: "Only the league's commissioner can change this." }, { status: 403 });
  const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
  if (typeof body?.tickets !== "boolean") return NextResponse.json({ error: "Bad request." }, { status: 400 });
  const field = body.field === "bank" ? "bank" : "cash";
  // mode (Nick, 2026-12-06): "tickets" = Option A, "prize" = Option B, "play" = play money
  const mode = body.mode === "prize" ? "prize" : body.tickets ? "tickets" : "play";
  const r = await setLeagueSetting(v.leagueId, "tickets", { enabled: mode === "tickets", field, mode });
  if (!r.ok) return NextResponse.json({ error: r.error }, { status: 500 });
  after(() => refreshMarketGuide(slug).then(() => {}, () => {}));
  return NextResponse.json({ ok: true, text: mode === "prize" ? `Option B is on: a fresh 10,000-chip balance per game week, profit paid as a Ticket prize (members' UnbelievaBoat ${field} balance).`
    : mode === "tickets" ? `Option A is on: bets use members' UnbelievaBoat ${field} balance.` : "Tickets are off: the markets use play money." });
}
