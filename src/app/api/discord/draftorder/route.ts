// GET /api/discord/draftorder?l=<slug>&e=<expiry>&s=<signature>
// The /draftorder picture: round 1 of the next draft with traded picks. Signed links from the bot only (the fallback when
// the bot can't attach the picture).
import { checkCardLink } from "@/lib/discord/cardLink";
import { draftOrderPicture } from "@/lib/discord/pictures";
import { getLeagueData } from "@/lib/league/load";
import { leagueBySlug } from "@/lib/discord/links";

export const runtime = "nodejs";
export const maxDuration = 30;

export async function GET(req: Request) {
  const q = new URL(req.url).searchParams;
  const slug = q.get("l") || "", exp = Number(q.get("e"));
  if (!checkCardLink(slug, "draft", exp, q.get("s") || "")) return new Response("Not found", { status: 404 });
  const d = await getLeagueData(slug);
  if (!d) return new Response("Not found", { status: 404 });
  const lg = await leagueBySlug(slug).catch(() => null);
  return draftOrderPicture({ slug, name: lg?.name || slug.toUpperCase(), settings: lg?.settings }, d);
}
