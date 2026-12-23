// Migrations 0034 (market_trade2 leaves unsure credits out of the Ticket balance) and 0035 (one UnbelievaBoat reply, one
// card) run for real, on an in-process Postgres (PGlite). No network, no Supabase; every id and name is made up.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";

const LEAGUE = "00000000-0000-4000-8000-00000000000a", BOOK = 20271;
const user = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const BEFORE = ["0003_markets", "0004_market_tickets", "0006_market_ledger", "0007_futures_cashout", "0008_stakes_from_unbelievaboat", "0010_weekly_cap_in_trade", "0014_option_b_limits_in_trade"];
/** The parts of Supabase those migrations expect to already be there. */
const SUPABASE = `
  create role anon; create role authenticated; create role service_role bypassrls;
  create schema auth;
  create table auth.users (id uuid primary key, raw_app_meta_data jsonb, raw_user_meta_data jsonb);
  create table public.leagues (id uuid primary key, settings jsonb);
`;
const sql = (name: string) => readFileSync(`supabase/migrations/${name}.sql`, "utf8");

async function setup() {
  const db = new PGlite();
  await db.exec(SUPABASE);
  for (const name of BEFORE) await db.exec(sql(name));
  await db.query("insert into public.leagues (id, settings) values ($1, '{}')", [LEAGUE]);
  return db;
}
const ready = setup();
after(async () => (await ready).close());
const rows = async <T>(q: string, p: unknown[] = []) => (await (await ready).query<T>(q, p)).rows;

const line = (n: number, amount: number, applied_by: string | null, note = "prize", report = "r") =>
  rows("insert into public.market_ledger (league_id, book, user_id, kind, amount, note, applied_by, report_key) values ($1, $2, $3, 'credit', $4, $5, $6, $7)", [LEAGUE, BOOK, user(n), amount, note, applied_by, report]);
/** A Ticket buy whose stake wasn't taken first, so the database checks the ledger: does it cover `amount`? */
const buy = async (n: number, amount: number) =>
  (await rows<{ r: { r: string; amount?: number } }>(
    "select public.market_trade2($1, $2, $3, 'game-1', '1', 'yes', 'buy', 1, $4, coalesce((select jsonb_object_agg(outcome_id, net) from public.market_pools), '{}'::jsonb), 1, 0.5, 0.5, true, 0, null) as r",
    [LEAGUE, BOOK, user(n), amount]))[0].r;

test("0034: the database counts only credits the app counts; debits always count", async () => {
  const db = await ready;
  await rows("insert into auth.users (id) values ($1)", [user(1)]);
  await line(1, 100, null);
  await line(1, 100, "confirmed not sent · Admin", "check UnbelievaBoat first");
  await line(1, -50, "check UnbelievaBoat · move 6");
  for (const by of ["check UnbelievaBoat · stake 5", "paying 1 abc", "waiting 1 abc", "sent move 4 · not recorded"]) await line(1, 1000, by);
  await line(1, 1000, null, "move 7: check UnbelievaBoat first");
  // 0014 counts every one of them
  assert.equal((await buy(1, 5001)).r, "ok");
  await rows("delete from public.market_positions");
  await db.exec(sql("0034_market_trade_flagged_lines"));
  await db.exec(sql("0034_market_trade_flagged_lines")); // safe to re-run
  assert.deepEqual(await buy(1, 151), { r: "cash", amount: 150 });
  assert.equal((await buy(1, 150)).r, "ok");
});

test("0035: replies already used are copied in once, and a reply can't be taken twice", async () => {
  const db = await ready;
  for (const n of [2, 3]) await rows("insert into auth.users (id) values ($1)", [user(n)]);
  // one card's two lines share a reply; reply 222 marked two members' cards
  await line(2, 500, "Admin · msg 111", "prize", "a");
  await line(2, 600, "Admin · msg 111", "prize", "a");
  await line(2, 700, "check UnbelievaBoat · seen msg 222", "prize", "b");
  await line(3, 700, "Admin · msg 222", "prize", "b");
  await line(3, 800, "Admin (by hand)");
  // the header's check query lists exactly the replies that marked more than one card
  const check = sql("0035_market_used_replies").split("\n").filter((l) => /^--   /.test(l) && !/^--   not /.test(l)).map((l) => l.slice(2)).join("\n");
  assert.deepEqual((await rows<{ message_id: string }>(check)).map((r) => r.message_id), ["222"]);
  await db.exec(sql("0035_market_used_replies"));
  await db.exec(sql("0035_market_used_replies")); // safe to re-run
  assert.deepEqual((await rows<{ message_id: string }>("select message_id from public.market_used_replies order by 1")).map((r) => r.message_id), ["111", "222"]);
  // each claim says which wait took it (the copied ones none), and the league's rows can be found when it's deleted
  assert.deepEqual((await rows<{ token: string }>("select distinct token from public.market_used_replies")).map((r) => r.token), [""]);
  assert.equal((await rows("select 1 from pg_indexes where tablename = 'market_used_replies' and indexname = 'market_used_replies_league'")).length, 1);
  const take = (id: string) => rows("insert into public.market_used_replies (message_id, league_id, user_id, report_key) values ($1, $2, $3, 'r')", [id, LEAGUE, user(3)]);
  await take("333");
  await assert.rejects(take("333"), /duplicate key/);
  await assert.rejects(take("111"), /duplicate key/);
  await db.exec("set role service_role");
  try { await rows("delete from public.market_used_replies where message_id = '333'"); await take("333"); } finally { await db.exec("reset role"); }
  await db.exec("set role anon");
  try { await assert.rejects(rows("select * from public.market_used_replies"), /permission denied/); } finally { await db.exec("reset role"); }
});
