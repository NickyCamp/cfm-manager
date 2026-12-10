// /stakes (Nick, 2026-12-10): "see the summary of the wagers on that game". Pure: takes the raw trades on one
// game (its game line and every prop) plus void corrections and rebuilds each member's bets with a status,
// then totals them. Unlike the leaderboard (betBoard.ts), open bets are included here.
//
// A bet = one member's position on one line (book + market + outcome + side), the same unit the leaderboard uses.
import type { ClosedBet, TradeIn } from "./betBoard";

export type StakeStatus = "open" | "won" | "lost" | "void" | "cancelled";

/** A bet on this game. `staked` is what's riding now while open, else everything the member put in. */
export type StakeBet = ClosedBet & { status: StakeStatus };

const round = (x: number) => Math.round(x * 100) / 100;

/** Every bet on the trades given (all on one game). `voids` = void correction by trade id. `unit` = what one
 *  contract pays (so price is the % paid). */
export function stakeBets(trades: TradeIn[], voids: Map<number, number>, unit: number, bookYear: (book: number) => number): StakeBet[] {
  type Acc = { b: TradeIn; qty: number; flow: number; staked: number; boughtQty: number; settled: boolean; voided: boolean; at: string };
  const acc = new Map<string, Acc>();
  for (const t of trades) {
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
  const out: StakeBet[] = [];
  for (const a of acc.values()) {
    if (!a.staked) continue;
    const open = !a.settled && a.qty > 0.0001;
    const net = round(a.flow);
    let status: StakeStatus;
    if (open) status = "open";
    else if (a.voided || (a.settled && Math.abs(net) < 0.5)) status = "void";   // voided, or settled for exactly the stake
    else if (!a.settled) status = "cancelled";
    else status = net > 0 ? "won" : "lost";
    out.push({
      user: a.b.user, book: a.b.book, season: bookYear(a.b.book), week: null,
      market: a.b.market, outcome: a.b.outcome, side: a.b.side,
      // open: what is still riding (part of it may have been sold back); closed: everything put in
      staked: round(open ? Math.max(0, -a.flow) : a.staked), net: open ? 0 : net,
      price: a.boughtQty ? Math.round((a.staked / a.boughtQty / unit) * 100) : 0,
      settled: a.settled, voided: a.voided, at: a.at, status,
    });
  }
  return out;
}

export type SideTotal = { bets: number; members: number; staked: number };
export type StakesSummary = {
  bets: number; members: number; staked: number;      // cancelled bets are left out (the stake came back)
  cancelled: number;
  open: number; won: number; lost: number; void: number;
  line: { away: SideTotal; home: SideTotal };          // money on each team to win (a No on one team counts for the other)
  props: SideTotal;
  winner?: { user: string; net: number }; loser?: { user: string; net: number };   // once settled
};

const isLine = (market: string) => market.startsWith("game-");

/** Which team a game-line bet is for: a Yes on a team is for that team, a No for the other one. */
export function backedTeam(b: { outcome: string; side: "yes" | "no" }, game: { away: number; home: number }): number {
  const o = Number(b.outcome);
  if (b.side === "yes") return o;
  return o === game.away ? game.home : game.away;
}

export function summarizeStakes(bets: StakeBet[], game: { away: number; home: number }): StakesSummary {
  const live = bets.filter((b) => b.status !== "cancelled");
  const tally = (list: StakeBet[]): SideTotal => ({ bets: list.length, members: new Set(list.map((b) => b.user)).size, staked: round(list.reduce((s, b) => s + b.staked, 0)) });
  const line = live.filter((b) => isLine(b.market));
  const nets = new Map<string, number>();
  for (const b of live) if (b.status === "won" || b.status === "lost") nets.set(b.user, (nets.get(b.user) || 0) + b.net);
  const ranked = [...nets.entries()].map(([user, net]) => ({ user, net: round(net) })).sort((x, y) => y.net - x.net);
  return {
    bets: live.length, members: new Set(live.map((b) => b.user)).size, staked: round(live.reduce((s, b) => s + b.staked, 0)),
    cancelled: bets.length - live.length,
    open: live.filter((b) => b.status === "open").length, won: live.filter((b) => b.status === "won").length,
    lost: live.filter((b) => b.status === "lost").length, void: live.filter((b) => b.status === "void").length,
    line: {
      away: tally(line.filter((b) => backedTeam(b, game) === game.away)),
      home: tally(line.filter((b) => backedTeam(b, game) === game.home)),
    },
    props: tally(live.filter((b) => !isLine(b.market))),
    winner: ranked[0] && ranked[0].net > 0.5 ? ranked[0] : undefined,
    loser: ranked.length > 1 && ranked[ranked.length - 1].net < -0.5 ? ranked[ranked.length - 1] : undefined,
  };
}
