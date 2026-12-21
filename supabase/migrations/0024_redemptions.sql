-- Holiday redemptions (Nick, 2026-12-21): an admin makes an event with one or more options (bundles of store items and special grants),
-- each member picks one (final), and the granted items are held on the site, not in UnbelievaBoat.
--
--   redemption_events        one holiday event: when members can pick, when unused items expire, and the two store-cap switches
--   redemption_options       the event's bundles (Option A, Option B, ...)
--   redemption_option_items  what a bundle holds: a store item, a "Dev Increase" or a special grant (src/lib/redemptions/specials.ts)
--   redemptions              who picked what: at most one active pick per member per event
--   redemption_uses          a granted item used on a player, waiting for an admin like a store use (same columns as store_uses,
--                            so the store's queue code can read either table). Written from phase 2 on.
--
-- Events are surprises: published_at null is a draft, which members never see and can't pick from, whatever its dates say.
-- Holdings are not stored: they are the picked option's items minus the uses that aren't cancelled.
-- redemption_save_event writes an event with its options in one transaction and refuses to change the options or the cap switches once
-- anyone has picked. redemption_unpublish_event puts a live event back to draft only while nobody has picked. A trigger refuses a
-- pick on a draft, so neither can cross with a pick being made.
--
-- Read and written by the site's service role only (src/lib/redemptions/db.ts). The redemption pages say "not switched on yet" until
-- this has been run. Needs 0001 (leagues) and, to cancel a pick, the store_locks table (0019). A league doesn't need its store turned on.
-- Run once in the Supabase SQL editor. Safe to re-run.

create table if not exists public.redemption_events (
  id uuid primary key default gen_random_uuid(),
  league_id uuid not null references public.leagues(id) on delete cascade,
  title text not null,
  opens_at timestamptz not null,
  closes_at timestamptz not null,
  use_by timestamptz,                                -- unused items expire then; null = never
  count_limits boolean not null default false,       -- granted items count toward the store's season limits
  apply_rating_caps boolean not null default false,  -- the season's rating caps apply to granted items
  published_at timestamptz,                          -- null = draft: hidden from members
  published_by text,
  info_message_ids jsonb,                            -- the Discord posts that show the choices (later phase)
  created_by text,
  created_at timestamptz not null default now()
);
create index if not exists redemption_events_league on public.redemption_events (league_id, opens_at);

create table if not exists public.redemption_options (
  id uuid primary key default gen_random_uuid(),
  event_id uuid not null references public.redemption_events(id) on delete cascade,
  position integer not null default 0,
  label text not null
);
create index if not exists redemption_options_event on public.redemption_options (event_id, position);

create table if not exists public.redemption_option_items (
  id uuid primary key default gen_random_uuid(),
  option_id uuid not null references public.redemption_options(id) on delete cascade,
  position integer not null default 0,
  grant_key text not null,                           -- a store item key ('ota_xl', ...), 'dev_step', 'special:mini_or_bulk' or 'special:custom'
  label text not null,
  qty integer not null check (qty >= 1),
  special jsonb                                      -- for 'special:' items, e.g. {"kind": "custom", "text": "..."}
);
create index if not exists redemption_option_items_option on public.redemption_option_items (option_id, position);

create table if not exists public.redemptions (
  id uuid primary key default gen_random_uuid(),
  league_id uuid not null references public.leagues(id) on delete cascade,
  event_id uuid not null references public.redemption_events(id) on delete cascade,
  discord_user_id text not null,
  option_id uuid not null references public.redemption_options(id),
  status text not null default 'active' check (status in ('active', 'cancelled')),
  redeemed_at timestamptz not null default now(),
  cancelled_by text,
  cancelled_at timestamptz,
  log_message_id text
);
-- one active pick per member per event (a cancelled one frees them to pick again)
create unique index if not exists redemptions_one_active on public.redemptions (event_id, discord_user_id) where status = 'active';
create index if not exists redemptions_event on public.redemptions (event_id, redeemed_at);
create index if not exists redemptions_league_member on public.redemptions (league_id, discord_user_id);

create table if not exists public.redemption_uses (
  league_id uuid not null references public.leagues(id) on delete cascade,
  message_id text not null,                          -- 'grant:<request id>'
  event_id uuid not null references public.redemption_events(id) on delete cascade,
  redemption_id uuid not null references public.redemptions(id) on delete cascade,
  option_item_id uuid not null references public.redemption_option_items(id), -- which line of the bundle was spent
  discord_user_id text not null,
  grant_key text not null,
  item_key text not null,                            -- what it resolved to (a Dev Increase becomes 'ns', 'sss', ...)
  raw_name text not null,
  qty integer not null check (qty >= 1),
  carried boolean not null default false,            -- always false; here so the store's queue code reads this table too
  used_at timestamptz not null,
  created_at timestamptz not null default now(),
  source text not null default 'site',
  details jsonb,
  status text not null default 'pending' check (status in ('pending', 'applied', 'cancelling', 'cancelled')),
  applied_by text,
  applied_at timestamptz,
  needs_review boolean not null default false,
  review_note text,
  queue_message_id text,
  completed_message_id text,
  log_message_id text,
  before_snapshot jsonb,
  verify_state text check (verify_state is null or verify_state in ('waiting', 'confirmed', 'not_matched', 'cant_check')),
  verify_checks integer not null default 0,
  verify_sync_at timestamptz,
  verified_at timestamptz,
  verify_note text,
  counts_limits boolean not null default false,      -- the event's two switches as they were at use time
  rating_capped boolean not null default false,
  primary key (league_id, message_id)
);
create index if not exists redemption_uses_league_time on public.redemption_uses (league_id, used_at);
create index if not exists redemption_uses_redemption on public.redemption_uses (redemption_id);
create index if not exists redemption_uses_member on public.redemption_uses (league_id, discord_user_id);
create index if not exists redemption_uses_pending on public.redemption_uses (league_id, used_at) where status = 'pending';
create index if not exists redemption_uses_review on public.redemption_uses (league_id, used_at) where needs_review;
create index if not exists redemption_uses_handled on public.redemption_uses (league_id, applied_at desc) where status in ('applied', 'cancelled');
create index if not exists redemption_uses_verify on public.redemption_uses (league_id, applied_at) where verify_state = 'waiting';

-- no policies: only the service role reads or writes these
alter table public.redemption_events enable row level security;
alter table public.redemption_options enable row level security;
alter table public.redemption_option_items enable row level security;
alter table public.redemptions enable row level security;
alter table public.redemption_uses enable row level security;
grant select, insert, update, delete on public.redemption_events to service_role;
grant select, insert, update, delete on public.redemption_options to service_role;
grant select, insert, update, delete on public.redemption_option_items to service_role;
grant select, insert, update, delete on public.redemptions to service_role;
grant select, insert, update, delete on public.redemption_uses to service_role;

-- A pick is only taken on a published event. The share lock on the event row waits for a change in progress (save, unpublish).
create or replace function public.redemptions_need_published() returns trigger language plpgsql set search_path = public as $$
declare
  v_published timestamptz;
begin
  select published_at into v_published from public.redemption_events where id = new.event_id for share;
  if v_published is null then
    raise exception 'redemption event is not published' using errcode = 'RD001';
  end if;
  return new;
end $$;
drop trigger if exists redemptions_published on public.redemptions;
create trigger redemptions_published before insert on public.redemptions for each row execute function public.redemptions_need_published();

-- Creates an event (p_event null; always a draft) or saves one, with its options, all or nothing. p_options null leaves the options alone;
-- otherwise they replace the old ones: [{"label": "Option A", "items": [{"grant_key": "...", "label": "...", "qty": 2, "special": null}]}].
-- The event row is locked first, and a pick being made takes a share of that lock, so a pick and a change of options can't cross.
-- Once anyone has picked (cancelled picks count too) the options and the two switches can't change: {"status": "locked"}.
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
    insert into public.redemption_events (league_id, title, opens_at, closes_at, use_by, count_limits, apply_rating_caps, created_by)
    values (p_league, p_title, p_opens, p_closes, p_use_by, p_count_limits, p_apply_rating_caps, p_created_by)
    returning id into v_id;
  else
    select * into v_old from public.redemption_events where id = p_event and league_id = p_league for update;
    if not found then return jsonb_build_object('status', 'not_found'); end if;
    v_id := p_event;
    if (new_options or p_count_limits is distinct from v_old.count_limits or p_apply_rating_caps is distinct from v_old.apply_rating_caps)
       and exists (select 1 from public.redemptions where event_id = v_id) then
      return jsonb_build_object('status', 'locked');
    end if;
    update public.redemption_events
      set title = p_title, opens_at = p_opens, closes_at = p_closes, use_by = p_use_by, count_limits = p_count_limits, apply_rating_caps = p_apply_rating_caps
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

-- Puts a live event back to draft: 'ok', 'redeemed' (someone has picked, cancelled picks included) or 'not_found'.
create or replace function public.redemption_unpublish_event(p_league uuid, p_event uuid) returns text
language plpgsql set search_path = public as $$
begin
  perform 1 from public.redemption_events where id = p_event and league_id = p_league for update;
  if not found then return 'not_found'; end if;
  if exists (select 1 from public.redemptions where event_id = p_event) then return 'redeemed'; end if;
  update public.redemption_events set published_at = null, published_by = null where id = p_event;
  return 'ok';
end $$;

revoke execute on function public.redemption_save_event(uuid, uuid, text, timestamptz, timestamptz, timestamptz, boolean, boolean, text, jsonb) from public, anon, authenticated;
grant execute on function public.redemption_save_event(uuid, uuid, text, timestamptz, timestamptz, timestamptz, boolean, boolean, text, jsonb) to service_role;
revoke execute on function public.redemption_unpublish_event(uuid, uuid) from public, anon, authenticated;
grant execute on function public.redemption_unpublish_event(uuid, uuid) to service_role;
