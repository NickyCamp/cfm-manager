// GET /api/discord/pack?l=<slug>&p=<id-id-id-id-id>&e=<expiry>&s=<signature>
// A pack's cards side by side as one PNG for the bot's /pack reply. Signed
// links only, like /api/discord/card. The bot normally draws this itself and attaches it
// (packPicture, pictures.ts); this is the fallback link.
import { checkCardLink } from "@/lib/discord/cardLink";
import { packPicture } from "@/lib/discord/pictures";
import { getLeagueDataWithNicknames as getLeagueData } from "@/lib/nicknameStore";

export const runtime = "nodejs";
export const maxDuration = 30;

export async function GET(req: Request) {
  const q = new URL(req.url).searchParams;
  const slug = q.get("l") || "", key = q.get("p") || "", exp = Number(q.get("e"));
  if (!/^\d+(-\d+){0,9}$/.test(key) || !checkCardLink(slug, key, exp, q.get("s") || "")) return new Response("Not found", { status: 404 });
  const d = await getLeagueData(slug);
  if (!d) return new Response("Not found", { status: 404 });
  const players = key.split("-").map((id) => d.players.find((p) => p.id === Number(id))).filter((p) => p !== undefined);
  if (!players.length) return new Response("Not found", { status: 404 });
  return packPicture(slug, d, players);
}
