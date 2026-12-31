// Pick tracker (picks.ts): a trade this sync found that matches an approved proposal gets that proposal's
// picks in settings.tradePicks (unless a commissioner already set them). Apart from sync-all.ts so it can be
// run on its own in tests.
import type { Mutate, SettingsResult } from "../src/lib/leagueSettingsCore";
import { logError } from "../src/lib/ea/syncReport";
import { syncedTrades } from "../src/lib/discord/tradeTransactions";
import type { TradeChannels } from "../src/lib/discord/tradeChannels";
import { proposalTradePicks } from "../src/lib/league/picks";
import type { TradePicks } from "../src/lib/league/history";
import type { LeagueData } from "../src/lib/league/types";

/** Returns the league's settings as saved, or null when nothing was written. Never fails the sync. */
export async function recordTradePicks(proposals: TradeChannels["proposals"], prev: LeagueData | null, data: LeagueData,
  log: (s: string) => void, update: (mutate: Mutate) => Promise<SettingsResult>): Promise<Record<string, unknown> | null> {
  try {
    const found = syncedTrades(prev, data, proposals)
      .map((g) => ({ key: g.key, got: g.match ? proposalTradePicks(g.match, data.teams) : {} }))
      .filter((x) => Object.keys(x.got).length);
    if (!found.length) return null;
    let n = 0;
    const r = await update((s) => {
      const all = { ...((s.tradePicks as TradePicks | undefined) || {}) };
      n = 0;
      for (const x of found) if (!all[x.key]) { all[x.key] = x.got; n++; }
      if (!n) return null;
      s.tradePicks = all;
      return s;
    });
    // this trade isn't looked for again, so the commissioner has to know
    if (!r.ok) { log("- Pick tracker: picks couldn't be saved; record them under Admin, Draft on the site."); return null; }
    if (n) log(`- Pick tracker: picks from ${n} approved trade${n === 1 ? "" : "s"} recorded.`);
    return r.settings;
  } catch (e) {
    log(`- Pick tracker update failed: ${logError(e)}`);
    return null;
  }
}
