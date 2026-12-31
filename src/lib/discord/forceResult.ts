// /set (Nick, 2026-11-19): admins force a result on a game from the game channel categories.
//   /set force game:<game channel> result:<Force Win | Force Loss | Force Sim> [team] [activity]
// activity (Nick, 2026-11-19): the team whose user gets credit for the game as played, not missed.
//   /set sim game:<game channel> (Nick, 2026-11-24): shortcut for a Force Sim with no activity, so both users get a miss.
//   /set remove game:<a forced game>
// A forced game is stored in leagues.settings.forcedGames[year][gameId]. getLeagueData overlays it
// (game.simmed = true, game.forced), so the site shows it as simmed, /audit games leaves it out
// like any simmed game, and its game and prop markets close and settle void (every stake back).
// The game's channel is renamed (e.g. eagles-at-saints-force-win-eagles) and gets a note.
import { getLeagueData, forgetLeagueData } from "@/lib/league/load";
import { weekTitle } from "@/lib/league/derive";
import { marketBook } from "@/lib/league/markets";
import type { Game, LeagueData, Team } from "@/lib/league/types";
import { cpuGamesFor, removeCpuMark } from "@/lib/league/cpuGames";
import { updateLeagueSettings } from "@/lib/leagueSettings";
import { settleFinished } from "@/lib/marketStore";
import { bookKey, ticketsConfig } from "@/lib/tickets";
import { readGameChannels } from "./gameChannels";
import type { LinkedLeague } from "./links";
import { dc } from "./rest";
import { activityAfterForce, activityTeams, gameRule } from "./activity";

// "dc" (/set disconnect, Nick 2026-11-19): the game disconnected and the users won't replay it, so both
// get a game played even if it sims. Its bets are voided like a force's (Nick: "Disconnects should also void
// bets"); the result shown is EA's, and it isn't marked simmed by the bot.
// "played" (/set played, Nick 2026-11-22): EA never said whether the game was played or simmed (it finished
// after the last sync but before the advance), but both users played it. It counts as played everywhere
// (activity, audits); bets stand, the result is EA's, and the channel keeps its name.
type ForceKind = "win" | "loss" | "sim" | "dc" | "played";
type ForcedGame = { kind: ForceKind; team?: number; activity?: number | number[]; by: string; at: string };
/** settings.forcedGames: season → game id → the forced result. */
export type ForcedGames = Record<string, Record<string, ForcedGame>>;

const KIND_LABEL: Record<ForceKind, string> = { win: "Force Win", loss: "Force Loss", sim: "Force Sim", dc: "Disconnect", played: "Played" };
const slugName = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, "");

function forcedFor(settings: Record<string, unknown> | null | undefined, year: number): Record<string, ForcedGame> {
  return ((settings?.forcedGames as ForcedGames | undefined) || {})[String(year)] || {};
}

/** "eagles-at-saints", plus "-force-win-eagles" / "-force-loss-saints" / "-force-sim" when forced. */
function channelNameFor(a: Team, h: Team, f?: { kind: ForceKind; team?: number }): string {
  const base = slugName(`${a.name}-at-${h.name}`);
  if (!f || f.kind === "played") return base.slice(0, 100);
  const who = f.team === a.id ? a : f.team === h.id ? h : undefined;
  // disconnect winner (Nick, 2026-11-22): eagles-at-saints-disconnect-win-eagles
  if (f.kind === "dc") return `${base}-disconnect${who ? `-win-${slugName(who.name)}` : ""}`.slice(0, 100);
  return `${base}-force-${f.kind}${f.kind !== "sim" && who ? `-${slugName(who.name)}` : ""}`.slice(0, 100);
}

function describeForce(d: LeagueData, f: { kind: ForceKind; team?: number; activity?: number | number[] }): string {
  const t = d.teams.find((x) => x.id === f.team);
  if (f.kind === "dc") return `Disconnect (both users played)${t ? `, winner set: ${t.city} ${t.name}` : ""}`;
  if (f.kind === "played") return "Played (both users)";
  const act = activityTeams(f).map((id) => d.teams.find((x) => x.id === id)?.abbr ?? "?");
  return `${f.kind === "sim" ? "Force Sim" : `${KIND_LABEL[f.kind]}: ${t ? `${t.city} ${t.name}` : "?"}`}${act.length ? ` (activity: ${act.join(" + ")})` : ""}`;
}

const teamOf = (d: LeagueData, id: number) => d.teams.find((t) => t.id === id);

