-- Wheel caps (Nick, 2026-12-31): a checkbox on each wheel, "Follow the store's OTA caps". Unticked (the default, and every wheel so far):
-- the wheel's rewards have no rating caps. Ticked: its points items follow the store's season rating cap and limit per rating
-- (src/lib/redemptions/wheel.ts storeCapped). No limits either way. It can only change while the wheel is a draft, so a reward a member
-- holds never changes its rules.
--
-- What it changes (read and written by the site's service role only; the tables keep the RLS and grants of 0024):
--  - redemption_events.apply_rating_caps (there since 0024, unused since 0027) now holds the checkbox for a wheel. The check of 0037 that
--    kept it false on a wheel is replaced; `not count_limits` stays.
--  - redemption_save_wheel() takes p_caps (null: leave it as it is; a new wheel's is then false) and answers {"status": "caps_locked"}
--    when it would change on a posted wheel. The 0037 signature is dropped.
--
-- Until this has been run, wheels work as before (uncapped) and ticking the box is refused.
-- Needs migration 0037 to have been run first. Don't run 0037 again after this one (it would bring back the old check and function); if
-- that happens, run this one again.
-- Run once in the Supabase SQL editor (one script, one transaction). Safe to re-run. It briefly locks redemption_events: if it waits more
-- than 5 seconds behind a long query it stops and can simply be run again.

set lock_timeout = '5s';

alter table public.redemption_events drop constraint if exists redemption_events_wheel_check;
alter table public.redemption_events add constraint redemption_events_wheel_check check (
  case when kind = 'wheel'
    then use_by_week is not null and use_by_week between 1 and 18 and not use_by_super_bowl and not count_limits
    else use_by_week is null
  end);

drop function if exists public.redemption_save_wheel(uuid, uuid, text, integer, text, jsonb, integer);

-- As 0037's, with p_caps. The event row is locked first, and posting updates that row, so the caps can't change on a wheel that is being
-- posted: it is either still a draft here or already posted.
create or replace function public.redemption_save_wheel(
  p_league uuid, p_event uuid, p_title text, p_week integer, p_created_by text, p_options jsonb, p_season integer default null,
  p_caps boolean default null
) returns jsonb
language plpgsql set search_path = public as $$
declare
  v_id uuid;
  v_old public.redemption_events%rowtype;
  v_option uuid;
  o record;
  i record;
  new_options boolean := p_options is not null and jsonb_typeof(p_options) = 'array';
begin
  if p_event is null then
    insert into public.redemption_events (league_id, kind, title, opens_at, closes_at, use_by_week, apply_rating_caps, created_by)
    values (p_league, 'wheel', p_title, now(), now(), p_week, coalesce(p_caps, false), p_created_by)
    returning id into v_id;
  else
    select * into v_old from public.redemption_events where id = p_event and league_id = p_league and kind = 'wheel' for update;
    if not found then return jsonb_build_object('status', 'not_found'); end if;
    v_id := p_event;
    if new_options and exists (select 1 from public.redemptions where event_id = v_id) then
      return jsonb_build_object('status', 'locked');
    end if;
    if v_old.use_by is not null and v_old.use_by_week is distinct from p_week then
      return jsonb_build_object('status', 'closed');
    end if;
    if v_old.published_at is not null and v_old.use_by_week is distinct from p_week and p_season is null then
      return jsonb_build_object('status', 'changed');
    end if;
    if v_old.published_at is not null and p_caps is not null and p_caps is distinct from v_old.apply_rating_caps then
      return jsonb_build_object('status', 'caps_locked');
    end if;
    update public.redemption_events
      set title = p_title, use_by_week = p_week,
        use_by_season = case when v_old.use_by_week is distinct from p_week then coalesce(p_season, use_by_season) else use_by_season end,
        apply_rating_caps = coalesce(p_caps, apply_rating_caps)
      where id = v_id;
  end if;

  if new_options then
    delete from public.redemption_options where event_id = v_id;
    for o in select value as v, ordinality as n from jsonb_array_elements(p_options) with ordinality loop
      insert into public.redemption_options (event_id, position, label, roll_min, roll_max)
      values (v_id, o.n::integer, o.v->>'label', (o.v->>'roll_min')::integer, (o.v->>'roll_max')::integer)
      returning id into v_option;
      for i in select value as v, ordinality as n from jsonb_array_elements(o.v->'items') with ordinality loop
        insert into public.redemption_option_items (option_id, position, grant_key, label, qty, special)
        values (v_option, i.n::integer, i.v->>'grant_key', i.v->>'label', (i.v->>'qty')::integer, nullif(i.v->'special', 'null'::jsonb));
      end loop;
    end loop;
  end if;
  return jsonb_build_object('status', 'ok', 'id', v_id);
end $$;

revoke execute on function public.redemption_save_wheel(uuid, uuid, text, integer, text, jsonb, integer, boolean) from public, anon, authenticated;
grant execute on function public.redemption_save_wheel(uuid, uuid, text, integer, text, jsonb, integer, boolean) to service_role;

notify pgrst, 'reload schema';
