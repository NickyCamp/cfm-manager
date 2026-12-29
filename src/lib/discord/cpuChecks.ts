// /cpugame's check (Nick): once a marked game is final, the game audit's findings for the marked user's side are
// posted in the game's channel (before it closes) and in #game-audits, whether or not automatic audit posts are on.
// A finding posts once in each place (its key is kept on the mark). Run by the box score pass (gameFinals.ts), and by
// /cpugame itself for a game that's already final. It never throws: a failure here costs only these posts.
//
// It keeps to a time budget, and stops at the first sign Discord is slow or down, so the box score pass it sits in
// still closes channels and saves. A refusal (no permission) is instant, so the other places are still tried.
//
// Alert videos (/alertvideo): findings whose kind has a saved clip post in messages of their own with it, in both places.
// A clip that can't be read in time, or that there's no longer time to upload, is left off; a post with one that Discord
// doesn't take is sent again without it (one that got no answer may have arrived, so it can then show twice).
// After a slow one (a read or post with no answer, rate limited, a Discord outage) the pass tries no more clips. A
// plain refusal (no Attach Files there) or a clip that isn't in storage says nothing about the others.
import { auditGames, findingGames } from "@/lib/league/audit";
import { findingKey } from "@/lib/league/auditKeys";
import { cpuEntry, cpuGamesFor, putCpuEntry, type CpuGame, type CpuNote } from "@/lib/league/cpuGames";
import { weekTitle } from "@/lib/league/derive";
import { rulesFrom, unreadableRules } from "@/lib/league/rules";
import { eaSimmedOf } from "@/lib/league/simSeen";
import type { LeagueData } from "@/lib/league/types";
import { updateLeagueSettings } from "@/lib/leagueSettings";
import type { AlertEvent, FileUpload, Message } from "./api";
import type { AuditChannelsState } from "./auditChannels";
import { alertMessages, type Posted } from "./autoAudit";
import type { GameChannels } from "./gameChannels";
import { discordOf, leagueBySlugStrict, loadAlertVideo, type LinkedLeague } from "./links";
import { withLeagueLock } from "./lock";
import { dc, dcWithFiles, withMaxWait } from "./rest";

const APP_URL = (process.env.APP_URL || "https://cfm-manager-delta.vercel.app").replace(/\/$/, "");
/** The same cap as the box score pass: a longer Discord rate limit fails the call, and the next run tries again. */
const WAIT_CAP_MS = 10_000;
/** The longest one pass keeps starting posts. */
export const CPU_BUDGET_MS = 30_000;
/** The longest a saved clip may take to read. */
export const CLIP_LOAD_MS = 8_000;
/** What has to be left of the pass to upload a clip: the 15 s dc gives a post, and a little to send it again without. */
const CLIP_ROOM_MS = 17_000;

/** ok false: something is still owed, so try again before the next sync. `log` goes into the sync's report, which is
 *  public: team abbreviations only, no names or ids. `said`: what became of the game asked for, for /cpugame's reply. */
export type CpuCheckResult = { ok: boolean; log: string[]; said: string };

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

/** Adds what was just posted to the game's entry. The keys are kept whoever is marked by now (they name a team); the
 *  note and the rules post only while it's still `who`. False: it didn't save. */
export async function recordCpuPosts(leagueId: string, year: number, gameId: number, who: { team: number; user: string }, add: Posts): Promise<boolean> {
  try {
    const r = await updateLeagueSettings(leagueId, (s) => {
      const cur = cpuEntry(s, year, gameId);
      if (!cur) return null;
      const same = !cur.removed && cur.team === who.team && cur.user === who.user;
      const had = cur.posted ?? {};
      const note = (same ? add.note : undefined) ?? had.note;
      return putCpuEntry(s, year, gameId, {
        ...cur,
        ...(same && add.card ? { card: true } : {}),
        posted: { channel: [...new Set([...(had.channel ?? []), ...(add.channel ?? [])])], audit: [...new Set([...(had.audit ?? []), ...(add.audit ?? [])])], ...(note ? { note } : {}) },
      });
    });
    if (!r.ok) console.error("vs-CPU posts not recorded", leagueId, r.error);
    return r.ok;
  } catch (e) {
    console.error("vs-CPU posts not recorded", leagueId, (e as Error).message);
    return false;
  }
}

