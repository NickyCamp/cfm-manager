// Weekly game channels (Nick, 2026-11-14: "a command to generate each week's game channels
// like you do for the markets"). /gamechannels builds a category named after the week
// ("2027 - Week 12") with one channel per game, where the two managers set up their game.
// Each channel opens with both teams' roles tagged, records, the kickoff on file and the
// /tws matchup chart.
//
// Since 2026-11-19 (Nick): every week picked gets its own category; building a week never
// touches another week's category. `action:Remove` deletes one week's category. Syncs don't
// build or roll anything over; running /gamechannels again for a week refreshes its embeds.
//
// Runs on the site (needs DISCORD_BOT_TOKEN + Manage Channels), from /gamechannels or the admin panel.
import { getLeagueData } from "@/lib/league/load";
import { weekTitle } from "@/lib/league/derive";
import { supabaseAdmin } from "@/lib/supabase/server";
import { updateLeagueSettings } from "@/lib/leagueSettings";
import { closeTimes, fmtET } from "@/lib/marketStore";
import { discordLinkOf, discordOfUser } from "@/lib/tickets";
import { discordOf, leagueBySlug } from "./links";
import { BRAND, hexColor, type Embed } from "./api";
import { weekIndex } from "./matchup";
import { channelGone, dc, dcWithFiles, sleep } from "./rest";
import { LOCK_UNREAD, withLeagueLock } from "./lock";
import { postBoxScore } from "./gameFinals";

/** True only when Discord says the channel is gone. If Discord can't say (rate limit, outage), assume it's
 *  still there: recreating on a hiccup is what leaves duplicate channels behind. */
const surelyGone = (id: string) => channelGone(id).catch(() => false);
import type { Game, LeagueData, Team } from "@/lib/league/types";

const APP_URL = (process.env.APP_URL || "https://cfm-manager-delta.vercel.app").replace(/\/$/, "");

/** finalPostedAt: when the box score went up (gameFinals.ts); closedAt: when the channel was deleted 12 hours later
 *  (closedName keeps its last name for /set). Closed channels stay listed so /gamechannels never rebuilds them. */
/** scoreName/renamed: the channel's final-score name and whether Discord took the rename yet. */
export type GameChannel = { channelId: string; messageId: string | null; final?: boolean; finalPostedAt?: string; closedAt?: string; closedName?: string; scoreName?: string; renamed?: boolean };
type WeekChannels = { categoryId: string; name: string; games: Record<string, GameChannel>; closedAt?: string };
/** One category per week built, keyed "year:stage:week". finalsAt: the last after-sync box score pass. */
export type GameChannels = { weeks: Record<string, WeekChannels>; finalsAt?: string };
type LegacyGameChannels = { categoryId: string; weekKey: string; games: Record<string, GameChannel> };

const keyOf = (year: number, stage: number, week: number) => `${year}:${stage}:${week}`;
const rank = (key: string) => { const [y, s, w] = key.split(":").map(Number); return (y || 0) * 1000 + (s || 0) * 100 + (w || 0); };

/** Reads the saved state; the old single-category shape becomes that week's entry. */
export function readGameChannels(raw: unknown): GameChannels {
  const v = raw as Partial<GameChannels & LegacyGameChannels> | null | undefined;
  if (!v) return { weeks: {} };
  if (v.weeks) return { weeks: { ...v.weeks }, ...(v.finalsAt ? { finalsAt: v.finalsAt } : {}) };
  if (v.categoryId && v.weekKey) return { weeks: { [v.weekKey]: { categoryId: v.categoryId, name: "", games: v.games || {} } } };
  return { weeks: {} };
}
// The drawing code (next/og, fonts, card art) is loaded only when a picture is drawn: the admin page imports this file
// just for readGameChannels, and shouldn't carry the picture code along.
const pictures = () => import("./pictures");
const slugName = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 90);
const record = (t: Team) => `${t.rec.w}-${t.rec.l}${t.rec.t ? `-${t.rec.t}` : ""}`;

/** False: it didn't save. */
async function saveState(leagueId: string, state: GameChannels): Promise<boolean> {
  const r = await updateLeagueSettings(leagueId, (settings) => {
    if (Object.keys(state.weeks).length) settings.gameChannels = state; else delete settings.gameChannels;
    return settings;
  });
  if (!r.ok) console.error("game channels not saved", leagueId, r.error);
  return r.ok;
}