type Pick = { g: Game; channelId: string | null; category: string };
/** The games /set can pick: every game with a channel in the game channel categories (any week built
 *  with /gamechannels, newest week first). Only if there are none, this week's games without channels.
 *  (Nick, 2026-11-19: it showed nothing when the league had moved past the current week's games.) */
export function candidates(lg: LinkedLeague, d: LeagueData): Pick[] {
  const byId = new Map(d.games.map((g) => [String(g.id), g]));
  const weeks = Object.entries(readGameChannels(lg.settings?.gameChannels).weeks)
    .sort(([a], [b]) => b.localeCompare(a, undefined, { numeric: true }));
  const out: Pick[] = [];
  for (const [key, wk] of weeks) {
    for (const [id, gc] of Object.entries(wk.games)) {
      const g = byId.get(id);
      if (g && g.home && g.away) out.push({ g, channelId: gc.closedAt ? null : gc.channelId, category: wk.name || `${key.split(":")[0]} - ${weekTitle(d, g.stage, g.week)}` });
    }
  }
  if (out.length) return out;
  return d.games.filter((g) => g.stage === 1 && g.stage === d.season.stage && g.week === d.season.week && g.home && g.away)
    .map((g) => ({ g, channelId: null, category: `${d.season.year} - ${weekTitle(d, g.stage, g.week)}` }));
}

/** The game whose channel this is (a /gamechannels channel), if any. */
export function gameOfChannel(lg: LinkedLeague, d: LeagueData, channelId: string | undefined) {
  if (!channelId) return undefined;
  return candidates(lg, d).find((x) => x.channelId === channelId)?.g;
}

/** Autocomplete for /set: `game` lists this week's games (only forced ones for remove); `team` the picked game's two teams. */
export function setChoices(lg: LinkedLeague, d: LeagueData, sub: string | undefined, focused: string, q: string, gameValue: unknown): { name: string; value: string }[] {
  const forced = forcedFor(lg.settings, d.season.year);
  const n = norm(q);
  if (focused === "team" || focused === "activity" || focused === "winner") {
    const g = d.games.find((x) => String(x.id) === String(gameValue ?? ""));
    if (!g) return [];
    const two = [g.away, g.home].map((id) => teamOf(d, id)).filter((t): t is Team => Boolean(t))
      .map((t) => ({ name: `${t.city} ${t.name} (${t.abbr})${focused === "activity" ? ` · ${t.user || "CPU"}` : ""}`, value: t.abbr }));
    // activity: "Both teams" too, e.g. a game both users played that EA didn't report before the advance
    const all = focused === "activity" ? [...two, { name: "Both teams (both users played)", value: "both" }] : two;
    return all.filter((x) => !n || norm(x.name).includes(n));
  }
  const marked = cpuGamesFor(lg.settings, d.season.year);
  return candidates(lg, d)
    .filter(({ g }) => sub !== "remove" || forced[String(g.id)] || marked[String(g.id)])
    .map(({ g, channelId, category }) => {
      const a = teamOf(d, g.away)!, h = teamOf(d, g.home)!;
      const f = forced[String(g.id)];
      const ch = channelId ? `#${channelNameFor(a, h, f)}` : `${a.name} at ${h.name} (no channel)`;
      return { name: `${category} · ${ch}${f ? ` · ${describeForce(d, f)}` : ""}`.slice(0, 100), value: String(g.id), key: `${a.city} ${a.name} ${a.abbr} ${h.city} ${h.name} ${h.abbr}` };
    })
    .filter((x) => !n || norm(x.key + x.name).includes(n))
    .slice(0, 25)
    .map(({ name, value }) => ({ name, value }));
}

/** The `game` box for /set, without loading the league data file (Nick, 2026-11-20: the Week 1 game channels
 *  didn't show up). Discord gives autocomplete 3 seconds and a cold data load can take longer, which left the
 *  list empty. This reads only the saved game channel categories and the server's channel names (one Discord
 *  call), so it answers fast and lists every channel that exists. setForce still checks the pick against the
 *  league data when the command runs. */
