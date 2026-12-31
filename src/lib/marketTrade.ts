// One trade, from the site or from a Discord button: every check (membership, market open,
// kickoff, EA's live "played" flag), then play money or Tickets, then the Discord post.
import { after } from "next/server";
import { getLeagueData } from "@/lib/league/load";
import { awardWho, isAwardMarket, marketBook, withAwardPlayers } from "@/lib/league/markets";
import { closeTimeOf, readBetCaps, teamsOfUser, fmtET, isMember, marketsShared, memberNames, placeTrade, placePick, prizeStakes, recordAfterTrade, betThisWeek, userPicks, weekStartedAt, suspendedNow } from "@/lib/marketStore";
import { postBet, postPick } from "@/lib/discord/marketChannels";
import { bookKey } from "@/lib/tickets";
import { bookForMarket, marketModeOf, PRIZE_UNIT, prizeBookWeek, prizeRulesOf, rulesForBook } from "@/lib/marketMode";
import { leagueBySlug } from "@/lib/discord/links";
import { ladderGroup } from "@/lib/league/marketTypes";
import { lockWeekStart } from "@/lib/prizes";
import { weekTitle } from "@/lib/league/derive";
import { dataBehind, eaSaysOver, liveWeek, liveWeekForBet } from "@/lib/eaLive";
import { requestSync } from "@/lib/sync";
import { isFloater } from "@/lib/floaters";
import { supabaseAdmin } from "@/lib/supabase/server";
import { updateLeagueSettings } from "@/lib/leagueSettings";

/** Members, plus floaters (Nick, 2026-12-09: no team, bet for bragging rights; no Ticket prizes or payouts). */
async function canBet(leagueId: string, userId: string): Promise<{ ok: boolean; floater: boolean }> {
  if (await isMember(leagueId, userId)) return { ok: true, floater: false };
  const floater = await isFloater(leagueId, userId).catch(() => false);
  return { ok: floater, floater };
}

export type TradeArgs = {
  slug: string; leagueId: string; userId: string; market: string; outcome: string;
  side: "yes" | "no"; kind: "buy" | "sell"; amount?: number; qty?: number;
};
export type TradeResult =
  | { ok: true; qty: number; amount: number; before: number; after: number; outcomeLabel: string; marketTitle: string; tickets: boolean; cashout: boolean; currency: "usd" | "tickets" | "chips"; unit: number; weekLabel?: string;
      /** The trade went in, but something the member is owed couldn't be sent or recorded: always show it. */
      warning?: string }
  | { ok: false; status: number; error: string };

/** The database reads and writes a bet is checked against. Each throws when it fails: a bet never goes by a default. */
export function betChecks(db: () => ReturnType<typeof supabaseAdmin> = supabaseAdmin, update: typeof updateLeagueSettings = updateLeagueSettings) {
  return {
    suspended: (leagueId: string, season: number, week: number, playerId: number) => suspendedNow(leagueId, season, week, playerId, db()),
    closeTime: (leagueId: string, season: number, gameId: number) => closeTimeOf(leagueId, season, gameId, db()),
    caps: async (leagueId: string, tickets: boolean) => {
      const r = await readBetCaps(leagueId, tickets, db());
      if (r.error) throw new Error(r.error);
      return r.caps;
    },
    weekStart: (leagueId: string, weekKey: string) => weekStartedAt(leagueId, weekKey, update),
    betSince: (leagueId: string, userId: string, since: string) => betThisWeek(leagueId, userId, since, db()),
    weekBalance: (leagueId: string, book: number) => lockWeekStart(leagueId, book, update),
  };
}
/** Everything a trade reaches outside for; tests pass fakes. */
export type BetDeps = ReturnType<typeof betChecks> & {
  shared: typeof marketsShared;
  canBet: typeof canBet;
  data: typeof getLeagueData;
  league: typeof leagueBySlug;
  liveForBet: typeof liveWeekForBet;
  live: typeof liveWeek;
  teams: typeof teamsOfUser;
  stakes: typeof prizeStakes;
  place: typeof placeTrade;
  /** After the answer has gone out. */
  later: (work: () => unknown) => void;
};
export const realBets = (): BetDeps => ({
  ...betChecks(), shared: marketsShared, canBet, data: getLeagueData, league: leagueBySlug, liveForBet: liveWeekForBet, live: liveWeek,
  teams: teamsOfUser, stakes: prizeStakes, place: placeTrade, later: after,
});

