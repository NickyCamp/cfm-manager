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
//   5. Record the run in sync_runs and update the league row.
//
// MODE=rebuild skips EA entirely and rebuilds data.json.gz from the saved raw
// pull (after a change to the data format).
//
// Leagues run one at a time so we stay gentle with EA's servers.
//
// Env: NEXT_PUBLIC_SUPABASE_URL (or SUPABASE_URL), SUPABASE_SERVICE_ROLE_KEY,
//      EA_CLIENT_SECRET, EA_TOKEN_KEY, optional LEAGUE, MODE (auto|full).

import { gunzipSync, gzipSync } from "node:zlib";
import { createClient } from "@supabase/supabase-js";
import { blazeLogin, refreshToken, EaError, type EaToken } from "../src/lib/ea/client";
import { pickBackups, type BackupRow } from "../src/lib/ea/backups";
import { LOGIN_RETRY_MS } from "../src/lib/ea/loginRetry";
import { connectFailLine, leagueProblem, logError, otherAccountLine, refreshRejected, stackFrames, type ConnectProblem } from "../src/lib/ea/syncReport";
import { decryptJson, encryptJson } from "../src/lib/crypto";
import { SafeError } from "../src/lib/safeError";
import { signWorkerCall } from "../src/lib/workerSig";
import { updateSettings } from "../src/lib/leagueSettingsCore";
import { ORPHAN_DAYS, orphanStep } from "../src/lib/league/orphan";
import { fullPull, getHub, leagueKey } from "./pull";
import { buildLeagueData, mergeHistory, recordGameUsers } from "../src/lib/league/build";
import { healRenumberedLog, remapLeagueTeams, teamIdMap } from "../src/lib/league/teamIds";
import { appendEvents, diffLeague, diffNames, seedHistory, type LeagueHistory, type TradePicks } from "../src/lib/league/history";
import { changeRows, missingByCode } from "../src/lib/league/playerChanges";
import { withCorrectedAbilityTiers } from "../src/lib/league/abilityTiers";
import { archiveSeason, mergeArchived, type SeasonArchive } from "../src/lib/league/seasons";
import { mergeSeasonStats, mergeStatsFiles, seedSeason, type SeasonSeed, type SeasonStats } from "../src/lib/league/seasonStats";
import fs from "node:fs";
import { resolvePortraits } from "../src/lib/league/portraits";
import type { LeagueData } from "../src/lib/league/types";
import { leagueChanges, leagueMemberRoleOf } from "../src/lib/discord/changes";
import { approvedTradePlayers, syncedTrades, tradeTransactionPosts } from "../src/lib/discord/tradeTransactions";
import { loadDevEmojis } from "../src/lib/discord/devEmoji";
import { proposalTradePicks } from "../src/lib/league/picks";
import type { TradeChannels } from "../src/lib/discord/tradeChannels";
import { TX_CHANNELS, backlogPosts, transactionPosts, type TxChannelsState, type TxKey } from "../src/lib/discord/txPosts";
import { maddenBlockChanges, type TradeBlockState } from "../src/lib/league/tradeBlock";
import { maddenBlockPosts } from "../src/lib/discord/tradeBlock";
import { postToChannel, type AlertEvent, type AlertVideo } from "../src/lib/discord/api";
import { postNewFindings } from "../src/lib/discord/autoAudit";
import { dc, isGone } from "../src/lib/discord/rest";
import { longSnapperPlayers, rookieNamePlayers } from "../src/lib/league/longSnapper";

const url = process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL;
const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
if (!url || !key) { console.error("Supabase URL and service-role key are required."); process.exit(1); }
const db = createClient(url, key, { auth: { persistSession: false } });

const MODE = process.env.MODE === "full" ? "full" : process.env.MODE === "rebuild" ? "rebuild" : "auto";
const ONLY = (process.env.LEAGUE || "").trim();
// EA connections of the member who asked for this sync (site button or Discord /sync), tried before the league's own.
const CONNECTIONS = (process.env.CONNECTIONS || "").split(",").map((x) => x.trim()).filter(Boolean);
const STALE_HOURS = 20;