/** Which week the command means: the picked one, or the current week. */
function pickWeek(d: LeagueData, pick?: { year?: number; week?: number }): { key: string; stage: number; week: number } | string {
  if (pick?.year && pick.year !== d.season.year) return `Only this season's schedule (${d.season.year}) is loaded, so pick year ${d.season.year}.`;
  const stage = pick?.week ? 1 : d.season.stage, week = pick?.week ? weekIndex(pick.week) : d.season.week;
  return { key: keyOf(d.season.year, stage, week), stage, week };
}

/** Team id → the server role for that team, matched by name: "Eagles", "Philadelphia Eagles" or "PHI" (any case). */
export async function teamRoles(guildId: string, teams: Team[]): Promise<Map<number, string>> {
  return (await teamRolesChecked(guildId, teams)).roles;
}
/** teamRoles, and whether Discord answered (`ok: false` = the roles call failed, so an empty map means "unknown", not "no roles"). */
export async function teamRolesChecked(guildId: string, teams: Team[]): Promise<{ ok: boolean; roles: Map<number, string> }> {
  const r = await dc("GET", `/guilds/${guildId}/roles`);
  if (!r.ok || !Array.isArray(r.data)) return { ok: false, roles: new Map() };
  return { ok: true, roles: matchTeamRoles(r.data as unknown as { id: string; name: string }[], teams) };
}
/** Which of a server's roles is each team's (by name, nickname or abbreviation, any case). */
export function matchTeamRoles(serverRoles: { id: string; name: string }[], teams: Team[]): Map<number, string> {
  const out = new Map<number, string>();
  const norm = (x: string) => x.toLowerCase().replace(/[^a-z0-9]/g, "");
  const roles = serverRoles.map((x) => ({ id: String(x.id), key: norm(x.name) }));
  for (const t of teams) {
    const want = [norm(t.name), norm(`${t.city} ${t.name}`), norm(t.abbr)];
    const hit = want.map((w) => roles.find((x) => x.key === w)).find(Boolean);
    if (hit) out.set(t.id, hit.id);
  }
  return out;
}

/** Team abbr (lowercase) → the Discord id of the member who runs it (linked with /connect). */
/** `strict`: a failed read throws instead of leaving the team out (a missing manager then reads as a CPU team). Off for the live callers. */
export async function managersByTeam(leagueId: string, teams: Team[], o: { strict?: boolean } = {}): Promise<Map<string, string>> {
  const db = supabaseAdmin();
  const { data, error } = await db.from("league_members").select("user_id, team_abbr").eq("league_id", leagueId);
  if (error && o.strict) throw new Error(`couldn't read the league's members: ${error.message}`);
  const members = (data || []).map((r) => ({ user: r.user_id as string, abbr: (r.team_abbr as string | null) || "" }));
  // Nothing in the app sets team_abbr, so the team usually comes from EA: the team whose in-game user
  // is one of the member's connected EA names (the same match as card art and the own-game betting rule).
  const { data: conns, error: connError } = members.length ? await db.from("ea_connections").select("user_id, persona_name").in("user_id", members.map((m) => m.user)) : { data: [], error: null };
  if (connError && o.strict) throw new Error(`couldn't read the members' EA names: ${connError.message}`);
  const byName = new Map((conns || []).map((c) => [String(c.persona_name || "").trim().toLowerCase(), c.user_id as string]));
  const userOfTeam = new Map<string, string>();
  for (const t of teams) { const u = t.user ? byName.get(t.user.trim().toLowerCase()) : undefined; if (u) userOfTeam.set(t.abbr.toLowerCase(), u); }
  for (const m of members) if (m.abbr) userOfTeam.set(m.abbr.toLowerCase(), m.user);
  const out = new Map<string, string>();
  await Promise.all([...userOfTeam].map(async ([abbr, user]) => {
    const dsc = o.strict ? await discordLinkOf(user) : await discordOfUser(user).catch(() => null);
    if (dsc) out.set(abbr, dsc.id);
  }));
  return out;
}

