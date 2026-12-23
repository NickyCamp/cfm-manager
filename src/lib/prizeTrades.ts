// The trades and voids prizeProfit works from, read per weekly book.
import { supabaseAdmin } from "@/lib/supabase/server";
import { allRows } from "@/lib/marketStore";
import type { ProfitTrade } from "@/lib/prizeProfit";

export type WeekTrades = { trades: Map<string, ProfitTrade[]>; voids: Map<number, number> };

/** A weekly book's trades by member (in id order) and the league's live void corrections by trade id. */
export async function weekTrades(leagueId: string, book: number, db = supabaseAdmin()): Promise<WeekTrades> {
  const trades = new Map<string, ProfitTrade[]>();
  for (let from = 0; ; from += 1000) {
    const { data, error } = await db.from("market_trades").select("id, user_id, market_key, outcome_id, side, kind, qty, amount").eq("league_id", leagueId).eq("season", book).order("id").range(from, from + 999);
    if (error) throw new Error(`week trades ${book}: ${error.message}`);
    for (const r of data || []) {
      const list = trades.get(r.user_id) || [];
      list.push({ ...r, id: Number(r.id), qty: Number(r.qty), amount: Number(r.amount) });
      trades.set(r.user_id, list);
    }
    if (!data || data.length < 1000) break;
  }
  const vs = await allRows<{ trade_id: number; delta: number }>((f, t) => db.from("market_trade_voids_live").select("trade_id, delta").eq("league_id", leagueId).order("trade_id").range(f, t))
    .catch((e: Error): never => { throw new Error(`week voids ${book}: ${e.message}`); });
  return { trades, voids: new Map(vs.map((r) => [Number(r.trade_id), Number(r.delta)])) };
}
