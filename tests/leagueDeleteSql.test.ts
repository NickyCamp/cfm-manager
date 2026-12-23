// Deleting a league, run for real on an in-process Postgres (PGlite) with every migration: the append-only logs go with
// their league (migration 0032 for market_picks) and can't be edited or deleted any other way. No network, no Supabase;
// every id and name is made up.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";

const LEAGUE = "00000000-0000-4000-8000-00000000000a", OTHER = "00000000-0000-4000-8000-00000000000b";
const USER = "00000000-0000-4000-8000-000000000001";
/** The parts of Supabase the migrations expect to already be there. */
const SUPABASE = `
  create role anon; create role authenticated; create role service_role bypassrls;
  create schema auth;
  create table auth.users (id uuid primary key, email text, raw_app_meta_data jsonb, raw_user_meta_data jsonb);
  create function auth.uid() returns uuid language sql as 'select null::uuid';
  create schema storage;
  create table storage.buckets (id text primary key, name text, public boolean, file_size_limit bigint, allowed_mime_types text[]);
  create table storage.objects (bucket_id text, name text);
`;
// PGlite has no pgcrypto, and nothing here needs it (gen_random_uuid is built in)
const sql = (name: string) => readFileSync(`supabase/migrations/${name}`, "utf8").replace(/^create extension if not exists pgcrypto;/m, "");
const FIX = "0032_market_picks_league_delete.sql";

/** One row in every append-only log of a league. */
async function fill(db: PGlite, league: string, slug: string, n: number) {
  await db.query("insert into public.leagues (id, slug, name, ea_league_id, console, owner_id) values ($1, $2, 'L', $3, 'ps5', $4)", [league, slug, n, USER]);
  const trade = await db.query<{ id: number }>("insert into public.market_trades (league_id, season, user_id, market_key, outcome_id, side, kind, qty, amount) values ($1, 2027, $2, 'game-1', '1', 'yes', 'buy', 1, 1) returning id", [league, USER]);
  const id = trade.rows[0].id;
  await db.query("insert into public.market_trade_voids (trade_id, league_id, delta, reason, voided_by) values ($1, $2, 1, 'r', 'a')", [id, league]);
  await db.query("insert into public.market_void_reversals (trade_id, league_id, reason, reversed_by) values ($1, $2, 'r', 'a')", [id, league]);
  await db.query("insert into public.market_game_close (league_id, season, game_id, close_at, set_by_kind, set_by_id, set_by_name) values ($1, 2027, 1, now(), 'site', 'a', 'a')", [league]);
  await db.query("insert into public.market_ticket_moves (league_id, book, user_id, amount, kind, reason, status) values ($1, 20271, $2, 1, 'bet', 'r', 'done')", [league, USER]);
  await db.query("insert into public.market_price_points (league_id, book, market_key, prices) values ($1, 2027, 'game-1', '{}')", [league]);
  await db.query("insert into public.market_ledger (league_id, book, user_id, kind, amount) values ($1, 20271, $2, 'credit', 1)", [league, USER]);
  await db.query("insert into public.market_picks (league_id, season, user_id, market_key, outcome_id, price) values ($1, 2027, $2, 'award-mvp', '1', 0.5)", [league, USER]);
  // the redemption tables point at each other without cascading: a league still has to delete through them
  const one = async (q: string, p: unknown[]) => (await db.query<{ id: string }>(q, p)).rows[0].id;
  const event = await one("insert into public.redemption_events (league_id, title, opens_at, closes_at, published_at) values ($1, 'E', now(), now(), now()) returning id", [league]);
  const option = await one("insert into public.redemption_options (event_id, label) values ($1, 'O') returning id", [event]);
  const item = await one("insert into public.redemption_option_items (option_id, grant_key, label, qty) values ($1, 'ota', 'I', 1) returning id", [option]);
  const pick = await one("insert into public.redemptions (league_id, event_id, discord_user_id, option_id) values ($1, $2, '1', $3) returning id", [league, event, option]);
  await db.query("insert into public.redemption_uses (league_id, message_id, event_id, redemption_id, option_item_id, discord_user_id, grant_key, item_key, raw_name, qty, used_at) values ($1, 'grant:1', $2, $3, $4, '1', 'ota', 'ota', 'r', 1, now())", [league, event, pick, item]);
}
const TABLES = ["market_trades", "market_trade_voids", "market_void_reversals", "market_game_close", "market_ticket_moves", "market_price_points", "market_ledger", "market_picks"];

async function setup(migrations: string[]) {
  const db = new PGlite();
  await db.exec(SUPABASE);
  for (const name of migrations) await db.exec(sql(name));
  await db.query("insert into auth.users (id) values ($1)", [USER]);
  await fill(db, LEAGUE, "one", 1);
  await fill(db, OTHER, "two", 2);
  return db;
}
const all = readdirSync("supabase/migrations").filter((f) => f.endsWith(".sql")).sort();
const ready = setup(all);
after(async () => (await ready).close());

const count = async (db: PGlite, table: string, league: string) => Number((await db.query<{ n: number }>(`select count(*) as n from public.${table} where league_id = $1`, [league])).rows[0].n);

test("without 0032 a league with a pick can't be deleted", async () => {
  const db = await setup(all.filter((f) => f < FIX));
  try { await assert.rejects(db.query("delete from public.leagues where id = $1", [LEAGUE]), /market_picks is append-only/); }
  finally { await db.close(); }
});

test("picks can't be edited or deleted directly, whoever asks", async () => {
  const db = await ready;
  await db.exec(sql(FIX)); // safe to re-run
  await assert.rejects(db.query("update public.market_picks set price = 0.9"), /market_picks is append-only/);
  await assert.rejects(db.query("delete from public.market_picks where league_id = $1", [LEAGUE]), /market_picks is append-only/);
  // from inside another trigger too (where pg_trigger_depth() would be above 1)
  await db.exec(`
    create table public.probe (id int);
    create function public.probe_delete() returns trigger language plpgsql as $$ begin delete from public.market_picks; return new; end $$;
    create trigger probe_delete after insert on public.probe for each row execute function public.probe_delete();
  `);
  await assert.rejects(db.query("insert into public.probe values (1)"), /market_picks is append-only/);
  await db.exec("grant select, delete on public.market_picks to service_role; set role service_role");
  try { await assert.rejects(db.query("delete from public.market_picks"), /market_picks is append-only/); } finally { await db.exec("reset role"); }
  assert.equal(await count(db, "market_picks", LEAGUE), 1);
});

test("the other logs still refuse direct edits and deletes", async () => {
  const db = await ready;
  for (const t of TABLES) await assert.rejects(db.query(`delete from public.${t} where league_id = $1`, [LEAGUE]), /append-only/, t);
});

test("deleting a league takes all of its logs with it, and nobody else's", async () => {
  const db = await ready;
  await db.query("delete from public.leagues where id = $1", [LEAGUE]);
  for (const t of TABLES) {
    assert.equal(await count(db, t, LEAGUE), 0, t);
    assert.equal(await count(db, t, OTHER), 1, t);
  }
  for (const t of ["redemption_events", "redemptions", "redemption_uses"]) assert.equal(await count(db, t, LEAGUE), 0, t);
});
