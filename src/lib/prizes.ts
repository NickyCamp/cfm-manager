// Option B weekly prizes (Nick, 2026-12-06). Each game week every member bets from a fresh 10,000-chip
// balance (its own book: marketMode.ts prizeBook). Once all of that week's games are final and every bet on
// them has settled, the bot converts each member's PROFIT (prizeProfit.ts: the first 10,000 chips
// bet carry no downside; weeks begun before 2026-12-13's change use balance at the end − 10,000) into a Ticket prize: 500 to 15,000 in steps of 500, harder at the top
// (marketMode.ts prizeFor). Each prize is one market_ledger line ("prize-<book>"), so it shows up in
// #previous-week-payouts with a ready !add-money command and an Applied button, like Option A's results.
// A partial unique index (supabase/migrations/0012_option_b.sql) makes sure a week is never paid twice.
import { supabaseAdmin } from "@/lib/supabase/server";
import { weekTitle } from "@/lib/league/derive";
import type { LeagueData } from "@/lib/league/types";
import type { MarketBook } from "@/lib/league/marketTypes";
import { isPrizeBook, prizeBook, prizeBookWeek, prizeFor, prizeRulesOf, rulesForBook, weekProtected, weekStartOf } from "@/lib/marketMode";
import { prizeProfit } from "@/lib/prizeProfit";
import { weekTrades } from "@/lib/prizeTrades";
import { leagueSettingsById, updateLeagueSettings } from "@/lib/leagueSettings";
import { allRows, settlePrizeBooks } from "@/lib/marketStore";
import { floaterAt, floatersOf } from "@/lib/floaters";

/** Is a week over for prizes: every game with both teams set is final (or forced/disconnect, which void). */
export function weekDone(d: LeagueData, week: number) {
  const gs = d.games.filter((g) => g.stage === 1 && g.week === week && g.home && g.away);
  return gs.length > 0 && gs.every((g) => g.final || g.forced || g.disconnect);
}

/** What a run awarded: how many prize lines, and why it stopped early (null when it didn't). */
export type Awarded = { written: number; failed: string | null };
/** The line for the payouts report when prizes couldn't be awarded. */
export const prizeWarning = (reason: string) => `⚠️ Weekly prizes weren't all awarded this run (${reason.slice(0, 200)}). Post the report again with /payouts to retry.`;

/** Settles every Option B book, then writes the prize lines for every finished week not paid yet.
 *  Safe to call often (does nothing once a week is paid). */
export async function settlePrizeBooksAndAward(leagueId: string, d: LeagueData, mb: MarketBook): Promise<Awarded> {
  await settlePrizeBooks(leagueId, d, mb);
  return awardPrizes(leagueId, d);
}

/** The balance a weekly book starts with, recorded the first time anyone bets in it (see weekStartOf).
 *  Throws when it can't be read or recorded, which must not mean the standard balance. */
export async function lockWeekStart(leagueId: string, book: number, update: typeof updateLeagueSettings = updateLeagueSettings): Promise<number> {
  const r = await update(leagueId, (settings) => {
    const m = { ...((settings.prizeWeekStart as Record<string, number>) || {}) };
    if (m[String(book)]) return null;
    m[String(book)] = prizeRulesOf(settings).start;
    settings.prizeWeekStart = m;
    settings.prizeWeekProtect = { ...((settings.prizeWeekProtect as Record<string, boolean>) || {}), [String(book)]: true };
    return settings;
  });
  if (!r.ok) throw new Error(r.error || "Couldn't record the week's balance.");
  return weekStartOf(r.settings, book);
}

/** What awarding reads; tests pass their own. */
export type AwardDeps = { db: () => ReturnType<typeof supabaseAdmin>; settings: typeof leagueSettingsById };

/** Writes the prize lines. When the open-bets count or the league's settings can't be read, nothing is awarded this run
 *  (a failed read never means "no open bets" or "default rules"); the next run tries again. Never throws, so a failure
 *  here stops only the prizes; the reason comes back for the report. */
