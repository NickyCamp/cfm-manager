// Who the store tracker's rows are (pure: no Discord, no database): which team each Discord member is on, and the name shown.
// The Discord calls live in src/lib/discord/storeTracker.ts; the ids and names here are only what it passes in.
import { createHash } from "node:crypto";
import type { Member } from "./report";

/** What a lookup of one Discord member found. `gone`: Discord said the member isn't in the server (404). */
export type MemberInfo = { name?: string; roles: string[]; gone?: boolean };

/** A user-run team whose Discord role has no single holder: `holders` is 0 (nobody) or 2 and more (we don't guess). */
export type RoleIssue = { abbr: string; holders: number };

/**
 * The team (abbr, uppercase) each Discord id is on, for the members we know the roles of. In order:
 *  1. the team of the member's linked site account (`linked`: team abbr -> Discord id; one team per id, the first by abbr);
 *  2. otherwise, for each user-run team (not already linked), the one member who holds that team's role and holds no other team
 *     role (any team's, CPU ones too, so someone with two team roles isn't guessed at; members already placed by a link don't count).
 * A team is never given to two ids: a linked account wins over a role. A team with no such holder, or two or more, gets no role
 * match and is listed in `issues` (only teams that have a role at all).
 */
export function resolveTeams(o: {
  linked: Map<string, string>;
  userTeams: Set<string>;
  roleOfTeam: Map<string, string>;
  rolesOf: Map<string, string[]>;
}): { teamOf: Map<string, string>; issues: RoleIssue[] } {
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
  const issues: RoleIssue[] = [];
  for (const abbr of [...o.userTeams].sort()) {
    const role = o.roleOfTeam.get(abbr);
    if (!role || claimed.has(abbr) || teamOfRole.get(role) !== abbr) continue; // no role to hold, a linked team, or a role shared by two teams
    const ids = claims.get(abbr) || [];
    if (ids.length === 1) out.set(ids[0], abbr);
    else issues.push({ abbr, holders: ids.length });
  }
  return { teamOf: out, issues };
}

/** resolveTeams' team per Discord id. */
export const assignTeams = (o: Parameters<typeof resolveTeams>[0]): Map<string, string> => resolveTeams(o).teamOf;

/** One line per role issue for under the current season's chart: "Nobody holds the Bears role", "2 members hold the Eagles role". */
export function issueLines(issues: RoleIssue[], teamName: (abbr: string) => string): string[] {
  return issues.map((i) => (i.holders === 0 ? `Nobody holds the ${teamName(i.abbr)} role` : `${i.holders} members hold the ${teamName(i.abbr)} role`));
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
export function rosterHash(members: Member[], notes: string[] = []): string {
  const lines = [...members.map((m) => `${m.discordId}|${m.name}|${m.teamAbbr || ""}|${m.former ? 1 : 0}`).sort(), ...notes.map((n) => `note|${n}`)];
  return createHash("sha1").update(lines.join("\n")).digest("hex").slice(0, 12);
}

/** How many runs in a row may wait for a complete look-up before the charts are drawn with what we have. */
export const MAX_DEGRADED_TRIES = 3;

/**
 * Whether this run's look-ups were incomplete, so the names may be worse than they should be: the server's roles couldn't be read,
 * the linked accounts couldn't be loaded, or a member's lookup failed for a reason other than "gone" (404).
 */
export function lookupsDegraded(o: { rolesOk: boolean; linkedOk: boolean; listOk?: boolean; info: Map<string, MemberInfo>; ids?: string[] }): boolean {
  if (!o.rolesOk || !o.linkedOk || o.listOk === false) return true;
  for (const id of o.ids || o.info.keys()) { const i = o.info.get(id); if (i && !i.gone && !i.name) return true; }
  return false;
}

const PAGE = 1000, MAX_PAGES = 50;
/**
 * Every (non-bot) member of the server from GET /guilds/{g}/members?limit=1000, paged with ?after= while a page comes back full.
 * Null when any page fails (the intent is off, a rate limit that didn't clear, ...) or the list runs past MAX_PAGES: a partial list
 * would read as "nobody holds the role".
 */
export async function listAllMembers(fetchPage: (after: string | null) => Promise<{ ok: boolean; data: unknown }>, pageSize = PAGE): Promise<Map<string, MemberInfo> | null> {
  const out = new Map<string, MemberInfo>();
  let after: string | null = null;
  for (let page = 0; page < MAX_PAGES; page++) {
    const r = await fetchPage(after);
    if (!r.ok || !Array.isArray(r.data)) return null;
    const rows = r.data as { nick?: string | null; roles?: unknown; user?: { id?: string; username?: string; global_name?: string | null; bot?: boolean } }[];
    for (const m of rows) {
      const id = m.user?.id ? String(m.user.id) : "";
      if (!id || m.user?.bot) continue;
      out.set(id, { name: String(m.nick || m.user?.global_name || m.user?.username || "") || undefined, roles: Array.isArray(m.roles) ? m.roles.map(String) : [] });
    }
    if (rows.length < pageSize) return out;
    const last = rows[rows.length - 1]?.user?.id;
    if (!last || String(last) === after) return null;
    after = String(last);
  }
  return null;
}

/**
 * What we know about the members we need. With the member list: everyone on it, and a per-id look-up only for the wanted ids it
 * lacks (a 404 there still means "left"). When the list can't be read: exactly the per-id look-ups of the wanted ids, as before,
 * and `listOk: false` (roles are then known only for those ids).
 */
export async function gatherMembers(o: {
  listAll: () => Promise<Map<string, MemberInfo> | null>;
  lookUp: (ids: string[]) => Promise<Map<string, MemberInfo>>;
  ids: string[];
}): Promise<{ info: Map<string, MemberInfo>; listOk: boolean }> {
  const list = await o.listAll().catch(() => null);
  if (!list) return { info: await o.lookUp(o.ids), listOk: false };
  const missing = o.ids.filter((id) => !list.has(id));
  const extra = missing.length ? await o.lookUp(missing) : new Map<string, MemberInfo>();
  return { info: new Map([...list, ...extra]), listOk: true };
}
