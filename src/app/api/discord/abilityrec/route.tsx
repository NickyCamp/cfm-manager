// GET /api/discord/abilityrec?l=<slug>&p=<player id>&m=<scheme>&e=<expiry>&s=<signature>&v=<version>
// The /playabilityrec chart (abilityRecImage.tsx). Signed links from the bot only; the signature covers
// the player and the scheme. It loads the same league data, audit rules and cycle sources as the bot's
// reply (handlers.ts), so the picture and the embed's text agree.
import { abilityRecLinkKey, checkCardLink } from "@/lib/discord/cardLink";
import { abilityRecModel, isSchemeChoice } from "@/lib/discord/abilityRec";
import { renderAbilityRec } from "@/lib/discord/abilityRecImage";
import { getLeagueDataWithNicknames as getLeagueData } from "@/lib/nicknameStore";
import { leagueAuditRules, loadCycleLeagueSources } from "@/lib/league/load";

export const runtime = "nodejs";
export const maxDuration = 30;

export async function GET(req: Request) {
  const q = new URL(req.url).searchParams;
  const slug = q.get("l") || "", id = Number(q.get("p")), scheme = q.get("m") || "", exp = Number(q.get("e"));
  if (!Number.isInteger(id) || id <= 0 || !isSchemeChoice(scheme) || !checkCardLink(slug, abilityRecLinkKey(id, scheme), exp, q.get("s") || "")) {
    return new Response("Not found", { status: 404 });
  }
  const d = await getLeagueData(slug);
  const p = d?.players.find((x) => x.id === id);
  if (!d || !p) return new Response("Not found", { status: 404 });
  const [rules, cycleSources] = await Promise.all([
    leagueAuditRules(slug).catch(() => undefined),
    loadCycleLeagueSources(slug, d).catch(() => undefined),
  ]);
  const model = abilityRecModel({ d, p, slug, rules, cycleSources, scheme, url: (path = "") => path, footer: undefined });
  if (model.kind !== "full") return new Response("Not found", { status: 404 });
  return renderAbilityRec(slug, model, p);
}
