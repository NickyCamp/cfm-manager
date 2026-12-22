---
name: database-migrations
description: Use when writing or reviewing a Supabase migration in supabase/migrations/: a new table, column, index, constraint, rename, drop or backfill.
---

# Database migrations

Migrations are plain SQL files in supabase/migrations/, numbered in order.
They are not applied automatically (they're run by hand, e.g. in the Supabase
SQL editor), and the live database has fallen behind the repo before. Never apply one or change live data without
asking. Code that needs a new migration must keep working, or fail only its
own feature, until the migration is applied.

## Every migration
- Next free number. Check the folder first: one number is already used twice.
- Header comment: what each table and column is for, who reads and writes
  it, which earlier migrations it needs, and "Safe to re-run."
- Safe to re-run: `create table if not exists`, `add column if not exists`,
  `create index if not exists`, `drop policy if exists` before
  `create policy`, `on conflict do nothing` for seed rows.
- New tables and views need an explicit `grant ... to service_role`.
- Never edit a migration that has been applied. Write a new one.

## Columns
- Adding to a populated table: nullable, or `not null default <constant>`.
  `not null` with no default fails on existing rows.
- `add column` still takes an exclusive lock: keep the migration short and
  don't mix it with a long backfill.
- Types: `timestamptz`, `text`, `bigint` or `numeric` for money and Tickets
  (never float), `check (x in (...))` for status and kind columns.
- Making a column `not null` later: add it nullable, backfill, then
  `alter column ... set not null` in a later migration.

## Indexes
- On a large existing table: `create index concurrently if not exists`. It
  can't run inside a transaction, so keep it in its own migration.
- Index foreign keys and the columns used in `where` and RLS policies.

## Renames and drops (expand, then contract)
1. Add the new column. Deploy code that writes both and reads the old one.
2. Backfill in batches (below). Check zero rows differ
   (`where new is distinct from old`).
3. Deploy code that reads the new column, still writing both.
4. After that has been live a while, deploy code that uses only the new one.
5. Drop the old column in a separate, later migration.
Never drop or rename a column that deployed code still reads: remove the
code first, merge, check it's live, then drop.

## Backfills
Keep data changes out of schema migrations. Update in batches so no single
transaction locks the table for long:

```sql
update public.some_table set new_col = old_col
where id in (
  select id from public.some_table
  where new_col is null
  limit 5000
);
-- repeat until 0 rows updated
```

## Before handing it over
- Say in the PR which migration must be applied, and whether it must be
  applied before or after the deploy.
- Get a db-reviewer pass on it.

Adapted from database-migrations in everything-claude-code (MIT, Affaan Mustafa).
