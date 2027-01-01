// CFM Manager sync worker. Runs on GitHub Actions (.github/workflows/sync-leagues.yml).
//
// For every league (or just LEAGUE=<slug>):
//   1. Decrypt and refresh the EA session that league syncs with.
//   2. Check the league hub. In auto mode, stop if nothing moved and the last
//      pull is under 20 hours old (trades and signings don't move the key).
//   3. Pull everything and upload it as one gzipped bundle:
//        league-raw/<slug>/raw.json.gz    { "<file>.json": data, ... }   (PRIVATE bucket: the raw pull
//        league-raw/<slug>/status.json    carries members' EA account details; only this worker reads it)
//   4. Build the data file the league pages read, carrying over past stat lines:
//        league-data/<slug>/data.json.gz
//      Nothing is replaced when a saved file can't be read or the pull is incomplete (save.ts).
//   5. Record the run in sync_runs and update the league row.
//
// MODE=rebuild skips EA entirely and rebuilds data.json.gz from the saved raw
// pull (after a change to the data format). MODE=force pulls one LEAGUE and saves
// it even if the pull looks incomplete (check.ts).
//
// Each league has 20 minutes for sign-in, pull and posts, and no league is started
// after 90 minutes of a run (run.ts).
//
// Leagues run one at a time so we stay gentle with EA's servers.
//
// Env: NEXT_PUBLIC_SUPABASE_URL (or SUPABASE_URL), SUPABASE_SERVICE_ROLE_KEY,
//      EA_CLIENT_SECRET, EA_TOKEN_KEY, optional LEAGUE, MODE (auto|full|rebuild|force).

import { gunzipSync, gzipSync } from "node:zlib";
import { createClient } from "@supabase/supabase-js";
import { blazeLogin, refreshToken, EaError, type EaToken } from "../src/lib/ea/client";
import { pickBackups, type BackupRow } from "../src/lib/ea/backups";
import { LOGIN_RETRY_MS } from "../src/lib/ea/loginRetry";
import { connectFailLine, leagueProblem, logError, otherAccountLine, ourFault, refreshRejected, renewalFailLines, type ConnectProblem } from "../src/lib/ea/syncReport";
import { decryptJson, encryptJson } from "../src/lib/crypto";
import { SafeError } from "../src/lib/safeError";
import { signWorkerCall } from "../src/lib/workerSig";
import { updateSettings } from "../src/lib/leagueSettingsCore";
import { ORPHAN_DAYS, orphanStep } from "../src/lib/league/orphan";
import { fullPull, getHub, leagueKey } from "./pull";
import { readFile, type WorkerStorage } from "./files";
import { buildAndSave, type Built } from "./save";
import { settingsOnNewTeamIds } from "./renumber";
import { boundedPost, POST_TIMEOUT_MS } from "./post";
import { postTransactionChannels } from "./backlog";
import { recordTradePicks } from "./tradePicks";
import { eachLeague, leagueClock, longestWaitingFirst, nothingNew, recordingCrashes, runMode, signInOutcome, withinTime, type Clock, type Mode, type Outcome } from "./run";
import type { LeagueHistory, TradePicks } from "../src/lib/league/history";
import { changeRows, missingByCode } from "../src/lib/league/playerChanges";
import type { LeagueData } from "../src/lib/league/types";
import { leagueChanges, leagueMemberRoleOf } from "../src/lib/discord/changes";
import { approvedTradePlayers, tradeTransactionPosts } from "../src/lib/discord/tradeTransactions";
import { loadDevEmojis } from "../src/lib/discord/devEmoji";
import type { TradeChannels } from "../src/lib/discord/tradeChannels";
import type { TxChannelsState } from "../src/lib/discord/txPosts";
import { maddenBlockChanges, type TradeBlockState } from "../src/lib/league/tradeBlock";
import { maddenBlockPosts } from "../src/lib/discord/tradeBlock";
import { postToChannel, type AlertEvent, type AlertVideo } from "../src/lib/discord/api";
import { postNewFindings, STEP_BUDGET_MS } from "../src/lib/discord/autoAudit";
import { dc, isGone } from "../src/lib/discord/rest";
import { longSnapperPlayers, rookieNamePlayers } from "../src/lib/league/longSnapper";

const url = process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL;
const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
if (!url || !key) { console.error("Supabase URL and service-role key are required."); process.exit(1); }
const db = createClient(url, key, { auth: { persistSession: false } });
const storage: WorkerStorage = db.storage;

const ONLY = (process.env.LEAGUE || "").trim();
let mode: Mode;
try { mode = runMode(process.env.MODE, ONLY); } catch (e) { console.error(logError(e)); process.exit(1); }
const MODE: Mode = mode;
// EA connections of the member who asked for this sync (site button or Discord /sync), tried before the league's own.
const CONNECTIONS = (process.env.CONNECTIONS || "").split(",").map((x) => x.trim()).filter(Boolean);