const who = (t: Team, ids: Map<string, string>) => {
  const id = ids.get(t.abbr.toLowerCase());
  return id ? `<@${id}>` : t.user ? `**${t.user}**` : "CPU";
};

/** A new game channel's topic: a game that is already over has nothing left to schedule. */
export const gameTopic = (title: string, a: Pick<Team, "abbr" | "user">, h: Pick<Team, "abbr" | "user">, final: boolean) =>
  `${title}: ${a.abbr} (${a.user || "CPU"}) at ${h.abbr} (${h.user || "CPU"}) · ${final ? "final" : "schedule your game here"}`;

/** What /gamechannels says about tags. `made` new channels, `finals` of them for games already over (those tag nobody). */
export function tagNote(made: number, finals: number, roles: number, teams: number, missing: string[]): string {
  const found = `(found ${roles} of ${teams} team roles${missing.length ? `; missing: ${missing.slice(0, 12).join(", ")}` : ""})`;
  if (!finals) return `New channels tag both teams' roles ${found}.`;
  if (finals >= made) return `No roles were tagged: ${made === 1 ? "the new channel's game is" : "the new channels' games are"} already final ${found}.`;
  return `New channels tag both teams' roles, except ${finals === 1 ? "the one whose game is" : `the ${finals} whose games are`} already final ${found}.`;
}

/** image: the embed's picture, from gamePicture (attachment://matchup-<game>.png when the picture was drawn). */
function gameEmbed(slug: string, d: LeagueData, g: Game, a: Team, h: Team, ids: Map<string, string>, image: string, kickoff?: string): Embed {
  const lines = g.final
    ? [`**Final: ${a.abbr} ${g.as}, ${h.abbr} ${g.hs}**${g.simmed ? " (sim)" : ""} · [box score](${APP_URL}/l/${slug}/games/${g.id})`]
    : [
      `${a.abbr} (${record(a)}): ${who(a, ids)}`,
      `${h.abbr} (${record(h)}): ${who(h, ids)}`,
      kickoff ? `⏰ Kickoff on file: **${kickoff}**` : "Set up your game here. Once you agree on a time, either manager can run `/kickoff` so the Markets close at kickoff.",
      `[Game page](${APP_URL}/l/${slug}/games/${g.id})`,
    ];
  return {
    title: `${weekTitle(d, g.stage, g.week)}: ${a.city} ${a.name} at ${h.city} ${h.name}`,
    url: `${APP_URL}/l/${slug}/games/${g.id}`,
    color: hexColor(h.primary) || BRAND,
    description: lines.join("\n"),
    image: { url: image },
    footer: { text: `${a.abbr} @ ${h.abbr} · ${d.season.year} season` },
  };
}

/**
 * Builds (or refreshes) one week's game channels in that week's own category. Other weeks'
 * categories are left alone. `pick` (week 1-18, 19 Wild Card … 22 Super Bowl) picks the week;
 * without it, the current week.
 */
export async function syncGameChannels(slug: string, pick?: { year?: number; week?: number }): Promise<string> {
  const lg = await leagueBySlug(slug);
  if (!lg) return "This league isn't linked to a Discord server (/link).";
  return withLeagueLock(lg.id, "gameChannels", BUSY, () => syncGameChannelsNow(slug, pick).catch((e) => `Stopped: ${(e as Error).message}`), { unread: LOCK_UNREAD });
}
const BUSY = "The game channels are already being updated (someone else's command). Give it a minute, then try again.";