type League = {
  id: string; slug: string; name: string; ea_league_id: number; console: string;
  ea_connection_id: string | null; last_sync_key: string | null; last_synced_at: string | null;
  settings: { discord?: { guildId?: string; channelId?: string | null; videos?: Partial<Record<AlertEvent, AlertVideo>> }; marketChannels?: unknown; gameChannels?: unknown; activity?: unknown; tradeChannels?: TradeChannels; tradeBlock?: TradeBlockState; txChannels?: TxChannelsState; tradePicks?: TradePicks } | null;
};

const APP_URL = (process.env.APP_URL || "https://cfm-manager-delta.vercel.app").replace(/\/$/, "");

/** Posts what changed to the league's Discord update channel (/notify), if it has one. Never fails the sync. */
async function postDiscordUpdates(lg: League, prev: LeagueData | null, data: LeagueData, log: (s: string) => void) {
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
        if (!files.has(v.path)) files.set(v.path, await download(v.path));
        const data = files.get(v.path);
        if (data) file = { data, filename: v.filename, contentType: v.contentType };
        else log(`- Discord: the ${m.event} video is missing from storage; posted without it.`);
      }
      const err = await postToChannel(token, channel, m, file);
      if (err) { log(`- Discord: ${err}`); return; }
    }
    if (msgs.length) log(`- Posted ${msgs.length} update${msgs.length === 1 ? "" : "s"} to Discord.`);
  } catch (e) {
    log(`- Discord post failed: ${(e as Error).message}`);
  }
}

/** Pick tracker (picks.ts): a trade this sync found that matches an approved proposal gets that proposal's
 *  picks in settings.tradePicks (unless a commissioner already set them). Never fails the sync. */
async function recordTradePicks(lg: League, prev: LeagueData | null, data: LeagueData, log: (s: string) => void) {
  try {
    const found = syncedTrades(prev, data, lg.settings?.tradeChannels?.proposals)
      .map((g) => ({ key: g.key, got: g.match ? proposalTradePicks(g.match, data.teams) : {} }))
      .filter((x) => Object.keys(x.got).length);
    if (!found.length) return;
    let n = 0;
    const r = await updateSettings(db, lg.id, (s) => {
      const all = { ...((s.tradePicks as TradePicks | undefined) || {}) };
      n = 0;
      for (const x of found) if (!all[x.key]) { all[x.key] = x.got; n++; }
      if (!n) return null;
      s.tradePicks = all;
      return s;
    });
    if (r.ok && r.settings) lg.settings = r.settings as League["settings"];
    if (n) log(`- Pick tracker: picks from ${n} approved trade${n === 1 ? "" : "s"} recorded.`);
  } catch (e) {
    log(`- Pick tracker update failed: ${(e as Error).message}`);
  }
}

/** #trade-transactions: each trade seen in this sync, linked to the approved proposal it matches. Never fails the sync. */
async function postTradeTransactions(lg: League, prev: LeagueData | null, data: LeagueData, log: (s: string) => void) {
  const st = lg.settings?.tradeChannels;
  const token = process.env.DISCORD_BOT_TOKEN;
  if (!st?.transactionsId || !token) return;
  try {
    await loadDevEmojis();
    const msgs = tradeTransactionPosts(prev, data, st, lg.settings?.discord?.guildId, APP_URL, lg.slug);
    for (const m of msgs) {
      const err = await postToChannel(token, st.transactionsId, m);
      if (err) { log(`- Discord #trade-transactions: ${err}`); return; }
    }
    if (msgs.length) log(`- Posted ${msgs.length} trade${msgs.length === 1 ? "" : "s"} to #trade-transactions.`);
  } catch (e) {
    log(`- Discord #trade-transactions failed: ${(e as Error).message}`);
  }
}