type League = {
  id: string; slug: string; name: string; ea_league_id: number; console: string;
  ea_connection_id: string | null; last_sync_key: string | null; last_synced_at: string | null; last_sync_status: string | null;
  settings: { discord?: { guildId?: string; channelId?: string | null; videos?: Partial<Record<AlertEvent, AlertVideo>> }; marketChannels?: unknown; gameChannels?: unknown; cpuGames?: unknown; activity?: unknown; draft?: unknown; frenzy?: { closed?: string; more?: boolean }; tradeChannels?: TradeChannels; tradeBlock?: TradeBlockState; txChannels?: TxChannelsState; tradePicks?: TradePicks } | null;
};

const APP_URL = (process.env.APP_URL || "https://cfm-manager-delta.vercel.app").replace(/\/$/, "");

/** One channel post, inside both a post's own limit and what's left of the league's time. */
const post = (clock: Clock, token: string, channel: string, msg: Parameters<typeof boundedPost>[2], file?: Parameters<typeof boundedPost>[3]) =>
  boundedPost(token, channel, msg, file, Math.min(POST_TIMEOUT_MS, clock.left()));
/** How long to wait for the site to take a request: what's left of the league's time, and never nothing. */
const siteWait = (clock: Clock) => AbortSignal.timeout(Math.max(10_000, Math.ceil(clock.left())));

/** Posts what changed to the league's Discord update channel (/notify), if it has one. Never fails the sync. */
async function postDiscordUpdates(lg: League, prev: LeagueData | null, data: LeagueData, log: (s: string) => void, clock: Clock) {
  const channel = lg.settings?.discord?.channelId;
  const token = process.env.DISCORD_BOT_TOKEN;
  if (!channel || !token) return;
  try {
    // The advance alert tags the LeagueMember role; if the roles can't be listed, it falls back to @everyone.
    let memberRole: string | null = null;
    const guildId = lg.settings?.discord?.guildId;
    if (guildId && prev && (prev.season.year !== data.season.year || prev.season.stage !== data.season.stage || prev.season.week !== data.season.week)) {
      const r = await dc("GET", `/guilds/${guildId}/roles`, undefined, undefined, { maxWaitMs: 5000 }).catch(() => null);
      if (r?.ok && Array.isArray(r.data)) memberRole = leagueMemberRoleOf(r.data as unknown as { id: string; name: string }[], guildId);
    }
    const msgs = leagueChanges(prev, data, lg.name, APP_URL, lg.slug, memberRole);
    const videos = lg.settings?.discord?.videos || {};
    const files = new Map<string, Buffer | null>();
    for (const m of msgs) {
      // A server's /alertvideo clip goes along with that kind of post.
      const v = m.event ? videos[m.event] : undefined;
      let file;
      if (v) {
        if (!files.has(v.path)) files.set(v.path, await download(v.path).catch(() => null));
        const data = files.get(v.path);
        if (data) file = { data, filename: v.filename, contentType: v.contentType };
        else log(`- Discord: the ${m.event} video is missing from storage (or couldn't be read); posted without it.`);
      }
      const problem = await post(clock, token, channel, m, file);
      if (problem) { log(`- Discord: ${problem}`); return; }
    }
    if (msgs.length) log(`- Posted ${msgs.length} update${msgs.length === 1 ? "" : "s"} to Discord.`);
  } catch (e) {
    log(`- Discord post failed: ${logError(e)}`);
  }
}

/** #trade-transactions: each trade seen in this sync, linked to the approved proposal it matches. Never fails the sync. */
async function postTradeTransactions(lg: League, prev: LeagueData | null, data: LeagueData, log: (s: string) => void, clock: Clock) {
  const st = lg.settings?.tradeChannels;
  const token = process.env.DISCORD_BOT_TOKEN;
  if (!st?.transactionsId || !token) return;
  try {
    await loadDevEmojis();
    const msgs = tradeTransactionPosts(prev, data, st, lg.settings?.discord?.guildId, APP_URL, lg.slug);
    for (const m of msgs) {
      const problem = await post(clock, token, st.transactionsId, m);
      if (problem) { log(`- Discord #trade-transactions: ${problem}`); return; }
    }
    if (msgs.length) log(`- Posted ${msgs.length} trade${msgs.length === 1 ? "" : "s"} to #trade-transactions.`);
  } catch (e) {
    log(`- Discord #trade-transactions failed: ${logError(e)}`);
  }
}

/** #trade-block: players Madden newly lists on (or drops from) its trade block this sync. Never fails the sync. */
async function postTradeBlock(lg: League, prev: LeagueData | null, data: LeagueData, log: (s: string) => void, clock: Clock) {
  const st = lg.settings?.tradeChannels;
  const token = process.env.DISCORD_BOT_TOKEN;
  if (!data.blockKey) { if (st?.blockId) log("- Trade block: EA's roster data has no trade block field, so only players added by hand show."); return; }
  if (!st?.blockId || !token || prev?.pulledAt === data.pulledAt) return;
  try {
    const { on, off } = maddenBlockChanges(prev, data, lg.settings?.tradeBlock);
    const msgs = maddenBlockPosts(data, lg.slug, on, off);
    for (const m of msgs) {
      const problem = await post(clock, token, st.blockId, m);
      if (problem) { log(`- Discord #trade-block: ${problem}`); return; }
    }
    if (msgs.length) log(`- #trade-block: ${on.length} on, ${off.length} off Madden's block (field ${data.blockKey}).`);
  } catch (e) {
    log(`- Discord #trade-block failed: ${logError(e)}`);
  }
}

