// What the sync worker posts to the league's update channel (/notify) after each
// pull. Only league advances post there (Nick, 2026-11-18); scores, moves and the
// rest go to the Transactions channels.
import type { LeagueData } from "../league/types";
import type { Message } from "./api";

/** The LeagueMember role among a server's roles ("LeagueMember" or "League Member", any case); null when it has none. */
export function leagueMemberRoleOf(roles: { id: string; name: string }[], guildId: string): string | null {
  return roles.find((x) => x.id !== guildId && /^league ?member$/i.test(x.name.trim()))?.id ?? null;
}

/** `memberRole`: the server's LeagueMember role. The advance alert tags it (Nick, 2026-12-22); a server without one
 *  (or one Discord couldn't list) still gets @everyone, as before. */
export function leagueChanges(prev: LeagueData | null, next: LeagueData, leagueName: string, base: string, slug: string, memberRole: string | null = null): Message[] {
  if (!prev) return [];
  const url = (path = "") => `${base}/l/${slug}${path}`;
  const out: Message[] = [];
  // The league advanced.
  const moved = prev.season.year !== next.season.year || prev.season.stage !== next.season.stage || prev.season.week !== next.season.week;
  if (moved) {
    const tag = memberRole ? `<@&${memberRole}>` : "@everyone";
    out.push({
      event: "advance",
      content: `${tag} **${leagueName}** has advanced to **${next.season.year} ${next.season.title}**!\n${url()}`,
      allowed_mentions: memberRole ? { parse: [], roles: [memberRole] } : { parse: ["everyone"] },
    });
  }
  return out;
}
