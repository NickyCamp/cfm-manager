-- Keeping private data away from the public (anon) key (Nick, 2026-12-22).
--
-- leagues: anon and authenticated had SELECT on the whole table, so anyone with the site's public key could read every
-- public league's settings (Discord ids, names, admins). They may now read only the columns below; settings, owner_id,
-- ea_league_id, ea_connection_id, last_sync_key, created_at, settings_rev and any column added later are server-only
-- (the service role). The site's one visitor read (getLeagueRow, src/lib/league/load.ts) uses these columns, and the
-- row-level security policies on leagues, league_members and sync_runs need id and is_public. A new column that
-- visitors must read needs its own "grant select (column)".
--
-- Pack stats (/pack, /packs: src/lib/discord/packStore.ts) move out of the public league-data bucket:
--   pack_users  one row per league and Discord user: their totals. `packs` doubles as the row's version (writers update
--               only the row they read). imported_at: when the old packs.json totals were added (packImport.ts).
--   pack_pulls  one row per pack opened; the all-time board is its top rows.
-- Read and written by the site's service role only.
--
-- Needs 0001 (leagues). Safe to apply before or after the deploy (until it's applied, /pack still opens packs but keeps
-- no stats). Afterwards, move the old stats: scripts/discord/move-pack-stats.ts. Run once in the Supabase SQL editor.
-- Safe to re-run.
--
-- Check afterwards (only the seven columns below, SELECT, for each role):
--   select grantee, privilege_type, column_name from information_schema.column_privileges
--   where table_schema = 'public' and table_name = 'leagues' and grantee in ('anon', 'authenticated')
--   order by grantee, privilege_type, column_name;
-- (REFERENCES rows for every column are Supabase's defaults and can't be used through the API.)

-- One transaction's worth: revoking the table privilege also drops any column grants, then the list is granted.
revoke select on public.leagues from anon, authenticated;
grant select (id, slug, name, console, is_public, last_sync_status, last_synced_at) on public.leagues to anon, authenticated;

create table if not exists public.pack_users (
  league_id uuid not null references public.leagues(id) on delete cascade,
  discord_user_id text not null,
  name text not null default '',
  points integer not null default 0,
  packs integer not null default 0,
  best integer not null default 0,
  legendaries integer not null default 0,
  best_pull text,
  last_at timestamptz,
  imported_at timestamptz,
  primary key (league_id, discord_user_id)
);

create table if not exists public.pack_pulls (
  league_id uuid not null references public.leagues(id) on delete cascade,
  discord_user_id text not null,
  pulled_at timestamptz not null,
  name text not null default '',
  points integer not null,
  hits text not null default '',
  primary key (league_id, discord_user_id, pulled_at)
);
create index if not exists pack_pulls_board on public.pack_pulls (league_id, points desc, pulled_at);

-- no policies: only the service role reads or writes these
alter table public.pack_users enable row level security;
alter table public.pack_pulls enable row level security;
revoke all on public.pack_users, public.pack_pulls from anon, authenticated;
grant all on public.pack_users, public.pack_pulls to service_role;
