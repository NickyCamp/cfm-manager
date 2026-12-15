// GET /api/discord/playoffs?l=<slug>&e=<expiry>&s=<signature>
// The /playoffs picture: seeds 1-7 per conference, the cut line and the teams in the hunt. Signed links from the bot only.
import { checkCardLink } from "@/lib/discord/cardLink";
import { renderPlayoffs } from "@/lib/discord/standingsImage";
import { getLeagueData } from "@/lib/league/load";
import { leagueBySlug } from "@/lib/discord/links";

export const runtime = "nodejs";
export const maxDuration = 30;

export async function GET(req: Request) {
  const q = new URL(req.url).searchParams;
  const slug = q.get("l") || "", exp = Number(q.get("e"));
  if (!checkCardLink(slug, "poff", exp, q.get("s") || "")) return new Response("Not found", { status: 404 });
  const d = await getLeagueData(slug);
  if (!d) return new Response("Not found", { status: 404 });
  const lg = await leagueBySlug(slug).catch(() => null);
  return renderPlayoffs(d, lg?.name || slug.toUpperCase());
}