/** Transactions category (backlog.ts), if it was set up. Never fails the sync. */
async function postTxChannels(lg: League, prev: LeagueData | null, data: LeagueData, log: (s: string) => void, clock: Clock) {
  const token = process.env.DISCORD_BOT_TOKEN;
  if (!token) return;
  await postTransactionChannels(lg, prev, data, log, {
    storage, appUrl: APP_URL,
    post: (channel, msg) => post(clock, token, channel, msg),
    update: (mutate) => updateSettings(db, lg.id, mutate),
    timeLeft: clock.left,
  });
}

/** Automatic audit posts (autoAudit.ts): what the audits newly find, in the Audits channels, for a league whose
 *  rules turn it on. Never fails the sync. */
async function postAuditFindings(lg: League, data: LeagueData, history: LeagueHistory | null, log: (s: string) => void, clock: Clock) {
  const token = process.env.DISCORD_BOT_TOKEN;
  if (!token) return;
  try {
    await postNewFindings(lg, data, history, APP_URL, {
      settings: async () => {
        const { data: row, error } = await db.from("leagues").select("settings").eq("id", lg.id).single();
        if (error) throw new Error(`Couldn't read the league's settings: ${error.message}`);
        return (row.settings || {}) as Record<string, unknown>;
      },
      save: (mutate) => updateSettings(db, lg.id, mutate),
      channelGuild: async (id) => {
        const r = await dc("GET", `/channels/${id}`, undefined, undefined, { maxWaitMs: 5_000 }); // dc has its own request timeout
        if (r.ok) return String(r.data.guild_id ?? "");
        if (isGone(r)) return null;
        throw new Error(`Discord said ${r.status} looking up the channel.`);
      },
      post: (channel, msg, signal, file) => postToChannel(token, channel, msg, file, signal),
      video: async (v) => {
        const clip = await download(v.path);
        return clip ? { data: clip, filename: v.filename, contentType: v.contentType } : null;
      },
      storeUses: (item) => (item === "long_snapper" ? longSnapperPlayers(db, lg.id) : rookieNamePlayers(db, lg.id)),
    }, log, { budgetMs: Math.max(0, Math.min(STEP_BUDGET_MS, clock.left())) });
  } catch (e) {
    log(`- Audit posts failed: ${logError(e)}`);
  }
}

/** Asks the site to roll/refresh the league's Discord Markets channels (only if they've been set up). */
async function refreshMarketChannels(lg: League, log: (s: string) => void, clock: Clock) {
  if (!lg.settings?.marketChannels || !process.env.EA_TOKEN_KEY) return;
  try {
    const { ts, sig } = signWorkerCall(lg.slug);
    const res = await fetch(`${APP_URL}/api/leagues/${lg.slug}/markets/discord`, { method: "POST", headers: { "x-cfm-ts": ts, "x-cfm-sig": sig }, signal: siteWait(clock) });
    const j = (await res.json().catch(() => ({}))) as { result?: string; error?: string };
    log(`- Discord Markets: ${j.result || j.error || `HTTP ${res.status}`}`);
  } catch (e) {
    log(`- Discord Markets refresh failed: ${logError(e)}`);
  }
}

/** Asks the site to update #activity-tracker-week (only if /activitychannels was run). */
async function refreshActivity(lg: League, log: (s: string) => void, clock: Clock) {
  if (!lg.settings?.activity || !process.env.EA_TOKEN_KEY) return;
  try {
    const { ts, sig } = signWorkerCall(lg.slug);
    const res = await fetch(`${APP_URL}/api/leagues/${lg.slug}/discord/activity`, { method: "POST", headers: { "x-cfm-ts": ts, "x-cfm-sig": sig }, signal: siteWait(clock) });
    const j = (await res.json().catch(() => ({}))) as { result?: string; error?: string };
    log(`- Discord activity: ${j.result || j.error || `HTTP ${res.status}`}`);
  } catch (e) {
    log(`- Discord activity refresh failed: ${logError(e)}`);
  }
}

/** Asks the site to bring the draft channels up to date (only if /draftchannels or /draft set was used). */
async function refreshDraft(lg: League, log: (s: string) => void, clock: Clock) {
  if (!lg.settings?.draft || !process.env.EA_TOKEN_KEY) return;
  try {
    const { ts, sig } = signWorkerCall(lg.slug);
    const res = await fetch(`${APP_URL}/api/leagues/${lg.slug}/discord/draft`, { method: "POST", headers: { "x-cfm-ts": ts, "x-cfm-sig": sig }, signal: siteWait(clock) });
    const j = (await res.json().catch(() => ({}))) as { result?: string; error?: string };
    log(`- Discord draft channels: ${j.result || j.error || `HTTP ${res.status}`}`);
  } catch (e) {
    log(`- Discord draft channels refresh failed: ${logError(e)}`);
  }
}

/** Asks the site to bring the Free Agency Frenzy channels up to date (only if /frenzysync was run and it isn't over).
 *  `onlyLeft`: only when the last run left something to do (the league hasn't moved). Never fails the sync. */
