// Who the store tracker's rows are (pure: no Discord, no database): which team each Discord member is on, and the name shown.
// The Discord calls live in src/lib/discord/storeTracker.ts; the ids and names here are only what it passes in.
import { createHash } from "node:crypto";
import type { Member } from "./report";

/** What a lookup of one Discord member found. `gone`: Discord said the member isn't in the server (404). */
export type MemberInfo = { name?: string; roles: string[]; gone?: boolean };

/**
 * The team (abbr, uppercase) each Discord id is on, for the ids we looked up. In order:
 *  1. the team of the member's linked site account (`linked`: team abbr -> Discord id; one team per id, the first by abbr);
 *  2. otherwise the team whose Discord role the member holds, only when they hold exactly one team role (any team's, CPU ones
 *     too, so someone with two team roles isn't guessed at) and the team is user-run.
 * A team is never given to two ids: a linked account wins over a role, and a team that two role holders both claim goes to
 * neither (we can't tell which is its user).
 */
export function assignTeams(o: {
  linked: Map<string, string>;
  userTeams: Set<string>;
  roleOfTeam: Map<string, string>;
  rolesOf: Map<string, string[]>;
}): Map<string, string> {
  const out = new Map<string, string>();
  const claimed = new Set<string>();
  for (const [abbr, id] of [...o.linked].sort((a, b) => a[0].localeCompare(b[0]))) {
    claimed.add(abbr);
    if (!out.has(id)) out.set(id, abbr);
  }
  // role id -> team; a role two teams share can't tell them apart
  const teamOfRole = new Map<string, string | null>();
  for (const [abbr, role] of o.roleOfTeam) teamOfRole.set(role, teamOfRole.has(role) ? null : abbr);
  const claims = new Map<string, string[]>();
  for (const [id, roles] of o.rolesOf) {
    if (out.has(id)) continue; // a link beats a role
    const held = [...new Set(roles.filter((r) => teamOfRole.has(r)).map((r) => teamOfRole.get(r) ?? ""))];
    if (held.length !== 1 || !held[0] || !o.userTeams.has(held[0]) || claimed.has(held[0])) continue;
    (claims.get(held[0]) || claims.set(held[0], []).get(held[0])!).push(id);
  }
  for (const [abbr, ids] of claims) if (ids.length === 1) out.set(ids[0], abbr);
  return out;
}

/**
 * The rows' people with their names. On a team: the activity tracker's name for the team's user (`teamName`), else the Discord name.
 * No team: the Discord name; a member Discord says is gone is "Name (left)" with the last name we saw, else "Former member".
 * A lookup that failed (not a 404) keeps the last name seen, else "Unknown member".
 */
export function nameMembers(o: {
  ids: string[];
  info: Map<string, MemberInfo>;
  teamOf: Map<string, string>;
  teamName: (abbr: string) => string | null;
  cached?: Record<string, string>;
}): Member[] {
  return o.ids.map((id) => {
    const i = o.info.get(id), team = o.teamOf.get(id), seen = o.cached?.[id];
    const left = seen ? `${seen} (left)` : "Former member";
    const own = team ? o.teamName(team) : null;
    if (own) return { discordId: id, name: own, teamAbbr: team };
    if (i?.gone) return team ? { discordId: id, name: left, teamAbbr: team } : { discordId: id, name: left, former: true };
    return { discordId: id, name: i?.name || seen || "Unknown member", ...(team ? { teamAbbr: team } : {}) };
  });
}

/** A short fingerprint of who the rows are (ids, names, teams, left): when it changes the current chart is drawn again. */
export function rosterHash(members: Member[]): string {
  const lines = members.map((m) => `${m.discordId}|${m.name}|${m.teamAbbr || ""}|${m.former ? 1 : 0}`).sort();
  return createHash("sha1").update(lines.join("\n")).digest("hex").slice(0, 12);
}

/** How many runs in a row may wait for a complete look-up before the charts are drawn with what we have. */
export const MAX_DEGRADED_TRIES = 3;

/**
 * Whether this run's look-ups were incomplete, so the names may be worse than they should be: the server's roles couldn't be read,
 * the linked accounts couldn't be loaded, or a member's lookup failed for a reason other than "gone" (404).
 */
export function lookupsDegraded(o: { rolesOk: boolean; linkedOk: boolean; info: Map<string, MemberInfo> }): boolean {
  if (!o.rolesOk || !o.linkedOk) return true;
  for (const i of o.info.values()) if (!i.gone && !i.name) return true;
  return false;
}
