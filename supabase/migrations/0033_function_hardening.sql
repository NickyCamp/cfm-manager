-- Function hardening from the Supabase security advisor (audit wave 4, 2026-12-23). No body changes.
--
-- 1. Trigger and helper functions get a fixed search_path, so a role's own search_path can't make
--    them resolve a table or function name to something else. `public` is what they resolve today.
-- 2. Functions only the server or a trigger calls aren't callable through the public API.
--    Triggers need no EXECUTE grant; service_role keeps it.
--    is_member stays callable: the RLS policies on leagues, league_members and sync_runs use it
--    for signed-in and signed-out readers, and it only answers about the caller themselves.
--
-- Needs 0001, 0003-0006, 0011 and 0024. Safe to re-run. Re-running 0006 or 0011 (create or replace)
-- drops the search_path setting again but keeps the revokes: run this one again after either.

alter function public.market_trades_append_only() set search_path = public;
alter function public.market_ticket_moves_guard() set search_path = public;
alter function public.market_price_points_guard() set search_path = public;
alter function public.market_ledger_guard() set search_path = public;
alter function public.leagues_bump_settings_rev() set search_path = public;
alter function public.market_price_latest(uuid, int) set search_path = public;

revoke execute on function public.handle_new_user() from public, anon, authenticated;
revoke execute on function public.redemptions_need_published() from public, anon, authenticated;
revoke execute on function public.market_trades_append_only() from public, anon, authenticated;
revoke execute on function public.market_ticket_moves_guard() from public, anon, authenticated;
revoke execute on function public.market_price_points_guard() from public, anon, authenticated;
revoke execute on function public.market_ledger_guard() from public, anon, authenticated;
revoke execute on function public.leagues_bump_settings_rev() from public, anon, authenticated;
revoke execute on function public.market_price_latest(uuid, int) from public, anon, authenticated;
grant execute on function public.market_price_latest(uuid, int) to service_role;

notify pgrst, 'reload schema';