async function refreshFrenzy(lg: League, log: (s: string) => void, clock: Clock, onlyLeft = false) {
  try {
    const st = lg.settings?.frenzy;
    if (!st || st.closed || (onlyLeft && !st.more) || !process.env.EA_TOKEN_KEY) return;
    const { ts, sig } = signWorkerCall(lg.slug);
    const res = await fetch(`${APP_URL}/api/leagues/${lg.slug}/discord/frenzy`, { method: "POST", headers: { "x-cfm-ts": ts, "x-cfm-sig": sig }, signal: siteWait(clock) });
    const j = (await res.json().catch(() => ({}))) as { result?: string; error?: string };
    log(`- Discord Frenzy channels: ${j.result || j.error || `HTTP ${res.status}`}`);
  } catch (e) {
    log(`- Discord Frenzy channels refresh failed: ${logError(e)}`);
  }
}

/** Asks the site to post box scores in the game channels of games that just went final (only if /gamechannels was run),
 *  and to check any /cpugame games. */
async function refreshGameChannels(lg: League, log: (s: string) => void, clock: Clock) {
  if (!(lg.settings?.gameChannels || lg.settings?.cpuGames) || !process.env.EA_TOKEN_KEY) return;
  try {
    const { ts, sig } = signWorkerCall(lg.slug);
    const res = await fetch(`${APP_URL}/api/leagues/${lg.slug}/discord/games`, { method: "POST", headers: { "x-cfm-ts": ts, "x-cfm-sig": sig }, signal: siteWait(clock) });
    const j = (await res.json().catch(() => ({}))) as { result?: string; error?: string };
    log(`- Discord game channels: ${j.result || j.error || `HTTP ${res.status}`}`);
  } catch (e) {
    log(`- Discord game channels refresh failed: ${logError(e)}`);
  }
}

type Result = "synced" | "unchanged" | "failed";

async function syncLeague(lg: League): Promise<Outcome> {
  const report: string[] = [];
  const log = (s: string) => { console.log(`[${lg.slug}] ${s}`); report.push(s); };
  const { data: run } = await db.from("sync_runs").insert({ league_id: lg.id }).select("id").single();

  const finish = async (result: Result, syncKey?: string): Promise<Result> => {
    const now = new Date().toISOString();
    await db.from("sync_runs").update({ finished_at: now, result, sync_key: syncKey, report: report.join("\n") }).eq("id", run?.id);
    const patch: Record<string, unknown> = { last_sync_status: result === "unchanged" ? "synced" : result };
    if (result === "synced") { patch.last_sync_key = syncKey; patch.last_synced_at = now; }
    await db.from("leagues").update(patch).eq("id", lg.id);
    return result;
  };

  const clock = leagueClock();
  return recordingCrashes<Outcome>(() => pullLeague(lg, log, finish, clock), () => finish("failed"), log);
}

