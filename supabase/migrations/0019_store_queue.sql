-- Store uses made on the site wait for an admin to apply them in Madden (Nick, 2026-12-16, store rebuild phase 2).
-- A use made with UnbelievaBoat's /item use was already applied by an admin by hand, so every existing row is 'applied'.
-- A use made on the site (source 'site') is inserted as 'pending'; the admin queue page (a later phase) marks it applied.
-- `details` (migration 0018) holds what to apply: {players: [{id, name, position}], add: {playerId: {AWR: 3}}, choice, note}.
--
-- The site's use flow is shown as unavailable until this has been run (src/lib/store/db.ts checks for the column).
--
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
