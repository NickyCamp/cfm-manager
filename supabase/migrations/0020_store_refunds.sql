-- Refunds of items bought through the new store (Nick, 2026-12-16): the site's Store page and /store refund in Discord.
-- A member can refund an unused item they still hold that was bought on the site, in the archetype calculator or with /store buy,
-- for the Tickets that purchase cost. Items bought in UnbelievaBoat's own store are not refundable here (an admin does those by hand).
--
-- A refund is claimed on the purchase row first (refund_state null -> 'refunding', one conditional update), then the item is taken from
-- the member's UnbelievaBoat inventory, then the Tickets are given back, then the row is marked 'refunded'. A refund that is cut off or
-- whose outcome is unknown stays 'refunding' and is flagged needs_review (migration 0019) for an admin; it is never retried by itself.
-- A 'refunding' or 'refunded' purchase no longer counts as bought or held in the store tracker, the limits or the refund count.
--
-- The site shows no Refund buttons, and /store refund says refunds aren't switched on, until this has been run
-- (src/lib/store/siteDb.ts siteRefundsReady). Nothing else changes before then.
--
-- Needs migrations 0017 (store_purchases) and 0019 (needs_review) to have been run first.
-- Run once in the Supabase SQL editor. Safe to re-run.

alter table public.store_purchases add column if not exists refund_state text;
alter table public.store_purchases add column if not exists refunded_at timestamptz;
alter table public.store_purchases add column if not exists refund_amount bigint;
alter table public.store_purchases add column if not exists refund_request_id text;

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'store_purchases_refund_state_check') then
    alter table public.store_purchases add constraint store_purchases_refund_state_check check (refund_state is null or refund_state in ('refunding', 'refunded'));
  end if;
end $$;

-- one refund request can never claim two purchases (a repeated request id is refused by the database too)
create unique index if not exists store_purchases_refund_request on public.store_purchases (league_id, refund_request_id) where refund_request_id is not null;
-- the member's refundable purchases are read by member
create index if not exists store_purchases_member on public.store_purchases (league_id, discord_user_id) where message_id like 'site:%';