async function pullLeague(lg: League, log: (s: string) => void, finish: (result: Result, syncKey?: string) => Promise<Result>, clock: Clock): Promise<Outcome> {
  log(`# ${lg.name} — ${new Date().toISOString()} (mode: ${MODE})`);
  // Whose EA account pulls the league: the member who pressed Sync (their own connection) first, then the
  // league's main one. A member who isn't in the EA league, or whose login Madden refuses, just falls through.
  const candidates = [...CONNECTIONS.filter((id) => id !== lg.ea_connection_id), ...(lg.ea_connection_id ? [lg.ea_connection_id] : [])];
  // Other members who left "backup for league syncs" on; tried only if the accounts above fail.
  const backups = async () => {
    const { data: members } = await db.from("league_members").select("user_id").eq("league_id", lg.id);
    const { data, error } = await db.from("ea_connections").select("id, user_id, console")
      .in("user_id", (members || []).map((m) => m.user_id)).eq("status", "ok").eq("backup_sync", true)
      .order("updated_at", { ascending: false });
    if (error) console.log(`[${lg.slug}] No backup accounts: ${error.message}`);
    return pickBackups((data || []) as BackupRow[], candidates, lg.console);
  };
  if (!candidates.length) {
    log("- **No EA account is linked to this league.** Someone in the league needs to connect EA again.");
    await finish("failed");
    return "no EA sign-in";
  }

  // The message is what the worker's log shows, which is public: build it with logError. The report says what syncReport.ts says.
  class ConnectFail extends Error { constructor(public problem: ConnectProblem, m: string, public ours: boolean, public detail?: string) { super(m); } }
  const connect = async (connId: string) => {
    const { data: conn, error: readError } = await db.from("ea_connections").select("id, token_ciphertext").eq("id", connId).maybeSingle();
    if (readError) throw new ConnectFail("refresh", `Couldn't read the EA connection: ${readError.message}`, true); // not "removed"
    if (!conn) throw new ConnectFail("removed", "The connection is gone.", false);
    // Marked expired only when EA turned the sign-in down: a wrong key or secret of ours, or EA being down, isn't that.
    const refreshFailed = async (e: unknown) => {
      if (!refreshRejected(e)) return new ConnectFail("refresh", `Couldn't refresh the EA sign-in: ${logError(e)}`, ourFault(e));
      await db.from("ea_connections").update({ status: "expired" }).eq("id", conn.id);
      return new ConnectFail("expired", `EA sign-in expired: ${logError(e)}`, false);
    };
    let tok: EaToken;
    try {
      tok = await refreshToken(decryptJson<EaToken>(conn.token_ciphertext));
      await db.from("ea_connections").update({ token_ciphertext: encryptJson(tok), status: "ok", updated_at: new Date().toISOString() }).eq("id", conn.id);
    } catch (e) {
      throw await refreshFailed(e);
    }
    let loggedIn = false;
    try {
      let s;
      try {
        s = await blazeLogin(tok);
      } catch (e) {
        // EA can drop an access token before its expiry time. Get a brand-new one and try once more.
        console.log(`[${lg.slug}] Madden login refused for EA connection ${conn.id} (${logError(e)}); refreshing the EA token and retrying.`);
        try {
          tok = await refreshToken(tok, true);
        } catch (re) {
          throw await refreshFailed(re);
        }
        await db.from("ea_connections").update({ token_ciphertext: encryptJson(tok), status: "ok", updated_at: new Date().toISOString() }).eq("id", conn.id);
        s = await blazeLogin(tok);
      }
      loggedIn = true;
      const hub = await getHub(tok, s, lg.ea_league_id);
      return { conn, tok, s, hub };
    } catch (e) {
      if (e instanceof ConnectFail) throw e;
      throw new ConnectFail(loggedIn ? leagueProblem(e) : "refused", logError(e), ourFault(e), (e as EaError).detail);
    }
  };

  let used: Awaited<ReturnType<typeof connect>> | null = null;
  // The team of a connection's member, to say whose account needs looking at. Null when it isn't set (or can't be read).
  const teamOf = async (connId: string): Promise<string | null> => {
    const { data: conn } = await db.from("ea_connections").select("user_id").eq("id", connId).maybeSingle();
    if (!conn) return null;
    const { data } = await db.from("league_members").select("team_abbr").eq("league_id", lg.id).eq("user_id", conn.user_id).maybeSingle();
    return (data?.team_abbr as string | null) || null;
  };
  // Accounts that might work in a moment (Madden refused them, or they couldn't be renewed just now): one more try after a short wait.
  const retry: string[] = [];
  // Whether each account tried failed on our side (its last try).
  const ourFaults = new Map<string, boolean>();
  const attempt = async (ids: string[]) => {
    for (let n = 0; n < ids.length; n++) {
      if (clock.pullLeft() <= 0) { log("- This league's time was up before every account could be tried."); return; }
      try {
        used = await withinTime(clock.pullLeft(), () => connect(ids[n]));
        return;
      } catch (e) {
        const f = e as ConnectFail;
        const problem = f.problem ?? "refused";
        ourFaults.set(ids[n], e instanceof ConnectFail ? e.ours : ourFault(e));
        if ((problem === "refused" || problem === "noleague" || problem === "refresh") && candidates.includes(ids[n])) retry.push(ids[n]);
        const leagueAccount = ids[n] === lg.ea_connection_id;
        log(connectFailLine({
          problem, detail: f.detail, leagueAccount,
          team: leagueAccount ? null : await teamOf(ids[n]),
          asked: CONNECTIONS.includes(ids[n]),
          otherAccount: ids.length > 1 || !candidates.includes(ids[n]),
          trying: n < ids.length - 1,
        }));
        console.log(`[${lg.slug}] EA connection ${ids[n]}: ${e instanceof ConnectFail ? e.message : logError(e)}`);
      }
    }
  };
  await attempt(candidates);
  if (!used) {
    const others = await backups();
    if (others.length) {
      log("- Trying a backup account.");
      await attempt(others);
    }
  }
  if (!used && retry.length && clock.pullLeft() > LOGIN_RETRY_MS) {
    log(`- Waiting ${LOGIN_RETRY_MS / 1000} seconds, then trying once more.`);
    await new Promise((res) => setTimeout(res, LOGIN_RETRY_MS));
    await attempt([...retry]);
    if (used) log("- The second try worked.");
  }
  if (!used) {
    await finish("failed");
    return signInOutcome(ourFaults.values());
  }
  const { conn, tok, s, hub } = used as Awaited<ReturnType<typeof connect>>;
  if (conn.id !== lg.ea_connection_id) {
    log(otherAccountLine(CONNECTIONS.includes(conn.id)));
    console.log(`[${lg.slug}] Synced with EA connection ${conn.id}.`);
  }

  const { key: syncKey, label } = leagueKey(hub);
  log(`- League: ${label}.`);
  if (MODE === "auto" && nothingNew(lg, syncKey)) {
    log("- No change since the last sync.");
    await refreshGameChannels(lg, log, clock); // box scores still owed from an earlier sync (a manual /sync should always post them)
    await refreshDraft(lg, log, clock); // a pick traded on the site since the last pull, or a post to try again
    const unchanged = await finish("unchanged", syncKey);
    await refreshFrenzy(lg, log, clock, true); // a board that ran out of time
    return unchanged;
  }

  const { files, fails, token, renewal } = await fullPull(tok, s, lg.ea_league_id, hub, log, clock.pullLeft());
  await db.from("ea_connections").update({ token_ciphertext: encryptJson(token), updated_at: new Date().toISOString() }).eq("id", conn.id);
  if (renewal !== undefined) {
    // Like a sign-in that failed: EA turning it down marks it expired, and neither that nor EA's trouble turns the
    // run red (signInOutcome); only a failure on our side does.
    if (refreshRejected(renewal)) await db.from("ea_connections").update({ status: "expired" }).eq("id", conn.id);
    const leagueAccount = conn.id === lg.ea_connection_id;
    for (const line of renewalFailLines(renewal, { leagueAccount, asked: CONNECTIONS.includes(conn.id), otherAccount: !leagueAccount, team: leagueAccount ? null : await teamOf(conn.id) })) log(line);
    await finish("failed");
    return signInOutcome([ourFault(renewal)]);
  }
  if (fails.length) {
    log(`- **Some pieces failed after retries, so this pull wasn't saved:** ${fails.slice(0, 12).join("; ")}${fails.length > 12 ? ` (+${fails.length - 12} more)` : ""}`);
    return finish("failed");
  }

  const bundle = gzipSync(Buffer.from(JSON.stringify(files)));
  // The raw pull is kept only once it has passed the checks (buildAndSave).
  const saveRaw = async () => {
    await ensureRawBucket();
    const up = await db.storage.from(RAW_BUCKET).upload(`${lg.slug}/raw.json.gz`, bundle, { contentType: "application/gzip", upsert: true });
    if (up.error) { log(`- **Couldn't save the pull:** ${up.error.message}`); return false; }
    await dropPublicRaw(lg.slug, log);
    const meta = files["meta.json"] as { seasonInfo: unknown; currentWeekTitle: string; pulledAt: string };
    await db.storage.from(RAW_BUCKET).upload(
      `${lg.slug}/status.json`,
      Buffer.from(JSON.stringify({ key: syncKey, label, pulledAt: meta.pulledAt, seasonInfo: meta.seasonInfo, files: Object.keys(files).length })),
      { contentType: "application/json", upsert: true },
    );
    log(`- Saved ${Object.keys(files).length} files (${(bundle.length / 1024).toFixed(0)} KB compressed).`);
    return true;
  };
  const built = await buildLeague(lg, files, log, approvedTradePlayers(lg.settings?.tradeChannels), saveRaw, MODE === "force");
  if (built) await postDiscordUpdates(lg, built.prev, built.data, log, clock);
  if (built) {
    const picked = await recordTradePicks(built.data, built.history.events, log, (mutate) => updateSettings(db, lg.id, mutate));
    if (picked) lg.settings = picked as League["settings"];
  }
  if (built) await postTradeTransactions(lg, built.prev, built.data, log, clock);
  if (built) await postTradeBlock(lg, built.prev, built.data, log, clock);
  if (built) await postTxChannels(lg, built.fixed.prev, built.fixed.data, log, clock); // corrected ability tiers, like the site shows
  if (built) await refreshMarketChannels(lg, log, clock);
  if (built) await refreshActivity(lg, log, clock);
  if (built) await refreshGameChannels(lg, log, clock);
  if (built) await postAuditFindings(lg, built.data, built.history, log, clock); // after everything a league already counts on
  if (built) await refreshDraft(lg, log, clock);
  const result = await finish(built ? "synced" : "failed", built ? syncKey : undefined);
  // after the run is finished: drawing its cards takes minutes, and /sync, /draftsync and /frenzysync wait on the finish
  if (built) await refreshFrenzy(lg, log, clock);
  return result;
}

