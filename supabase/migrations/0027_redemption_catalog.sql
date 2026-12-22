-- The redemption inventory (Nick, 2026-12-22): redemption events have their own items, limits and rating caps, separate from the store's.
--
--   redemption_catalogs   one document per league, the same shape as store_catalogs (src/lib/store/catalogDoc/types.ts). No row means the
--                         built-in redemption inventory (src/lib/redemptions/inventory.ts). A save writes the whole document and raises
--                         `version`, so two admins can't overwrite each other's edits.
--
-- The per-event switches are gone with this: redemption_events.count_limits and apply_rating_caps, and redemption_uses.counts_limits and
-- rating_capped, are UNUSED. They are left in place (not dropped), so nothing is lost. redemption_save_event keeps its signature (the site
-- passes false for the two) but no longer reads or writes them, so a switch left on an older event can't lock its title and dates.
--
-- Read and written by the site's service role only. Needs 0001 (leagues) and 0024 (redemptions). Run once in the Supabase SQL editor.
-- Safe to re-run.

create table if not exists public.redemption_catalogs (
  league_id uuid primary key references public.leagues(id) on delete cascade,
  catalog jsonb not null,
  version integer not null default 1,
  updated_at timestamptz default now(),
  updated_by text
);

-- no policies: only the service role reads or writes these
alter table public.redemption_catalogs enable row level security;
grant select, insert, update, delete on public.redemption_catalogs to service_role;

comment on column public.redemption_events.count_limits is 'Unused since 0027.';
comment on column public.redemption_events.apply_rating_caps is 'Unused since 0027.';
comment on column public.redemption_uses.counts_limits is 'Unused since 0027.';
comment on column public.redemption_uses.rating_capped is 'Unused since 0027.';

create or replace function public.redemption_save_event(
  p_league uuid, p_event uuid, p_title text, p_opens timestamptz, p_closes timestamptz, p_use_by timestamptz,
  p_count_limits boolean, p_apply_rating_caps boolean, p_created_by text, p_options jsonb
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
    insert into public.redemption_events (league_id, title, opens_at, closes_at, use_by, created_by)
    values (p_league, p_title, p_opens, p_closes, p_use_by, p_created_by)
    returning id into v_id;
  else
    select * into v_old from public.redemption_events where id = p_event and league_id = p_league for update;
    if not found then return jsonb_build_object('status', 'not_found'); end if;
    v_id := p_event;
    if new_options and exists (select 1 from public.redemptions where event_id = v_id) then
      return jsonb_build_object('status', 'locked');
    end if;
    update public.redemption_events
      set title = p_title, opens_at = p_opens, closes_at = p_closes, use_by = p_use_by
      where id = v_id;
  end if;

  if new_options then
    delete from public.redemption_options where event_id = v_id;
    for o in select value as v, ordinality as n from jsonb_array_elements(p_options) with ordinality loop
      insert into public.redemption_options (event_id, position, label)
      values (v_id, o.n::integer, o.v->>'label')
      returning id into v_option;
      for i in select value as v, ordinality as n from jsonb_array_elements(o.v->'items') with ordinality loop
        insert into public.redemption_option_items (option_id, position, grant_key, label, qty, special)
        values (v_option, i.n::integer, i.v->>'grant_key', i.v->>'label', (i.v->>'qty')::integer, nullif(i.v->'special', 'null'::jsonb));
      end loop;
    end loop;
  end if;
  return jsonb_build_object('status', 'ok', 'id', v_id);
end $$;
