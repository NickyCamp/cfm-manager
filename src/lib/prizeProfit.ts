// Option B "first 10,000 carry no downside" (Nick, 2026-12-13): the first <weekly balance> chips a member bets in
// a week are the allowance. Winners add their profit; a loss only counts against the prize on chips bet PAST the
// allowance. Pure, so the live balance, the prize award and the recap all work it out the same way.

export type ProfitTrade = { id: number; market_key: string; outcome_id: string; side: string; kind: "buy" | "sell" | "settle"; qty: number; amount: number };
export type ProfitPosition = { market_key: string; outcome_id: string; side: string; qty: number; cost: number };

type Acc = { qty: number; bought: number; covered: number; openCovered: number; back: number };
const keyOf = (r: { market_key: string; outcome_id: string; side: string }) => `${r.market_key}|${r.outcome_id}|${r.side}`;

/** One member's prize profit for one week.
 *  trades: theirs for that book, in id order. voids: wallet correction by trade id.
 *  open: their positions still open, with `value` giving what each counts as now (cost while undecided). */
export function prizeProfit(trades: ProfitTrade[], voids: Map<number, number>, allowance: number, open: ProfitPosition[] = [], value: (p: ProfitPosition) => number = (p) => Number(p.cost)): number {
  const bets = new Map<string, Acc>();
  let used = 0; // allowance taken up so far
  for (const t of trades) {
    const k = keyOf(t);
    const a = bets.get(k) || { qty: 0, bought: 0, covered: 0, openCovered: 0, back: 0 };
    bets.set(k, a);
    const amt = Number(t.amount) || 0, q = Number(t.qty) || 0;
    if (t.kind === "buy") {
      const c = Math.max(0, Math.min(amt, allowance - used));
      used += c;
      a.qty += q; a.bought += amt; a.covered += c; a.openCovered += c;
    } else {
      const f = a.qty > 0 ? Math.min(1, q / a.qty) : 0;
      const part = a.openCovered * f;
      // a cancel gives the allowance back, and so does a push (a settlement that returns the stake)
      const push = t.kind === "settle" && a.qty > 0 && Math.abs(amt - (a.bought * q) / a.qty) < 1;
      if (t.kind === "sell" || push) used -= part;
      a.openCovered -= part; a.qty -= q; a.back += amt;
    }
    a.back += voids.get(t.id) || 0;
  }
  for (const p of open) {
    const a = bets.get(keyOf(p));
    if (a) a.back += value(p);
  }
  let profit = 0;
  for (const a of bets.values()) {
    const net = a.back - a.bought;
    profit += net >= 0 || !a.bought ? net : net * (1 - Math.min(1, a.covered / a.bought));
  }
  return Math.round(profit);
}
