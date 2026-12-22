-- Discord Markets game channels out of leagues.settings (Nick, 2026-12-07: Supabase egress).
--
-- settings.marketChannels.games held one entry per game channel with a message id + signature for every
-- bet line (~1,800 lines over two weeks of games): ~190 KB of NCL's 273 KB settings blob, and settings is
-- read thousands of times a day (every Discord command, cron and page that looks up the league).
-- Each game channel is now one row here; src/lib/discord/marketChannels.ts reads and writes it.
-- The code moves any games still in settings over on its next save, so no data copy is needed here.
--
-- Run once in the Supabase SQL editor. Safe to re-run.

create table if not exists public.market_game_channels (
  league_id uuid not null references public.leagues(id) on delete cascade,
  game_id text not null,
  data jsonb not null,                    -- { channelId, messageId, entries, name, week, kickoff }
  updated_at timestamptz not null default now(),
  primary key (league_id, game_id)
);
alter table public.market_game_channels enable row level security; -- only the service role reads/writes it

-- The site's server key (service_role) needs to read and write it (applied 2026-12-07 after
-- /marketupdate failed with "permission denied for table market_game_channels").
grant select, insert, update, delete on public.market_game_channels to service_role;
