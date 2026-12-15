// GET /api/discord/card?l=<slug>&p=<player id>&e=<expiry>&s=<signature>[&side=both]
// The player's trading card as a PNG for the bot's /player reply. Only signed
// links from the bot work, since the card can show members-only uploaded art.
// The bot normally draws the card itself and attaches it (cardPicture, pictures.ts); this is the fallback link.
import { checkCardLink } from "@/lib/discord/cardLink";
import { cardPicture } from "@/lib/discord/pictures";
import { getLeagueDataWithNicknames as getLeagueData } from "@/lib/nicknameStore";

export const runtime = "nodejs";

export async function GET(req: Request) {
  const q = new URL(req.url).searchParams;
  const slug = q.get("l") || "", id = Number(q.get("p")), exp = Number(q.get("e"));
  if (!checkCardLink(slug, id, exp, q.get("s") || "")) return new Response("Not found", { status: 404 });
  const d = await getLeagueData(slug);
  const p = d?.players.find((x) => x.id === id);
  if (!d || !p) return new Response("Not found", { status: 404 });
  return cardPicture(slug, d, p, q.get("side") === "both" ? "both" : "front");
}
