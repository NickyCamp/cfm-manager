-- Lets a league be deleted when it has Option B picks (market_picks, 0012_option_b.sql).
--
-- market_picks is append-only: its trigger refused every delete, including the one the database itself makes when the
-- league is deleted (league_id ... on delete cascade), so a league with a single pick could never be removed. The other
-- append-only tables (market_trades, market_game_close, market_trade_voids, market_void_reversals, market_ticket_moves,
-- market_price_points, market_ledger) already let a delete through once their league is gone; this is the same rule.
--
-- Why it can't be used to delete picks directly: league_id is "not null references leagues", so every pick that can be
-- seen has its league. The league row is only missing inside the statement that is deleting it, while the delete
-- cascades. (pg_trigger_depth() > 1 wouldn't do: it is also true for a delete made by any other trigger.) The function
-- is security definer so that the "is the league there" look isn't narrowed by the caller's row level security.
-- Updates, and direct deletes, are refused as before.
--
-- Needs 0012_option_b.sql (the table and the trigger, which already calls this function). Changes no data.
-- Nothing in the site's code depends on it, so it can be run before or after the deploy. Safe to re-run.
-- Re-running 0012_option_b.sql puts back its function, which refuses the league's delete again: run this file again after it.

create or replace function public.market_picks_no_change() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if tg_op = 'DELETE' and not exists (select 1 from public.leagues where id = old.league_id) then
    return old;
  end if;
  raise exception 'market_picks is append-only';
end;
$$;
-- only ever run by the trigger (which needs no grant)
revoke execute on function public.market_picks_no_change() from public, anon, authenticated;

notify pgrst, 'reload schema';
