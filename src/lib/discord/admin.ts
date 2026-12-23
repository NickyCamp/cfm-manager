// Who counts as a league admin in Discord (Nick, 2026-11-14): anyone with the server's own role
// named "admin" (any capitalization). Not Discord's Administrator permission. If a server has no
// role by that name yet, its Administrators count instead, so a new league isn't locked out.
// Used for /league, /marketchannels, /marketupdate, /gamechannels, /payouts, /verifykickoff,
// the payouts Applied button and changing a kickoff after it has passed.
import { dc } from "./rest";

const cache = new Map<string, { at: number; ids: string[] | null }>();
/** Servers whose roles couldn't be listed at the last try, with no earlier answer to go by. */
const unreadable = new Set<string>();

/** Ids of the server's roles named "admin" (null = the server has none). Cached 5 minutes. Throws when Discord can't
 *  list the roles and there's no earlier answer: that isn't "no admin role". */
export async function adminRoleIds(guildId: string): Promise<string[] | null> {
  const hit = cache.get(guildId);
  if (hit && Date.now() - hit.at < 5 * 60_000) return hit.ids;
  // dc throws when Discord doesn't answer: an earlier answer still counts then
  const r = await dc("GET", `/guilds/${guildId}/roles`).catch((e: Error) => ({ ok: false, status: e.name, data: null }));
  if (!r.ok || !Array.isArray(r.data)) {
    const known = cache.get(guildId); // another lookup may have answered while this one was waiting
    if (known) return known.ids;
    unreadable.add(guildId);
    throw new Error(`Discord couldn't list the server's roles (${r.status})`);
  }
  unreadable.delete(guildId);
  const ids = (r.data as { id: string; name: string }[]).filter((x) => x.name.trim().toLowerCase() === "admin").map((x) => x.id);
  const out = ids.length ? ids : null;
  cache.set(guildId, { at: Date.now(), ids: out });
  return out;
}

export type AdminCheckable = { guild_id?: string; member?: { roles?: string[]; permissions?: string } };

export async function isLeagueAdmin(i: AdminCheckable): Promise<boolean> {
  if (!i.guild_id || !i.member) return false;
  let ids: string[] | null;
  // unknown roles refuse: falling back to Administrator here would let in someone the "admin" role doesn't
  try { ids = await adminRoleIds(i.guild_id); }
  catch (e) { console.error("admin check refused, the role lookup failed", i.guild_id, (e as Error).message); return false; }
  if (ids) return (i.member.roles || []).some((r) => ids.includes(r));
  return (BigInt(i.member.permissions || "0") & BigInt(1 << 3)) !== BigInt(0);
}

export const NOT_ADMIN = "Only people with the server's **admin** role can do that.";
export const ROLES_UNREADABLE = "Couldn't check your roles. Try again.";
/** What to tell someone who was turned away: `otherwise`, unless it's because their roles couldn't be checked. */
export const notAdmin = (i: AdminCheckable, otherwise: string = NOT_ADMIN) => (i.guild_id && unreadable.has(i.guild_id) ? ROLES_UNREADABLE : otherwise);
