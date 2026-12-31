// Pick tracker (picks.ts): every approved proposal's picks get recorded once its trade is in the transaction log, in
// settings.tradePicks (settings.pickMoves for picks only), unless something is already recorded there. Each sync looks
// at all of them, not just this sync's trades, so one that was missed is caught up (planPickCatchUp). Apart from
// sync-all.ts so it can be run on its own in tests.
import type { Mutate, SettingsResult } from "../src/lib/leagueSettingsCore";
import { logError } from "../src/lib/ea/syncReport";
import type { TradeChannels } from "../src/lib/discord/tradeChannels";
import { planPickCatchUp, type PickCatchUp, type PickMove, type ProposalPicks, type Unmatched } from "../src/lib/league/picks";
import type { TradePicks, TxEvent } from "../src/lib/league/history";
import type { LeagueData } from "../src/lib/league/types";

const WHY: Record<Unmatched, string> = {
  "no-trade": "has no matching trade in the transaction log after the proposal yet, so its picks aren't recorded. If it was already made in Madden, record the picks under Admin, Draft on the site.",
  taken: "matches only a trade that another approved proposal was recorded as, so its picks weren't added. If it was a separate trade, a commissioner can record them under Admin, Draft on the site.",
  unreadable: "has picks that can't be read now, so they weren't recorded. A commissioner can record them under Admin, Draft on the site.",
};

/** Returns the league's settings as saved, or null when nothing was written. Never fails the sync. */
export async function recordTradePicks(data: LeagueData, events: TxEvent[],
  log: (s: string) => void, update: (mutate: Mutate) => Promise<SettingsResult>): Promise<Record<string, unknown> | null> {
  try {
    let plan: PickCatchUp | undefined;
    const r = await update((s) => {
      plan = planPickCatchUp((s.tradeChannels as TradeChannels | undefined)?.proposals, data.teams, events, {
        tradePicks: s.tradePicks as TradePicks | undefined,
        pickMoves: s.pickMoves as PickMove[] | undefined,
        proposalPicks: s.proposalPicks as ProposalPicks | undefined,
      });
      if (!plan.changed) return null;
      if (plan.recorded.some((x) => x.key !== "moves")) s.tradePicks = plan.tradePicks;
      if (plan.recorded.some((x) => x.key === "moves")) s.pickMoves = plan.pickMoves;
      s.proposalPicks = plan.done;
      return s;
    });
    if (!r.ok) { log("- Pick tracker: approved trades' picks couldn't be saved; the next sync tries again."); return null; }
    if (!plan || !r.changed) return null;
    const n = plan.recorded.length;
    // not from this sync's own trades: one an earlier sync saw, or a picks-only approval never recorded
    const old = plan.recorded.filter((x) => !x.key.startsWith(`${data.pulledAt}:`)).length;
    if (n) log(`- Pick tracker: picks from ${n} approved trade${n === 1 ? "" : "s"} recorded${old ? ` (${old} backfilled from earlier)` : ""}.`);
    for (const { p, why } of plan.unmatched) log(`- Pick tracker: the approved ${p.a} ⇄ ${p.b} trade ${WHY[why]}`);
    return r.settings;
  } catch (e) {
    log(`- Pick tracker update failed: ${logError(e)}`);
    return null;
  }
}
