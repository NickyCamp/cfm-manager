-- The admin queue for item uses made through the new store (Nick, 2026-12-16, store rebuild phase 5).
-- A use made on the site or with /store use waits as 'pending' (migration 0019). An admin applies it in Madden by hand and marks it
-- 'applied', or cancels it: the item goes back into the member's UnbelievaBoat inventory and the use is 'cancelled'.
--
-- 'cancelling' is a cancel that has been claimed (one conditional update pending -> cancelling, so two admins can't both give the item
-- back) and is not finished: the item was given back but not confirmed, or the request was cut off. Such a row is also flagged
-- needs_review (migration 0019) and an admin settles it by hand. Neither 'cancelling' nor 'cancelled' counts as a use anywhere
-- (limits, waiting points, the tracker's charts, refunds): src/lib/store/db.ts loadUses and siteDb.ts pending.
--
-- The Discord posts: queue_message_id is the use's post in the admins' channel, completed_message_id its post in #store-completed, so they
-- can be edited when the use is handled and when Madden shows it.
--
-- The check against Madden (src/lib/store/verify.ts): when a use is made its players' ratings are saved (before_snapshot); after an admin
-- applies it, the next league syncs (at most 3, or 7 days) are compared with that. verify_state: 'waiting' (applied, not seen yet),
-- 'confirmed', 'not_matched' (flagged for the admins), 'cant_check' (an item the synced data can't show, or a player who left).
-- verify_checks counts the syncs compared, verify_sync_at is the last one (a sync is counted once), verified_at when it matched.
--
-- Until this has been run the site's Cancel button and the Discord Cancel button say cancelling isn't switched on and change nothing, and
-- nothing is checked against Madden; Applied works without it (src/lib/store/queueDb.ts queueCancelReady).
--
-- Needs migrations 0018 (store_uses) and 0019 (status, needs_review) to have been run first.
-- Run once in the Supabase SQL editor. Safe to re-run.

alter table public.store_uses add column if not exists queue_message_id text;
alter table public.store_uses add column if not exists completed_message_id text;
alter table public.store_uses add column if not exists before_snapshot jsonb;
alter table public.store_uses add column if not exists verify_state text;
alter table public.store_uses add column if not exists verify_checks integer not null default 0;
alter table public.store_uses add column if not exists verify_sync_at timestamptz;
alter table public.store_uses add column if not exists verified_at timestamptz;
alter table public.store_uses add column if not exists verify_note text;

alter table public.store_uses drop constraint if exists store_uses_status_check;
alter table public.store_uses add constraint store_uses_status_check check (status in ('pending', 'applied', 'cancelling', 'cancelled'));

alter table public.store_uses drop constraint if exists store_uses_verify_state_check;
alter table public.store_uses add constraint store_uses_verify_state_check check (verify_state is null or verify_state in ('waiting', 'confirmed', 'not_matched', 'cant_check'));

-- the admin page's history reads the latest handled uses of a league
create index if not exists store_uses_handled on public.store_uses (league_id, applied_at desc) where status in ('applied', 'cancelled') and source = 'site';
-- the cron looks for applied uses still waiting to be seen in Madden
create index if not exists store_uses_verify on public.store_uses (league_id, applied_at) where verify_state = 'waiting';
