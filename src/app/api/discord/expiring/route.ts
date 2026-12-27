// GET /api/discord/expiring?l=<slug>&e=<expiry>&s=<signature>
// The /expiring league-wide picture (playersImage.tsx renderExpiring). Signed links from the bot only.
import { checkCardLink } from "@/lib/discord/cardLink";
import { expiringView } from "@/lib/discord/expiringView";
import { renderExpiring } from "@/lib/discord/playersImage";
import { getLeagueData } from "@/lib/league/load";
import { leagueBySlug } from "@/lib/discord/links";

export const runtime = "nodejs";
export const maxDuration = 30;

export async function GET(req: Request) {
  const q = new URL(req.url).searchParams;
  const slug = q.get("l") || "", exp = Number(q.get("e"));
  if (!checkCardLink(slug, "expiring", exp, q.get("s") || "")) return new Response("Not found", { status: 404 });
  const d = await getLeagueData(slug);
  if (!d) return new Response("Not found", { status: 404 });
  const v = expiringView(d);
  if (!v.total) return new Response("Not found", { status: 404 });
  const lg = await leagueBySlug(slug).catch((e) => { console.error("expiring league name read failed", slug, e); return null; });
  return renderExpiring(v, lg?.name || slug.toUpperCase());
}