async function syncGameChannelsNow(slug: string, pick?: { year?: number; week?: number }): Promise<string> {
  const lg = await leagueBySlug(slug);
  const guildId = lg ? discordOf(lg)?.guildId : null;
  if (!lg || !guildId) return "This league isn't linked to a Discord server (/link).";
  const d = await getLeagueData(slug);
  if (!d) return "No league data yet.";
  const all = readGameChannels(lg.settings?.gameChannels);

  const w = pickWeek(d, pick);
  if (typeof w === "string") return w;
  const { key, stage, week } = w;
  const title = weekTitle(d, stage, week);
  const catName = `${d.season.year} - ${title}`.slice(0, 100); // "2027 - Week 12" (Nick's format)
  const teams = new Map(d.teams.map((t) => [t.id, t]));
  // every game on this week's schedule, CPU games included
  const games = d.games.filter((g) => g.stage === stage && g.week === week && g.home && g.away);
  if (!games.length) return `There are no games on the schedule for ${d.season.year} ${title} yet.`;

  // Channels closed 12 hours after their box score (gameFinals.ts) stay closed.
  const prev = all.weeks[key];
  const closed = (g: Game) => Boolean(prev?.games[String(g.id)]?.closedAt);
  if (games.every(closed)) return `Every ${title} game is final, and its channels were closed 12 hours after the box score was posted.`;

  // this week's category: reuse it if it's still there, otherwise make a new one (keeping the closed games' records)
  let state: WeekChannels | null = prev && !prev.closedAt ? prev : null;
  if (state) {
    const c = await dc("GET", `/channels/${state.categoryId}`);
    if (!c.ok) { if (await channelGone(state.categoryId)) state = null; } // throws if Discord can't say, so a hiccup doesn't start a second category
    else if (c.data.name !== catName) await dc("PATCH", `/channels/${state.categoryId}`, { name: catName });
  }
  const isNew = !state;
  if (!state) {
    const cat = await dc("POST", `/guilds/${guildId}/channels`, { name: catName, type: 4 });
    if (!cat.ok) return cat.status === 403 ? "The bot needs the Manage Channels permission in this server to make game channels." : `Discord said ${cat.status}: ${String(cat.data.message || "")}`;
    const keep = Object.fromEntries(Object.entries(prev?.games || {}).filter(([, gc]) => gc.closedAt));
    state = { categoryId: String(cat.data.id), name: catName, games: keep };
  }
  state.name = catName;
  all.weeks[key] = state;
  // saved after the category and after every channel, so a run cut off partway continues instead of making a second set
  if (isNew && !(await saveState(lg.id, all))) {
    await dc("DELETE", `/channels/${state.categoryId}`).catch(() => null); // unrecorded, a rerun would make it again
    return "Couldn't save that. Nothing was changed. Try again.";
  }

  const ids = await managersByTeam(lg.id, d.teams);
  const roles = await teamRoles(guildId, d.teams);
  const closes = await closeTimes(lg.id, d.season.year).catch(() => new Map<number, { closeAt: string }>());
  // The rivalry strip's data, loaded once for every picture in this pass (it reads several seasons).
  const { gamePicture, sources } = await pictures();
  const riv = await sources.rivalries(slug).catch(() => null);

  let created = 0, createdFinal = 0, updated = 0;
  for (const g of games) {
    if (closed(g)) continue;
    const a = teams.get(g.away)!, h = teams.get(g.home)!;
    let gc = state.games[String(g.id)];
    if (gc && (await surelyGone(gc.channelId))) gc = undefined as unknown as GameChannel;
    const c = closes.get(g.id);
    // The picture is drawn here and uploaded with the message (a linked picture made Discord fetch our image route, and
    // when that was slow it dropped the picture). Falls back to the signed link when drawing fails.
    const pic = await gamePicture(slug, d, g, { appUrl: APP_URL, leagueName: lg.name, riv });
    const embed = gameEmbed(slug, d, g, a, h, ids, pic.image, c ? fmtET(c.closeAt) : undefined);
    const linkEmbed = () => gameEmbed(slug, d, g, a, h, ids, pic.link(), c ? fmtET(c.closeAt) : undefined); // when Discord refuses the upload
    const isNewChannel = !gc;
    if (!gc) {
      const ch = await dc("POST", `/guilds/${guildId}/channels`, {
        name: slugName(`${a.name}-at-${h.name}`), type: 0, parent_id: state.categoryId,
        topic: gameTopic(title, a, h, g.final),
      });
      if (!ch.ok) { await saveState(lg.id, all); return ch.status === 403 ? "The bot needs the Manage Channels permission in this server." : `Discord said ${ch.status} creating a game channel.`; }
      gc = { channelId: String(ch.data.id), messageId: null };
      state.games[String(g.id)] = gc;
      if (!(await saveState(lg.id, all))) {
        await dc("DELETE", `/channels/${gc.channelId}`).catch(() => null); // unrecorded, a rerun would make it again
        return "Stopped: couldn't save a new game channel, so I took it back down. The ones saved before it are kept; run /gamechannels again.";
      }
    }
    const channel = gc;
    const posted = () => saveState(lg.id, all);
    // a new channel, or one whose run stopped before its opening message went up (a recorded one only until the game is over)
    if (!channel.messageId && !channel.finalPostedAt && (isNewChannel || !g.final)) {
      // The opening message tags both teams' server roles (@Eagles @Saints; Nick, 2026-11-14), falling
      // back to the manager's linked Discord account for a team with no role. Only this once; edits don't ping.
      // A game that's already over has nothing left to schedule: names only, no ping.
      const tag = [a, h].map((t) => g.final ? null : roles.get(t.id) ? { role: roles.get(t.id)! } : ids.get(t.abbr.toLowerCase()) ? { user: ids.get(t.abbr.toLowerCase())! } : null);
      const text = tag.map((x, k) => x?.role ? `<@&${x.role}>` : x?.user ? `<@${x.user}>` : `**${[a, h][k].name}**`);
      const opening = (e: Embed) => ({
        content: `${text[0]} @ ${text[1]}: your ${title} game.${g.final ? "" : " Schedule it here."}`,
        embeds: [e], allowed_mentions: { roles: tag.flatMap((x) => (x?.role ? [x.role] : [])), users: tag.flatMap((x) => (x?.user ? [x.user] : [])) },
      });
      const m = await dcWithFiles("POST", `/channels/${channel.channelId}/messages`, opening(embed), pic.files, () => opening(linkEmbed()));
      channel.messageId = m.ok ? String(m.data.id) : null;
      if (channel.messageId && !(await saveState(lg.id, all))) {
        await dc("DELETE", `/channels/${channel.channelId}/messages/${channel.messageId}`).catch(() => null); // unrecorded, a rerun would post it again
        return "Stopped: couldn't save a game channel's opening post, so I took it back down. Run /gamechannels again.";
      }
      if (g.final) await postBoxScore(slug, d, g, channel, { leagueName: lg.name, riv, posted }).catch(() => null); // already played: box score now, closes in 12 hours
      if (isNewChannel) { created++; if (g.final) createdFinal++; }
      await sleep(300);
    } else if (channel.messageId) {
      // Keep it current (kickoff, records, final score, the picture). The new picture goes up again with the edit and replaces
      // the old attachment; with no picture (drawing failed) the edit clears the attachments and the embed links the image.
      const r = await dcWithFiles("PATCH", `/channels/${channel.channelId}/messages/${channel.messageId}`, { embeds: [embed], allowed_mentions: { parse: [] }, ...(pic.files.length ? {} : { attachments: [] }) }, pic.files, () => ({ embeds: [linkEmbed()], allowed_mentions: { parse: [] } }));
      if (r.ok) updated++;
      if (g.final && !channel.finalPostedAt) await postBoxScore(slug, d, g, channel, { leagueName: lg.name, riv, posted }).catch(() => null);
    } else if (g.final && !channel.finalPostedAt) {
      await postBoxScore(slug, d, g, channel, { leagueName: lg.name, riv, posted }).catch(() => null);
    }
  }
  if (!(await saveState(lg.id, all))) return "Couldn't save the last changes. Run /gamechannels again.";
  const others = Object.keys(all.weeks).filter((k) => k !== key).length;
  return `${isNew ? "Made" : "Refreshed"} **${catName}**: ${games.length} channel${games.length === 1 ? "" : "s"}${created ? ` (${created} new)` : ""}${updated ? `, ${updated} refreshed` : ""}. ${tagNote(created, createdFinal, roles.size, d.teams.length, d.teams.filter((t) => !roles.has(t.id)).map((t) => t.name))}${others ? ` ${others} other week${others === 1 ? "" : "s"} left as they are.` : ""} Use \`action:Remove\` with the week to delete a week's category.`;
}

