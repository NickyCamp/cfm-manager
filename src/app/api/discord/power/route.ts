// GET /api/discord/power?l=<slug>[&t=<team id>]&e=<expiry>&s=<signature>
// The /power picture: every team, or one team's breakdown. Signed links from the bot only.
import { checkCardLink } from "@/lib/discord/cardLink";
import { renderPower, renderPowerTeam } from "@/lib/discord/powerImage";
import { getPowerRankings } from "@/lib/league/power-load";
import { leagueBySlug } from "@/lib/discord/links";

export const runtime = "nodejs";
export const maxDuration = 30;

export async function GET(req: Request) {
  const q = new URL(req.url).searchParams;
  const slug = q.get("l") || "", tq = q.get("t"), exp = Number(q.get("e"));
  const teamId = tq ? Number(tq) : undefined;
  if (!checkCardLink(slug, `pw${teamId ?? ""}`, exp, q.get("s") || "")) return new Response("Not found", { status: 404 });
  const pr = await getPowerRankings(slug);
  if (!pr) return new Response("Not found", { status: 404 });
  const lg = await leagueBySlug(slug).catch(() => null);
  const name = lg?.name || slug.toUpperCase();
  if (teamId != null) {
    const row = pr.rows.find((r) => r.team.id === teamId);
    if (!row) return new Response("Not found", { status: 404 });
    return renderPowerTeam(pr, row, name);
  }
  return renderPower(pr, name);
}
