-- Activity payouts (Nick, 2026-12-22): the season payout the admin panel's Activity tab pays in Tickets through UnbelievaBoat.
--
--   activity_payouts   one row per user per season (src/lib/activityPayouts). A row is claimed ('paying') before UnbelievaBoat is called
--                      and then marked 'paid' or 'failed', so a user is never paid twice. A row left on 'paying' (no answer from
--                      UnbelievaBoat) waits for an admin to check and mark it.
--
--   amount, misses                  what was confirmed sent, and the misses it was figured on (amount 0: nothing sent)
--   pending_amount, pending_misses  what is being sent now (or may have been, when 'paying' is stuck)
--   base, per_miss                  the league's amounts when it was paid, so a later change to them doesn't reopen paid seasons
--   aliases                         the activity names and EA accounts the user had, so a rename can't make them look unpaid
--   move_id                         the market_ticket_moves row of the last UnbelievaBoat call
--
--   source                          'ub': sent by the site through UnbelievaBoat. 'manual': an admin recorded it as paid outside the site
--                                   (no Tickets sent; discord_user_id is empty when the user had no linked account)
--
-- Read and written by the site's service role only. Needs 0001 (leagues). Run once in the Supabase SQL editor. Safe to re-run.

create table if not exists public.activity_payouts (
  id uuid primary key default gen_random_uuid(),
  league_id uuid not null references public.leagues(id) on delete cascade,
  season integer not null,
  user_key text not null,
  user_name text not null,
  aliases text[] not null default '{}',
  discord_user_id text,
  status text not null check (status in ('paying', 'paid', 'failed', 'superseded')),
  source text not null default 'ub' check (source in ('ub', 'manual')),
  amount bigint not null default 0 check (amount >= 0),
  misses integer not null default 0,
  pending_amount bigint,
  pending_misses integer,
  base bigint not null,
  per_miss bigint not null,
  claim text,
  claimed_at timestamptz,
  move_id bigint,
  error text,
  created_at timestamptz not null default now(),
  paid_at timestamptz,
  paid_by text
);

-- one payout per user, and per Discord account whatever name the activity list has the user under, each season.
-- 'superseded' (a second failed row, retired when the other was retried) holds neither.
create unique index if not exists activity_payouts_user on public.activity_payouts (league_id, season, user_key) where status <> 'superseded';
create unique index if not exists activity_payouts_discord on public.activity_payouts (league_id, season, discord_user_id) where status <> 'superseded';

-- no policies: only the service role reads or writes these (and nothing deletes them)
alter table public.activity_payouts enable row level security;
revoke all on public.activity_payouts from anon, authenticated;
grant select, insert, update on public.activity_payouts to service_role;
