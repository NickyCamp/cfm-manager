-- Store uses counted from UnbelievaBoat's #self-checkout (Nick, 2026-12-16).
-- One row per bot reply to /item use ("You have used N <item>!"). Limits are judged on uses, so buying early and holding is fine.
-- Read and written by the site's service role only (src/lib/store/db.ts); the code skips counting uses (the store tracker keeps
-- counting purchases) with one error in the log until this has been run.
--
-- `source` and `details` are for uses made on the site later (the admin queue): 'ub' for a reply read from Discord, details for
-- the player and ratings of an OTA, say.
--
-- Run once in the Supabase SQL editor. Safe to re-run.

create table if not exists public.store_uses (
  league_id uuid not null references public.leagues(id) on delete cascade,
  message_id text not null,                 -- the Discord message id of UnbelievaBoat's reply (site uses: a generated id)
  discord_user_id text not null,
  item_key text not null,                   -- canonical item (src/lib/store/items.ts) or 'other'
  raw_name text not null,                   -- the name as the reply wrote it
  qty integer not null check (qty >= 1),
  carried boolean not null default false,   -- "Extra OTA" items, left over from last Madden year: a use not bought this cycle
  used_at timestamptz not null,
  created_at timestamptz not null default now(),
  source text not null default 'ub',
  details jsonb,
  primary key (league_id, message_id)
);
create index if not exists store_uses_league_time on public.store_uses (league_id, used_at);
alter table public.store_uses enable row level security; -- no policies: only the service role reads/writes it
grant select, insert, update, delete on public.store_uses to service_role;
