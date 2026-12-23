-- One UnbelievaBoat reply marks one payout card (audit follow-up, 2026-12-23). The watcher (src/lib/discord/payouts.ts)
-- looked for a reply's message id on other ledger lines before marking its own, so two cards watching at the same moment
-- could both take it. It now also inserts the id here first: the primary key lets one of them in.
--
-- The app runs without this table (it then only has the ledger check), so it can be run before or after the deploy.
-- Needs 0001 and 0006. Safe to re-run.
--
-- Run this first. Each row is a reply that already marked more than one card: the constraint can't hold those (the copy
-- below keeps one card per reply), and each is worth a look in UnbelievaBoat, since one of its cards may not be paid.
--
--   select substring(applied_by from 'msg ([0-9]+)') as message_id,
--          count(distinct (league_id, user_id, report_key)) as cards,
--          array_agg(id order by id) as ledger_ids
--   from public.market_ledger
--   where applied_by ~ 'msg [0-9]+'
--   group by 1
--   having count(distinct (league_id, user_id, report_key)) > 1;

create table if not exists public.market_used_replies (
  message_id text primary key,             -- the Discord message id of UnbelievaBoat's reply
  league_id uuid not null references public.leagues (id) on delete cascade,
  user_id uuid not null,                   -- the card it marked: this member in this report
  report_key text not null default '',
  token text not null default '',          -- the wait that took it ("waiting <admin> <time>"); '' for replies copied in below
  created_at timestamptz not null default now()
);
create index if not exists market_used_replies_league on public.market_used_replies (league_id);
alter table public.market_used_replies enable row level security;
revoke all on public.market_used_replies from anon, authenticated;
grant select, insert, delete on public.market_used_replies to service_role;

-- the replies already used (every line of a card carries the same id, so one row each)
insert into public.market_used_replies (message_id, league_id, user_id, report_key)
select substring(applied_by from 'msg ([0-9]+)'), league_id, user_id, coalesce(report_key, '')
from public.market_ledger
where applied_by ~ 'msg [0-9]+'
order by id
on conflict (message_id) do nothing;

notify pgrst, 'reload schema';