export async function awardPrizes(leagueId: string, d: LeagueData, deps: AwardDeps = { db: supabaseAdmin, settings: leagueSettingsById }): Promise<Awarded> {
  let written = 0;
  let failed: string | null = null;
  try {
    // a forced or disconnected game doesn't count; without knowing which they are, no week is paid
    if (d.overlaysUnread) throw new Error("couldn't read the league's forced results");
    const db = deps.db();
    const settings = await deps.settings(leagueId);
    if (!settings) throw new Error("couldn't read the league's settings");
    const rules = prizeRulesOf(settings);
    const floaters = floatersOf(settings);
    const lo = prizeBook(d.season.year, 0), hi = prizeBook(d.season.year, 99);
    const wallets = await allRows<{ season: number; user_id: string; cash: number }>((f, t) => db.from("market_wallets").select("season, user_id, cash").eq("league_id", leagueId).gte("season", lo).lte("season", hi).order("season").order("user_id").range(f, t));
    const byBook = new Map<number, { user: string; cash: number }[]>();
    for (const w of wallets) {
      const b = Number(w.season);
      if (!isPrizeBook(b)) continue;
      const list = byBook.get(b) || [];
      list.push({ user: w.user_id, cash: Number(w.cash) });
      byBook.set(b, list);
    }
    // every finished week is counted before anything is written
    const ready: number[] = [];
    for (const b of byBook.keys()) {
      if (!weekDone(d, prizeBookWeek(b))) continue;
      // every bet on the week settled (an open position means a result hasn't synced yet)
      const { count, error } = await db.from("market_positions").select("user_id", { count: "exact", head: true }).eq("league_id", leagueId).eq("season", b);
      if (error || count == null) throw new Error(`couldn't count open bets in ${b}: ${error?.message || "no count"}`);
      if (!count) ready.push(b);
    }
    for (const b of ready) {
      const week = prizeBookWeek(b);
      const key = `prize-${b}`;
      const { data: done, error: de } = await db.from("market_ledger").select("user_id").eq("league_id", leagueId).eq("market_key", key);
      if (de) throw new Error(`couldn't read the prizes already paid in ${b}: ${de.message}`);
      const paid = new Set((done || []).map((r) => r.user_id));
      const title = weekTitle(d, 1, week);
      const history = weekProtected(settings, b) ? await weekTrades(leagueId, b, db) : null;
      for (const w of byBook.get(b)!) {
        if (paid.has(w.user)) continue;
        // floaters (Nick, 2026-12-09): bragging rights only. A week counts as a floater week when their first bet
        // in it was placed while they were a floater (so becoming one, or leaving, mid-week doesn't flip it).
        const fl = floaters[w.user];
        if (fl) {
          const { data: first, error: fe } = await db.from("market_trades").select("created_at").eq("league_id", leagueId).eq("season", b).eq("user_id", w.user).order("id").limit(1).maybeSingle();
          if (fe) console.error("prize floater check", b, w.user, fe.message); // skipped this run
          if (!first || floaterAt(fl, String(first.created_at))) continue;
        }
        const start = weekStartOf(settings, b, rules);
        const profit = history ? prizeProfit(history.trades.get(w.user) || [], history.voids, start) : Math.round(w.cash - start);
        const prize = prizeFor(profit, rulesForBook(rules, b));
        if (prize <= 0) continue;
        const { error } = await db.from("market_ledger").insert({
          league_id: leagueId, book: b, user_id: w.user, kind: "credit", market_key: key, amount: prize, cost: start, payout: Math.round(w.cash),
          note: `${d.season.year} ${title} prize: +${profit.toLocaleString("en-US")} chips profit → ${prize.toLocaleString("en-US")} Tickets`,
        });
        if (!error) written++;
        else if (error.code !== "23505") console.error("prize line", b, w.user, error.message); // 23505: already paid (another run got there first)
      }
    }
  } catch (e) {
    failed = (e as Error).message;
    console.error("prizes not awarded this run", leagueId, failed);
  }
  return { written, failed };
}
