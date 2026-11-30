// GET /api/discord/players?l=<slug>&k=<view key>&e=<expiry>&s=<signature>
// The /players picture (playersImage.tsx). Signed links from the bot only.
import { checkCardLink } from "@/lib/discord/cardLink";
import { renderPlayers } from "@/lib/discord/playersImage";
import { parsePlayersKey, playersView } from "@/lib/discord/playersView";
import { getLeagueData } from "@/lib/league/load";
import { leagueBySlug } from "@/lib/discord/links";

export const runtime = "nodejs";
export const maxDuration = 30;

export async function GET(req: Request) {
  const q = new URL(req.url).searchParams;
  const slug = q.get("l") || "", k = q.get("k") || "", exp = Number(q.get("e"));
  const query = parsePlayersKey(k);
  if (!query || !checkCardLink(slug, k, exp, q.get("s") || "")) return new Response("Not found", { status: 404 });
  const d = await getLeagueData(slug);
  if (!d) return new Response("Not found", { status: 404 });
  const v = playersView(d, query);
  if (!v) return new Response("Not found", { status: 404 });
  const lg = await leagueBySlug(slug).catch(() => null);
  return renderPlayers(v, lg?.name || slug.toUpperCase());
}
