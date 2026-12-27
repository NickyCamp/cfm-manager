// /cpugame's check (Nick): once a marked game is final, the game audit's findings for the marked user's side are
// posted in the game's channel (before it closes) and in #game-audits, whether or not automatic audit posts are on.
// A finding posts once in each place (its key is kept on the mark). Run by the box score pass (gameFinals.ts), and by
// /cpugame itself for a game that's already final. It never throws: a failure here costs only these posts.
import { auditGames, findingGames } from "@/lib/league/audit";
import { findingKey } from "@/lib/league/auditKeys";
import { cpuGamesFor, type CpuGame, type CpuGames, type CpuNote } from "@/lib/league/cpuGames";
import { weekTitle } from "@/lib/league/derive";
import { rulesFrom, unreadableRules } from "@/lib/league/rules";
import { eaSimmedOf } from "@/lib/league/simSeen";
import type { LeagueData } from "@/lib/league/types";
import { updateLeagueSettings } from "@/lib/leagueSettings";
import type { Message } from "./api";
import type { AuditChannelsState } from "./auditChannels";
import { newMessages } from "./autoAudit";
import type { GameChannels } from "./gameChannels";
import { discordOf, leagueBySlugStrict, type LinkedLeague } from "./links";
import { withLeagueLock } from "./lock";
import { dc, isGone, withMaxWait } from "./rest";

const APP_URL = (process.env.APP_URL || "https://cfm-manager-delta.vercel.app").replace(/\/$/, "");
/** The same cap as the box score pass: a longer Discord rate limit fails the call, and the next run tries again. */
const WAIT_CAP_MS = 10_000;

/** ok false: something is still owed, so try again before the next sync. `log` goes into the sync's report, which is
 *  public: team abbreviations only, no names or ids. */
export type CpuCheckResult = { ok: boolean; log: string[] };

/** The game's channel this season, if it's still open. */
export function openGameChannel(state: GameChannels, year: number, gameId: number): string | null {
  for (const [key, wk] of Object.entries(state.weeks)) {
    if (Number(key.split(":")[0]) !== year || wk.closedAt) continue;
    const gc = wk.games[String(gameId)];
    if (gc && !gc.closedAt) return gc.channelId;
  }
  return null;
}

type Posts = { channel?: string[]; audit?: string[]; note?: CpuNote; card?: boolean };

/** Adds what was just posted to the mark. A mark since moved to the other team is left alone. False: it didn't save. */
export async function recordCpuPosts(leagueId: string, year: number, gameId: number, team: number, add: Posts): Promise<boolean> {
  try {
    const r = await updateLeagueSettings(leagueId, (s) => {
      const cur = cpuGamesFor(s, year)[String(gameId)];
      if (!cur || cur.team !== team) return null;
      const all = { ...(s.cpuGames as CpuGames) };
      const had = cur.posted ?? {};
      const note = add.note ?? had.note;
      all[String(year)] = { ...all[String(year)], [String(gameId)]: {
        ...cur,
        ...(add.card ? { card: true } : {}),
        posted: { channel: [...new Set([...(had.channel ?? []), ...(add.channel ?? [])])], audit: [...new Set([...(had.audit ?? []), ...(add.audit ?? [])])], ...(note ? { note } : {}) },
      } };
      s.cpuGames = all;
      return s;
    });
    if (!r.ok) console.error("vs-CPU posts not recorded", leagueId, r.error);
    return r.ok;
  } catch (e) {
    console.error("vs-CPU posts not recorded", leagueId, (e as Error).message);
    return false;
  }
}

async function send(channelId: string, msg: Message): Promise<"sent" | "gone" | "failed"> {
  try {
    const r = await dc("POST", `/channels/${channelId}/messages`, msg);
    if (r.ok) return "sent";
    console.error("vs-CPU post refused", channelId, r.status);
    return isGone(r) ? "gone" : "failed";
  } catch (e) {
    console.error("vs-CPU post failed", channelId, (e as Error).message);
    return "failed";
  }
}

/** The league's saved #game-audits. Never makes one: that's /audit and /auditchannels. */
async function auditsChannel(lg: LinkedLeague): Promise<{ id: string } | "missing" | "failed"> {
  const guildId = discordOf(lg)?.guildId;
  const id = (lg.settings?.auditChannels as AuditChannelsState | undefined)?.channels?.games;
  if (!id || !guildId) return "missing";
  const r = await dc("GET", `/channels/${id}`);
  if (r.ok) return String(r.data.guild_id) === guildId ? { id } : "missing";
  return isGone(r) ? "missing" : "failed";
}