/** #trade-block: players Madden newly lists on (or drops from) its trade block this sync. Never fails the sync. */
async function postTradeBlock(lg: League, prev: LeagueData | null, data: LeagueData, log: (s: string) => void) {
  const st = lg.settings?.tradeChannels;
  const token = process.env.DISCORD_BOT_TOKEN;
  if (!data.blockKey) { if (st?.blockId) log("- Trade block: EA's roster data has no trade block field, so only players added by hand show."); return; }
  if (!st?.blockId || !token || prev?.pulledAt === data.pulledAt) return;
  try {
    const { on, off } = maddenBlockChanges(prev, data, lg.settings?.tradeBlock);
    const msgs = maddenBlockPosts(data, lg.slug, on, off);
    for (const m of msgs) {
      const err = await postToChannel(token, st.blockId, m);
      if (err) { log(`- Discord #trade-block: ${err}`); return; }
    }
    if (msgs.length) log(`- #trade-block: ${on.length} on, ${off.length} off Madden's block (field ${data.blockKey}).`);
  } catch (e) {
    log(`- Discord #trade-block failed: ${(e as Error).message}`);
  }
}

/** Transactions category (/transactionchannels): what this sync newly recorded, one bot-only channel per kind. Never fails the sync. */
async function postTransactionChannels(lg: League, prev: LeagueData | null, data: LeagueData, log: (s: string) => void) {
  const st = lg.settings?.txChannels;
  const token = process.env.DISCORD_BOT_TOKEN;
  if (!st?.channels || !token) return;
  try {
    await loadDevEmojis();
    const opts = { appUrl: APP_URL, slug: lg.slug, leagueName: lg.name, trade: lg.settings?.tradeChannels || null, guildId: lg.settings?.discord?.guildId, tradePicks: lg.settings?.tradePicks };
    const byKey = transactionPosts(prev, data, opts);
    // New channels (or "Repost history"): everything the site already saved goes first, oldest first.
    let backlog: ReturnType<typeof backlogPosts> = {};
    const only = st.historyPostedAt ? st.historyFor || [] : null; // null: the whole history, every channel
    if (!st.historyPostedAt || only?.length) {
      const buf = await download(`${lg.slug}/history.json.gz`);
      let hist: LeagueHistory | null = null;
      try { hist = buf ? JSON.parse(gunzipSync(buf).toString("utf8")) : null; } catch { hist = null; }
      backlog = backlogPosts(hist, prev, data, opts);
      if (only) backlog = Object.fromEntries(Object.entries(backlog).filter(([k]) => only.includes(k as TxKey)));
    }
    const done: string[] = [];
    for (const c of TX_CHANNELS) {
      const msgs = [...(backlog[c.key] || []), ...(byKey[c.key] || [])], channel = st.channels[c.key];
      if (!msgs?.length || !channel) continue;
      let err: string | null = null;
      for (const m of msgs) if ((err = await postToChannel(token, channel, m))) break;
      if (err) log(`- Discord #${c.name}: ${err}`);
      else done.push(`#${c.name} ${msgs.length}`);
    }
    if (done.length) log(`- Transactions channels: ${done.join(", ")}.`);
    if (!st.historyPostedAt) {
      // Marked even if a channel failed, so a later sync never posts the whole history twice
      // (an admin can run /transactionchannels action: Repost history after fixing permissions).
      await updateSettings(db, lg.id, (s) => { const t = s.txChannels as TxChannelsState | undefined; if (!t) return null; t.historyPostedAt = new Date().toISOString(); return s; });
      log(`- Transactions channels: saved history posted (${Object.values(backlog).reduce((n, m) => n + (m?.length || 0), 0)} messages).`);
    } else if (only?.length) {
      await updateSettings(db, lg.id, (s) => { const t = s.txChannels as TxChannelsState | undefined; if (!t) return null; delete t.historyFor; return s; });
      log(`- Transactions channels: saved history posted in ${only.join(", ")} (${Object.values(backlog).reduce((n, m) => n + (m?.length || 0), 0)} messages).`);
    }
  } catch (e) {
    log(`- Discord Transactions channels failed: ${(e as Error).message}`);
  }
}

/** Automatic audit posts (autoAudit.ts): what the audits newly find, in the Audits channels, for a league whose
 *  rules turn it on. Never fails the sync. */