export async function setGameChoicesFast(lg: LinkedLeague, sub: string | undefined, q: string): Promise<{ name: string; value: string }[] | null> {
  const weeks = Object.entries(readGameChannels(lg.settings?.gameChannels).weeks)
    .sort(([a], [b]) => b.localeCompare(a, undefined, { numeric: true }));
  if (!weeks.length) return null; // no categories: the slow path offers this week's games
  const guildId = (lg.settings?.discord as { guildId?: string } | undefined)?.guildId;
  const names = new Map<string, string>();
  if (guildId) {
    const r = await dc("GET", `/guilds/${guildId}/channels`).catch(() => null);
    if (r?.ok && Array.isArray(r.data)) for (const c of r.data as unknown as { id: string; name: string }[]) names.set(String(c.id), c.name);
  }
  const n = norm(q);
  const out: { name: string; value: string }[] = [];
  for (const [key, wk] of weeks) {
    const forced = forcedFor(lg.settings, Number(key.split(":")[0]));
    const marked = cpuGamesFor(lg.settings, Number(key.split(":")[0]));
    for (const [id, gc] of Object.entries(wk.games)) {
      if (sub === "remove" && !forced[id] && !marked[id]) continue;
      // closed 12 hours after its box score (gameFinals.ts): still pickable, e.g. to credit activity
      if (gc.closedAt) {
        const label = `${wk.name || key} · ${gc.closedName ? `#${gc.closedName}` : `game ${id}`} (closed)`.slice(0, 100);
        if (!n || norm(label).includes(n)) out.push({ name: label, value: id });
        continue;
      }
      if (names.size && !names.has(gc.channelId)) continue; // channel was deleted in Discord
      const ch = names.get(gc.channelId);
      const label = `${wk.name || key} · ${ch ? `#${ch}` : `game ${id}`}`.slice(0, 100);
      if (n && !norm(label).includes(n)) continue;
      out.push({ name: label, value: id });
    }
  }
  return out.slice(0, 25);
}

/** One rename attempt. Discord allows about 2 renames per channel every 10 minutes; on that limit, say so
 *  instead of waiting it out (running /set again later renames it). */
export async function rename(channelId: string, name: string, reason = "/set"): Promise<"ok" | "same" | "limited" | "gone" | "failed"> {
  const cur = await dc("GET", `/channels/${channelId}`);
  if (!cur.ok) return cur.status === 404 || cur.status === 403 ? "gone" : "failed";
  if (cur.data.name === name) return "same";
  const res = await fetch(`https://discord.com/api/v10/channels/${channelId}`, {
    method: "PATCH",
    headers: { authorization: `Bot ${process.env.DISCORD_BOT_TOKEN}`, "content-type": "application/json", "x-audit-log-reason": reason },
    body: JSON.stringify({ name }),
    signal: AbortSignal.timeout(10_000),
  }).catch(() => null);
  if (!res) return "failed";
  if (res.status === 429) return "limited";
  return res.ok ? "ok" : "failed";
}

const renameNote = (r: Awaited<ReturnType<typeof rename>>, ch: string, name: string) =>
  r === "ok" ? ` Renamed <#${ch}> to **${name}**.`
    : r === "same" ? ""
      : r === "limited" ? ` Discord only lets a channel be renamed twice every 10 minutes, so <#${ch}> keeps its old name for now; run the same /set again in a few minutes to rename it.`
        : r === "gone" ? " Its game channel is gone, so nothing was renamed."
          : ` Couldn't rename <#${ch}> (Discord error); run the same /set again in a minute.`;

/** Void the forced game's bets right away instead of waiting for the next sync. */
async function settleNow(lg: LinkedLeague): Promise<void> {
  forgetLeagueData(lg.slug);
  const d = await getLeagueData(lg.slug);
  if (!d) return;
  const cfg = await ticketsConfig(lg.slug).catch(() => null);
  await settleFinished(lg.id, bookKey(d.season.year, Boolean(cfg)), d, marketBook(d), Boolean(cfg)).catch((e) => console.error("settle after /set", (e as Error).message));
}

const NOT_SAVED = "Couldn't save that. Nothing was changed. Try again.";

/** activityAfterForce's answer without the playoff rule's note, where the reply already says it: its other notes are kept. */
const afterNote = (reply: string, note: string, after: string) => (note && after === note && reply.includes(note.trim()) ? "" : after);

/** False: the save failed, so the caller renames, posts and settles nothing. */
async function saveForced(lg: LinkedLeague, year: number, gameId: number, f: ForcedGame | null): Promise<boolean> {
  const r = await updateLeagueSettings(lg.id, (settings) => {
    const all = { ...((settings.forcedGames as ForcedGames | undefined) || {}) };
    const yr = { ...(all[String(year)] || {}) };
    if (f) yr[String(gameId)] = f; else delete yr[String(gameId)];
    if (Object.keys(yr).length) all[String(year)] = yr; else delete all[String(year)];
    if (Object.keys(all).length) settings.forcedGames = all; else delete settings.forcedGames;
    // /set remove takes a /cpugame mark off with it (Nick)
    if (!f) removeCpuMark(settings, year, gameId);
    return settings;
  });
  if (!r.ok) { console.error("/set not saved", lg.slug, r.error); return false; }
  forgetLeagueData(lg.slug, { changed: true });
  return true;
}

