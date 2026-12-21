-- Per-sync player changes for the player page's Changes tab (Nick, 2026-12-21).
-- One row per player per sync that changed any of: an individual rating, a trait, or an ability (gained, lost or new tier).
-- Written by the sync worker (worker/sync-all.ts, shared diff in src/lib/league/playerChanges.ts) and read by the site's
-- service role one player at a time (src/lib/playerChangesStore.ts). Overall, development and position changes stay in the
-- transaction log (history.json.gz); the page merges both. Nothing from before this was run is filled in.
-- The code skips saving (one line in the sync log) and the tab shows only the transaction log until this has been run.
--
--   at       the sync's EA pull time (data.pulledAt): the timestamp the tab shows for each change
--   wk_*     the league week the sync was in (year, stage 0 pre / 1 season / 2 off, week, title like "Week 15")
--   ratings  [{"k":"staminaRating","from":70,"to":77}]  by EA's rating key, never by position, so reordering ratings later can't corrupt it
--   traits   [{"k":"clutchTrait","from":0,"to":1}]       on/off traits are 0/1
--   abilities[{"title":"Edge Threat","from":null,"to":"Gold"}]  from null = gained, to null = lost, both set = new tier
--
-- Run once in the Supabase SQL editor. Safe to re-run.

create table if not exists public.player_changes (
  league_id uuid not null references public.leagues(id) on delete cascade,
  player_id integer not null,               -- EA roster id
  at timestamptz not null,
  wk_year integer not null,
  wk_stage integer not null,
  wk_week integer not null,
  wk_title text not null,
  ratings jsonb not null default '[]'::jsonb,
  traits jsonb not null default '[]'::jsonb,
  abilities jsonb not null default '[]'::jsonb,
  primary key (league_id, player_id, at)     -- the worker upserts, so running the same sync again doesn't double up; also serves "one player, newest first" (no separate index needed)
);
alter table public.player_changes enable row level security; -- no policies: only the service role reads/writes it
grant select, insert, update, delete on public.player_changes to service_role;
