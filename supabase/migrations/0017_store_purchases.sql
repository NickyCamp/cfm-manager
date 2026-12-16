-- Store purchases counted from UnbelievaBoat's #store-audit-log (Nick, 2026-12-16).
-- One row per log message that is a "buy item (...)" entry. We only count purchases here (what was bought, how
-- many, the Tickets that line cost); balances stay in UnbelievaBoat (PRODUCT.md: no second Tickets ledger).
-- Read and written by the site's service role only (src/lib/store/db.ts); the code skips the store tracker, with
-- one error in the log, until this has been run.
--
-- Run once in the Supabase SQL editor. Safe to re-run.

create table if not exists public.store_purchases (
  league_id uuid not null references public.leagues(id) on delete cascade,
  message_id text not null,                 -- the Discord message id of the log entry
  discord_user_id text not null,
  item_key text not null,                   -- canonical item (src/lib/store/items.ts) or 'other'
  raw_name text not null,                   -- the name as the log wrote it
  qty integer not null check (qty >= 1),
  amount bigint not null,                   -- Tickets the line cost (cash + bank, positive)
  price_mismatch boolean not null default false, -- amount wasn't a whole multiple of the price: counted as 1
  bought_at timestamptz not null,
  created_at timestamptz not null default now(),
  primary key (league_id, message_id)
);
create index if not exists store_purchases_league_time on public.store_purchases (league_id, bought_at);
alter table public.store_purchases enable row level security; -- no policies: only the service role reads/writes it
grant select, insert, update, delete on public.store_purchases to service_role;