/** A call Discord didn't take. `down`: it's slow or broken (not a plain refusal), so the pass stops. */
type Failed = { why: string; down: boolean };
const NO_ANSWER: Failed = { why: "Discord didn't answer", down: true };
const refused = (status: number): Failed => ({
  why: status === 403 ? "Discord 403: the bot needs View Channel and Send Messages there" : `Discord ${status}`,
  down: !status || status === 429 || status >= 500,
});

/** `file`: an alert video. `dropped`: it didn't go up (with that status; 0: no answer), so the message was sent again
 *  without it, which worked or didn't (`sent`). */
async function send(channelId: string, msg: Message, file?: FileUpload | null, dropped?: (status: number, sent: boolean) => void): Promise<"sent" | "gone" | Failed> {
  const path = `/channels/${channelId}/messages`;
  try {
    let r: { ok: boolean; status: number };
    if (file) {
      // refused or timed out, it's sent again without the clip; status 0: no answer
      const sent = await dcWithFiles("POST", path, msg, [file], () => msg);
      if (sent.linked) dropped?.(sent.refusal ?? 0, sent.ok);
      r = sent;
    } else r = await dc("POST", path, msg);
    if (r.ok) return "sent";
    console.error("vs-CPU post refused", channelId, r.status);
    return r.status === 404 ? "gone" : r.status ? refused(r.status) : NO_ANSWER;
  } catch (e) {
    console.error("vs-CPU post failed", channelId, (e as Error).message);
    return NO_ANSWER;
  }
}

const NO_MORE_CLIPS = "vs-CPU check: no more videos are tried this pass";
const say = (run: Run, line: string) => { if (!run.log.includes(line)) run.log.push(line); };
const noTime = (run: Run, event: AlertEvent): null => { say(run, `vs-CPU check: not enough time left for the ${event} video, so it's posted without it`); return null; };

/** The saved clip for `event`, read once a pass; null: post without one. */
async function clipFor(run: Run, event: AlertEvent): Promise<FileUpload | null> {
  const v = discordOf(run.lg)?.videos?.[event];
  if (!v?.path) return null;
  if (run.noClips) { say(run, NO_MORE_CLIPS); return null; }
  const room = () => run.deadline - Date.now() - CLIP_ROOM_MS;
  let file = run.clips.get(v.path);
  if (!file) {
    const ms = Math.min(run.clipMs, room());
    if (ms <= 0) return noTime(run, event);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("timed out")), ms); });
    file = Promise.race([loadAlertVideo(v), late]).then(
      (f) => f ?? noClip(run, event, "couldn't be read from storage", false),
      (e: Error) => { console.error("vs-CPU: couldn't read a video", v.path, e.message); return noClip(run, event, "couldn't be read from storage"); },
    ).finally(() => clearTimeout(timer));
    run.clips.set(v.path, file);
  }
  const clip = await file;
  // reading it may have used the time an upload needs
  return clip && room() < 0 ? noTime(run, event) : clip;
}
function noClip(run: Run, event: AlertEvent, why: string, slow = true): null {
  run.noClips ||= slow;
  run.log.push(`vs-CPU check: the ${event} video ${why}, so it's posted without it`);
  return null;
}

/** The league's saved #game-audits. Never makes one: that's /audit and /auditchannels. */
async function auditsChannel(lg: LinkedLeague): Promise<{ id: string } | "missing" | Failed> {
  const guildId = discordOf(lg)?.guildId;
  const id = (lg.settings?.auditChannels as AuditChannelsState | undefined)?.channels?.games;
  if (!id || !guildId) return "missing";
  try {
    const r = await dc("GET", `/channels/${id}`);
    if (r.ok) return String(r.data.guild_id) === guildId ? { id } : "missing";
    return r.status === 404 ? "missing" : refused(r.status);
  } catch (e) {
    console.error("vs-CPU: couldn't look up #game-audits", id, (e as Error).message);
    return NO_ANSWER;
  }
}