/** Updates just one game's opening message in its /gamechannels channel (the kickoff line, records, score), e.g. right
 *  after a kickoff is set. Does nothing when the game has no channel there. Never throws. */
export async function refreshGameChannelMessage(slug: string, gameId: number): Promise<void> {
  try {
    const lg = await leagueBySlug(slug);
    if (!lg || !process.env.DISCORD_BOT_TOKEN) return;
    const all = readGameChannels(lg.settings?.gameChannels);
    const gc = Object.values(all.weeks).map((w) => w.games[String(gameId)]).find((x) => x && x.messageId && !x.closedAt);
    if (!gc?.messageId) return;
    const d = await getLeagueData(slug);
    const g = d?.games.find((x) => x.id === gameId);
    if (!d || !g) return;
    const teams = new Map(d.teams.map((t) => [t.id, t]));
    const a = teams.get(g.away), h = teams.get(g.home);
    if (!a || !h) return;
    const ids = await managersByTeam(lg.id, d.teams);
    const c = (await closeTimes(lg.id, d.season.year).catch(() => null))?.get(gameId);
    // the post carries its picture as a file, so an edit sends it again (see gamePicture)
    const pic = await (await pictures()).gamePicture(slug, d, g, { appUrl: APP_URL, leagueName: lg.name });
    const kickoff = c ? fmtET(c.closeAt) : undefined;
    await dcWithFiles("PATCH", `/channels/${gc.channelId}/messages/${gc.messageId}`, { embeds: [gameEmbed(slug, d, g, a, h, ids, pic.image, kickoff)], allowed_mentions: { parse: [] }, ...(pic.files.length ? {} : { attachments: [] }) }, pic.files,
      () => ({ embeds: [gameEmbed(slug, d, g, a, h, ids, pic.link(), kickoff)], allowed_mentions: { parse: [] } }));
  } catch (e) {
    console.error("game channel refresh", (e as Error).message);
  }
}