export async function setForce(lg: LinkedLeague, d: LeagueData, a: { game: unknown; kind: unknown; team: unknown; activity?: unknown; by: string }): Promise<string> {
  const pick = candidates(lg, d).find((x) => String(x.g.id) === String(a.game ?? ""));
  if (!pick) return "Pick a game from the list (it shows the games in your game channel categories; build one with /gamechannels).";
  const g = pick.g;
  const kind = String(a.kind ?? "") as ForceKind;
  if (!(kind in KIND_LABEL)) return "Pick Force Win, Force Loss or Force Sim.";
  if (kind === "dc") return setDisconnect(lg, d, pick, a.by, a.team);
  if (kind === "played") return setPlayed(lg, d, pick, a.by);
  const away = teamOf(d, g.away)!, home = teamOf(d, g.home)!;
  let team: Team | undefined;
  if (kind !== "sim") {
    const tv = norm(String(a.team ?? ""));
    if (!tv) return `${KIND_LABEL[kind]} needs a team: pick ${away.name} or ${home.name} in the team box.`;
    team = [away, home].find((t) => [t.abbr, t.name, `${t.city} ${t.name}`].some((x) => norm(x) === tv));
    if (!team) return `Pick ${away.name} or ${home.name}; they're the two teams in that game.`;
  }
  const pickTeam = (v: unknown) => { const n = norm(String(v ?? "")); return n ? [away, home].find((t) => [t.abbr, t.name, `${t.city} ${t.name}`].some((x) => norm(x) === n)) : undefined; };
  let acts: Team[] = [];
  const av = String(a.activity ?? "").trim();
  if (av) {
    if (norm(av) === "both") acts = [away, home];
    else {
      const one = pickTeam(a.activity);
      if (!one) return `For activity, pick ${away.name}, ${home.name} or Both teams.`;
      acts = [one];
    }
  }
  const f: ForcedGame = { kind, team: team?.id, ...(acts.length ? { activity: acts.length === 1 ? acts[0].id : acts.map((t) => t.id) } : {}), by: a.by, at: new Date().toISOString() };
  const label = describeForce(d, f);
  const prev = forcedFor(lg.settings, d.season.year)[String(g.id)];
  // Force Sim with no activity pick (/set sim, Nick 2026-11-24): the game isn't played, both users get a miss
  const userTeams = [away, home].filter((t) => t.user);
  const missWho = userTeams.length ? userTeams.map((t) => `**${t.user}** (${t.abbr})`).join(" and ") : "both users";
  const missLine = kind === "sim" && !acts.length ? ` Activity: a miss for ${missWho.replace(/\*\*/g, "")}.` : "";
  // in the playoffs the league may not count games played, misses or both: what doesn't count isn't said to
  const rule = gameRule(lg.settings, g);
  const off = !rule.played && !rule.missed;
  if (!(await saveForced(lg, d.season.year, g.id, f))) return NOT_SAVED;

  // /cpugame: the marked user's side is still checked, so "no audits" mustn't be said of it
  const vsCpu = kind !== "sim" && cpuGamesFor(lg.settings, d.season.year)[String(g.id)] ? " (except the vs-CPU check set with /cpugame)" : "";
  let note = " This game has no open channel (not made yet, or closed after its box score).";
  const ch = pick.channelId;
  if (ch) {
    const name = channelNameFor(away, home, f);
    note = renameNote(await rename(ch, name), ch, name);
    if (!prev || prev.kind !== f.kind || prev.team !== f.team || JSON.stringify(prev.activity) !== JSON.stringify(f.activity)) {
      const actLine = off ? rule.note : acts.length ? (rule.played ? ` For activity it counts as a game played for ${acts.map((t) => `**${t.city} ${t.name}**${t.user ? ` (${t.user})` : ""}`).join(" and ")}.` : rule.note)
        : kind === "sim" ? (rule.missed ? ` It won't be played: for activity it's a miss for ${missWho}.` : rule.note) : "";
      await dc("POST", `/channels/${ch}/messages`, { content: `⚖️ An admin set **${label}** on this game. It's marked simmed on the site, so it doesn't count for bets (stakes come back) or audits${vsCpu}.${actLine}`, allowed_mentions: { parse: [] } });
    }
  }
  await settleNow(lg);
  const counted = off ? rule.note : acts.length ? (rule.played ? ` Activity: a game played for ${acts.map((t) => `${t.abbr}${t.user ? ` (${t.user})` : ""}`).join(" and ")}.` : rule.note)
    : missLine && !rule.missed ? rule.note : missLine;
  // the tracker's record is kept up either way
  const after = await activityAfterForce(lg.slug, g.id);
  const reply = `**${label}** set on ${d.season.year} ${weekTitle(d, g.stage, g.week)}: ${away.abbr} @ ${home.abbr}. It's marked simmed on the site: its bets are voided (stakes back) and /audit leaves it out${vsCpu}.${counted}${note}`;
  return `${reply}${afterNote(reply, rule.note, after)} Undo with \`/set remove\`.`;
}