async function postAuditFindings(lg: League, data: LeagueData, history: LeagueHistory | null, log: (s: string) => void) {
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
      post: (channel, msg, signal) => postToChannel(token, channel, msg, undefined, signal),
      storeUses: (item) => (item === "long_snapper" ? longSnapperPlayers(db, lg.id) : rookieNamePlayers(db, lg.id)),
    }, log);
  } catch (e) {
    log(`- Audit posts failed: ${(e as Error).message}`);
  }
}

/** Asks the site to roll/refresh the league's Discord Markets channels (only if they've been set up). */
async function refreshMarketChannels(lg: League, log: (s: string) => void) {
  if (!lg.settings?.marketChannels || !process.env.EA_TOKEN_KEY) return;
  try {
    const { ts, sig } = signWorkerCall(lg.slug);
    const res = await fetch(`${APP_URL}/api/leagues/${lg.slug}/markets/discord`, { method: "POST", headers: { "x-cfm-ts": ts, "x-cfm-sig": sig } });
    const j = (await res.json().catch(() => ({}))) as { result?: string; error?: string };
    log(`- Discord Markets: ${j.result || j.error || `HTTP ${res.status}`}`);
  } catch (e) {
    log(`- Discord Markets refresh failed: ${(e as Error).message}`);
  }
}

/** Asks the site to update #activity-tracker-week (only if /activitychannels was run). */
async function refreshActivity(lg: League, log: (s: string) => void) {
  if (!lg.settings?.activity || !process.env.EA_TOKEN_KEY) return;
  try {
    const { ts, sig } = signWorkerCall(lg.slug);
    const res = await fetch(`${APP_URL}/api/leagues/${lg.slug}/discord/activity`, { method: "POST", headers: { "x-cfm-ts": ts, "x-cfm-sig": sig } });
    const j = (await res.json().catch(() => ({}))) as { result?: string; error?: string };
    log(`- Discord activity: ${j.result || j.error || `HTTP ${res.status}`}`);
  } catch (e) {
    log(`- Discord activity refresh failed: ${(e as Error).message}`);
  }
}

/** Asks the site to post box scores in the game channels of games that just went final (only if /gamechannels was run). */
async function refreshGameChannels(lg: League, log: (s: string) => void) {
  if (!lg.settings?.gameChannels || !process.env.EA_TOKEN_KEY) return;
  try {
    const { ts, sig } = signWorkerCall(lg.slug);
    const res = await fetch(`${APP_URL}/api/leagues/${lg.slug}/discord/games`, { method: "POST", headers: { "x-cfm-ts": ts, "x-cfm-sig": sig } });
    const j = (await res.json().catch(() => ({}))) as { result?: string; error?: string };
    log(`- Discord game channels: ${j.result || j.error || `HTTP ${res.status}`}`);
  } catch (e) {
    log(`- Discord game channels refresh failed: ${(e as Error).message}`);
  }
}