/** A read or write a bet needs failed: the bet is refused. */
class Unchecked extends Error {
  constructor(readonly what: string, cause: Error) { super(cause.message); }
}
const must = async <T>(what: string, work: () => Promise<T>): Promise<T> => {
  try { return await work(); } catch (e) { throw new Unchecked(what, e as Error); }
};

export async function executeTrade(a: TradeArgs, deps: BetDeps = realBets()): Promise<TradeResult> {
  try { return await trade(a, deps); } catch (e) {
    if (!(e instanceof Unchecked)) throw e;
    console.error(`trade refused, couldn't check ${e.what}`, a.leagueId, e.message);
    return { ok: false, status: 503, error: `Couldn't check ${e.what} just now, so nothing was traded. Try again in a minute.` };
  }
}

async function trade(a: TradeArgs, deps: BetDeps): Promise<TradeResult> {
  if (!(await deps.shared())) return { ok: false, status: 503, error: "Shared trading isn't set up yet." };
  const who = await deps.canBet(a.leagueId, a.userId);
  if (!who.ok) return { ok: false, status: 403, error: "Only members of this league (and its floaters) can trade." };
  const amount = Number(a.amount), qty = Number(a.qty);
  if (a.kind === "buy" && !(amount > 0 && amount <= 100_000_000)) return { ok: false, status: 400, error: "Enter an amount." };
  if (a.kind === "sell" && !(qty >= 1)) return { ok: false, status: 400, error: "Nothing to sell." };

  const d = await deps.data(a.slug);
  if (!d) return { ok: false, status: 404, error: "No league data yet." };
  // forced and disconnected games close betting: unless they were just read, nothing is traded
  if (d.overlaysUnread) return { ok: false, status: 503, error: "Couldn't check this game's status. Try again in a minute." };
  // award markets: any eligible player can be bet on, listed or not
  const m = withAwardPlayers(marketBook(d), d, [[a.market, a.outcome]]).markets.find((x) => x.key === a.market);
  const o = m?.outcomes.find((x) => x.id === a.outcome);
  if (!m || !o) return { ok: false, status: 404, error: isAwardMarket(a.market) ? `That player can't win this award (it needs ${awardWho(d, a.market)}).` : "That market doesn't exist any more." };
  if (m.settled || m.closed || o.state !== "open") return { ok: false, status: 409, error: "That market has closed." };

  // /suspendbet: the cached league data can lag the suspension by up to a minute, so check the database
  if (a.kind === "buy" && m.gameId && o.player && a.market.startsWith("props-")) {
    const g = d.games.find((x) => x.id === m.gameId);
    if (g && (await must("whether he's suspended", () => deps.suspended(a.leagueId, d.season.year, g.week, o.player!)))) {
      const pl = d.players.find((x) => x.id === o.player);
      return { ok: false, status: 409, error: `${pl ? `${pl.first} ${pl.last}` : "That player"} is suspended this week, so his props are off the board.` };
    }
  }

  // Game and player-prop markets: closed at the scheduled kickoff, and the moment EA says the game was played.
  if (m.gameId) {
    const gameId = m.gameId;
    const c = await must("when betting on this game closes", () => deps.closeTime(a.leagueId, d.season.year, gameId));
    if (c && Date.parse(c.closeAt) <= Date.now()) return { ok: false, status: 409, error: `Betting on this game closed at kickoff (${fmtET(c.closeAt)}).` };
    const lw = await deps.liveForBet(a.slug);
    const live = lw?.live ?? null;
    const g = d.games.find((x) => x.id === m.gameId);
    // EA says this game was played, or the league advanced past its week. New-week games stay open
    // between an EA advance and the sync (Nick, 2026-12-21).
    if (live && (g ? eaSaysOver(live, g) : live.played.has(m.gameId))) {
      deps.later(() => requestSync(a.slug, { minGapMs: 10 * 60_000, mode: "auto", by: "market-close" }).then(() => {}, () => {}));
      return { ok: false, status: 409, error: "EA says this game has been played, so betting is closed. It settles at the next sync." };
    }
    // Next week's games (Option B opens two weeks) can't be played before the league advances, so they
    // don't need EA's answer (Nick, 2026-12-08). Once EA advances past a game's week, eaSaysOver above closes it until the sync.
    const laterWeek = Boolean(g && g.stage === d.season.stage && g.week > d.season.week);
    if (!live && !laterWeek && !(c && Date.parse(c.closeAt) > Date.now())) {
      return { ok: false, status: 503, error: "Couldn't reach EA to check this game hasn't been played yet. Try again in a minute, or set a kickoff time for it (/kickoff) and betting stays open until then." };
    }
  }

  // Season-long markets (Super Bowl, divisions, playoff spots, win totals, awards, leaders): their prices
  // come from the last sync. If EA already has a result the data doesn't (a game played, or an advance),
  // those prices are stale and someone who knows the result could buy or cash out against them. Trading
  // them is paused until the sync that records the result has rebuilt the prices; asked of EA fresh on every trade.
  if (!m.gameId) {
    const live = await deps.live(a.slug, { fresh: true });
    if (!live) return { ok: false, status: 503, error: "Couldn't check with EA that no games have been played since the last sync, so season-long bets are paused for the moment. Try again in a minute." };
    if (dataBehind(a.slug, live, d)) {
      deps.later(() => requestSync(a.slug, { minGapMs: 10 * 60_000, mode: "auto", by: "market-pause" }).then(() => {}, () => {}));
      return { ok: false, status: 409, error: "A game has been played since the last sync, so season-long bets are paused while the prices update. Try again in a few minutes." };
    }
  }

  // one read for the mode and the Option B rules: a league that can't be read is not a play-money league on the standard rules
  const lg = await must("the league's settings", async () => {
    const row = await deps.league(a.slug);
    if (!row) throw new Error("the league couldn't be read");
    return row;
  });
  const mi = await marketModeOf(a.slug, async () => lg);
  const tickets = mi.tickets;
  const prize = mi.mode === "prize";
  // floaters never put real Tickets in (they'd be betting money there are no payouts for)
  if (who.floater && tickets && !prize) return { ok: false, status: 403, error: "Floaters bet for bragging rights only, and this league bets real Tickets right now (Option A), so floaters can't bet until it's back on Option B." };
  // Option B: season-long markets are picks, not bets (no balance behind them)
  if (prize && !m.gameId) return { ok: false, status: 400, error: "In this league, season-long markets are picks: choose an outcome and tap Pick (no balance needed)." };
  const book = bookForMarket(mi.mode, d, a.market);
  if (book == null) return { ok: false, status: 404, error: "That game isn't on the schedule." };
  const weekLabel = prize ? weekTitle(d, 1, prizeBookWeek(book)) : undefined;
  if (a.kind === "buy") {
    // Integrity (Nick, 2026-11-14): managers can't bet on their own game at all (either team or its props),
    // and can't bet against their own team anywhere else. Backing your own team in futures is fine.
    // The member's team comes from EA (the team their connected EA name controls) or league_members.team_abbr.
    // If it can't be looked up, the bet is refused rather than let through unchecked.
    let abbrs: string[];
    try { abbrs = (await deps.teams(a.leagueId, a.userId)).map((x) => x.toLowerCase()); }
    catch (e) { console.error("own-team check", (e as Error).message); return { ok: false, status: 503, error: "Couldn't check which team you run just now, so no bet was placed. Try again in a minute." }; }
    const mine = new Set(d.teams.filter((t) => abbrs.includes(t.abbr.toLowerCase())).map((t) => t.id));
    if (mine.size) {
      const g = m.gameId ? d.games.find((x) => x.id === m.gameId) : undefined;
      if (g && (mine.has(g.home) || mine.has(g.away))) return { ok: false, status: 403, error: "You can't bet on your own game: not either team, and not its player props." };
      if (o.team != null && mine.has(o.team) && a.side === "no") return { ok: false, status: 403, error: "You can't bet against your own team." };
    }
  }
  // Option B bet limits (/prizerules; Nick, 2026-12-07): at least 100 a bet, at most 1,000 on one player
  // prop (every line of the same player's stat counts together) and 2,500 on one game altogether.
  // What's already staked counts (open bets at what they cost; a cancel gives the room back).
  let limits: { gameId: number; gameCap: number | null; propGroup: string | null; propCap: number | null } | null = null;
  if (a.kind === "buy" && prize && m.gameId) {
    const pr = rulesForBook(prizeRulesOf(lg.settings), book);
    // checked again inside the trade (migration 0014), where a double tap can't pass twice
    limits = { gameId: m.gameId, gameCap: pr.perGame || null, propGroup: ladderGroup(a.market, a.outcome) ?? (a.market.startsWith("props-") ? a.outcome : null), propCap: pr.perProp || null };
    const c = (n: number) => `${Math.round(n).toLocaleString("en-US")} chips`;
    if (pr.minBet && amount < pr.minBet) return { ok: false, status: 400, error: `The smallest bet is ${c(pr.minBet)}.` };
    if (pr.perGame || pr.perProp) {
      let st: Awaited<ReturnType<typeof prizeStakes>>;
      try { st = await deps.stakes(a.leagueId, book, a.userId, m.gameId); }
      catch (e) { console.error("prize stakes", (e as Error).message); return { ok: false, status: 503, error: "Couldn't check your bets on this game just now, so no bet was placed. Try again in a minute." }; }
      if (pr.perGame && st.game + amount > pr.perGame) {
        const left = Math.max(0, pr.perGame - st.game);
        return { ok: false, status: 400, error: `The most you can bet on one game (its lines and props together) is ${c(pr.perGame)}. You have ${c(st.game)} on this game, so you can bet ${left >= (pr.minBet || 1) ? `up to ${c(left)} more` : "nothing more"} on it.` };
      }
      const grp = ladderGroup(a.market, a.outcome) ?? (a.market.startsWith("props-") ? a.outcome : null);
      if (grp != null && pr.perProp) {
        const used = st.props.get(grp) || 0;
        if (used + amount > pr.perProp) {
          const left = Math.max(0, pr.perProp - used);
          return { ok: false, status: 400, error: `The most you can bet on one player prop (all its lines together) is ${c(pr.perProp)}. You have ${c(used)} on it, so you can bet ${left >= (pr.minBet || 1) ? `up to ${c(left)} more` : "nothing more"} on it.` };
        }
      }
    }
  }
  // the league's caps (/betcap): per bet, and per member per Madden week
  let weekCap: { cap: number; since: string } | null = null;
  if (a.kind === "buy" && !prize) { // Option B: the weekly 10,000 balance is the limit
    const caps = await must("the league's bet limits", () => deps.caps(a.leagueId, Boolean(tickets)));
    const fmt = (n: number) => (tickets ? `${Math.round(n).toLocaleString("en-US")} Tickets` : `$${n.toLocaleString("en-US")}`);
    if (caps.perBet != null && amount > caps.perBet) return { ok: false, status: 400, error: `The most one bet can be is ${fmt(caps.perBet)}.` };
    if (caps.perUserWeek != null) {
      const since = await must("what you've bet this week", () => deps.weekStart(a.leagueId, `${d.season.year}:${d.season.stage}:${d.season.week}`));
      weekCap = { cap: caps.perUserWeek, since }; // checked again inside the trade, where two bets at once can't both pass
      const used = await must("what you've bet this week", () => deps.betSince(a.leagueId, a.userId, since));
      if (used + amount > caps.perUserWeek) return { ok: false, status: 400, error: `The most anyone can bet in one week is ${fmt(caps.perUserWeek)}. You've bet ${fmt(used)} this week, so you can bet up to ${fmt(Math.max(0, caps.perUserWeek - used))} more until the league advances.` };
    }
  }
  const extend = isAwardMarket(a.market) ? (ids: string[]) => withAwardPlayers(marketBook(d), d, ids.map((id) => [a.market, id] as [string, string])).markets.find((x) => x.key === a.market) : undefined;
  const startCash = prize && a.kind === "buy" ? await must("your weekly balance", () => deps.weekBalance(a.leagueId, book)) : undefined;
  const r = await deps.place({ leagueId: a.leagueId, book, userId: a.userId, market: a.market, outcome: a.outcome, side: a.side, kind: a.kind, priced: m, amount, qty, tickets, extend, weekCap, limits,
    ...(prize ? { unit: PRIZE_UNIT, startCash, weekLabel } : {}) });
  if (!r.ok) return { ok: false, status: 409, error: r.error };

  // Post it in the league's Discord Markets channels (if set up) and refresh the prices there.
  const uid = a.userId;
  const bk = tickets ? bookKey(d.season.year, true) : d.season.year;
  if (!prize) deps.later(() => recordAfterTrade(a.leagueId, bk, m).then(() => {}, (e) => console.error("price history", (e as Error).message)));
  deps.later(async () => {
    const who = (await memberNames([uid]).catch(() => new Map<string, string>())).get(uid) || "Someone";
    await postBet(a.slug, { who, marketKey: a.market, outcomeId: a.outcome, outcomeLabel: o.label, side: a.side, kind: a.kind, qty: r.qty, amount: r.amount, before: r.before, after: r.after })
      .catch((e) => console.error("discord bet post", (e as Error).message));
  });
  return { ok: true, qty: r.qty, amount: r.amount, before: r.before, after: r.after, outcomeLabel: o.label, marketTitle: m.title, tickets: Boolean(tickets), cashout: r.cashout,
    currency: prize ? "chips" : tickets ? "tickets" : "usd", unit: prize || tickets ? 100 : 1, weekLabel, ...(r.warning ? { warning: r.warning } : {}) };
}