/** A file's bytes, or null when there's no such file. Throws when it can't be read (files.ts). */
const download = (path: string, bucket = "league-data") => readFile(storage, bucket, path);

// ---------- the raw EA pull lives in a private bucket (Fable review, 2026-11-16) ----------
// It used to sit next to the public data file (league-data/<slug>/raw.json.gz), where anyone who knew
// a league's web address could download it, including the league hub's member list with EA account
// details. Only this worker needs it (MODE=rebuild), so it's kept in league-raw, which has no public
// access. The bucket is made by supabase/migrations/0009_private_raw_pulls.sql; the worker also makes
// it if it's missing, so the order of deploying and running the migration doesn't matter.
const RAW_BUCKET = "league-raw";
let rawBucketReady = false;
async function ensureRawBucket() {
  if (rawBucketReady) return;
  const { data } = await db.storage.getBucket(RAW_BUCKET);
  if (data) {
    if (data.public) await db.storage.updateBucket(RAW_BUCKET, { public: false });
  } else {
    const { error } = await db.storage.createBucket(RAW_BUCKET, { public: false });
    if (error && !/already exists/i.test(error.message)) throw new SafeError(`Couldn't create the private ${RAW_BUCKET} bucket: ${error.message}`);
  }
  rawBucketReady = true;
}
/** Removes the old public copies of a league's raw pull. */
async function dropPublicRaw(slug: string, log: (s: string) => void) {
  const { data, error } = await db.storage.from("league-data").remove([`${slug}/raw.json.gz`, `${slug}/status.json`]);
  if (error) log(`- Couldn't remove the old public copy of the raw pull: ${error.message}`);
  else if (data?.length) log(`- Removed the old public copy of the raw pull (${data.length} file${data.length === 1 ? "" : "s"}); it's kept privately now.`);
}
/** A league synced before the move: copy its raw pull to the private bucket, then delete the public one.
 *  Runs for every league on every worker run until there's nothing public left. Never fails the run. */
