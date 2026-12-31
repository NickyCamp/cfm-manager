// Migration 0038 (a wheel may follow the store's OTA caps) run for real, on an in-process Postgres (PGlite) over 0037 and the redemption
// migrations under it. No network, no Supabase; every id and name is made up.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";

const LEAGUE = "00000000-0000-4000-8000-00000000000a";
const MIGRATIONS = ["0017_store_purchases", "0018_store_uses", "0019_store_queue", "0020_store_refunds", "0021_store_queue_status", "0024_redemptions", "0027_redemption_catalog", "0036_inventory_refunds", "0037_wheel_redemptions"];
const SUPABASE = `
  create role anon; create role authenticated; create role service_role bypassrls;
  create schema auth;
  create table auth.users (id uuid primary key, raw_app_meta_data jsonb, raw_user_meta_data jsonb);
  create table public.leagues (id uuid primary key, settings jsonb, settings_rev bigint not null default 0);
`;
const sql = (name: string) => readFileSync(`supabase/migrations/${name}.sql`, "utf8");

async function setup() {
  const db = new PGlite();
  await db.exec(SUPABASE);
  for (const name of MIGRATIONS) await db.exec(sql(name));
  await db.query("insert into public.leagues (id, settings) values ($1, '{}')", [LEAGUE]);
  // a wheel from before the migration
  await db.query("select public.redemption_save_wheel($1, null, 'Old wheel', 4, 'a', null)", [LEAGUE]);
  await db.exec(sql("0038_wheel_caps"));
  await db.exec(sql("0038_wheel_caps")); // safe to re-run
  return db;
}
const ready = setup();
after(async () => (await ready).close());

const rows = async <T = Record<string, unknown>>(q: string, p: unknown[] = []) => (await (await ready).query<T>(q, p)).rows;
const reward = [{ label: "A", roll_min: 1, roll_max: 10, items: [{ grant_key: "ota", label: "OTA", qty: 1, special: null }] }];
/** `caps` undefined: the call the code before 0038 makes, and the one that leaves the box as it is. */
const save = async (event: string | null, week: number, caps?: boolean | null, options: unknown[] | null = null) =>
  (await rows<{ r: { status: string; id?: string } }>(
    `select public.redemption_save_wheel($1, $2, 'Wheel', $3, 'admin', $4, null${caps === undefined ? "" : ", $5"}) as r`,
    [LEAGUE, event, week, options && JSON.stringify(options), ...(caps === undefined ? [] : [caps])]))[0].r;
const capsOf = async (id: string) => (await rows<{ apply_rating_caps: boolean }>("select apply_rating_caps from public.redemption_events where id = $1", [id]))[0].apply_rating_caps;
const post = (event: string) => rows("update public.redemption_events set published_at = now(), use_by_season = 2027 where id = $1", [event]);

test("a wheel from before stays uncapped, and there is one redemption_save_wheel, for the service role only", async () => {
  const [old] = await rows<{ apply_rating_caps: boolean }>("select apply_rating_caps from public.redemption_events where title = 'Old wheel'");
  assert.equal(old.apply_rating_caps, false);
  const made = await rows<{ args: number; open: boolean; service: boolean }>(
    "select pronargs as args, has_function_privilege('anon', oid, 'execute') or has_function_privilege('authenticated', oid, 'execute') as open, has_function_privilege('service_role', oid, 'execute') as service from pg_proc where proname = 'redemption_save_wheel'");
  assert.deepEqual(made, [{ args: 8, open: false, service: true }]);
});

test("a draft's box is saved and changed; left out, it stays", async () => {
  assert.equal(await capsOf((await save(null, 4, undefined, reward)).id!), false);
  const id = (await save(null, 4, true, reward)).id!;
  assert.equal(await capsOf(id), true);
  assert.equal((await save(id, 4)).status, "ok");
  assert.equal(await capsOf(id), true);
  assert.equal((await save(id, 4, null)).status, "ok");
  assert.equal(await capsOf(id), true);
  assert.equal((await save(id, 4, false)).status, "ok");
  assert.equal(await capsOf(id), false);
});

test("a posted wheel's box can't change; the same value and a save without it go through", async () => {
  for (const [first, other] of [[true, false], [false, true]]) {
    const id = (await save(null, 4, first, reward)).id!;
    await post(id);
    assert.equal((await save(id, 4, other)).status, "caps_locked");
    assert.equal(await capsOf(id), first);
    assert.equal((await save(id, 4, first)).status, "ok");
    assert.equal((await save(id, 4)).status, "ok");
    assert.equal(await capsOf(id), first);
  }
});

test("a wheel still counts no limits and takes no Super Bowl setting", async () => {
  const id = (await save(null, 4, true, reward)).id!;
  for (const bad of ["count_limits = true", "use_by_super_bowl = true", "use_by_week = 19"]) {
    await assert.rejects(() => rows(`update public.redemption_events set ${bad} where id = $1`, [id]), (e: { code?: string }) => e.code === "23514");
  }
});