/** Option B: a pick on a season-long market (no stake). Recorded with the price at that moment and the time;
 *  the member's latest pick per market is the live one. Same integrity rules as bets: nothing against your own team. */
export async function executePick(a: { slug: string; leagueId: string; userId: string; market: string; outcome: string }): Promise<{ ok: true; label: string; title: string; price: number; replaced: boolean } | { ok: false; status: number; error: string }> {
  if (!(await marketsShared())) return { ok: false, status: 503, error: "Shared trading isn't set up yet." };
  if (!(await canBet(a.leagueId, a.userId)).ok) return { ok: false, status: 403, error: "Only members of this league (and its floaters) can make picks." };
  const mi = await marketModeOf(a.slug);
  if (mi.mode !== "prize") return { ok: false, status: 400, error: "Picks are only for leagues on Option B." };
  const d = await getLeagueData(a.slug);
  if (!d) return { ok: false, status: 404, error: "No league data yet." };
  const m = withAwardPlayers(marketBook(d), d, [[a.market, a.outcome]]).markets.find((x) => x.key === a.market);
  const o = m?.outcomes.find((x) => x.id === a.outcome);
  if (!m || !o) return { ok: false, status: 404, error: isAwardMarket(a.market) ? `That player can't win this award (it needs ${awardWho(d, a.market)}).` : "That market doesn't exist any more." };
  if (m.gameId) return { ok: false, status: 400, error: "Games are bet with your weekly balance, not picked." };
  if (m.settled || m.closed || o.state !== "open") return { ok: false, status: 409, error: "That market has closed." };
  const live = await liveWeek(a.slug, { fresh: true });
  if (live && dataBehind(a.slug, live, d)) return { ok: false, status: 409, error: "A game has been played since the last sync, so picks are paused while the odds update. Try again in a few minutes." };
  const before = (await userPicks(a.leagueId, d.season.year, a.userId)).find((p) => p.m === a.market);
  if (before?.o === a.outcome) return { ok: false, status: 409, error: `You already picked ${o.label} (at ${Math.round(before.price * 100)}%).` };
  try { await placePick({ leagueId: a.leagueId, season: d.season.year, userId: a.userId, market: a.market, outcome: a.outcome, label: o.label, price: o.p }); }
  catch (e) { return { ok: false, status: 500, error: (e as Error).message }; }
  const uid = a.userId;
  after(async () => {
    const who = (await memberNames([uid]).catch(() => new Map<string, string>())).get(uid) || "Someone";
    await postPick(a.slug, { who, marketTitle: m.title, outcomeLabel: o.label, price: o.p, replaced: Boolean(before) }).catch((e) => console.error("discord pick post", (e as Error).message));
  });
  return { ok: true, label: o.label, title: m.title, price: o.p, replaced: Boolean(before) };
}