/** /set disconnect: both users get a game played; the result stands as EA reports it. Replaces a force on the game.
 *  winner (optional, Nick 2026-11-22): the team the admins set to win in game. Both users still get credit and bets
 *  are still void; it's only for tracking, so it goes in the channel name (eagles-at-saints-disconnect-win-eagles). */
async function setDisconnect(lg: LinkedLeague, d: LeagueData, pick: Pick, by: string, winnerArg?: unknown): Promise<string> {
  const g = pick.g;
  const away = teamOf(d, g.away)!, home = teamOf(d, g.home)!;
  let winner: Team | undefined;
  const wv = norm(String(winnerArg ?? ""));
  if (wv) {
    winner = [away, home].find((t) => [t.abbr, t.name, `${t.city} ${t.name}`].some((x) => norm(x) === wv));
    if (!winner) return `For winner, pick ${away.name} or ${home.name}; they're the two teams in that game.`;
  }
  const f: ForcedGame = { kind: "dc", ...(winner ? { team: winner.id } : {}), by, at: new Date().toISOString() };
  const prev = forcedFor(lg.settings, d.season.year)[String(g.id)];
  if (!(await saveForced(lg, d.season.year, g.id, f))) return NOT_SAVED;
  const users = [away, home].filter((t) => t.user);
  // a disconnect is a game played for both, which the playoffs may not count here
  const rule = gameRule(lg.settings, g);
  const tracking = rule.played ? "for tracking; both users still get credit" : "for tracking";
  const winLine = winner ? ` Winner set in game: **${winner.city} ${winner.name}** (${tracking}).` : "";
  let note = " This game has no open channel (not made yet, or closed after its box score).";
  if (pick.channelId) {
    const name = channelNameFor(away, home, f);
    note = renameNote(await rename(pick.channelId, name), pick.channelId, name);
    if (prev?.kind !== "dc") {
      const credit = !rule.played ? `it won't be replayed.${rule.note}` : `it won't be replayed, so ${users.length ? users.map((t) => `**${t.user}** (${t.abbr})`).join(" and ") : "both users"} get credit for playing it, even if it sims.`;
      await dc("POST", `/channels/${pick.channelId}/messages`, { content: `🔌 An admin marked this game as a **disconnect**: ${credit} Bets on it are voided (stakes come back).${winLine}${prev ? ` (Replaces the ${describeForce(d, prev)}.)` : ""}`, allowed_mentions: { parse: [] } });
    } else if (prev.team !== f.team) {
      await dc("POST", `/channels/${pick.channelId}/messages`, { content: winner ? `🔌 Disconnect winner set: **${winner.city} ${winner.name}** (${tracking}).` : "🔌 Disconnect winner cleared.", allowed_mentions: { parse: [] } });
    }
  }
  await settleNow(lg); // void its bets right away
  const after = await activityAfterForce(lg.slug, g.id);
  const result = !rule.played ? `${rule.note.trim()} Its bets are voided (stakes back).` : "Both users get a game played for activity, even if it sims, and its bets are voided (stakes back).";
  const reply = `**Disconnect** set on ${d.season.year} ${weekTitle(d, g.stage, g.week)}: ${away.abbr} @ ${home.abbr}${winner ? `, winner ${winner.abbr}` : ""}. ${result}${prev && prev.kind !== "dc" ? ` Replaced the ${describeForce(d, prev)}.` : ""}${note}`;
  return `${reply}${afterNote(reply, rule.note, after)} Undo with \`/set remove\`.`;
}

/** /set played: the game was played by both users but EA never said so before the advance (activity showed it
 *  as unknown). Counts as played for both users and for /audit; bets stand (nothing is voided). */
