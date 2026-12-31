// /rookie's list of rookies, shared by the command (handlers.ts) and the draft recap (draftRun.ts), so both say the same.
import { fullName } from "@/lib/league/derive";
import type { LeagueData, Player, Team } from "@/lib/league/types";
import { BRAND, hexColor, type Embed } from "./api";
import { devMark } from "./devEmoji";
import type { DiscordPosGroup } from "./posGroups";

type Url = (path?: string) => string;
type Footer = { text: string };
const teamOf = (d: LeagueData, id: number) => d.teams.find((t) => t.id === id);
const teamLabel = (t: Team | undefined) => (t ? `${t.city} ${t.name}` : "Free agent");

/** The newest draft class year on any roster (0: nobody has one). */
export const newestClass = (d: LeagueData) => d.players.reduce((m, p) => (!p.gone && p.draft.year > m ? p.draft.year : m), 0);

/** Rookies of the newest draft class (real dev traits, which Madden hides in game). League-wide: the top 10 by
 *  overall, rostered players only. One team (Nick, 2026-11-18): the team's whole class in draft order, then
 *  undrafted rookies by overall, practice squad included. group: only that position group's rookies. */
export function rookiesEmbed(d: LeagueData, t: Team | undefined, url: Url, footer: Footer, year?: number, group?: DiscordPosGroup): Embed {
  // The newest draft class by EA's rookieYear, not "0 years pro": around the draft Madden may still show last
  // year's rookies at 0 years pro, which would mix two classes. Players without a rookieYear fall back to yearsPro.
  const newest = newestClass(d);
  const cls = year || newest;
  // A past class (year given) matches by draft year only; the newest class also takes players with no rookieYear at 0 years pro.
  const isRookie = (p: Player) => (p.draft.year ? p.draft.year === cls : !year && p.yearsPro === 0);
  const rookies = d.players
    .filter((p) => isRookie(p) && !p.gone && (!group || group.positions.includes(p.pos)) && (t ? p.team === t.id : p.team > 0))
    .sort(t
      ? (a, b) => (a.draft.round || 99) - (b.draft.round || 99) || a.draft.pick - b.draft.pick || b.ovr - a.ovr || b.dev - a.dev
      : (a, b) => b.ovr - a.ovr || b.dev - a.dev || a.draft.round - b.draft.round || a.draft.pick - b.draft.pick)
    .slice(0, t ? undefined : 10);
  const pick = (p: Player) => (p.draft.round > 0 && p.draft.round < 8 ? `Rd ${p.draft.round}, #${p.draft.pick}` : "Undrafted");
  const lines = rookies.map((p, k) => {
    const team = t ? "" : ` · ${teamOf(d, p.team)?.abbr || "FA"}`;
    const extra = [devMark(p.dev, ""), pick(p), p.ps ? "PS" : ""].filter(Boolean).join(" · ");
    return `**${k + 1}.** ${p.pos} [${fullName(p)}](${url(`/players/${p.id}`)})${team} · **${p.ovr}** · ${extra}`;
  });
  // Discord caps an embed description at 4096 characters; a big class with links could pass it.
  const teamUrl = t ? url(`/teams/${t.abbr.toLowerCase()}`) : url();
  let shown = lines.length;
  const body = (n: number) => lines.slice(0, n).join("\n") + (n < lines.length ? `\n\n+${lines.length - n} more on the [team page](${teamUrl}).` : "");
  while (shown > 0 && body(shown).length > 4000) shown--;
  const count = t && rookies.length ? ` (${rookies.length})` : "";
  return {
    title: `${t ? `${teamLabel(t)}:` : "Top"}${cls ? ` ${cls}` : ""} ${year && year !== newest ? "draft class" : "rookies"}${t ? count : " in the league"}${group ? ` · ${group.label}` : ""}`,
    url: teamUrl,
    color: t ? hexColor(t.primary) : BRAND, footer,
    description: body(shown) || (group ? `No ${cls ? `${cls} ` : ""}rookies at ${group.name} on ${t ? `the ${teamLabel(t)}` : "any roster"}.` : year ? `No ${year} draft picks on ${t ? `the ${teamLabel(t)}` : "any roster"}.` : t ? `No rookies on the ${teamLabel(t)}.` : "No rookies on any roster yet."),
  };
}
