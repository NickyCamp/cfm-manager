// GET /api/discord/abilityrec?l=<slug>&p=<player id>&m=<scheme>&e=<expiry>&s=<signature>&v=<version>
//   or  /api/discord/abilityrec?l=<slug>&t=<team id>&g=<show>&m=<scheme>&u=<picture>&e=<expiry>&s=<signature>&v=<version>
// The /playabilityrec pictures: one player's chart (abilityRecImage.tsx), or a team's lineup (lineupRecImage.tsx).
// Signed links from the bot only; the signature covers the player (or the team, what is shown and which picture)
// and the scheme. It loads the same league data, audit rules and cycle sources as the bot's reply (handlers.ts),
// so the picture and the embed's text agree.
import { abilityRecLineupLinkKey, abilityRecLinkKey, checkCardLink } from "@/lib/discord/cardLink";
import { abilityRecModel, isSchemeChoice } from "@/lib/discord/abilityRec";
import { renderAbilityRec } from "@/lib/discord/abilityRecImage";
import { lineupRecModel, type LineupPartId } from "@/lib/discord/lineupRec";
import { renderLineupRec } from "@/lib/discord/lineupRecImage";
import { lineupFilterParam, parseLineupFilter } from "@/lib/league/lineupView";
import { getLeagueDataWithNicknames as getLeagueData } from "@/lib/nicknameStore";
import { leagueAuditRules, loadCycleLeagueSources } from "@/lib/league/load";

export const runtime = "nodejs";
export const maxDuration = 30;

const PARTS: readonly string[] = ["all", "off", "def", "st"];

export async function GET(req: Request) {
  const q = new URL(req.url).searchParams;
  const slug = q.get("l") || "", scheme = q.get("m") || "", exp = Number(q.get("e")), sigText = q.get("s") || "";
  if (!isSchemeChoice(scheme)) return new Response("Not found", { status: 404 });

  if (q.has("t")) {
    // A team's lineup. The show word must be one of ours and must match the signature exactly as sent.
    const teamId = Number(q.get("t")), show = q.get("g") || "team", part = q.get("u") || "all";
    const filter = parseLineupFilter(show);
    if (!Number.isInteger(teamId) || !filter || lineupFilterParam(filter) !== show || !PARTS.includes(part)
      || !checkCardLink(slug, abilityRecLineupLinkKey(teamId, show, scheme, part), exp, sigText)) {
      return new Response("Not found", { status: 404 });
    }
    const d = await getLeagueData(slug);
    const team = d?.teams.find((t) => t.id === teamId);
    if (!d || !team) return new Response("Not found", { status: 404 });
    const [rules, cycleSources] = await Promise.all([
      leagueAuditRules(slug).catch(() => undefined),
      loadCycleLeagueSources(slug, d).catch(() => undefined),
    ]);
    const model = lineupRecModel({ d, team, filter, slug, rules, cycleSources, scheme, url: (path = "") => path });
    return (await renderLineupRec(model, part as LineupPartId)) ?? new Response("Not found", { status: 404 });
  }

  const id = Number(q.get("p"));
  if (!Number.isInteger(id) || id <= 0 || !checkCardLink(slug, abilityRecLinkKey(id, scheme), exp, sigText)) {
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
