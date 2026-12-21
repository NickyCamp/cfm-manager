// GET /api/discord/stats?l=<slug>&c=<category>[&t=<team id>][&b=t (by team)][&g=<position group>]&e=<expiry>&s=<signature>
// The /stats chart picture. Signed links from the bot only.
import { checkCardLink, statsLinkKey } from "@/lib/discord/cardLink";
import { DISCORD_POS_GROUPS } from "@/lib/discord/posGroups";
import { renderStats, renderTeamStats } from "@/lib/discord/statsImage";
import { STAT_CATS } from "@/lib/discord/stats";
import { getLeagueData } from "@/lib/league/load";
import { leagueBySlug } from "@/lib/discord/links";

export const runtime = "nodejs";
export const maxDuration = 30;

export async function GET(req: Request) {
  const q = new URL(req.url).searchParams;
  const slug = q.get("l") || "", c = q.get("c") || "", tq = q.get("t"), exp = Number(q.get("e"));
  const teamId = tq ? Number(tq) : undefined;
  const byTeam = q.get("b") === "t";
  const gq = q.get("g") || undefined;
  const group = DISCORD_POS_GROUPS.find((x) => x.key === gq);
  const cat = STAT_CATS.find((x) => x.key === c);
  if (!cat || (gq && !group) || !checkCardLink(slug, statsLinkKey(c, teamId, byTeam, gq), exp, q.get("s") || "")) return new Response("Not found", { status: 404 });
  const d = await getLeagueData(slug);
  if (!d) return new Response("Not found", { status: 404 });
  const team = teamId != null ? d.teams.find((t) => t.id === teamId) : undefined;
  const lg = await leagueBySlug(slug).catch(() => null);
  const name = lg?.name || slug.toUpperCase();
  return byTeam ? renderTeamStats(d, cat, team, name) : renderStats(d, cat, team, name, group);
}
