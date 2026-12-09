-- Nick, 2026-12-08: "correct it so nobody goes negative" / a cancel made in good faith after an unverified
-- kickoff shouldn't be clawed back ("just call it even").
-- 1) market_void_reversals: an admin-approved undo of a void, append-only like the voids themselves (the void
--    row stays for the audit trail). market_trade_voids_live = voids still in force; the app reads that.
-- 2) market_void_trade never takes a play wallet below 0: the void takes back at most what's left.

create table if not exists public.market_void_reversals (
  trade_id bigint primary key references public.market_trades (id),
  league_id uuid not null references public.leagues (id) on delete cascade,
  reason text not null,
  reversed_by text not null,
  created_at timestamptz not null default now()
);
alter table public.market_void_reversals enable row level security;
drop trigger if exists market_void_reversals_no_edits on public.market_void_reversals;
create trigger market_void_reversals_no_edits before update or delete on public.market_void_reversals
  for each row execute function public.market_trades_append_only();

create or replace view public.market_trade_voids_live with (security_invoker = true) as
  select v.* from public.market_trade_voids v
  where not exists (select 1 from public.market_void_reversals r where r.trade_id = v.trade_id);

create or replace function public.market_void_trade(p_trade bigint, p_result text, p_per_contract numeric, p_tickets boolean, p_by text, p_reason text)
 returns text
 language plpgsql
 security definer
 set search_path to 'public'
as $function$
declare t public.market_trades%rowtype; pay numeric; delta numeric; c numeric;
begin
  select * into t from market_trades where id = p_trade;
  if t.id is null or t.kind not in ('buy', 'sell') or p_result not in ('won', 'lost', 'void') then return 'bad'; end if;
  perform pg_advisory_xact_lock(hashtextextended('usr:' || t.league_id || ':' || t.user_id, 0));
  if exists (select 1 from market_trade_voids where trade_id = p_trade) then return 'done'; end if;
  pay := case p_result when 'won' then t.qty * p_per_contract when 'lost' then 0 else t.amount end;
  delta := case when t.kind = 'buy' then t.amount - pay else pay - t.amount end;
  if not p_tickets then
    -- never below 0: take back at most what the wallet still has
    select cash into c from market_wallets where league_id = t.league_id and season = t.season and user_id = t.user_id for update;
    if c is not null and c + delta < 0 then delta := -greatest(c, 0); end if;
  end if;
  insert into market_trade_voids (trade_id, league_id, delta, reason, voided_by) values (p_trade, t.league_id, delta, p_reason, p_by);
  if p_tickets then
    insert into market_ledger (league_id, book, user_id, kind, market_key, outcome_id, side, qty, cost, payout, amount, note, trade_id)
      values (t.league_id, t.season, t.user_id, 'void', t.market_key, t.outcome_id, t.side, t.qty, t.amount, pay, delta, p_reason, p_trade);
  else
    update market_wallets set cash = cash + delta where league_id = t.league_id and season = t.season and user_id = t.user_id;
  end if;
  return 'ok';
end;
$function$;

-- Mental's cancel at 10:33 PM ET on game 545783994 (trade 310), clawed back by /verifykickoff: undone, 2,490 back.
do $$
declare t public.market_trades%rowtype; d numeric;
begin
  select * into t from public.market_trades where id = 310 and kind = 'sell';
  select delta into d from public.market_trade_voids where trade_id = 310;
  if t.id is not null and d is not null and not exists (select 1 from public.market_void_reversals where trade_id = 310) then
    insert into public.market_void_reversals (trade_id, league_id, reason, reversed_by)
      values (310, t.league_id, 'Cancel made in good faith before the kickoff was verified: not clawed back (Nick)', 'Nick');
    if t.season % 10 <> 1 then
      update public.market_wallets set cash = cash - d where league_id = t.league_id and season = t.season and user_id = t.user_id;
    end if;
  end if;
end $$;

-- The server (service_role) reads these; without the grants every read of the view returned 403.
grant select on public.market_trade_voids_live to service_role;
grant select, insert on public.market_void_reversals to service_role;
