// Automatic audit posts (Nick, 2026-12-22): after a sync, what the three audits newly find goes to the league's
// Audits channels, with no pings. Off unless the league's rules turn it on (Admin → Rules: rules.autoAudit).
//
// What has been posted is kept in leagues.settings.auditPosted, per audit: the season and the findings' keys
// (league/auditKeys.ts: short hashes of ids, never names; settings are world-readable).
//   - In the offseason /audit and the site check no games, but these posts still send what's new from the season just
//     ended (Nick, 2026-12-28): a Super Bowl the league moved on from before a sync saw it. Only when the games record
//     says a run saw this same year's games being played (regularYear), so it doesn't matter when EA changes the year.
//   - An audit with nothing kept yet (the first run with the switch on) posts nothing and keeps what it finds.
//   - A new season clears the keys. Position changes from last season are still listed by the audit, so the
//     keys of the ones already posted stay.
//   - A key is kept only once its message was posted.
//   - A key for how things stand (roster, cap, abilities, season totals) is dropped once an audit no longer finds it,
//     so the same breach made again is new. Keys for what happened (a game, a move, a transaction) stay.
//   - Turning the switch off clears everything (the editor's save does it too: rules.ts), so turning it back on starts
//     quietly again.
//
// The sync worker runs this last (worker/sync-all.ts). It never throws, and writes nothing but auditPosted.
// It can't hold the sync up for long: every outside call has a timeout, and a league's whole step has a budget.
// When that runs out it stops and keeps only what was posted; recording that may take one more call's timeout.
//
// Alert videos (/alertvideo): violations of a kind that has a saved clip get their own message(s) with it, and the rest
// post as they would without one. A clip never costs a post:
//   - posts with a clip go last, after every audit's others, so a slow upload takes no time from those;
//   - a clip that can't be downloaded is left off;
//   - a post with a clip that fails (refused, rate limited, an outage, no answer) is sent again without it in the same
//     run, and only if that fails too is it left for the next sync. Only a channel that's gone isn't tried again. A
//     post that timed out may have arrived, so it can then show twice;
//   - part of the step's time is kept back from reading and uploading clips, for those posts without them, and a clip
//     isn't uploaded at all with less than MIN_UPLOAD_MS to do it in.
// No Next.js imports: the worker is plain Node.

import type { Mutate } from "../leagueSettingsCore";
import { withCorrectedAbilityTiers } from "../league/abilityTiers";
import { findingGames, type Finding } from "../league/audit";
import { findingKey, isMoveFinding, isStateKey } from "../league/auditKeys";
import { OFFSEASON_STAGE } from "../league/phase";
import { cpuAuditKeys, cpuMarks } from "../league/cpuGames";
import type { LeagueHistory } from "../league/history";
import { dropCopiedLines, fixLineTeams } from "../league/lineTeams";
import { hasLongSnapperMoves, hasRenames } from "../league/longSnapper";
import { rulesFrom, unreadableRules } from "../league/rules";
import { applyForced, applySimSeen, type ForcedGames } from "../league/simSeen";
import type { LeagueData } from "../league/types";
import { auditMessage, runAudit, type AuditKind } from "./audit";
import { ALERT_EVENTS, clip, findingAlert, postGone, type AlertEvent, type AlertVideo, type FileUpload, type Message } from "./api";

export const AUTO_HEADING = "**New since the last sync**";
/** The most keys kept per audit; the oldest go first. */
export const MAX_POSTED = 2000;
const MAX_FINDING = 1500;
/** The longest one outside call may take, and the longest a league's whole step may spend reading and posting. */
export const CALL_TIMEOUT_MS = 15_000;
export const STEP_BUDGET_MS = 60_000;
/** A post with a clip (up to 10 MB) gets longer than other calls, inside the same budget. */
export const VIDEO_TIMEOUT_MS = 30_000;
/** The least time worth starting a clip's upload with: in less it would only time out, and blame the clip. */
export const MIN_UPLOAD_MS = 10_000;

