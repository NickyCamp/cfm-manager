-- Store uses made on the site wait for an admin to apply them in Madden (Nick, 2026-12-16, store rebuild phase 2).
-- A use made with UnbelievaBoat's /item use was already applied by an admin by hand, so every existing row is 'applied'.
-- A use made on the site (source 'site') is inserted as 'pending'; the admin queue page (a later phase) marks it applied.
-- `details` (migration 0018) holds what to apply: {players: [{id, name, position}], add: {playerId: {AWR: 3}}, choice, note}.
--
-- The site's store is shown as unavailable until this has been run: src/lib/store/siteDb.ts checks for the status column, the
-- needs_review columns and the store_locks table, and buying or using needs all of them.
--
-- Needs migrations 0017 (store_purchases) and 0018 (store_uses) to have been run first.
-- Run once in the Supabase SQL editor. Safe to re-run.

alter table public.store_uses add column if not exists status text not null default 'applied';
alter table public.store_uses add column if not exists applied_by text;
alter table public.store_uses add column if not exists applied_at timestamptz;

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'store_uses_status_check') then
    alter table public.store_uses add constraint store_uses_status_check check (status in ('pending', 'applied'));
  end if;
end $$;

-- the admin queue reads the pending rows of a league
create index if not exists store_uses_pending on public.store_uses (league_id, used_at) where status = 'pending';

-- Rows an admin must look at (Nick, 2026-12-16; review of the site store). When the site can't tell whether a charge, an item added or an
-- item taken went through (a timeout, a server error, a follow-up read that doesn't match), it keeps the row, marks it here and tells the
-- member to wait for an admin. It never refunds, retries or removes anything on an unknown outcome.
-- A site row is also inserted flagged 'request in progress (<request id>)' and unflagged only once the request is confirmed done, so a
-- function that is cut off half-way leaves a row an admin can find.
alter table public.store_purchases add column if not exists needs_review boolean not null default false;
alter table public.store_purchases add column if not exists review_note text;
alter table public.store_uses add column if not exists needs_review boolean not null default false;
alter table public.store_uses add column if not exists review_note text;
create index if not exists store_purchases_review on public.store_purchases (league_id, bought_at) where needs_review;
create index if not exists store_uses_review on public.store_uses (league_id, used_at) where needs_review;

-- One buy or use at a time per member, across server instances (src/lib/store/locks.ts). A row is the lock: inserted to take it, deleted
-- to release it, and taken over once expires_at has passed (2 minutes: longer than the routes' 60 s limit, a cut-off function). Without this table the store is unavailable.
create table if not exists public.store_locks (
  league_id uuid not null references public.leagues(id) on delete cascade,
  discord_user_id text not null,
  request_id text not null,
  expires_at timestamptz not null,
  primary key (league_id, discord_user_id)
);
alter table public.store_locks enable row level security; -- no policies: only the service role reads/writes it
grant select, insert, update, delete on public.store_locks to service_role;
