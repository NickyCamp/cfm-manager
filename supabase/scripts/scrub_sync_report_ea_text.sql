-- One-off (Nick, 2026-12-22): take EA account names and raw EA error text out of the sync reports already saved.
-- sync_runs.report is readable by anyone for a public league. The worker no longer writes them
-- (src/lib/ea/syncReport.ts); this rewrites the older lines to the same wording and leaves every other line as it is.
--
-- Run in the Supabase SQL editor after the new worker is live (an older worker would write more). Safe to re-run: a
-- second run changes 0 rows.
--
-- Lines rewritten (every format the worker has written):
--   - **EA sign-in expired for NAME. Connect EA again to keep syncing with it. (ERROR)**[ Trying ...]
--   - **EA sign-in expired for NAME.** Connect EA again to keep this league syncing. (ERROR)[ Trying ...]
--   - **Couldn't reach the league[ with that EA account]:** ERROR[ (EA returned CODE.)][ Trying ...]
--   - Synced with NAME's EA account (the member who asked|backup).

with lines as (
  select r.id, l.n,
    -- " Trying another account." and the like, kept at the end of a rewritten line
    coalesce(substring(l.line from ' Trying (?:another account|the league''s main EA account instead)\.\s*$'), '') as trying,
    l.line
  from public.sync_runs r
  cross join lateral regexp_split_to_table(r.report, E'\n') with ordinality as l(line, n)
  where r.report like '%EA sign-in expired for %'
     or r.report like '%**Couldn''t reach the league%'
     or r.report like '%''s EA account (%'
),
clean as (
  select id, string_agg(
    case
      when line like '- **EA sign-in expired for %' then
        '- **An EA sign-in for this league needs reconnecting. Connect EA again to keep syncing with it.**' || trying
      when line like '- **Couldn''t reach the league%' then
        regexp_replace(line, '^(- \*\*Couldn''t reach the league(?: with that EA account)?:\*\*).*$', '\1')
          || ' EA sign-in failed. EA may be down; try again in a few minutes.'
          -- EA's error name and code were already safe to keep
          || coalesce(substring(line from ' \(EA returned (?:[A-Z0-9_]+(?: [0-9]+)?|a web page instead of a login reply|an unrecognized reply)\.\)'), '')
          || trying
      else regexp_replace(line, '^- Synced with .*''s EA account \((the member who asked|backup)\)\.', '- Synced with another EA account (\1).')
    end, E'\n' order by n) as report
  from lines
  group by id
)
update public.sync_runs r
set report = c.report
from clean c
where r.id = c.id and r.report is distinct from c.report;

-- Check: both should be 0.
select
  count(*) filter (where report like '%EA sign-in expired for %') as expired_with_a_name,
  count(*) filter (where report like '%''s EA account (%') as synced_with_a_name
from public.sync_runs;
