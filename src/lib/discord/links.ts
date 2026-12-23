// Which league a Discord server is linked to. Kept in leagues.settings.discord:
//   { guildId, channelId?, linkedBy, linkedAt }
// One league per server and one server per league; linking a server moves it.
import { storageObject } from "@/lib/storageCache";
import { supabaseAdmin } from "@/lib/supabase/server";
import { updateLeagueSettings } from "@/lib/leagueSettings";
import { cachedLeagueRow } from "@/lib/leagueRowCache";
import type { AlertEvent, AlertVideo } from "./api";

export type DiscordSettings = { guildId: string; channelId?: string | null; linkedBy?: string; linkedAt?: string; videos?: Partial<Record<AlertEvent, AlertVideo>> };
export type LinkedLeague = { id: string; slug: string; name: string; is_public: boolean; settings: Record<string, unknown> };

// Both read only settings_rev when this instance already holds the current settings (leagueRowCache.ts).
export async function leagueForGuild(guildId: string): Promise<LinkedLeague | null> {
  return cachedLeagueRow(supabaseAdmin(), "settings->discord->>guildId", guildId);
}

/** leagueForGuild that throws when the row can't be read: null only means no league is linked to the server. */
export async function leagueForGuildStrict(guildId: string): Promise<LinkedLeague | null> {
  return cachedLeagueRow(supabaseAdmin(), "settings->discord->>guildId", guildId, { strict: true });
}

export async function leagueBySlug(slug: string): Promise<LinkedLeague | null> {
  return cachedLeagueRow(supabaseAdmin(), "slug", slug);
}

/** leagueBySlug that throws when the row can't be read: null only means there's no such league. */
export async function leagueBySlugStrict(slug: string): Promise<LinkedLeague | null> {
  return cachedLeagueRow(supabaseAdmin(), "slug", slug, { strict: true });
}

/** Writes (or with null, removes) a league's Discord settings, keeping every other setting. */
export async function setDiscord(leagueId: string, discord: DiscordSettings | null) {
  const r = await updateLeagueSettings(leagueId, (settings) => {
    if (discord) settings.discord = discord;
    else delete settings.discord;
    return settings;
  });
  if (!r.ok) throw new Error(r.error);
}

/** Drops the saved Markets category/channels (the league moved to another server). */
export async function clearMarketChannels(leagueId: string) {
  const { forgetMarketGameChannels } = await import("./marketChannels"); // its game channels have their own table
  await forgetMarketGameChannels(leagueId);
  const r = await updateLeagueSettings(leagueId, (settings) => {
    if (!settings.marketChannels && !settings.gameChannels && !settings.txChannels && !settings.tradeChannels && !settings.storeTracker) return null;
    delete settings.marketChannels;
    delete settings.gameChannels; // the weekly game channels belong to the old server too
    delete settings.txChannels;   // so do the Transactions channels
    delete settings.tradeChannels; // and the Trades channels (old proposals' buttons live in the old server)
    // the store tracker's channels and log position belong to the old server too; the season dates and EA year stay so a set-up in the new one doesn't fold new seasons into old ones (storeTracker.ts offState)
    const store = settings.storeTracker as { seasonStarts?: string[]; eaYear?: number; eaCheckedAt?: string; names?: Record<string, string> } | undefined;
    if (store) {
      settings.storeTracker = { off: true, seasonStarts: store.seasonStarts || [], charts: {}, ...(store.eaYear != null ? { eaYear: store.eaYear } : {}), ...(store.eaCheckedAt ? { eaCheckedAt: store.eaCheckedAt } : {}), ...(store.names ? { names: store.names } : {}) };
    }
    return settings;
  });
  if (!r.ok) throw new Error(r.error);
}

export const discordOf = (lg: LinkedLeague) => (lg.settings?.discord || null) as DiscordSettings | null;

// ---------- personal leagues (user-installed bot: DMs, group DMs, unlinked servers) ----------
// Kept in leagues.settings.discordUsers: Discord user ids that picked this league with /myleague.

export async function leagueForUser(userId: string): Promise<LinkedLeague | null> {
  const { data } = await supabaseAdmin()
    .from("leagues")
    .select("id, slug, name, is_public, settings")
    .contains("settings", { discordUsers: [userId] })
    .limit(1)
    .maybeSingle();
  return data as LinkedLeague | null;
}

/** Makes `leagueId` this user's league (or, with null, clears it), removing them from any other league. */
export async function setUserLeague(userId: string, leagueId: string | null) {
  const db = supabaseAdmin();
  const { data: rows } = await db.from("leagues").select("id, settings").contains("settings", { discordUsers: [userId] });
  const ids = new Set((rows || []).map((r) => r.id as string));
  if (leagueId) ids.add(leagueId);
  for (const id of ids) {
    const r = await updateLeagueSettings(id, (settings) => {
      const users = new Set(((settings.discordUsers as string[]) || []).filter((u) => u !== userId));
      if (id === leagueId) users.add(userId);
      if (users.size) settings.discordUsers = [...users];
      else delete settings.discordUsers;
      return settings;
    });
    if (!r.ok) throw new Error(r.error);
  }
}

/** Downloads a saved alert video (/alertvideo) so it can go along with a reply. */
export async function loadAlertVideo(v: AlertVideo) {
  // Kept in memory between posts (storageCache.ts): a clip can be 10 MB, and /cap can attach it often.
  const f = await storageObject("league-data", v.path, { public: true });
  return f ? { data: f.buf, filename: v.filename, contentType: v.contentType } : undefined;
}

// ---------- every league a Discord user is in (/league) ----------

export type MyLeague = LinkedLeague & { why: "member" | "server" | "myleague" };

/**
 * The leagues this Discord account can pick with /league: every league their CFM Manager
 * account is a member of (needs /connect), plus their /myleague and this server's
 * linked league. Private leagues are left out (Discord answers are visible to the chat).
 */
export async function leaguesForDiscordUser(discordId: string, guildId?: string): Promise<{ leagues: MyLeague[]; connected: boolean }> {
  const { userForDiscord } = await import("@/lib/tickets");
  const db = supabaseAdmin();
  const out = new Map<string, MyLeague>();
  const add = (lg: LinkedLeague | null | undefined, why: MyLeague["why"]) => {
    if (lg && lg.is_public && !out.has(lg.id)) out.set(lg.id, { ...lg, why });
  };
  if (guildId) add(await leagueForGuild(guildId), "server");
  let unread = false;
  const userId = await userForDiscord(discordId).catch((e: Error) => { console.error("league list: linked account", e.message); unread = true; return null; });
  if (userId) {
    const { data: m } = await db.from("league_members").select("league_id").eq("user_id", userId);
    const ids = (m || []).map((r) => r.league_id as string);
    const { data: rows } = ids.length ? await db.from("leagues").select("id, slug, name, is_public, settings").in("id", ids) : { data: [] };
    for (const lg of ((rows || []) as LinkedLeague[]).sort((a, b) => a.name.localeCompare(b.name))) add(lg, "member");
  }
  add(await leagueForUser(discordId), "myleague");
  return { leagues: [...out.values()], connected: unread || Boolean(userId) }; // unread: don't say to run /connect
}
