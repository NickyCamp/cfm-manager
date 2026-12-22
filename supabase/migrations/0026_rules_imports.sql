-- The commissioner's "Import from Discord" copy of the league's rules category (Admin -> Rules).
--
--   rules_imports   one row per league: `import` is the channels and message text (src/lib/discord/rulesImport.ts, RulesImport).
--                   Importing again replaces the row. A reference for setting up the rules; no audit reads it.
--
-- Not in leagues.settings: public leagues' settings can be read with the site's public key, and rules text may name members.
-- Read and written by the site's service role only. Needs 0001 (leagues). Until this has run, the Rules tab says the import
-- isn't set up yet.
-- Run once in the Supabase SQL editor. Safe to re-run.

create table if not exists public.rules_imports (
  league_id uuid primary key references public.leagues(id) on delete cascade,
  import jsonb not null,
  imported_at timestamptz default now(),
  imported_by text
);

-- no policies: only the service role reads or writes these
alter table public.rules_imports enable row level security;
grant select, insert, update, delete on public.rules_imports to service_role;