async function setPlayed(lg: LinkedLeague, d: LeagueData, pick: Pick, by: string): Promise<string> {
  const g = pick.g;
  const away = teamOf(d, g.away)!, home = teamOf(d, g.home)!;
  if (!g.final) return `${away.abbr} @ ${home.abbr} isn't final in the last sync yet. Once a sync shows its score, run this again if it still isn't counted as played.`;
  const prev = forcedFor(lg.settings, d.season.year)[String(g.id)];
  if (prev?.kind === "played") return `${away.abbr} @ ${home.abbr} is already marked as played.${await activityAfterForce(lg.slug, g.id)}`;
  const f: ForcedGame = { kind: "played", by, at: new Date().toISOString() };
  if (!(await saveForced(lg, d.season.year, g.id, f))) return NOT_SAVED;
  let note = "";
  if (pick.channelId) {
    if (prev) { const name = channelNameFor(away, home); note = renameNote(await rename(pick.channelId, name), pick.channelId, name); }
    await dc("POST", `/channels/${pick.channelId}/messages`, { content: `✅ An admin marked this game as **played** by both users (EA didn't report it before the advance). Bets on it stand.${prev ? ` (Replaces the ${describeForce(d, prev)}.)` : ""}`, allowed_mentions: { parse: [] } });
  }
  const users = [away, home].filter((t) => t.user).map((t) => `${t.abbr} (${t.user})`);
  const rule = gameRule(lg.settings, g);
  const after = await activityAfterForce(lg.slug, g.id);
  const result = !rule.played ? `/audit includes it; bets stand.${rule.note}` : `It counts as a game played${users.length ? ` for ${users.join(" and ")}` : ""} and /audit includes it; bets stand.`;
  const reply = `**Played** set on ${d.season.year} ${weekTitle(d, g.stage, g.week)}: ${away.abbr} ${g.as} @ ${home.abbr} ${g.hs}. ${result}${prev ? ` Replaced the ${describeForce(d, prev)} (bets it voided stay refunded).` : ""}${note}`;
  return `${reply}${afterNote(reply, rule.note, after)} Undo with \`/set remove\`.`;
}

export async function removeForce(lg: LinkedLeague, d: LeagueData, a: { game: unknown }): Promise<string> {
  const forced = forcedFor(lg.settings, d.season.year);
  const g = d.games.find((x) => String(x.id) === String(a.game ?? ""));
  const f = g ? forced[String(g.id)] : undefined;
  const marked = cpuGamesFor(lg.settings, d.season.year);
  // a /cpugame mark on a game with no force: taken off too (Nick)
  if (g && !f && marked[String(g.id)]) {
    if (!(await saveForced(lg, d.season.year, g.id, null))) return NOT_SAVED;
    return `Removed the /cpugame mark from ${teamOf(d, g.away)?.abbr} @ ${teamOf(d, g.home)?.abbr}; anything it posted stays posted. The game had no force, so nothing else changed.`;
  }
  if (!g || !f) {
    const list = Object.keys(forced).map((id) => d.games.find((x) => String(x.id) === id)).filter((x): x is Game => Boolean(x))
      .map((x) => `${teamOf(d, x.away)?.abbr} @ ${teamOf(d, x.home)?.abbr} (${describeForce(d, forced[String(x.id)])})`);
    return `That game doesn't have a force, disconnect or played mark.${list.length ? ` Forced this season: ${list.join(", ")}.` : ""}`;
  }
  const away = teamOf(d, g.away)!, home = teamOf(d, g.home)!;
  const vsCpu = marked[String(g.id)] ? " The /cpugame mark is cleared too; anything it posted stays." : "";
  if (!(await saveForced(lg, d.season.year, g.id, null))) return NOT_SAVED;
  let note = "";
  const ch = candidates(lg, d).find((x) => x.g.id === g.id)?.channelId || null;
  if (ch) {
    const name = channelNameFor(away, home);
    note = renameNote(await rename(ch, name), ch, name);
    await dc("POST", `/channels/${ch}/messages`, { content: `↩️ An admin removed the **${describeForce(d, f)}** on this game.`, allowed_mentions: { parse: [] } });
  }
  return `Removed **${describeForce(d, f)}** from ${away.abbr} @ ${home.abbr}. The game counts normally again (simmed or played as EA reports it).${vsCpu}${note} Bets already voided stay refunded; new bets can be placed if the game is still open.${await activityAfterForce(lg.slug, g.id)}`;
}
