// Transactions category (/transactionchannels): what this sync newly recorded, one bot-only channel per kind, after
// the saved history for new channels. Never fails the sync.

import { readJsonGz, type WorkerStorage } from "./files";
import { loadDevEmojis } from "../src/lib/discord/devEmoji";
import { TX_CHANNELS, backlogPosts, transactionPosts, type TxChannelsState, type TxKey } from "../src/lib/discord/txPosts";
import { logError } from "../src/lib/ea/syncReport";
import type { Message } from "../src/lib/discord/api";
import type { TradeChannels } from "../src/lib/discord/tradeChannels";
import type { Mutate, SettingsResult } from "../src/lib/leagueSettingsCore";
import type { LeagueHistory, TradePicks } from "../src/lib/league/history";
import type { LeagueData } from "../src/lib/league/types";

export type TxLeague = {
  slug: string; name: string;
  settings: { discord?: { guildId?: string }; tradeChannels?: TradeChannels; txChannels?: TxChannelsState; tradePicks?: TradePicks } | null;
};

export type TxDeps = {
  storage: WorkerStorage;
  appUrl: string;
  /** Posts one message; returns the problem, or null. */
  post: (channel: string, msg: Message) => Promise<string | null>;
  /** Changes this league's settings (leagueSettingsCore.updateSettings). */
  update: (mutate: Mutate) => Promise<SettingsResult>;
  /** What's left of the league's time, ms. */
  timeLeft?: () => number;
};

/** The saved history isn't claimed with less time than this left: posts cut off after the claim aren't retried. */
export const BACKLOG_MIN_MS = 2 * 60_000;

/** Marks the saved history as posted (all of it, or in the channels `only`). Null when another run already has. */
const claim = (only: TxKey[] | null): Mutate => (s) => {
  const t = s.txChannels as TxChannelsState | undefined;
  if (!t) return null;
  if (!only) {
    if (t.historyPostedAt) return null;
    t.historyPostedAt = new Date().toISOString();
    delete t.historyFor;
    return s;
  }
  if (!only.every((k) => t.historyFor?.includes(k))) return null;
  const left = (t.historyFor || []).filter((k) => !only.includes(k));
  if (left.length) t.historyFor = left; else delete t.historyFor;
  return s;
};

export async function postTransactionChannels(lg: TxLeague, prev: LeagueData | null, data: LeagueData, log: (s: string) => void, deps: TxDeps) {
  const st = lg.settings?.txChannels;
  if (!st?.channels) return;
  try {
    await loadDevEmojis();
    const opts = { appUrl: deps.appUrl, slug: lg.slug, leagueName: lg.name, trade: lg.settings?.tradeChannels || null, guildId: lg.settings?.discord?.guildId, tradePicks: lg.settings?.tradePicks };
    const byKey = transactionPosts(prev, data, opts);
    // New channels (or "Repost history"): everything the site already saved goes first, oldest first.
    let backlog: ReturnType<typeof backlogPosts> = {};
    let claimed = false;
    const only = st.historyPostedAt ? st.historyFor || [] : null; // null: the whole history, every channel
    if ((!only || only.length) && (deps.timeLeft?.() ?? Infinity) < BACKLOG_MIN_MS) {
      log("- Transactions channels: the saved history waits for the next sync (this league's time is nearly up).");
    } else if (!only || only.length) {
      try {
        const hist = await readJsonGz<LeagueHistory>(deps.storage, `${lg.slug}/history.json.gz`);
        let all = backlogPosts(hist, prev, data, opts);
        if (only) all = Object.fromEntries(Object.entries(all).filter(([k]) => only.includes(k as TxKey)));
        // Claimed before posting: two runs can overlap, and a claim that failed after posting would post it all again.
        const r = await deps.update(claim(only));
        if (!r.ok) log(`- Transactions channels: the saved history waits for the next sync (it couldn't be marked: ${r.error}).`);
        else if (r.changed) {
          claimed = true;
          backlog = all;
          if (r.settings) lg.settings = r.settings as TxLeague["settings"];
        }
      } catch (e) {
        log(`- Transactions channels: the saved history waits for the next sync. ${logError(e)}`);
      }
    }
    const done: string[] = [], short: string[] = [];
    for (const c of TX_CHANNELS) {
      const msgs = [...(backlog[c.key] || []), ...(byKey[c.key] || [])], channel = st.channels[c.key];
      if (!msgs.length || !channel) continue;
      let problem: string | null = null;
      for (const m of msgs) if ((problem = await deps.post(channel, m))) break;
      if (problem) {
        log(`- Discord #${c.name}: ${problem}`);
        if (backlog[c.key]?.length) short.push(`#${c.name}`);
      } else done.push(`#${c.name} ${msgs.length}`);
    }
    if (done.length) log(`- Transactions channels: ${done.join(", ")}.`);
    if (!claimed) return;
    // Not posted again by itself, so nothing is ever listed twice.
    if (short.length) log(`- Transactions channels: the saved history didn't all post in ${short.join(", ")}. After fixing it, an admin runs /transactionchannels action: Repost history.`);
    else log(`- Transactions channels: saved history posted${only ? ` in ${only.join(", ")}` : ""} (${Object.values(backlog).reduce((n, m) => n + (m?.length || 0), 0)} messages).`);
  } catch (e) {
    log(`- Discord Transactions channels failed: ${logError(e)}`);
  }
}
