-- Removing a kickoff (a postponed game). The kickoff log is append-only, so a removal is a new row with
-- set_by_kind = 'cleared' (close_at is required but ignored). A game whose newest row is 'cleared' has no
-- kickoff: betting stays open until the game is played or a new kickoff is set.
alter table public.market_game_close drop constraint if exists market_game_close_set_by_kind_check;
alter table public.market_game_close add constraint market_game_close_set_by_kind_check check (set_by_kind in ('site', 'discord', 'verified', 'cleared'));

notify pgrst, 'reload schema';