/** One marked game. False: something is still owed. */
async function checkGame(lg: LinkedLeague, d: LeagueData, state: GameChannels, gameId: number, mark: CpuGame, log: string[]): Promise<boolean> {
  const g = d.games.find((x) => x.id === gameId && x.stage === 1);
  if (!g?.final) return true;
  const away = d.teams.find((t) => t.id === g.away), home = d.teams.find((t) => t.id === g.home);
  const team = [away, home].find((t) => t?.id === mark.team);
  if (!away || !home || !team) return true;
  const year = d.season.year;
  const posted = mark.posted ?? {};
  const record = (add: Posts) => recordCpuPosts(lg.id, year, g.id, team.id, add);
  const where = `${weekTitle(d, g.stage, g.week)}: ${away.abbr} @ ${home.abbr}`;
  const who = `<@${mark.user}> (${team.abbr})`;
  let channel = openGameChannel(state, year, g.id);
  const rules = rulesFrom(lg.settings).rules;

  const ea = eaSimmedOf(g);
  const note: CpuNote | null = g.week >= 18 && !rules.games.includePlayoffs ? "playoffs" : ea === true ? "simmed" : ea == null ? "unknown" : null;
  if (note) {
    if (!channel || posted.note === note) return true;
    const why = note === "playoffs" ? "this league's game audit leaves playoff games out, so nothing was checked."
      : note === "simmed" ? "EA reports this game as simmed, so there was nothing to check."
        : "EA hasn't said whether this game was played or simmed, so it wasn't checked.";
    const r = await send(channel, { content: `vs-CPU check for ${who}: ${why}`, allowed_mentions: { parse: [] } });
    if (r !== "sent") return r === "gone";
    log.push(`vs-CPU check ${where}: ${note === "simmed" ? "EA says simmed" : note === "unknown" ? "EA didn't say if it was played" : "playoffs aren't audited"}`);
    return record({ note });
  }

  const findings = auditGames(d, rules, undefined, new Map([[g.id, team.id]])).findings.filter((f) => findingGames.get(f) === g.id && f.team === team.id);
  const keys = findings.map((f) => findingKey("games", f, team.abbr));

  if (!findings.length) {
    if (!channel || posted.note === "clean" || posted.channel?.length) return true;
    // no stat lines for that side: the game's numbers aren't in, so "no violations" can't be said yet
    if (!d.lines.some((l) => l.g === g.id && l.t === team.id)) { log.push(`vs-CPU check ${where}: no stats for ${team.abbr} yet`); return true; }
    const r = await send(channel, { content: `✅ vs-CPU check: no violations for ${who}.`, allowed_mentions: { parse: [] } });
    if (r !== "sent") return r === "gone";
    log.push(`vs-CPU check ${where}: no violations`);
    return record({ note: "clean" });
  }

  const heading = `🎮 **vs-CPU check** · ${where} · <@${mark.user}> playing the CPU as **${team.abbr}**`;
  const o = { url: (p = "") => `${APP_URL}/l/${lg.slug}${p}`, footer: { text: `${lg.name} · ${year} ${weekTitle(d, g.stage, g.week)}` } };
  /** Posts what this place doesn't have yet, saving after each message. */
  const postIn = async (channelId: string, to: "channel" | "audit", had: string[]): Promise<"done" | "gone" | "failed" | "unsaved"> => {
    const fresh = findings.map((_, i) => i).filter((i) => !had.includes(keys[i]));
    let sent = 0;
    for (const m of newMessages("games", fresh.map((i) => findings[i]), d, o)) {
      const r = await send(channelId, { ...m.message, content: heading });
      if (r !== "sent") return r;
      // unsaved posts repeat on the next run: stop at one
      if (!(await record({ [to]: m.findings.map((i) => keys[fresh[i]]) }))) { log.push(`vs-CPU check ${where}: couldn't save after a post, so no more are posted this run`); return "unsaved"; }
      sent += m.findings.length;
    }
    if (sent) log.push(`vs-CPU check ${where}: ${sent} finding${sent === 1 ? "" : "s"} posted in ${to === "audit" ? "#game-audits" : "the game channel"}`);
    return "done";
  };

  let ok = true;
  if (channel) {
    const r = await postIn(channel, "channel", posted.channel ?? []);
    if (r === "unsaved") return false;
    if (r === "failed") { ok = false; log.push(`vs-CPU check ${where}: couldn't post in the game channel`); }
    if (r === "gone") channel = null;
  }
  if (keys.some((k) => !(posted.audit ?? []).includes(k))) {
    const audits = await auditsChannel(lg);
    if (audits === "missing") log.push(`vs-CPU check ${where}: no #game-audits channel, so ${channel ? "it's in the game channel only" : "nothing could be posted"} (an admin runs /auditchannels)`);
    else if (audits === "failed") { ok = false; log.push(`vs-CPU check ${where}: couldn't reach #game-audits`); }
    else {
      const r = await postIn(audits.id, "audit", posted.audit ?? []);
      if (r === "unsaved") return false;
      if (r === "failed") { ok = false; log.push(`vs-CPU check ${where}: couldn't post in #game-audits`); }
    }
  }
  return ok;
}

/** Every marked game of this season that's final (`only`: just that one). Never throws. */
export async function cpuGameChecks(slug: string, d: LeagueData, state: GameChannels, only?: number): Promise<CpuCheckResult> {
  const log: string[] = [];
  const failed = (why: string): CpuCheckResult => ({ ok: false, log: [...log, `vs-CPU check ${why}`] });
  try {
    const first = await leagueBySlugStrict(slug);
    if (!first || !Object.keys(cpuGamesFor(first.settings, d.season.year)).length) return { ok: true, log };
    return await withMaxWait(WAIT_CAP_MS, () => withLeagueLock(first.id, "cpuGames", failed("is already running; will try again"), async () => {
      const lg = await leagueBySlugStrict(slug);
      if (!lg) return { ok: true, log };
      // without /set's results a forced game could read as played by both users
      if (d.overlaysUnread) return failed("waits: the /set results couldn't be read");
      if (unreadableRules(lg.settings)) return { ok: true, log: [...log, "vs-CPU check skipped: the league's rules couldn't be read"] };
      let ok = true;
      for (const [id, mark] of Object.entries(cpuGamesFor(lg.settings, d.season.year))) {
        if (only != null && Number(id) !== only) continue;
        try {
          if (!(await checkGame(lg, d, state, Number(id), mark, log))) ok = false;
        } catch (e) {
          console.error("vs-CPU check failed", slug, id, (e as Error).message);
          ok = false;
          log.push("vs-CPU check failed for one game; will try again");
        }
      }
      return { ok, log };
    }));
  } catch (e) {
    console.error("vs-CPU checks failed", slug, (e as Error).message);
    return failed("couldn't run; will try again");
  }
}
