-- Option B for the Markets (Nick, 2026-12-06): a fresh 10,000-chip balance per game week whose profit becomes
-- a Ticket prize, and season-long picks recorded with the odds and time (src/lib/marketMode.ts, src/lib/prizes.ts).
--
-- 1. market_picks: one row per pick, append-only (a member's latest pick per market is the live one).
-- 2. A unique index so a member's prize for a week can only ever be written once (market_key 'prize-<book>').
--
-- Run once in the Supabase SQL editor. Safe to re-run.

create table if not exists public.market_picks (
  id bigint generated always as identity primary key,
  league_id uuid not null references public.leagues(id) on delete cascade,
  season int not null,
  user_id uuid not null,
  market_key text not null,
  outcome_id text not null,
  label text not null default '',
  price numeric(6,4) not null,           -- the outcome's chance when picked (0..1)
  created_at timestamptz not null default now()
);
create index if not exists market_picks_league_idx on public.market_picks (league_id, season, user_id, market_key, id desc);
alter table public.market_picks enable row level security; -- only the service role reads/writes it

-- picks can't be edited or deleted (same rule as market_trades): the log is the record
create or replace function public.market_picks_no_change() returns trigger language plpgsql as $$
begin
  raise exception 'market_picks is append-only';
end;
$$;
drop trigger if exists market_picks_no_change on public.market_picks;
create trigger market_picks_no_change before update or delete on public.market_picks
  for each row execute function public.market_picks_no_change();

-- one prize line per member per week
create unique index if not exists market_ledger_prize_once on public.market_ledger (league_id, user_id, market_key)
  where market_key like 'prize-%';

notify pgrst, 'reload schema';

-- The site's server key (service_role) reads and adds picks (applied 2026-12-07; picks are append-only).
grant select, insert on public.market_picks to service_role;
grant usage, select on all sequences in schema public to service_role;