/** /gamechannels action:Remove: deletes one week's category and its channels (the picked week, or this week). */
export async function removeGameChannels(slug: string, pick?: { year?: number; week?: number }): Promise<string> {
  const lg = await leagueBySlug(slug);
  if (!lg) return "Game channels aren't set up here.";
  return withLeagueLock(lg.id, "gameChannels", BUSY, () => removeGameChannelsNow(slug, pick).catch((e) => `Stopped: ${(e as Error).message}`), { unread: LOCK_UNREAD });
}

async function removeGameChannelsNow(slug: string, pick?: { year?: number; week?: number }): Promise<string> {
  const lg = await leagueBySlug(slug);
  if (!lg) return "Game channels aren't set up here.";
  const all = readGameChannels(lg.settings?.gameChannels);
  const d = await getLeagueData(slug);
  if (!d) return "No league data yet.";
  const w = pickWeek(d, pick);
  if (typeof w === "string") return w;
  const catName = `${d.season.year} - ${weekTitle(d, w.stage, w.week)}`;
  const state = all.weeks[w.key];
  if (!state) {
    const have = listGameWeeks(all);
    return `There's no game channel category for **${catName}**.${have.length ? ` Weeks with one: ${have.join(", ")}.` : ""}`;
  }
  // The record is only dropped once everything is gone (deleted now, or already: 404), so Remove can be run again.
  const drop = (id: string) => dc("DELETE", `/channels/${id}`).catch(() => ({ ok: false, status: 0 }));
  let removed = 0, stuck = 0;
  for (const g of Object.values(state.games)) {
    if (g.closedAt) continue;
    const r = await drop(g.channelId);
    if (r.ok) removed++;
    else if (r.status !== 404) stuck++;
    await sleep(250);
  }
  const cat = stuck ? null : await drop(state.categoryId); // the category waits for its channels
  if (!cat || (!cat.ok && cat.status !== 404)) {
    return `Couldn't delete all of **${state.name || catName}** (${stuck ? `${stuck} channel${stuck === 1 ? "" : "s"}` : "the category"} left). Check the bot has Manage Channels, then run \`action:Remove\` again.`;
  }
  delete all.weeks[w.key];
  if (!(await saveState(lg.id, all))) return "Deleted the channels, but couldn't save that. Run `action:Remove` again.";
  return `Deleted **${state.name || catName}** and its ${removed} game channel${removed === 1 ? "" : "s"}. Other weeks are untouched.`;
}

/** Category names for the weeks that have one, oldest first. */
export function listGameWeeks(all: GameChannels): string[] {
  return Object.entries(all.weeks).filter(([, v]) => !v.closedAt).sort(([a], [b]) => rank(a) - rank(b)).map(([k, v]) => v.name || k);
}
