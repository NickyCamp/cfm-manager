-- Weekly activity bonuses (Nick, 2026-12-22): the clean, Canadian clean and early advance bonuses paid in Tickets through
-- UnbelievaBoat (src/lib/activityPayouts, bonus*.ts).
--
--   activity_bonuses   one row per user per regular season week: the bonuses don't stack. Claimed, sent and recorded exactly like
--                      activity_payouts (0028): 'paying' before UnbelievaBoat is called, then 'paid' or 'failed', so a user is never
--                      paid twice.
--
--   week                    0-based regular season week
--   kind, pending_kind      the bonus ('clean', 'canadian' or 'early') the confirmed amount was paid for, and the one being sent
--   amount, pending_amount  what was confirmed sent (0: nothing), and what is being sent now. An early advance confirmed after a
--                           clean or Canadian bonus was paid adds only the difference to the same row
--   aliases                 the activity names and EA accounts the user had, so a rename can't make them look unpaid
--   move_id                 the market_ticket_moves row of the last UnbelievaBoat call
--   source                  'ub': sent through UnbelievaBoat. 'manual': recorded by an admin as paid outside the site
--
-- Read and written by the site's service role only. Needs 0001 (leagues). Run once in the Supabase SQL editor. Safe to re-run.

create table if not exists public.activity_bonuses (
  id uuid primary key default gen_random_uuid(),
  league_id uuid not null references public.leagues(id) on delete cascade,
  season integer not null,
  week integer not null,
  kind text not null check (kind in ('clean', 'canadian', 'early')),
  pending_kind text check (pending_kind in ('clean', 'canadian', 'early')),
  user_key text not null,
  user_name text not null,
  aliases text[] not null default '{}',
  discord_user_id text,
  status text not null check (status in ('paying', 'paid', 'failed', 'superseded')),
  source text not null default 'ub' check (source in ('ub', 'manual')),
  amount bigint not null default 0 check (amount >= 0),
  pending_amount bigint,
  claim text,
  claimed_at timestamptz,
  move_id bigint,
  error text,
  created_at timestamptz not null default now(),
  paid_at timestamptz,
  paid_by text
);

-- one bonus per user, and per Discord account, each week, whatever its kind. 'superseded' rows hold neither.
create unique index if not exists activity_bonuses_user on public.activity_bonuses (league_id, season, week, user_key) where status <> 'superseded';
create unique index if not exists activity_bonuses_discord on public.activity_bonuses (league_id, season, week, discord_user_id) where status <> 'superseded';

-- no policies: only the service role reads or writes these (and nothing deletes them)
alter table public.activity_bonuses enable row level security;
revoke all on public.activity_bonuses from anon, authenticated;
grant select, insert, update on public.activity_bonuses to service_role;
