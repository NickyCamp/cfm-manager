-- Award corrections in one step (Markets audit, 2026-12-22). Before this the void of the old award and the new payment
-- were separate writes: a failure between them voided without paying, and a retry could pay twice.
--
-- market_correct_award re-pays one settled award bet (a market_trades 'settle' row) after Madden's winner differs:
--   market_trade_voids  the correction. Its primary key (trade_id) is what stops a second payment.
--   market_ledger       Tickets: a 'void' line for the payouts report.
--   market_wallets      play money: the difference goes straight to the wallet.
-- All in one transaction. Returns 'ok'; 'done' (this same correction was already made: nothing written); 'other'
-- (already corrected by a different amount: fix by hand); 'bad' (not a settle row, or nothing to change).
-- Called by the site's service role only (correctAwardBets, src/lib/marketStore.ts). Until it's applied, award
-- corrections are refused; everything else works.
--
-- Needs 0003 (market_trades, market_wallets) and 0006 (market_ledger, market_trade_voids). Run once in the Supabase SQL
-- editor. Safe to re-run.

create or replace function public.market_correct_award(
  p_trade bigint, p_delta numeric, p_pay numeric, p_cost numeric, p_tickets boolean, p_by text, p_reason text
) returns text
language plpgsql security definer set search_path = '' as $$
declare
  t public.market_trades%rowtype;
  v_delta numeric := round(p_delta, 2);
  v_old numeric;
begin
  select * into t from public.market_trades where id = p_trade;
  if t.id is null or t.kind <> 'settle' or v_delta is null or v_delta = 0 or p_tickets is null then return 'bad'; end if;
  -- the same member lock the trade functions take
  perform pg_advisory_xact_lock(hashtextextended('usr:' || t.league_id || ':' || t.user_id, 0));
  insert into public.market_trade_voids (trade_id, league_id, delta, reason, voided_by)
    values (p_trade, t.league_id, v_delta, p_reason, p_by)
    on conflict (trade_id) do nothing;
  if not found then
    select delta into v_old from public.market_trade_voids where trade_id = p_trade;
    return case when v_old = v_delta then 'done' else 'other' end;
  end if;
  if p_tickets then
    insert into public.market_ledger (league_id, book, user_id, kind, market_key, outcome_id, side, qty, cost, payout, amount, note, trade_id)
      values (t.league_id, t.season, t.user_id, 'void', t.market_key, t.outcome_id, t.side, t.qty, p_cost, p_pay, v_delta, p_reason, p_trade);
  else
    update public.market_wallets set cash = cash + v_delta where league_id = t.league_id and season = t.season and user_id = t.user_id;
  end if;
  return 'ok';
end;
$$;

revoke execute on function public.market_correct_award(bigint, numeric, numeric, numeric, boolean, text, text) from public, anon, authenticated;
grant execute on function public.market_correct_award(bigint, numeric, numeric, numeric, boolean, text, text) to service_role;

notify pgrst, 'reload schema';