const KINDS: AuditKind[] = ["abilities", "games", "players"];
/** An audit's notes saying part of it couldn't be checked: what's missing from it then isn't fixed. */
const PARTIAL = /^(The transaction log couldn't be read|Draft pick ownership couldn't be worked out|Cap data missing)/;
const CHANNEL_NAME: Record<AuditKind, string> = { abilities: "#ability-audits", games: "#game-audits", players: "#player-audits" };

/** regularYear (games only): the season of the last run made in the regular season or playoffs. Records from before
 *  it was kept don't have it. */
export type Posted = Partial<Record<AuditKind, { season: number; keys: string[]; regularYear?: number }>>;

export type AutoAuditDeps = {
  /** The league's settings, read fresh. Throws when they can't be read. */
  settings: () => Promise<Record<string, unknown>>;
  save: (mutate: Mutate) => Promise<{ ok: boolean; error?: string }>;
  /** The Discord server a channel is in; null: it isn't there any more. Throws when Discord can't say. */
  channelGuild: (channelId: string, signal: AbortSignal) => Promise<string | null>;
  /** Discord's error text, or null once posted. `signal` aborts when the call has taken too long. */
  post: (channelId: string, msg: Message, signal: AbortSignal, file?: FileUpload) => Promise<string | null>;
  /** A saved alert video's file; null: it isn't in storage. Throws when it can't be read. */
  video: (v: AlertVideo) => Promise<FileUpload | null>;
  /** Who a store item was used on (longSnapper.ts); null: couldn't be read. */
  storeUses: (item: "long_snapper" | "rookie_name") => Promise<Set<number> | null>;
};

