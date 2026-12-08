-- Hit rates and prop calibration (Nick, 2026-12-07).
--
-- One row per game line and player-prop line: its chance right before betting closed (the model's own,
-- and the price after members' bets) and, once the game is final, whether it hit. Written by the Markets
-- channel sync (src/lib/marketIntegrity.ts). The admin "Integrity" page shows hit rates by price range,
-- and props' calibration (leagues.settings.propCalibration) is built from it.
--
-- Run once in the Supabase SQL editor. Safe to re-run.

create table if not exists public.market_line_snapshots (
  league_id uuid not null references public.leagues(id) on delete cascade,
  season int not null,
  week int not null,
  game_id int not null,
  market_key text not null,
  outcome_id text not null,
  kind text not null check (kind in ('game', 'prop')),
  model_p numeric(6,4) not null,          -- the model's chance (props: before calibration)
  shown_p numeric(6,4) not null,          -- the price members saw (calibration + bets)
  hit boolean,                            -- null until the game is final
  updated_at timestamptz not null default now(),
  primary key (league_id, season, market_key, outcome_id)
);
create index if not exists market_line_snapshots_open on public.market_line_snapshots (league_id, season) where hit is null;
alter table public.market_line_snapshots enable row level security; -- only the service role reads/writes it
grant select, insert, update, delete on public.market_line_snapshots to service_role;

notify pgrst, 'reload schema';