type Run = {
  lg: LinkedLeague; d: LeagueData; state: GameChannels; log: string[]; deadline: number; stop: boolean;
  clips: Map<string, Promise<FileUpload | null>>; clipMs: number; noClips: boolean;
};
type Checked = { ok: boolean; said: string };

const late = (run: Run) => Date.now() >= run.deadline;
const OUT_OF_TIME = "vs-CPU check: out of time, so the rest waits for the next run";
function outOfTime(run: Run) {
  run.stop = true;
  if (!run.log.includes(OUT_OF_TIME)) run.log.push(OUT_OF_TIME);
}

/** False: a game the league hasn't got to. In the regular season and playoffs one of a later week can't have been
 *  played, so a final there is left over from last season. */
export const reached = (d: LeagueData, g: { week: number }) => d.season.stage !== 1 || g.week <= d.season.week;

/** One marked game. */
async function checkGame(run: Run, gameId: number, mark: CpuGame): Promise<Checked> {
  const { lg, d, state, log } = run;
  const g = d.games.find((x) => x.id === gameId && x.stage === 1);
  if (!g?.final || !reached(d, g)) return { ok: true, said: "It isn't final yet, so there's nothing to check." };
  const away = d.teams.find((t) => t.id === g.away), home = d.teams.find((t) => t.id === g.home);
  const team = [away, home].find((t) => t?.id === mark.team);
  if (!away || !home || !team) return { ok: true, said: "The marked team isn't in this game, so nothing was checked." };
  const year = d.season.year;
  const posted = mark.posted ?? {};
  const record = (add: Posts) => recordCpuPosts(lg.id, year, g.id, mark, add);
  const where = `${weekTitle(d, g.stage, g.week)}: ${away.abbr} @ ${home.abbr}`;
  const who = `<@${mark.user}> (${team.abbr})`;
  const rules = rulesFrom(lg.settings).rules;
  let channel = openGameChannel(state, year, g.id);
  const unsaved = () => {
    run.stop = true;
    log.push(`vs-CPU check ${where}: couldn't save after a post, so no more are posted this run`);
  };

  /** A one-line answer, in the game channel only. Nothing more is owed for this game once it's up, saved or not: asking
   *  the cron to try again would repeat it every 15 minutes while saves fail. */
  const line = async (note: CpuNote, content: string, outcome: string, logged: string): Promise<Checked> => {
    if (posted.note === note) return { ok: true, said: outcome };
    if (!channel) return { ok: true, said: `${outcome} Nothing was posted (this game has no open channel).` };
    if (late(run)) { outOfTime(run); return { ok: false, said: `${outcome} It isn't posted yet.` }; }
    const r = await send(channel, { content, allowed_mentions: { parse: [] } });
    if (r === "gone") return { ok: true, said: `${outcome} Nothing was posted (the game channel is gone).` };
    if (r !== "sent") {
      run.stop ||= r.down;
      log.push(`vs-CPU check ${where}: couldn't post in the game channel (${r.why})`);
      return { ok: false, said: `${outcome} That couldn't be posted in the game channel (${r.why}).` };
    }
    log.push(`vs-CPU check ${where}: ${logged}`);
    if (!(await record({ note }))) unsaved();
    return { ok: true, said: `${outcome} Posted that in the game channel.` };
  };

  const ea = eaSimmedOf(g);
  if (ea !== false) {
    const why = ea ? "EA reports this game as simmed, so there was nothing to check." : "EA hasn't said whether this game was played or simmed, so it wasn't checked.";
    return line(ea ? "simmed" : "unknown", `vs-CPU check for ${who}: ${why}`, why, ea ? "EA says simmed" : "EA didn't say if it was played");
  }

  const findings = auditGames(d, rules, undefined, new Map([[g.id, team.id]])).findings.filter((f) => findingGames.get(f) === g.id && f.team === team.id);
  const keys = findings.map((f) => findingKey("games", f, team.abbr));

  if (!findings.length) {
    // no stat lines for that side: the game's numbers aren't in, so "no violations" can't be said yet
    if (!d.lines.some((l) => l.g === g.id && l.t === team.id)) {
      log.push(`vs-CPU check ${where}: no stats for ${team.abbr} yet`);
      return { ok: true, said: `Not checked yet: there are no stats for ${team.abbr} yet.` };
    }
    if (posted.note === "found") return { ok: true, said: "Checked: no violations now. What was posted before stays." };
    return line("clean", `✅ vs-CPU check: no violations for ${who}.`, "Checked: no violations.", "no violations");
  }

  const heading = `🎮 **vs-CPU check** · ${where} · <@${mark.user}> playing the CPU as **${team.abbr}**`;
  const o = { url: (p = "") => `${APP_URL}/l/${lg.slug}${p}`, footer: { text: `${lg.name} · ${year} ${weekTitle(d, g.stage, g.week)}` } };
  const count = (n: number) => `${n} finding${n === 1 ? "" : "s"}`;
  let ok = true;
  /** What became of each place, for the reply. */
  const outcome: string[] = [];

  /** Posts what a place doesn't have yet, saving after each message. */
  const postIn = async (channelId: string, to: "channel" | "audit", had: Set<string>): Promise<"gone" | void> => {
    const name = to === "audit" ? "#game-audits" : "the game channel";
    const fresh = findings.map((_, i) => i).filter((i) => !had.has(keys[i]));
    if (!fresh.length) { outcome.push(`Already in ${name}.`); return; }
    let sent = 0;
    const done = () => {
      if (!sent) return;
      log.push(`vs-CPU check ${where}: ${count(sent)} posted in ${name}`);
      outcome.push(sent === fresh.length ? `Posted in ${name}.` : `Only ${sent} of ${fresh.length} posted in ${name} so far.`);
    };
    for (const m of alertMessages("games", fresh.map((i) => findings[i]), d, o, (e) => Boolean(discordOf(lg)?.videos?.[e]?.path))) {
      if (late(run)) { outOfTime(run); ok = false; done(); if (!sent) outcome.push(`Not posted in ${name} yet.`); return; }
      const file = m.event ? await clipFor(run, m.event) : null;
      const r = await send(channelId, { ...m.message, content: heading }, file, (status, ok) => {
        run.noClips ||= !status || status === 429 || status >= 500;
        log.push(`vs-CPU check ${where}: ${name}: the ${m.event} video post ${status ? `failed (Discord ${status})` : "may not have gone up (no answer)"}; ${ok ? "sent without the video" : "sending without the video failed too"}. If this repeats, the bot owner runs /removealertvideo.`);
      });
      if (r === "gone") { done(); return "gone"; }
      if (r !== "sent") {
        ok = false;
        run.stop ||= r.down;
        done();
        log.push(`vs-CPU check ${where}: couldn't post in ${name} (${r.why})`);
        outcome.push(`Couldn't post in ${name} (${r.why}).`);
        return;
      }
      // unsaved posts repeat on the next run: stop at one
      const saved = await record({ [to]: m.findings.map((i) => keys[fresh[i]]), ...(to === "channel" ? { note: "found" as const } : {}) });
      sent += m.findings.length;
      if (!saved) { ok = false; unsaved(); done(); return; }
    }
    done();
  };

  if (channel && (await postIn(channel, "channel", new Set(posted.channel ?? []))) === "gone") channel = null;
  if (!channel) outcome.push("This game has no open channel.");

  if (!run.stop) {
    // what the automatic audit posted (the game was audited as a normal one before it was marked) isn't posted again
    const auto = (lg.settings?.auditPosted as Posted | undefined)?.games;
    const theirs = auto?.season === year && Array.isArray(auto.keys) ? new Set(auto.keys) : new Set<string>();
    const had = new Set(posted.audit ?? []);
    const found = keys.filter((k) => theirs.has(k) && !had.has(k));
    if (found.length) {
      found.forEach((k) => had.add(k));
      log.push(`vs-CPU check ${where}: ${count(found.length)} already in #game-audits from the automatic audit`);
      if (!(await record({ audit: found }))) { unsaved(); ok = false; }
    }
    if (run.stop) { /* a save just failed */ }
    else if (keys.every((k) => had.has(k))) outcome.push("Already in #game-audits.");
    else {
      const audits = await auditsChannel(lg);
      const missing = () => {
        log.push(`vs-CPU check ${where}: no #game-audits channel, so ${channel ? "it's in the game channel only" : "nothing could be posted"} (an admin runs /auditchannels)`);
        outcome.push("There's no #game-audits channel.");
      };
      if (audits === "missing") missing();
      else if ("why" in audits) {
        ok = false;
        run.stop ||= audits.down;
        log.push(`vs-CPU check ${where}: couldn't reach #game-audits (${audits.why})`);
        outcome.push(`Couldn't reach #game-audits (${audits.why}).`);
      } else if ((await postIn(audits.id, "audit", had)) === "gone") missing();
    }
  } else if (!ok) outcome.push("#game-audits is tried again at the next run.");

  return { ok, said: `Checked: ${findings.length} violation${findings.length === 1 ? "" : "s"}. ${outcome.join(" ")}` };
}