async function moveRawToPrivate(slug: string, log: (s: string) => void) {
  try {
    const old = await download(`${slug}/raw.json.gz`);
    const oldStatus = old ? null : await download(`${slug}/status.json`);
    if (!old && !oldStatus) return;
    await ensureRawBucket();
    if (old && !(await download(`${slug}/raw.json.gz`, RAW_BUCKET))) {
      const up = await db.storage.from(RAW_BUCKET).upload(`${slug}/raw.json.gz`, old, { contentType: "application/gzip", upsert: false });
      if (up.error && !/already exists|duplicate/i.test(up.error.message)) { log(`- Couldn't move the raw pull to private storage (left where it was): ${up.error.message}`); return; }
    }
    await dropPublicRaw(slug, log);
  } catch (e) {
    log(`- Moving the raw pull to private storage failed: ${logError(e)}`);
  }
}

/** Builds and saves the league's files (save.ts), then the players' rating changes. Null: nothing was saved. */
async function buildLeague(lg: League, files: Record<string, unknown>, log: (s: string) => void, approved?: Set<number>, beforeSave?: () => Promise<boolean>, force = false): Promise<Built | null> {
  const built = await buildAndSave(lg.slug, files, { storage, log, approved, beforeSave, force, onRenumber: (m) => moveSettingsTeams(lg, m, log) });
  if (built) await recordPlayerChanges(lg.id, built.fixed.prev, built.fixed.data, log);
  return built;
}

/** After an EA team-id renumbering, before the league's files are replaced: the settings kept under team ids (the pick
 *  tracker's, forced results, activity) onto the new ids (renumber.ts). False when that fails: nothing is saved, and the next sync sees the same
 *  renumbering and tries again (moving ids already on the new ones changes nothing). */
async function moveSettingsTeams(lg: League, renum: Map<number, number>, log: (s: string) => void): Promise<boolean> {
  try {
    const r = await updateSettings(db, lg.id, (s) => settingsOnNewTeamIds(s, renum));
    if (!r.ok) { log(`- **EA renumbered the teams, but the league's settings couldn't be moved onto the new ids (${r.error ?? "unknown"}); nothing was replaced. The next sync tries again.**`); return false; }
    if (r.changed && r.settings) { lg.settings = r.settings as League["settings"]; log("- Recorded pick trades, forced results and activity counts moved onto EA's new team ids."); }
    return true;
  } catch (e) {
    log(`- **EA renumbered the teams, but the league's settings couldn't be moved onto the new ids (${logError(e)}); nothing was replaced. The next sync tries again.**`);
    return false;
  }
}

let playerChangesWarned = false;
/**
 * Saves what changed on each player's ratings, traits and abilities in this sync (table player_changes, migration 0023)
 * for the player page's Changes tab. Rostered and unrostered players alike. Nothing on a league's first sync (no earlier
 * build to compare) or a rebuild of the same pull. Never fails the sync; a missing table is logged once and skipped.
 */
async function recordPlayerChanges(leagueId: string, prev: LeagueData | null, data: LeagueData, log: (s: string) => void) {
  try {
    // prev has been moved onto this sync's team ids by buildAndSave, so a renumbering isn't read as changes
    const rows = changeRows(prev, data);
    if (!rows.length) return;
    for (let i = 0; i < rows.length; i += 500) {
      const { error } = await db.from("player_changes").upsert(
        rows.slice(i, i + 500).map((r) => ({ league_id: leagueId, ...r })),
        { onConflict: "league_id,player_id,at" },
      );
      if (error) {
        if (missingByCode(error)) {
          if (!playerChangesWarned) { playerChangesWarned = true; log("- Player changes: the player_changes table doesn't exist yet. Run supabase/migrations/0023_player_changes.sql in the Supabase SQL editor; the Changes tab's rating and ability detail isn't saved until then."); }
        } else log(`- Player changes not saved: ${error.message}`);
        return;
      }
    }
    log(`- Player changes: ${rows.length} player${rows.length === 1 ? "" : "s"} with rating, trait or ability changes saved.`);
  } catch (e) {
    log(`- Player changes update failed: ${logError(e)}`);
  }
}

async function rebuildLeague(lg: League): Promise<string> {
  const log = (s: string) => console.log(`[${lg.slug}] ${s}`);
  const raw = await download(`${lg.slug}/raw.json.gz`, RAW_BUCKET);
  if (!raw) { log("- No saved pull yet."); return "skipped"; }
  const ok = await buildLeague(lg, JSON.parse(gunzipSync(raw).toString("utf8")), log);
  return ok ? "rebuilt" : "failed";
}

// ---------- leagues everyone removed (Nick, 2026-11-14) ----------
// "Remove" on the dashboard by the last member sets settings.orphanedAt, and a league found with no members
// gets it stamped here. Orphaned leagues don't sync; after 30 days with nobody adding it back, the league and
// all its files are deleted.

