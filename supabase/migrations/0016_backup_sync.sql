-- Backup EA logins for syncing: on by default, each member can turn it off on the My leagues page.
-- When a league's usual EA account is refused, the sync worker may sign in with another member's.
alter table public.ea_connections add column if not exists backup_sync boolean not null default true;
