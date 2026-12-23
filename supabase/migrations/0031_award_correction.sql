-- Award corrections in one step (Markets audit, 2026-12-22). Before this the void of the old award and the new payment
-- were separate writes: a failure between them voided without paying, and a retry could pay twice.
--
-- market_correct_award re-pays one settled award bet (a market_trades 'settle' row) after Madden's winner differs:
--   market_trade_voids  the correction. Its primary key (trade_id) is what stops a second payment. `delta` is what
--                       actually moved; the new column `requested` is what was asked for (they differ only when a play
--                       wallet didn't have enough; null on rows written before this and by market_void_trade).
--   market_ledger       Tickets: a 'void' line for the payouts report. No floor.
--   market_wallets      play money: the difference goes straight to the wallet, which never goes below 0 (Nick,
--                       2026-12-22, as for voids in 0015). What couldn't be taken back is written off, and said in the
--                       reason.
-- All in one transaction: a play-money correction with no wallet to change raises and leaves nothing behind.
-- Returns {"r": ..., "moved": n}. r: 'ok'; 'done' (the same amount was already asked for: nothing written); 'other'
-- (already corrected by a different amount: fix by hand); 'bad' (not a settle row, or nothing to change; no `moved`).
-- moved: what the correction on record actually moved.
-- Called by the site's service role only (correctAwardBets, src/lib/marketStore.ts). Until it's applied, award
-- corrections are refused; everything else works.
--
-- Needs 0003 (market_trades, market_wallets) and 0006 (market_ledger, market_trade_voids). Run once in the Supabase SQL
-- editor. Safe to re-run.

alter table public.market_trade_voids add column if not exists requested numeric(14,2);

create or replace function public.market_correct_award(
  p_trade bigint, p_delta numeric, p_pay numeric, p_cost numeric, p_tickets boolean, p_by text, p_reason text
) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  t public.market_trades%rowtype;
  v_delta numeric := round(p_delta, 2);   -- asked for
  v_applied numeric := round(p_delta, 2); -- what moves
  v_reason text := p_reason;
  v_cash numeric;
  v_old numeric;
  v_moved numeric;
begin
  select * into t from public.market_trades where id = p_trade;
  if t.id is null or t.kind <> 'settle' or v_delta is null or v_delta = 0 or p_tickets is null then return jsonb_build_object('r', 'bad'); end if;
  -- the same member lock the trade functions take
  perform pg_advisory_xact_lock(hashtextextended('usr:' || t.league_id || ':' || t.user_id, 0));
  -- a play wallet never goes below 0: take back at most what it has
  if not p_tickets and v_delta < 0 then
    select cash into v_cash from public.market_wallets where league_id = t.league_id and season = t.season and user_id = t.user_id for update;
    if v_cash + v_delta < 0 then
      v_applied := -greatest(v_cash, 0);
      v_reason := p_reason || ' · $' || to_char(v_applied - v_delta, 'FM999999999990.00') || ' written off (a wallet stops at 0)';
    end if;
  end if;
  insert into public.market_trade_voids (trade_id, league_id, delta, requested, reason, voided_by)
    values (p_trade, t.league_id, v_applied, v_delta, v_reason, p_by)
    on conflict (trade_id) do nothing;
  if not found then
    select coalesce(requested, delta), delta into v_old, v_moved from public.market_trade_voids where trade_id = p_trade;
    return jsonb_build_object('r', case when v_old = v_delta then 'done' else 'other' end, 'moved', v_moved);
  end if;
  if p_tickets then
    insert into public.market_ledger (league_id, book, user_id, kind, market_key, outcome_id, side, qty, cost, payout, amount, note, trade_id)
      values (t.league_id, t.season, t.user_id, 'void', t.market_key, t.outcome_id, t.side, t.qty, p_cost, p_pay, v_applied, v_reason, p_trade);
  else
    update public.market_wallets set cash = cash + v_applied where league_id = t.league_id and season = t.season and user_id = t.user_id;
    if not found then raise exception 'no play-money wallet to correct for trade %', p_trade; end if;
  end if;
  return jsonb_build_object('r', 'ok', 'moved', v_applied);
end;
$$;

revoke execute on function public.market_correct_award(bigint, numeric, numeric, numeric, boolean, text, text) from public, anon, authenticated;
grant execute on function public.market_correct_award(bigint, numeric, numeric, numeric, boolean, text, text) to service_role;

notify pgrst, 'reload schema';
