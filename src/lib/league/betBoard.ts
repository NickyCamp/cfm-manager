// Betting leaderboard (Nick, 2026-12-08): "a betting leaderboard able to be sorted by week's winnings, season's
// winnings, and full year's winnings and a loser board for the worst losses, the discord command can pull up charts".
//
// Pure: takes the league's trades (one currency: the league's current market mode) and works out each bet's
// result. A bet = one member's position on one line (book + market + outcome + side). It counts once it's
// closed: settled, cancelled/cashed out, or voided. Open bets don't count yet.
//   net = what came back (sells, cancels, settlement payouts) − what went in (buys) + void corrections.
// Week: Option B books carry their game week; other books use the game's week for game lines and props
// (futures count for the season and all-time only).

export type BoardSort = "week" | "season" | "all";

export type TradeIn = {
  id: number; book: number; user: string; market: string; outcome: string; side: "yes" | "no";
  kind: "buy" | "sell" | "settle"; qty: number; amount: number; at: string;
};

export type ClosedBet = {
  user: string; book: number; season: number; week: number | null;
  market: string; outcome: string; side: "yes" | "no";
  staked: number; net: number; price: number;   // price: average % paid on the buys (0–100)
  settled: boolean;                              // false = cancelled / cashed out before it settled
  voided: boolean;
  at: string;                                    // when it closed
};

export type BoardRow = {
  user: string; name: string; team: string;
  net: number; staked: number; bets: number; won: number; lost: number; push: number;
  best: number; worst: number;
  prize: number;   // Option B: Ticket prizes won in this range
};

export type WorstBet = ClosedBet & { name: string; team: string; pick: string; where: string };

export type BetBoard = {
  sort: BoardSort;
  season: number;
  week: number | null;            // week index (stage 1) for sort = week
  title: string;                  // "Week 9", "2028 season", "All years"
  currency: "chips" | "tickets" | "usd";
  rows: BoardRow[];               // best to worst by net
  worst: WorstBet[];              // biggest single losing bets, worst first
  weeks: { season: number; week: number }[];   // weeks with results, newest first
  seasons: number[];              // seasons with results, newest first
  totals: { bets: number; staked: number; members: number };
};

type Ctx = {
  bookInfo: (book: number) => { season: number; week: number | null; ok: boolean };   // ok = book in this currency
  weekOfGame: (season: number, market: string) => number | null;
  unit: number;
};

/** Every closed bet, from the raw trades (ordered by id) plus void deltas by trade id. */
export function closedBets(trades: TradeIn[], voids: Map<number, number>, ctx: Ctx): ClosedBet[] {
  type Acc = { b: TradeIn; qty: number; flow: number; staked: number; boughtQty: number; settled: boolean; voided: boolean; at: string };
  const acc = new Map<string, Acc>();
  for (const t of trades) {
    const info = ctx.bookInfo(t.book);
    if (!info.ok) continue;
    const k = `${t.book}|${t.user}|${t.market}|${t.outcome}|${t.side}`;
    let a = acc.get(k);
    if (!a) { a = { b: t, qty: 0, flow: 0, staked: 0, boughtQty: 0, settled: false, voided: false, at: t.at }; acc.set(k, a); }
    const amt = Number(t.amount) || 0, q = Number(t.qty) || 0;
    if (t.kind === "buy") { a.qty += q; a.flow -= amt; a.staked += amt; a.boughtQty += q; }
    else { a.qty -= q; a.flow += amt; if (t.kind === "settle") a.settled = true; }
    const v = voids.get(t.id);
    if (v) { a.flow += v; a.voided = true; }
    if (t.at > a.at) a.at = t.at;
  }
  const out: ClosedBet[] = [];
  for (const a of acc.values()) {
    if (!a.staked) continue;
    if (!a.settled && a.qty > 0.0001) continue;          // still open
    const info = ctx.bookInfo(a.b.book);
    const week = info.week ?? ctx.weekOfGame(info.season, a.b.market);
    out.push({
      user: a.b.user, book: a.b.book, season: info.season, week,
      market: a.b.market, outcome: a.b.outcome, side: a.b.side,
      staked: round(a.staked), net: round(a.flow),
      price: a.boughtQty ? Math.round((a.staked / a.boughtQty / ctx.unit) * 100) : 0,
      settled: a.settled, voided: a.voided, at: a.at,
    });
  }
  return out;
}

const round = (x: number) => Math.round(x * 100) / 100;