/** Every file path under a folder in a bucket, one level of subfolders deep. */
async function filesUnder(bucket: string, prefix: string): Promise<string[]> {
  const out: string[] = [];
  for (let offset = 0; ; offset += 100) {
    const { data, error } = await db.storage.from(bucket).list(prefix, { limit: 100, offset });
    if (error || !data) break;
    for (const f of data) {
      if (f.id) out.push(`${prefix}/${f.name}`);
      else out.push(...(await filesUnder(bucket, `${prefix}/${f.name}`)));
    }
    if (data.length < 100) break;
  }
  return out;
}

/** A message to log (the league is skipped this run), or null (not orphaned, or just cleared: sync as normal). */
async function handleOrphan(lg: League): Promise<string | null> {
  const at = (lg.settings as { orphanedAt?: string } | null)?.orphanedAt;
  const { count, error: countError } = await db.from("league_members").select("user_id", { count: "exact", head: true }).eq("league_id", lg.id);
  const now = Date.now();
  const step = orphanStep(at, countError || count == null ? null : count, now);
  if (step.kind === "none") return null;
  if (step.kind === "clear") {
    // Someone is a member again: the clock stops.
    const r = await updateSettings(db, lg.id, (s) => { if (!s.orphanedAt) return null; delete s.orphanedAt; return s; });
    if (!r.ok) console.error("delete clock not stopped", lg.id, r.error); // tried again next run; nothing is deleted while it has members
    if (r.settings) lg.settings = r.settings as League["settings"];
    return null;
  }
  if (step.kind === "stamp") {
    // Found with no members: start the 30 days.
    const r = await updateSettings(db, lg.id, (s) => { if (s.orphanedAt) return null; s.orphanedAt = new Date(now).toISOString(); return s; });
    if (!r.ok) return `couldn't start the delete clock: ${r.error ?? "unknown error"}`;
    if (r.settings) lg.settings = r.settings as League["settings"];
    const due = new Date(now + ORPHAN_DAYS * 86_400_000).toISOString().slice(0, 10);
    return `no members, not syncing; deleted on ${due} unless someone adds it back`;
  }
  if (step.kind === "wait") return `no members since ${(at ?? "").slice(0, 10)}, not syncing; deleted on ${step.due} unless someone adds it back`;
  // Delete only on a fresh read: the league may have been re-joined or re-stamped since the first look.
  const skip = "orphan delete skipped: changed during the run";
  const { data: fresh, error: freshError } = await db.from("leagues").select("settings").eq("id", lg.id).maybeSingle();
  if (freshError || !fresh) return skip;
  const { count: freshCount, error: freshCountError } = await db.from("league_members").select("user_id", { count: "exact", head: true }).eq("league_id", lg.id);
  const freshAt = (fresh.settings as { orphanedAt?: string } | null)?.orphanedAt;
  const recheck = orphanStep(freshAt, freshCountError || freshCount == null ? null : freshCount, Date.now());
  if (recheck.kind !== "delete") return skip;
  const files = [
    ...(await filesUnder("league-data", lg.slug)).map((p) => ["league-data", p] as const),
    ...(await filesUnder("card-art", lg.slug)).map((p) => ["card-art", p] as const),
    ...(await filesUnder(RAW_BUCKET, lg.slug)).map((p) => [RAW_BUCKET, p] as const),
    ["player-nicknames", `${lg.slug}.json`] as const,
    ["card-layouts", `${lg.slug}.json`] as const,
  ];
  const { error } = await db.from("leagues").delete().eq("id", lg.id); // members, sync runs, markets cascade
  if (error) return `orphan delete failed: ${error.message}`;
  for (const bucket of ["league-data", "card-art", RAW_BUCKET, "player-nicknames", "card-layouts"]) {
    const paths = files.filter(([b]) => b === bucket).map(([, p]) => p);
    for (let i = 0; i < paths.length; i += 100) await db.storage.from(bucket).remove(paths.slice(i, i + 100));
  }
  return `deleted (no members for ${ORPHAN_DAYS} days; ${files.length} files)`;
}

(async () => {
  let q = db.from("leagues").select("id, slug, name, ea_league_id, console, ea_connection_id, last_sync_key, last_synced_at, last_sync_status, settings").order("created_at");
  if (ONLY) q = q.eq("slug", ONLY);
  const { data: leagues, error } = await q;
  if (error) { console.error(error.message); process.exit(1); }
  if (!leagues?.length) { console.log(ONLY ? `No league "${ONLY}".` : "No leagues yet."); return; }

  const ordered = await longestWaitingFirst(leagues as League[], async (lg) => {
    const { data } = await db.from("sync_runs").select("started_at").eq("league_id", lg.id).order("started_at", { ascending: false }).limit(1).maybeSingle();
    return (data?.started_at as string | undefined) ?? null;
  });
  const { results, failed } = await eachLeague(ordered, async (lg) => {
    const orphan = await handleOrphan(lg);
    await moveRawToPrivate(lg.slug, (s) => console.log(`[${lg.slug}] ${s}`)); // also for orphaned leagues: nothing raw stays public
    if (orphan) { console.log(`[${lg.slug}] ${orphan}`); return orphan; }
    return MODE === "rebuild" ? rebuildLeague(lg) : syncLeague(lg);
  });
  if (failed) process.exitCode = 1; // the workflow goes red; every league still ran
  console.log("\nSummary\n" + results.join("\n"));
})();