/** `call`, given up on after `ms` (its signal aborts too), whether or not it listens. */
async function within<T>(ms: number, late: string, call: (signal: AbortSignal) => Promise<T>): Promise<T> {
  if (ms <= 0) throw new Error(late);
  const stop = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      call(stop.signal),
      new Promise<never>((_, reject) => { timer = setTimeout(() => { const e = new Error(late); stop.abort(e); reject(e); }, ms); }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** The league as /audit sees it (load.ts): corrected ability tiers and stat lines, and games marked played or
 *  simmed. A copy: what the sync saved and posts from stays as it was. */
export function auditView(data: LeagueData, history: LeagueHistory | null, settings: Record<string, unknown>): LeagueData {
  const d = withCorrectedAbilityTiers(data);
  const games = data.games.map((g) => ({ ...g }));
  const view: LeagueData = { ...d, games, lines: dropCopiedLines(data.lines, games).map((l) => ({ ...l })) };
  const fixed = fixLineTeams(view, history);
  if (fixed.fixed || fixed.unresolved) view.lineTeamFix = fixed;
  applySimSeen(view.games, settings.simSeen);
  applyForced(view.games, (settings.forcedGames as Record<string, ForcedGames> | undefined)?.[String(data.season.year)]);
  return view;
}

/** Violations and watch items, then approvals, reviews and transactions, each by team: the order they're listed in. */
const groupOf = (f: Finding) => (f.severity === "approval" ? 1 : f.severity !== "review" ? 0 : f.once ? 3 : 2);

/** The findings as one message each time one fills up, with the findings each message holds. */
export function newMessages(kind: AuditKind, findings: Finding[], d: LeagueData, o: { url: (p?: string) => string; footer: { text: string } }) {
  const abbr = new Map(d.teams.map((t) => [t.id, t.abbr]));
  const order = findings.map((_, i) => i).sort((a, b) =>
    groupOf(findings[a]) - groupOf(findings[b]) || (abbr.get(findings[a].team) || "").localeCompare(abbr.get(findings[b].team) || ""));
  const render = (held: number[]) => auditMessage(kind, {
    kind, notes: [], checked: "", findings: held.map((i) => ({ ...findings[i], text: clip(findings[i].text, MAX_FINDING) })),
  }, d, o);
  // auditMessage says so when it had to leave findings out
  const cut = (m: Message) => Boolean(m.embeds?.[0].description?.includes("Narrow it with the team option"));
  const groups: number[][] = [];
  let held: number[] = [];
  for (const i of order) {
    if (held.length && cut(render([...held, i]))) { groups.push(held); held = []; }
    held.push(i);
  }
  if (held.length) groups.push(held);
  return groups.map((g, n) => ({
    message: { ...render(g), content: `${AUTO_HEADING}${groups.length > 1 ? ` (${n + 1} of ${groups.length})` : ""}`, allowed_mentions: { parse: [] } } as Message,
    findings: g,
  }));
}

/** newMessages, with each kind of violation that has a video (`has`) in messages of its own, listed after the rest.
 *  `findings`: positions in the list given, as newMessages returns them. */
export function alertMessages(kind: AuditKind, findings: Finding[], d: LeagueData, o: { url: (p?: string) => string; footer: { text: string } }, has: (e: AlertEvent) => boolean) {
  const own = findings.map((f) => { const e = findingAlert(f); return e && has(e) ? e : undefined; });
  return [undefined, ...(Object.keys(ALERT_EVENTS) as AlertEvent[])].flatMap((event) => {
    const at = own.flatMap((e, i) => (e === event ? [i] : []));
    return newMessages(kind, at.map((i) => findings[i]), d, o).map((m) => ({ event, message: m.message, findings: m.findings.map((i) => at[i]) }));
  });
}

export async function postNewFindings(
  lg: { slug: string; name: string }, data: LeagueData, history: LeagueHistory | null, appUrl: string,
  deps: AutoAuditDeps, log: (s: string) => void, limits: { callMs?: number; videoMs?: number; uploadMs?: number; budgetMs?: number } = {},
): Promise<void> {
  const callMs = limits.callMs ?? CALL_TIMEOUT_MS, videoMs = limits.videoMs ?? VIDEO_TIMEOUT_MS, budgetMs = limits.budgetMs ?? STEP_BUDGET_MS;
  const uploadMs = limits.uploadMs ?? MIN_UPLOAD_MS;
  const deadline = Date.now() + budgetMs;
  const left = () => deadline - Date.now();
  const outOfTime = `out of time (${budgetMs / 1000} s for the step)`;
  /** An outside call: its own timeout, or what's left of the step's budget if that's less. */
  const timed = <T>(what: string, call: (signal: AbortSignal) => Promise<T>, ms = callMs) =>
    within(Math.min(ms, left()), left() < ms ? outOfTime : `${what} timed out`, call);
  /** Recording what happened still has to be tried once the budget is spent. */
  const save = (mutate: Mutate) => within(callMs, "saving timed out", () => deps.save(mutate));
  /** Time a clip's download and upload leave over, so the post can still go without it. */
  const spare = Math.min(callMs, budgetMs / 4);
  /** A clip's file, or why there's none. */
  type Clip = { file?: FileUpload; why?: string };
  const NO_TIME: Clip = { why: "wasn't tried (not enough time left)" };
  /** Each clip is downloaded once, however many messages or audits it goes with. */
  const clips = new Map<string, Promise<Clip>>();
  const clipFile = (v: AlertVideo): Promise<Clip> => {
    let found = clips.get(v.path);
    if (found) return found;
    const ms = Math.min(callMs, left() - spare);
    if (ms <= 0) return Promise.resolve(NO_TIME);
    found = timed("reading the video", () => deps.video(v), ms).then(
      (f): Clip => (f ? { file: f } : { why: "is missing from storage" }),
      (e: Error): Clip => ({ why: `couldn't be read (${e.message})` }),
    );
    clips.set(v.path, found);
    return found;
  };
  /** Events already logged as posted without their video. */
  const told = new Set<AlertEvent>();
  /** The posts with a clip, run once every audit's other posts are done. */
  const withClips: { kind: AuditKind; run: () => Promise<void> }[] = [];
  try {
    const settings = await timed("reading the settings", () => deps.settings());
    // rules that can't be read say nothing about the switch: post nothing and forget nothing
    if (unreadableRules(settings)) return;
    if (!rulesFrom(settings).rules.autoAudit.on) {
      if (settings.auditPosted != null) {
        const cleared = await save((s) => { if (s.auditPosted == null) return null; delete s.auditPosted; return s; });
        if (!cleared.ok) console.error("auto audit: old record not cleared", lg.slug, cleared.error);
      }
      return;
    }
    const season = data.season.year;
    const d = auditView(data, history, settings);
    const abbr = new Map(d.teams.map((t) => [t.id, t.abbr]));
    const o = { url: (p = "") => `${appUrl}/l/${lg.slug}${p}`, footer: { text: `${lg.name} · ${season} ${data.season.title}` } };
    const posted = (settings.auditPosted || {}) as Posted;
    const channels = (settings.auditChannels as { channels?: Partial<Record<AuditKind, string>> } | undefined)?.channels || {};
    const guildId = (settings.discord as { guildId?: string } | undefined)?.guildId;
    const videos = (settings.discord as { videos?: Partial<Record<AlertEvent, AlertVideo>> } | undefined)?.videos || {};

    for (const kind of KINDS) {
      if (left() <= 0) { log(`- Audit posts: ${outOfTime}; the rest waits for the next sync.`); break; }
      try {
        // without the log the player audit is only part of itself: it would look seeded, then dump the rest later
        if (kind === "players" && !history) { log("- Audit posts: the transaction log isn't available, so the player audit was skipped."); continue; }
        const extras = kind === "players" ? {
          longSnapper: hasLongSnapperMoves(history) ? await timed("reading the store records", () => deps.storeUses("long_snapper")) : null,
          rookieName: hasRenames(history) ? await timed("reading the store records", () => deps.storeUses("rookie_name")) : null,
        } : undefined;
        const had = posted[kind];
        const catchUp = kind === "games" && data.season.stage === OFFSEASON_STAGE && had?.regularYear === season;
        const run = runAudit(kind, d, history, settings, undefined, extras, { thisSeason: !catchUp });
        const { notes } = run;
        // a /cpugame game's findings are posted by its own check (cpuChecks.ts), whether or not these posts are on
        const marks = kind === "games" ? cpuMarks(settings, season) : null;
        const findings = marks?.size ? run.findings.filter((f) => !marks.has(findingGames.get(f) ?? -1)) : run.findings;
        const keys = findings.map((f) => findingKey(kind, f, abbr.get(f.team) ?? String(f.team)));
        const playing = kind === "games" && data.season.stage === 1;

        // a whole audit says which breaches are over; part of one doesn't
        const current = new Set(keys), whole = !notes.some((n) => PARTIAL.test(n));
        const stays = (k: string) => !whole || !isStateKey(k) || current.has(k);
        /** Keeps `add` on top of what's there for this season (`base` when nothing is, or it's last season's). */
        const keep = async (base: string[], add: string[]) => {
          const r = await save((s) => {
            // turned off since this run read the settings: the editor's save cleared the record, so leave it cleared
            if (!rulesFrom(s).rules.autoAudit.on) return null;
            const all = { ...((s.auditPosted as Posted | undefined) || {}) };
            const now = all[kind]?.season === season ? all[kind]!.keys.filter(stays) : base;
            const regularYear = playing ? season : all[kind]?.regularYear;
            all[kind] = { season, keys: [...new Set([...now, ...add])].slice(-MAX_POSTED), ...(regularYear != null ? { regularYear } : {}) };
            s.auditPosted = all;
            return s;
          });
          if (!r.ok) log(`- Audit posts: couldn't record what was seen in the ${kind} audit (${r.error ?? "unknown error"}), so it may be posted again.`);
          return r.ok;
        };

        if (!had || !Array.isArray(had.keys)) {
          if (await keep([], keys)) log(`- Audit posts: first run of the ${kind} audit, so its ${findings.length} current finding${findings.length === 1 ? "" : "s"} were recorded and not posted.`);
          continue;
        }
        const moves = had.season === season ? null : new Set(keys.filter((_, i) => isMoveFinding(findings[i])));
        const base = had.keys.filter((k) => (moves ? moves.has(k) : stays(k)));
        // a new season, a breach that's over or the first run of a season's games: written down even if nothing new gets posted
        const changed = had.season !== season || base.length !== had.keys.length || (playing && had.regularYear !== season);
        const seen = new Set(base);
        // nor what a /cpugame check put there, if its mark has since been taken off or moved
        const theirs = kind === "games" ? cpuAuditKeys(settings, season) : new Set<string>();
        const fresh = findings.map((_, i) => i).filter((i) => !seen.has(keys[i]) && !theirs.has(keys[i]));
        if (changed) await keep(base, []);
        if (!fresh.length) continue;
        const channel = channels[kind];
        const n = `${fresh.length} new ${kind} finding${fresh.length === 1 ? "" : "s"}`;
        if (!channel || !guildId || (await timed("looking up the channel", (signal) => deps.channelGuild(channel, signal))) !== guildId) {
          log(`- Audit posts: ${n} not posted, because there's no ${CHANNEL_NAME[kind]} channel in the league's server. An admin runs /auditchannels (or /audit) there once.`);
          continue;
        }
        const messages = alertMessages(kind, fresh.map((i) => findings[i]), d, o, (e) => Boolean(videos[e]?.path));
        const clipped = messages.filter((m) => m.event);
        let posts = 0;
        /** `unsure`: no answer, so the message may have arrived. */
        const post = (msg: Message, ms: number, file?: FileUpload) =>
          timed("the post", (signal) => deps.post(channel, msg, signal, file), ms).then(
            (error) => ({ error, unsure: false }),
            (e: Error) => ({ error: e.message as string | null, unsure: true }),
          );
        /** Posts these, keeping what got there. False: one without a clip didn't, or the time ran out. */
        const send = async (list: typeof messages) => {
          const done: string[] = [];
          /** Events whose video post failed: their other messages go without it. */
          const dropped = new Set<AlertEvent>();
          try {
            for (const m of list) {
              if (left() <= 0) { log(`- Audit posts: ${outOfTime}; the rest of ${CHANNEL_NAME[kind]} waits for the next sync.`); return false; }
              const found = m.event && !dropped.has(m.event) ? await clipFile(videos[m.event]!) : undefined;
              const room = left() - spare;
              const file = room >= uploadMs ? found?.file : undefined;
              // a post that timed out or threw isn't recorded, so it's tried again
              let r = await post(m.message, file ? Math.min(videoMs, room) : callMs, file);
              let lost: typeof r | undefined;
              if (file && r.error && !postGone(r.error)) {
                lost = r;
                dropped.add(m.event!);
                r = await post(m.message, callMs);
              }
              if (lost) log(`- Audit posts: ${CHANNEL_NAME[kind]}: the ${m.event} video post ${lost.unsure ? "may not have gone up" : "failed"} (${lost.error}); ${r.error ? "sending without the video failed too" : "sent without the video"}. If this repeats, the bot owner runs /removealertvideo.`);
              if (r.error) {
                log(`- Audit posts: ${CHANNEL_NAME[kind]}: ${r.error}`);
                if (!m.event) return false;
                continue; // another kind's post may still get there
              }
              const why = found?.file ? (file ? undefined : NO_TIME.why) : found?.why;
              if (why && !told.has(m.event!)) {
                told.add(m.event!);
                log(`- Audit posts: the ${m.event} video ${why}; posted without it.`);
              }
              done.push(...m.findings.map((i) => keys[fresh[i]]));
            }
            return true;
          } finally {
            if (done.length) { await keep(base, done); posts += done.length; }
          }
        };
        const total = () => { if (posts) log(`- Audit posts: ${posts} of ${n} posted in ${CHANNEL_NAME[kind]}.`); };
        // a channel that just refused or lost a post isn't tried again this run
        if ((await send(messages.filter((m) => !m.event))) && clipped.length) withClips.push({ kind, run: async () => { await send(clipped); total(); } });
        else total();
      } catch (e) {
        log(`- Audit posts: the ${kind} audit failed: ${(e as Error).message}`);
      }
    }
    for (const { kind, run } of withClips) {
      try { await run(); }
      catch (e) { log(`- Audit posts: the ${kind} audit failed: ${(e as Error).message}`); }
    }
  } catch (e) {
    log(`- Audit posts failed: ${(e as Error).message}`);
  }
}
