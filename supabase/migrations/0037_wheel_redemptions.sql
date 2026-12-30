-- Wheel redemptions (Nick, 2026-12-29): a second kind of redemption event. The wheel is spun outside the bot; an admin gives the member the
-- reward their roll landed on (/wheelassign), then may double it or wipe it on a coin flip (/wheeldouble, /wheelbust). A wheel reward is held
-- and used like any redeemed item, with no limits and no rating caps.
--
-- What it adds (all read and written by the site's service role only; the tables keep the RLS and grants of 0024):
--  - redemption_events.kind: 'special' (every event so far) or 'wheel'. redemption_events.use_by_week: a wheel's use-by, "the advance out of
--    Week N" of the season in use_by_season (0036's column); the 15-minute cron stamps use_by then (src/lib/redemptions/cron.ts).
--    A wheel never has the Super Bowl setting or the two old cap switches.
--  - redemption_options.roll_min / roll_max: the roll numbers that land on a wheel's reward (null on a special event).
--  - redemptions.assigned_by (the admin who gave the reward), flip ('doubled' | 'busted'; null: not flipped), flipped_at, flipped_by
--    (src/lib/redemptions/wheelDb.ts) and flip_log_message_id (the flip's line in #redemption-log).
--  - a trigger: a reward of a wheel can only be added by an admin (assigned_by set), so no pick path can ever take one.
--  - redemption_save_wheel(): a wheel with its rewards in one transaction; the rewards are locked once anyone has been given one.
-- redemption_save_event, redemption_unpublish_event and the published trigger of 0024 are not changed. The one-active-pick index
-- (redemptions_one_active) is what allows one reward per member per wheel.
--
-- Until this has been run, special events, the store, Markets and the sync work as before and no wheel can be made.
-- Needs migrations 0024 and 0036 to have been run first.
-- Run once in the Supabase SQL editor (one script, one transaction). Safe to re-run. It briefly locks redemption_events,
-- redemption_options and redemptions: if it waits more than 5 seconds behind a long query it stops and can simply be run again.

set lock_timeout = '5s';

alter table public.redemption_events add column if not exists kind text not null default 'special';
alter table public.redemption_events add column if not exists use_by_week integer;
alter table public.redemption_events drop constraint if exists redemption_events_kind_check;
alter table public.redemption_events add constraint redemption_events_kind_check check (kind in ('special', 'wheel'));
alter table public.redemption_events drop constraint if exists redemption_events_wheel_check;
alter table public.redemption_events add constraint redemption_events_wheel_check check (
  case when kind = 'wheel'
    then use_by_week is not null and use_by_week between 1 and 18 and not use_by_super_bowl and not count_limits and not apply_rating_caps
    else use_by_week is null
  end);
-- the cron's read of the wheels still waiting for their use-by
create index if not exists redemption_events_wheel_waiting on public.redemption_events (id) where kind = 'wheel' and use_by is null;

alter table public.redemption_options add column if not exists roll_min integer;
alter table public.redemption_options add column if not exists roll_max integer;
alter table public.redemption_options drop constraint if exists redemption_options_roll_check;
alter table public.redemption_options add constraint redemption_options_roll_check check (
  (roll_min is null and roll_max is null) or (roll_min is not null and roll_max is not null and roll_min >= 0 and roll_max >= roll_min));

alter table public.redemptions add column if not exists assigned_by text;
alter table public.redemptions add column if not exists flip text;
alter table public.redemptions add column if not exists flipped_at timestamptz;
alter table public.redemptions add column if not exists flipped_by text;
-- the flip's line in #redemption-log, so a retry posts it only when it is missing
alter table public.redemptions add column if not exists flip_log_message_id text;
alter table public.redemptions drop constraint if exists redemptions_flip_check;
alter table public.redemptions add constraint redemptions_flip_check check (flip is null or flip in ('doubled', 'busted'));

-- A wheel's reward comes from an admin. (A draft is refused already, by redemptions_need_published.)
create or replace function public.redemptions_wheel_assigned() returns trigger language plpgsql set search_path = public as $$
begin
  if new.assigned_by is null and exists (select 1 from public.redemption_events where id = new.event_id and kind = 'wheel') then
    raise exception 'a wheel reward is given by an admin' using errcode = 'RD002';
  end if;
  return new;
end $$;
revoke execute on function public.redemptions_wheel_assigned() from public, anon, authenticated;
drop trigger if exists redemptions_wheel on public.redemptions;
create trigger redemptions_wheel before insert on public.redemptions for each row execute function public.redemptions_wheel_assigned();

-- Creates a wheel (p_event null; always a draft) or saves one, with its rewards, all or nothing. p_options null leaves the rewards alone;
-- otherwise they replace the old ones: [{"label": "...", "roll_min": 1, "roll_max": 10, "items": [{"grant_key": "...", "label": "...",
-- "qty": 2, "special": null}]}]. The event row is locked first, and a reward being given takes a share of that lock, so the two can't
-- cross. Once anyone has been given a reward (cancelled ones count too) the rewards can't change: {"status": "locked"}. A week whose
-- use-by has been stamped stays ({"status": "closed"}: the stamp can land after the caller read it). Moving the week takes p_season as the
-- season it is in; a posted wheel's week can't move without one ({"status": "changed"}: it was posted after the caller read it). A
-- wheel's opens_at and closes_at are when it was made: members never pick from it.
create or replace function public.redemption_save_wheel(
  p_league uuid, p_event uuid, p_title text, p_week integer, p_created_by text, p_options jsonb, p_season integer default null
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
    insert into public.redemption_events (league_id, kind, title, opens_at, closes_at, use_by_week, created_by)
    values (p_league, 'wheel', p_title, now(), now(), p_week, p_created_by)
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
    update public.redemption_events
      set title = p_title, use_by_week = p_week,
        use_by_season = case when v_old.use_by_week is distinct from p_week then coalesce(p_season, use_by_season) else use_by_season end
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

revoke execute on function public.redemption_save_wheel(uuid, uuid, text, integer, text, jsonb, integer) from public, anon, authenticated;
grant execute on function public.redemption_save_wheel(uuid, uuid, text, integer, text, jsonb, integer) to service_role;

notify pgrst, 'reload schema';
