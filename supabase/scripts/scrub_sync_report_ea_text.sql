-- One-off (Nick, 2026-12-22): take EA account names and raw EA error text out of the sync reports already saved.
-- sync_runs.report is readable by anyone for a public league. The worker no longer writes them
-- (src/lib/ea/syncReport.ts, and the activity tracker's note); this rewrites the older lines and leaves every other
-- line as it is.
--
-- Run in the Supabase SQL editor after the new code is live (the old code would write more). Safe to re-run: a second
-- run changes 0 rows. The SELECT at the end only reads: it lists lines to look at and fix by hand (the editor shows
-- its result). No rows: nothing found.
--
-- Lines rewritten (every format that has been written):
--   - **EA sign-in expired for NAME. Connect EA again to keep syncing with it. (ERROR)**[ Trying ...]
--   - **EA sign-in expired for NAME.** Connect EA again to keep this league syncing. (ERROR)[ Trying ...]
--   - **Couldn't reach the league[ with that EA account]:** ERROR[ (EA returned CODE.)][ Trying ...]
--   - Synced with NAME's EA account (the member who asked|backup).
--   - Discord activity: ... recounted ABBR (NAME) @ ABBR (NAME) ...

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
     or r.report like '%- Discord activity: %recounted %'
),
clean as (
  select id, string_agg(
    case
      when line like '- **EA sign-in expired for %' then
        '- **An EA sign-in for this league needs reconnecting. Connect EA again to keep syncing with it.**' || trying
      -- lines already in the new wording (this script's or the new worker's) are left alone
      when line like '- **Couldn''t reach the league%'
           and line not like '%:** EA sign-in failed.%'
           and line not like '%signed in but couldn''t open this league%' then
        regexp_replace(line, '^(- \*\*Couldn''t reach the league(?: with that EA account)?:\*\*).*$', '\1')
          || ' EA sign-in failed. EA may be down; try again in a few minutes before reconnecting.'
          -- EA's error name and code were already safe to keep
          || coalesce(substring(line from ' \(EA returned (?:[A-Z0-9_]+(?: [0-9]+)?|a web page instead of a login reply|an unrecognized reply)\.\)'), '')
          || trying
      -- team abbreviations only
      when line like '- Discord activity: %recounted %' then
        regexp_replace(line, '(recounted |@ )([A-Za-z0-9?]+) \([^()]*\)', '\1\2', 'g')
      else regexp_replace(line, '^- Synced with .*''s EA account \((the member who asked|backup)\)\.', '- Synced with another EA account (\1).')
    end, E'\n' order by n) as report
  from lines
  group by id
)
update public.sync_runs r
set report = c.report
from clean c
where r.id = c.id and r.report is distinct from c.report;

-- Read only: anything that still looks like a name or EA's own text, e.g. the later lines of a multi-line error.
select r.id as run_id, r.league_id, r.started_at, l.n as line_number, l.line
from public.sync_runs r
cross join lateral regexp_split_to_table(r.report, E'\n') with ordinality as l(line, n)
where l.line ~* '(Unexpected|not valid JSON|EA said|sessionKey|access_token|<html|<!DOCTYPE)'
   or l.line like '%EA sign-in expired for %'
   or l.line like '%''s EA account (%'
   or l.line ~ 'recounted [A-Za-z0-9?]+ \('
   or (l.line like '%Couldn''t reach the league%'
       and l.line not like '%:** EA sign-in failed.%'
       and l.line not like '%signed in but couldn''t open this league%')
order by r.id, l.n;