async function syncLeague(lg: League): Promise<string> {
  const report: string[] = [];
  const log = (s: string) => { console.log(`[${lg.slug}] ${s}`); report.push(s); };
  const { data: run } = await db.from("sync_runs").insert({ league_id: lg.id }).select("id").single();

  const finish = async (result: "synced" | "unchanged" | "failed", syncKey?: string) => {
    const now = new Date().toISOString();
    await db.from("sync_runs").update({ finished_at: now, result, sync_key: syncKey, report: report.join("\n") }).eq("id", run?.id);
    const patch: Record<string, unknown> = { last_sync_status: result === "unchanged" ? "synced" : result };
    if (result === "synced") { patch.last_sync_key = syncKey; patch.last_synced_at = now; }
    await db.from("leagues").update(patch).eq("id", lg.id);
    return result;
  };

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
  if (!candidates.length) { log("- **No EA account is linked to this league.** Someone in the league needs to connect EA again."); return finish("failed"); }

  // The message is what the worker's log shows, which is public: build it with logError. The report says what syncReport.ts says.
  class ConnectFail extends Error { constructor(public problem: ConnectProblem, m: string, public detail?: string) { super(m); } }
  const connect = async (connId: string) => {
    const { data: conn, error: readError } = await db.from("ea_connections").select("id, token_ciphertext").eq("id", connId).maybeSingle();
    if (readError) throw new ConnectFail("refresh", `Couldn't read the EA connection: ${readError.message}`); // not "removed"
    if (!conn) throw new ConnectFail("removed", "The connection is gone.");
    // Marked expired only when EA turned the sign-in down: a wrong key or secret of ours, or EA being down, isn't that.
    const refreshFailed = async (e: unknown) => {
      if (!refreshRejected(e)) return new ConnectFail("refresh", `Couldn't refresh the EA sign-in: ${logError(e)}`);
      await db.from("ea_connections").update({ status: "expired" }).eq("id", conn.id);
      return new ConnectFail("expired", `EA sign-in expired: ${logError(e)}`);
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
      throw new ConnectFail(loggedIn ? leagueProblem(e) : "refused", logError(e), (e as EaError).detail);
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
  const attempt = async (ids: string[]) => {
    for (let n = 0; n < ids.length; n++) {
      try {
        used = await connect(ids[n]);
        return;
      } catch (e) {
        const f = e as ConnectFail;
        const problem = f.problem ?? "refused";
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
  if (!used && retry.length) {
    log(`- Waiting ${LOGIN_RETRY_MS / 1000} seconds, then trying once more.`);
    await new Promise((res) => setTimeout(res, LOGIN_RETRY_MS));
    await attempt([...retry]);
    if (used) log("- The second try worked.");
  }
  if (!used) return finish("failed");
  const { conn, tok, s, hub } = used as Awaited<ReturnType<typeof connect>>;
  if (conn.id !== lg.ea_connection_id) {
    log(otherAccountLine(CONNECTIONS.includes(conn.id)));
    console.log(`[${lg.slug}] Synced with EA connection ${conn.id}.`);
  }

  const { key: syncKey, label } = leagueKey(hub);
  log(`- League: ${label}.`);
  const staleHours = lg.last_synced_at ? (Date.now() - Date.parse(lg.last_synced_at)) / 3.6e6 : Infinity;
  if (MODE === "auto" && lg.last_sync_key === syncKey && staleHours < STALE_HOURS) {
    log("- No change since the last sync.");
    await refreshGameChannels(lg, log); // box scores still owed from an earlier sync (a manual /sync should always post them)
    return finish("unchanged", syncKey);
  }

  const { files, fails, token } = await fullPull(tok, s, lg.ea_league_id, hub, log);
  await db.from("ea_connections").update({ token_ciphertext: encryptJson(token), updated_at: new Date().toISOString() }).eq("id", conn.id);
  if (fails.length) {
    log(`- **Some pieces failed after retries, so this pull wasn't saved:** ${fails.slice(0, 12).join("; ")}${fails.length > 12 ? ` (+${fails.length - 12} more)` : ""}`);
    return finish("failed");
  }

  const bundle = gzipSync(Buffer.from(JSON.stringify(files)));
  await ensureRawBucket();
  const up = await db.storage.from(RAW_BUCKET).upload(`${lg.slug}/raw.json.gz`, bundle, { contentType: "application/gzip", upsert: true });
  if (up.error) { log(`- **Couldn't save the pull:** ${up.error.message}`); return finish("failed"); }
  await dropPublicRaw(lg.slug, log);
  const meta = files["meta.json"] as { seasonInfo: unknown; currentWeekTitle: string; pulledAt: string };
  await db.storage.from(RAW_BUCKET).upload(
    `${lg.slug}/status.json`,
    Buffer.from(JSON.stringify({ key: syncKey, label, pulledAt: meta.pulledAt, seasonInfo: meta.seasonInfo, files: Object.keys(files).length })),
    { contentType: "application/json", upsert: true },
  );
  log(`- Saved ${Object.keys(files).length} files (${(bundle.length / 1024).toFixed(0)} KB compressed).`);
  const built = await buildAndSave(lg.slug, files, log, approvedTradePlayers(lg.settings?.tradeChannels), lg.id);
  if (built) await postDiscordUpdates(lg, built.prev, built.data, log);
  if (built) await recordTradePicks(lg, built.prev, built.data, log);
  if (built) await postTradeTransactions(lg, built.prev, built.data, log);
  if (built) await postTradeBlock(lg, built.prev, built.data, log);
  if (built) await postTransactionChannels(lg, built.fixed.prev, built.fixed.data, log); // corrected ability tiers, like the site shows
  if (built) await refreshMarketChannels(lg, log);
  if (built) await refreshActivity(lg, log);
  if (built) await refreshGameChannels(lg, log);
  if (built) await postAuditFindings(lg, built.data, built.history, log); // last, so it holds nothing else up
  return finish(built ? "synced" : "failed", built ? syncKey : undefined);
}

async function download(path: string, bucket = "league-data"): Promise<Buffer | null> {
  const { data, error } = await db.storage.from(bucket).download(path);
  if (error || !data) return null;
  return Buffer.from(await data.arrayBuffer());
}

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
    log(`- Moving the raw pull to private storage failed: ${(e as Error).message}`);
  }
}

async function buildAndSave(slug: string, files: Record<string, unknown>, log: (s: string) => void, approved?: Set<number>, leagueId?: string): Promise<{ prev: LeagueData | null; data: LeagueData; fixed: { prev: LeagueData | null; data: LeagueData }; history: LeagueHistory | null } | null> {
  try {
    const prevBuf = await download(`${slug}/data.json.gz`);
    let prev: LeagueData | null = null;
    try { prev = prevBuf ? JSON.parse(gunzipSync(prevBuf).toString("utf8")) : null; } catch { prev = null; }
    const fresh = buildLeagueData(files);
    // EA can renumber every team id (NCL, 2027 offseason). Move the last sync onto the new ids first, or every
    // player looks traded and old games/posts can't find their teams.
    const renum = teamIdMap(prev, fresh);
    if (prev && renum.size) { prev = remapLeagueTeams(prev, renum); log(`- EA renumbered ${renum.size} team ids; the last sync's data was moved onto the new ids.`); }
    const data = mergeHistory(prev, fresh);
    // Who had a user in each game just played, for the stat limits against the CPU. Never costs the sync.
    try { recordGameUsers(prev, data); } catch (e) { log(`- Couldn't record who had a user in the games just played: ${(e as Error).message}`); }
    await resolvePortraits(prev, data, log);
    const gz = gzipSync(Buffer.from(JSON.stringify(data)));
    keepCopy(`${slug}.json.gz`, gz);
    const up = await db.storage.from("league-data").upload(`${slug}/data.json.gz`, gz, { contentType: "application/gzip", upsert: true, cacheControl: "60" });
    if (up.error) { log(`- **Couldn't save the league data:** ${up.error.message}`); return null; }
    log(`- Built league data: ${data.teams.length} teams, ${data.players.length} players, ${data.games.length} games, ${data.lines.length} stat lines (${(gz.length / 1024).toFixed(0)} KB).${data.season.capYear ? ` Contracts are on ${data.season.capYear}.` : ""}`);
    {
      const rk = data.players.filter((p) => !p.gone && p.yearsPro === 0);
      const cls = [...new Set(rk.map((p) => `${p.draft.year} (EA ${p.draft.ea ?? "?"})`))].slice(0, 4).join(", ");
      log(`- Draft classes: season ${JSON.stringify(data.season.year)}, ${rk.length} at 0 years pro → ${cls || "none"}.`);
    }
    const history = await updateHistory(slug, prev, data, log, approved);
    // The saved file keeps EA's ability tiers (the site corrects them on read, load.ts). Ability changes are judged on the
    // corrected tiers the Abilities tab shows, so they're compared on copies of the last two builds: nothing above is touched.
    // A throw here must not cost the sync its posts (buildAndSave returning null skips them all): fall back to EA's tiers.
    let fixed: { prev: LeagueData | null; data: LeagueData } = { prev, data };
    if (prev && prev.pulledAt !== data.pulledAt) {
      try { fixed = { prev: withCorrectedAbilityTiers(prev), data: withCorrectedAbilityTiers(data) }; }
      catch (e) { log(`- Ability tier correction failed, comparing EA's tiers: ${(e as Error).message}`); }
    }
    if (leagueId) await recordPlayerChanges(leagueId, fixed.prev, fixed.data, log);
    await updateSeasons(slug, data, log);
    return { prev, data, fixed, history };
  } catch (e) {
    log(`- **Couldn't build the league data:** ${(e as Error).message}`);
    return null;
  }
}

/** Copies of what was published, for the run's artifact (checking builds without storage access). */
function keepCopy(name: string, buf: Buffer) {
  try { fs.mkdirSync("out", { recursive: true }); fs.writeFileSync(`out/${name}`, buf); } catch { /* best effort */ }
}

/**
 * Keeps every season: scores in league-data/<slug>/seasons.json.gz and player stats in
 * stats-<year>.json.gz (EA only returns this season's). Also applies a league's one-time seeds
 * (scripts/season-seeds/<slug>-<year>.json.gz: seasons played before CFM Manager kept them).
 */
async function updateSeasons(slug: string, data: LeagueData, log: (s: string) => void) {
  const readGz = async <T,>(file: string): Promise<T | null> => {
    const buf = await download(`${slug}/${file}`);
    try { return buf ? (JSON.parse(gunzipSync(buf).toString("utf8")) as T) : null; } catch { return null; }
  };
  const save = async (file: string, value: unknown) => {
    const gz = gzipSync(Buffer.from(JSON.stringify(value)));
    const up = await db.storage.from("league-data").upload(`${slug}/${file}`, gz, { contentType: "application/gzip", upsert: true, cacheControl: "60" });
    if (up.error) throw new Error(`${file}: ${up.error.message}`);
  };
  try {
    let arc = await readGz<SeasonArchive>("seasons.json.gz");
    arc = arc ?? { version: 1, seasons: {} };
    // One-time seeds for seasons played before this kept them.
    const seedDir = "scripts/season-seeds";
    const seeds = fs.existsSync(seedDir) ? fs.readdirSync(seedDir).filter((f) => f.startsWith(`${slug}-`) && f.endsWith(".json.gz")) : [];
    for (const f of seeds) {
      const year = Number(f.slice(slug.length + 1, -".json.gz".length));
      if (!year || year === data.season.year || arc.seeded?.includes(year)) continue;
      const seed = JSON.parse(gunzipSync(fs.readFileSync(`${seedDir}/${f}`)).toString("utf8")) as SeasonSeed;
      const { season, stats, matched, total } = seedSeason(seed, data, data.pulledAt);
      // The seed is the whole season, checked against the old site: it goes on top of what was saved.
      arc.seasons[String(year)] = mergeArchived(arc.seasons[String(year)], season);
      await save(`stats-${year}.json.gz`, mergeStatsFiles(stats, await readGz<SeasonStats>(`stats-${year}.json.gz`)));
      arc.seeded = [...(arc.seeded ?? []), year];
      log(`- Past season ${year} loaded from ${f}: ${season.games.length} games, ${stats.lines.length} player lines; ${matched} of ${total} players matched to this league's rosters.`);
    }
    arc = archiveSeason(arc, data);
    await save("seasons.json.gz", arc);
    if (data.lines.length) {
      const file = `stats-${data.season.year}.json.gz`;
      await save(file, mergeSeasonStats(await readGz<SeasonStats>(file), data));
    }
  } catch (e) {
    log(`- Past seasons update failed: ${(e as Error).message}`);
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
    log(`- Player changes update failed: ${(e as Error).message}`);
  }
}

/** Appends this sync's moves to league-data/<slug>/history.json.gz (the Transactions tab). Returns the log with
 *  them, or null if it couldn't be updated. Never fails the sync. */
async function updateHistory(slug: string, prev: LeagueData | null, data: LeagueData, log: (s: string) => void, approved?: Set<number>): Promise<LeagueHistory | null> {
  try {
    const buf = await download(`${slug}/history.json.gz`);
    let hist: LeagueHistory | null = null;
    try { hist = buf ? JSON.parse(gunzipSync(buf).toString("utf8")) : null; } catch { hist = null; }
    if (!hist) {
      // A league with an imported log (NCL: the old NCL site's) starts from it.
      const seedFile = `scripts/history/seed-${slug}.json`;
      if (fs.existsSync(seedFile)) {
        hist = seedHistory(JSON.parse(fs.readFileSync(seedFile, "utf8")), data);
        log(`- Transaction log started from ${seedFile}: ${hist.events.length} moves, ${hist.events.filter((e) => !e.p && e.kind !== "trade").length} players not matched.`);
      } else hist = { version: 1, trackedSince: new Date().toISOString(), events: [] };
    }
    const healed = healRenumberedLog(hist, data);
    if (healed.dropped) { hist = healed.hist; log(`- Transaction log: dropped ${healed.dropped} fake trades from a team-id renumbering and moved ${healed.fixed} older moves onto the new team ids.`); }
    const events = diffLeague(prev, data, data.pulledAt || new Date().toISOString(), { approved });
    hist = appendEvents(hist, events);
    // name changes, for the rule audits: a failure here mustn't cost the sync its transaction log
    try {
      const renames = diffNames(prev, data, data.pulledAt || new Date().toISOString());
      if (renames.length) {
        hist = { ...hist, renames: [...(hist.renames || []), ...renames] };
        log(`- Name changes: ${renames.length}.`);
      }
    } catch (e) {
      log(`- Name changes not recorded: ${(e as Error).message}`);
    }
    if (events.length) {
      const n: Record<string, number> = {};
      for (const e of events) n[e.kind] = (n[e.kind] || 0) + 1;
      log(`- Transactions: ${Object.entries(n).map(([k, v]) => `${v} ${k}`).join(", ")}.`);
    }
    const gz = gzipSync(Buffer.from(JSON.stringify(hist)));
    keepCopy(`${slug}.history.json.gz`, gz);
    const up = await db.storage.from("league-data").upload(`${slug}/history.json.gz`, gz, { contentType: "application/gzip", upsert: true, cacheControl: "60" });
    if (up.error) log(`- Couldn't save the transaction log: ${up.error.message}`);
    return hist;
  } catch (e) {
    log(`- Transaction log update failed: ${(e as Error).message}`);
    return null;
  }
}

async function rebuildLeague(lg: League): Promise<string> {
  const log = (s: string) => console.log(`[${lg.slug}] ${s}`);
  const raw = await download(`${lg.slug}/raw.json.gz`, RAW_BUCKET);
  if (!raw) { log("- No saved pull yet."); return "skipped"; }
  const ok = await buildAndSave(lg.slug, JSON.parse(gunzipSync(raw).toString("utf8")), log, undefined, lg.id);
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
  let q = db.from("leagues").select("id, slug, name, ea_league_id, console, ea_connection_id, last_sync_key, last_synced_at, settings").order("created_at");
  if (ONLY) q = q.eq("slug", ONLY);
  const { data: leagues, error } = await q;
  if (error) { console.error(error.message); process.exit(1); }
  if (!leagues?.length) { console.log(ONLY ? `No league "${ONLY}".` : "No leagues yet."); return; }

  const results: string[] = [];
  for (const lg of leagues as League[]) {
    try {
      const orphan = await handleOrphan(lg);
      await moveRawToPrivate(lg.slug, (s) => console.log(`[${lg.slug}] ${s}`)); // also for orphaned leagues: nothing raw stays public
      if (orphan) { console.log(`[${lg.slug}] ${orphan}`); results.push(`${lg.slug}: ${orphan}`); continue; }
      results.push(`${lg.slug}: ${MODE === "rebuild" ? await rebuildLeague(lg) : await syncLeague(lg)}`);
    }
    // never the error itself: a crash while pulling can carry EA's reply, and this log is public
    catch (e) { results.push(`${lg.slug}: crashed (${logError(e)})`); console.error(`[${lg.slug}] ${logError(e)}\n${stackFrames(e)}`); }
  }
  console.log("\nSummary\n" + results.join("\n"));
})();