export function inRange(b: { season: number; week: number | null }, sort: BoardSort, season: number, week: number | null) {
  if (sort === "all") return true;
  if (b.season !== season) return false;
  return sort === "season" || (week != null && b.week === week);
}

/** Bets that count on the board (Nick, 2026-12-08: a Week 8 board ranked people for bets that never played out):
 *  - a game line or prop cancelled before kickoff isn't a bet that was decided (cancels cost at most a chip or two)
 *  - voided bets (/voidbets, sims, tied games) come back at exactly the stake: net 0, nothing was won or lost
 *  Season-long cash-outs still count: that's a real result. */
export const counts = (b: ClosedBet) => {
  if (!b.settled && /^(game|props)-/.test(b.market)) return false;
  return Math.abs(b.net) >= 0.5;
};

/** The board for one range. `prizes`: Option B Ticket prizes by member with their book's season/week. */
export function buildBoard(a: {
  bets: ClosedBet[]; prizes: { user: string; season: number; week: number | null; amount: number }[];
  sort: BoardSort; season: number; week?: number | null; currency: BetBoard["currency"];
  who: (user: string) => { name: string; team: string };
  describe: (b: ClosedBet) => { pick: string; where: string };
  weekTitle: (season: number, week: number) => string;
}): BetBoard {
  const all = a.bets;
  a = { ...a, bets: all.filter(counts) };
  const weeks = [...new Map(a.bets.filter((b) => b.week != null).map((b) => [`${b.season}|${b.week}`, { season: b.season, week: b.week! }])).values()]
    .sort((x, y) => y.season - x.season || y.week - x.week);
  const seasons = [...new Set(a.bets.map((b) => b.season))].sort((x, y) => y - x);
  // default week: the newest week with results in the chosen season (or the newest overall)
  let season = a.season, week = a.week ?? null;
  if (a.sort === "week" && week == null) {
    const w = weeks.find((x) => x.season === season) ?? weeks[0];
    if (w) { season = w.season; week = w.week; }
  }
  const scoped = a.bets.filter((b) => inRange(b, a.sort, season, week));
  const rows = new Map<string, BoardRow>();
  const row = (u: string) => {
    let r = rows.get(u);
    if (!r) { const w = a.who(u); r = { user: u, name: w.name, team: w.team, net: 0, staked: 0, bets: 0, won: 0, lost: 0, push: 0, best: 0, worst: 0, prize: 0 }; rows.set(u, r); }
    return r;
  };
  for (const b of scoped) {
    const r = row(b.user);
    r.net += b.net; r.staked += b.staked; r.bets++;
    if (b.net > 0.005) r.won++; else if (b.net < -0.005) r.lost++; else r.push++;
    r.best = Math.max(r.best, b.net); r.worst = Math.min(r.worst, b.net);
  }
  for (const p of a.prizes) if (inRange(p, a.sort, season, week) && p.amount > 0) row(p.user).prize += p.amount;
  const list = [...rows.values()].map((r) => ({ ...r, net: round(r.net), staked: round(r.staked) }))
    .sort((x, y) => y.net - x.net || y.prize - x.prize || x.name.localeCompare(y.name));
  const worst = scoped.filter((b) => b.net < -0.005).sort((x, y) => x.net - y.net || y.staked - x.staked).slice(0, 10)
    .map((b) => ({ ...b, ...a.who(b.user), ...a.describe(b) }));
  const title = a.sort === "all" ? "All years" : a.sort === "season" ? `${season} season` : week != null ? `${a.weekTitle(season, week)} · ${season}` : `${season}`;
  return {
    sort: a.sort, season, week, title, currency: a.currency, rows: list, worst, weeks, seasons,
    totals: { bets: scoped.length, staked: round(scoped.reduce((s, b) => s + b.staked, 0)), members: list.length },
  };
}

/** Losers board order: worst net first (only members who are down). */
export const losers = (b: BetBoard) => b.rows.filter((r) => r.net < -0.005).sort((x, y) => x.net - y.net);

export const fmtAmt = (x: number, currency: BetBoard["currency"], sign = true) => {
  const n = Math.abs(x) >= 100 || currency !== "usd" ? Math.round(Math.abs(x)).toLocaleString("en-US") : Math.abs(x).toFixed(2);
  const s = sign ? (x > 0.005 ? "+" : x < -0.005 ? "−" : "") : x < -0.005 ? "−" : "";
  return currency === "usd" ? `${s}$${n}` : `${s}${n}`;
};
export const unitName = (c: BetBoard["currency"]) => (c === "chips" ? "chips" : c === "tickets" ? "Tickets" : "");
