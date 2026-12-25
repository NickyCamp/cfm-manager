-- The team inventory tab, refunds of applied uses, the Super Bowl use-by and the admin unlock (Nick, 2026-12-25).
--
-- A member can ask for an applied use to be undone. The request waits in the admins' queue (#admin-store-purchases or #admin-redemptions);
-- once an admin has taken the boost off in Madden and taps Applied, a redeemed use goes back to the member, and a store use gives back the
-- Tickets it cost (or the item, when it has no recorded price). The use then has the status 'refunded': it counts toward no limit, no
-- holding and no check against Madden.
--
-- "Use by the advance after the Super Bowl" is a setting on an event: the cron stamps use_by when the league data moves into that offseason.
-- use_by_season is the season whose offseason closes it, recorded the first time the cron sees the event open.
--
-- Until this has been run, the store, redemptions, Markets and the sync work as before: the inventory tab shows no refund or unlock, and
-- asking for a refund says refunds aren't switched on (src/lib/refunds/db.ts).
--
-- What it adds, and who reads and writes it (all of it through the service role only: RLS on, no policies, nothing for anon or authenticated):
--  - store_uses.status and redemption_uses.status: 'refunded' (written by src/lib/refunds/db.ts markRefunded; read by every count of uses,
--    the queues, the check against Madden and the inventory tab). The *_uses_handled indexes are rebuilt to take refunded rows in.
--  - use_refunds: one row per refund request (src/lib/refunds/db.ts writes and reads it; the admin pages, the inventory tab and the Discord
--    refund posts read it). One live (not cancelled) refund per use (use_refunds_one_per_use). The Tickets claim itself is the store
--    purchase's refund_request_id (0020), which already makes the payout exactly once.
--  - redemption_unlocks: an admin's unlock of an expired redeemed item, who and when (src/lib/redemptions/db.ts addUnlock writes it; the
--    holdings, the inventory tab and /redeem read it).
--  - redemption_events.use_by_super_bowl, use_by_season and use_by_seen: the "use by the advance after the Super Bowl" setting, the season
--    whose offseason closes it, and the last regular-season pull of the league data seen before the event opened (the event editor writes
--    the setting; the 15-minute cron, src/lib/redemptions/cron.ts, writes the other two and stamps use_by).
--
-- Needs migrations 0019, 0020, 0021 and 0024 to have been run first.
-- Run once in the Supabase SQL editor (one script, one transaction). Safe to re-run. It briefly locks store_uses, redemption_uses and
-- redemption_events (the constraints, indexes and columns), and leagues, redemptions and redemption_option_items (the new tables' foreign
-- keys): if it waits more than 5 seconds behind a long query it stops (nothing is changed) and can simply be run again.

set lock_timeout = '5s';

alter table public.store_uses drop constraint if exists store_uses_status_check;
alter table public.store_uses add constraint store_uses_status_check check (status in ('pending', 'applied', 'cancelling', 'cancelled', 'refunded'));

alter table public.redemption_uses drop constraint if exists redemption_uses_status_check;
alter table public.redemption_uses add constraint redemption_uses_status_check check (status in ('pending', 'applied', 'cancelling', 'cancelled', 'refunded'));

-- the admin pages' history reads refunded uses too, so the indexes it goes by take them in
drop index if exists public.store_uses_handled;
create index if not exists store_uses_handled on public.store_uses (league_id, applied_at desc) where status in ('applied', 'cancelled', 'refunded') and source = 'site';
drop index if exists public.redemption_uses_handled;
create index if not exists redemption_uses_handled on public.redemption_uses (league_id, applied_at desc) where status in ('applied', 'cancelled', 'refunded');

create table if not exists public.use_refunds (
  league_id uuid not null references public.leagues(id) on delete cascade,
  request_id text not null,                          -- the refund's own id (the buttons and the purchase claim use it)
  kind text not null check (kind in ('store', 'grant')),
  use_message_id text not null,                      -- store_uses or redemption_uses message_id
  discord_user_id text not null,                     -- the member who made the use
  requested_by text not null,                        -- the member, or the admin who asked for them
  requested_at timestamptz not null default now(),
  use_applied_at timestamptz,                        -- when the use was applied (the use row then records the refund's time)
  status text not null default 'pending' check (status in ('pending', 'applying', 'applied', 'cancelled')),
  pay text check (pay is null or pay in ('tickets', 'item', 'held')),
  give_state text check (give_state is null or give_state in ('giving', 'given')), -- an item given back through UnbelievaBoat
  amount bigint,
  handled_by text,
  handled_at timestamptz,
  reason text,                                       -- why it was cancelled
  needs_review boolean not null default false,
  note text,                                         -- why it isn't paid yet, or what an admin has to check
  undo jsonb,                                        -- what the admin was asked to undo, as shown when it was applied
  queue_message_id text,
  completed_message_id text,
  log_message_id text,
  primary key (league_id, request_id)
);
-- one live refund of a use at a time (a cancelled one can be asked for again)
create unique index if not exists use_refunds_one_per_use on public.use_refunds (league_id, use_message_id) where status <> 'cancelled';
create index if not exists use_refunds_member on public.use_refunds (league_id, discord_user_id);
create index if not exists use_refunds_open on public.use_refunds (league_id, requested_at) where status in ('pending', 'applying');
alter table public.use_refunds enable row level security; -- no policies: only the service role reads/writes it
revoke all on public.use_refunds from anon, authenticated;
grant select, insert, update, delete on public.use_refunds to service_role;

create table if not exists public.redemption_unlocks (
  league_id uuid not null references public.leagues(id) on delete cascade,
  redemption_id uuid not null references public.redemptions(id) on delete cascade,
  option_item_id uuid not null references public.redemption_option_items(id) on delete cascade,
  unlocked_by text not null,
  unlocked_at timestamptz not null default now(),
  primary key (redemption_id, option_item_id)
);
create index if not exists redemption_unlocks_league on public.redemption_unlocks (league_id);
create index if not exists redemption_unlocks_item on public.redemption_unlocks (option_item_id); -- the cascading foreign key
alter table public.redemption_unlocks enable row level security; -- no policies: only the service role reads/writes it
revoke all on public.redemption_unlocks from anon, authenticated;
grant select, insert, update, delete on public.redemption_unlocks to service_role;

alter table public.redemption_events add column if not exists use_by_super_bowl boolean not null default false;
alter table public.redemption_events add column if not exists use_by_season integer;
alter table public.redemption_events add column if not exists use_by_seen jsonb; -- the last regular-season pull seen before it opened: {year, pulledAt}

notify pgrst, 'reload schema';
