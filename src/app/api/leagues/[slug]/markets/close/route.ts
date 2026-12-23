import { NextResponse } from "next/server";
import { getLeagueData } from "@/lib/league/load";
import { clearCloseTime, closeTimeOf, fmtET, isCommissioner, kickoffPermission, kickoffRemoveProblem, KICKOFF_UNREAD, marketsShared, memberNames, setCloseTime, teamsOfUser, viewer } from "@/lib/marketStore";
import { kickoffProblem } from "@/lib/kickoff";
import { refreshGame } from "@/lib/discord/marketChannels";
import { refreshGameChannelMessage } from "@/lib/discord/gameChannels";
import { after } from "next/server";

// POST { gameId, closeAt: ISO time | "now" } — set when a game's markets close (its kickoff).
// POST { gameId, remove: true } — remove the kickoff (postponed game): betting stays open until played or a new one is set.
// The two teams' managers or a commissioner; once it has passed, only a commissioner.
// Every change is kept and shown publicly with who made it.
export async function POST(req: Request, { params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  if (!(await marketsShared())) return NextResponse.json({ error: "Shared trading isn't set up yet." }, { status: 503 });
  const v = await viewer(slug);
  if (!v.userId) return NextResponse.json({ error: "Sign in first." }, { status: 401 });
  if (!v.member || !v.leagueId) return NextResponse.json({ error: "Only members of this league can set kickoff times." }, { status: 403 });
  const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
  const d = await getLeagueData(slug);
  if (!d) return NextResponse.json({ error: "No league data yet." }, { status: 404 });
  const g = d.games.find((x) => x.id === Number(body?.gameId));
  const check = kickoffProblem(d, g);
  if (check) return NextResponse.json({ error: check }, { status: 409 });
  const teams = new Map(d.teams.map((t) => [t.id, t.abbr]));
  // the kickoff in force decides who may change it, so an unread one refuses (it isn't the same as none)
  let current: Awaited<ReturnType<typeof closeTimeOf>>;
  try { current = await closeTimeOf(v.leagueId, d.season.year, g!.id); }
  catch (e) { console.error("kickoff read", v.leagueId, (e as Error).message); return NextResponse.json({ error: KICKOFF_UNREAD }, { status: 503 }); }
  const [admin, userTeam] = await Promise.all([isCommissioner(v.leagueId, v.userId), teamsOfUser(v.leagueId, v.userId).catch(() => [] as string[])]);
  const denied = kickoffPermission({ admin, userTeam, homeAbbr: teams.get(g!.home) || "", awayAbbr: teams.get(g!.away) || "", current });
  if (denied) return NextResponse.json({ error: denied }, { status: 403 });
  const name = (await memberNames([v.userId])).get(v.userId) || "Member";
  if (body?.remove) {
    if (body.closeAt) return NextResponse.json({ error: "Use either remove or a time, not both." }, { status: 400 });
    const why = kickoffRemoveProblem(current, Boolean(g!.final));
    if (why) return NextResponse.json({ error: why }, { status: 409 });
    try { await clearCloseTime(v.leagueId, d.season.year, g!.id, { kind: "site", id: v.userId, name }); }
    catch (e) { return NextResponse.json({ error: (e as Error).message }, { status: 500 }); }
    after(async () => { await refreshGameChannelMessage(slug, g!.id); await refreshGame(slug, g!.id).catch(() => {}); });
    return NextResponse.json({ ok: true, text: "Kickoff removed. Betting stays open until the game is played or a new kickoff is set." });
  }
  const when = parseWhenIso(body?.closeAt);
  if (!when) return NextResponse.json({ error: "Pick a time between now and two weeks from now." }, { status: 400 });
  await setCloseTime(v.leagueId, d.season.year, g!.id, when, { kind: "site", id: v.userId, name });
  after(() => refreshGame(slug, g!.id).catch(() => {}));
  return NextResponse.json({ ok: true, closeAt: when.toISOString(), text: `Betting closes ${fmtET(when)}.` });
}

function parseWhenIso(raw: unknown): Date | null {
  const now = Date.now();
  const t = raw === "now" ? now : Date.parse(String(raw ?? ""));
  if (!Number.isFinite(t) || t < now - 60_000 || t > now + 14 * 86400_000) return null;
  return new Date(Math.max(t, now));
}
