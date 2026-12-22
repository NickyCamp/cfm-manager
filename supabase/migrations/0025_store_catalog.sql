-- The editable store catalog (Nick, 2026-12-21): a league's own store items and rules, edited from the admin panel.
--
--   store_catalogs   one document per league: groups, items and what each does, limits, season rating caps, OTA ratings and the
--                    early-buy days (src/lib/store/catalogDoc/types.ts). No row means the built-in catalog (catalogDoc/defaults.ts).
--                    A save writes the whole document and raises `version`, so two admins can't overwrite each other's edits.
--
-- The document is checked by parseCatalog (catalogDoc/parse.ts) when it is saved and again when it is read; the database doesn't check it.
-- Read and written by the site's service role only. Needs 0001 (leagues). Nothing reads it yet.
-- Run once in the Supabase SQL editor. Safe to re-run.

create table if not exists public.store_catalogs (
  league_id uuid primary key references public.leagues(id) on delete cascade,
  catalog jsonb not null,
  version integer not null default 1,
  updated_at timestamptz default now(),
  updated_by text
);

-- no policies: only the service role reads or writes these
alter table public.store_catalogs enable row level security;
grant select, insert, update, delete on public.store_catalogs to service_role;