/** Every marked game of this season that's final (`only`: just that one). Never throws. */
export async function cpuGameChecks(slug: string, d: LeagueData, state: GameChannels, o: { only?: number; budgetMs?: number; clipMs?: number } = {}): Promise<CpuCheckResult> {
  const log: string[] = [];
  let said = "";
  const failed = (why: string, reply: string): CpuCheckResult => ({ ok: false, log: [...log, `vs-CPU check ${why}`], said: reply });
  try {
    const first = await leagueBySlugStrict(slug);
    if (!first || !Object.keys(cpuGamesFor(first.settings, d.season.year)).length) return { ok: true, log, said };
    const busy = failed("is already running; will try again", "Another check is running, so this one waits.");
    return await withMaxWait(WAIT_CAP_MS, () => withLeagueLock(first.id, "cpuGames", busy, async () => {
      const lg = await leagueBySlugStrict(slug);
      if (!lg) return { ok: true, log, said };
      // without /set's results a forced game could read as played by both users
      if (d.overlaysUnread) return failed("waits: the /set results couldn't be read", "Not checked yet: the /set results couldn't be read.");
      if (unreadableRules(lg.settings)) return { ok: true, log: [...log, "vs-CPU check skipped: the league's rules couldn't be read"], said: "Not checked: the league's rules couldn't be read." };
      const run: Run = { lg, d, state, log, deadline: Date.now() + (o.budgetMs ?? CPU_BUDGET_MS), stop: false, clips: new Map(), clipMs: o.clipMs ?? CLIP_LOAD_MS, noClips: false };
      let ok = true;
      for (const [id, mark] of Object.entries(cpuGamesFor(lg.settings, d.season.year))) {
        if (o.only != null && Number(id) !== o.only) continue;
        // stopped with games still to look at: they're owed
        if (run.stop) { ok = false; break; }
        try {
          const r = await checkGame(run, Number(id), mark);
          if (!r.ok) ok = false;
          said = r.said;
        } catch (e) {
          console.error("vs-CPU check failed", slug, id, (e as Error).message);
          ok = false;
          said = "The check failed.";
          log.push("vs-CPU check failed for one game; will try again");
        }
      }
      return { ok, log, said };
    }, { unread: failed("couldn't check its lock; will try again", "Couldn't check the lock, so it wasn't checked yet.") }));
  } catch (e) {
    console.error("vs-CPU checks failed", slug, (e as Error).message);
    return failed("couldn't run; will try again", "The check couldn't run.");
  }
}
