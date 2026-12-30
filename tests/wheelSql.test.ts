// Migration 0037 (wheel redemptions) run for real, on an in-process Postgres (PGlite) with the redemption migrations it sits on: its
// constraints, the admin-only trigger and redemption_save_wheel. No network, no Supabase; every id and name is made up.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";

const LEAGUE = "00000000-0000-4000-8000-00000000000a";
const OTHER = "00000000-0000-4000-8000-00000000000b";
const MIGRATIONS = ["0017_store_purchases", "0018_store_uses", "0019_store_queue", "0020_store_refunds", "0021_store_queue_status", "0024_redemptions", "0027_redemption_catalog", "0036_inventory_refunds"];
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
  await db.query("insert into public.leagues (id, settings) values ($1, '{}'), ($2, '{}')", [LEAGUE, OTHER]);
  // a special event from before the migration
  await db.query("insert into public.redemption_events (league_id, title, opens_at, closes_at, published_at, created_by) values ($1, 'Old', now(), now() + interval '1 day', now(), 'a')", [LEAGUE]);
  await db.exec(sql("0037_wheel_redemptions"));
  await db.exec(sql("0037_wheel_redemptions")); // safe to re-run
  return db;
}
const ready = setup();
after(async () => (await ready).close());

const rows = async <T = Record<string, unknown>>(q: string, p: unknown[] = []) => (await (await ready).query<T>(q, p)).rows;
const reward = (label: string, min: number, max: number) => ({ label, roll_min: min, roll_max: max, items: [{ grant_key: "steroid", label: "Steroid", qty: 2, special: null }] });
const save = async (event: string | null, title: string, week: number, options: unknown[] | null, league = LEAGUE, season: number | null = null) =>
  (await rows<{ r: { status: string; id?: string } }>("select public.redemption_save_wheel($1, $2, $3, $4, 'admin', $5, $6) as r", [league, event, title, week, options && JSON.stringify(options), season]))[0].r;
const give = (event: string, member: string, option: string, by: string | null = "admin") =>
  rows<{ id: string }>("insert into public.redemptions (league_id, event_id, discord_user_id, option_id, assigned_by) values ($1, $2, $3, $4, $5) returning id", [LEAGUE, event, member, option, by]);
const optionsOf = (event: string) => rows<{ id: string; label: string; roll_min: number; roll_max: number }>("select id, label, roll_min, roll_max from public.redemption_options where event_id = $1 order by position", [event]);
const post = (event: string) => rows("update public.redemption_events set published_at = now(), use_by_season = 2027 where id = $1", [event]);
async function refused(work: () => Promise<unknown>, code: string) {
  await assert.rejects(work, (e: { code?: string }) => { assert.equal(e.code, code); return true; });
}

test("events from before are special, and a special event can't be given a week", async () => {
  const [old] = await rows<{ kind: string; use_by_week: number | null }>("select kind, use_by_week from public.redemption_events where title = 'Old'");
  assert.deepEqual([old.kind, old.use_by_week], ["special", null]);
  await refused(() => rows("update public.redemption_events set use_by_week = 3 where title = 'Old'"), "23514");
});

test("redemption_save_wheel makes a draft with its rewards, and a wheel takes no Super Bowl setting, cap switch or odd week", async () => {
  const made = await save(null, "Wheel", 4, [reward("A", 1, 10), reward("B", 11, 11)]);
  assert.equal(made.status, "ok");
  const [e] = await rows<{ kind: string; use_by_week: number; published_at: string | null }>("select kind, use_by_week, published_at from public.redemption_events where id = $1", [made.id]);
  assert.deepEqual([e.kind, e.use_by_week, e.published_at], ["wheel", 4, null]);
  assert.deepEqual((await optionsOf(made.id!)).map((o) => [o.label, o.roll_min, o.roll_max]), [["A", 1, 10], ["B", 11, 11]]);
  for (const bad of ["use_by_super_bowl = true", "count_limits = true", "apply_rating_caps = true", "use_by_week = 19", "use_by_week = null", "kind = 'other'"]) {
    await refused(() => rows(`update public.redemption_events set ${bad} where id = $1`, [made.id]), "23514");
  }
  const [o] = await optionsOf(made.id!);
  await refused(() => rows("update public.redemption_options set roll_max = 0 where id = $1", [o.id]), "23514");
  await refused(() => rows("update public.redemption_options set roll_min = null where id = $1", [o.id]), "23514");
});

test("only an admin's insert gives a wheel reward, once posted, one per member, and a flip is one of two words", async () => {
  const id = (await save(null, "Wheel 2", 5, [reward("A", 1, 10)])).id!;
  const [o] = await optionsOf(id);
  await refused(() => give(id, "m1", o.id), "RD001"); // still a draft
  await post(id);
  await refused(() => give(id, "m1", o.id, null), "RD002");
  const [r] = await give(id, "m1", o.id);
  await refused(() => give(id, "m1", o.id), "23505");
  await refused(() => rows("update public.redemptions set flip = 'tripled' where id = $1", [r.id]), "23514");
  await rows("update public.redemptions set flip = 'doubled' where id = $1", [r.id]);
  await rows("update public.redemptions set flip_log_message_id = 'log-1' where id = $1", [r.id]); // the flip's line in #redemption-log
  // cancelled: the member can be given another, not flipped
  await rows("update public.redemptions set status = 'cancelled' where id = $1", [r.id]);
  const [again] = await give(id, "m1", o.id);
  assert.equal((await rows<{ flip: string | null }>("select flip from public.redemptions where id = $1", [again.id]))[0].flip, null);
});

test("rewards are locked once one is given; a stamped week stays, and a posted wheel's week needs a season", async () => {
  const id = (await save(null, "Wheel 3", 6, [reward("A", 1, 10)])).id!;
  assert.equal((await save(id, "Wheel 3", 6, [reward("B", 1, 5)])).status, "ok"); // nobody has one yet
  const [o] = await optionsOf(id);
  assert.equal(o.label, "B");
  await post(id);
  await give(id, "m1", o.id);
  assert.equal((await save(id, "Renamed", 6, [reward("C", 1, 5)])).status, "locked");
  assert.deepEqual((await optionsOf(id)).map((x) => x.label), ["B"]);
  const state = async () => (await rows<{ w: number; s: number; stamped: boolean; title: string }>("select use_by_week as w, use_by_season as s, use_by is not null as stamped, title from public.redemption_events where id = $1", [id]))[0];
  // a posted wheel's week can't move with no season to put it in
  assert.equal((await save(id, "Renamed", 7, null)).status, "changed");
  assert.deepEqual(await state(), { w: 6, s: 2027, stamped: false, title: "Wheel 3" });
  assert.equal((await save(id, "Renamed", 7, null, LEAGUE, 2028)).status, "ok");
  assert.deepEqual(await state(), { w: 7, s: 2028, stamped: false, title: "Renamed" });
  // the same week leaves the season alone, whatever is passed
  assert.equal((await save(id, "Again", 7, null, LEAGUE, 2031)).status, "ok");
  assert.equal((await state()).s, 2028);
  // once stamped the week stays, posted or back in draft; the title still saves and the date is kept
  await rows("update public.redemption_events set use_by = now() where id = $1", [id]);
  assert.equal((await save(id, "Late", 9, null, LEAGUE, 2029)).status, "closed");
  assert.deepEqual(await state(), { w: 7, s: 2028, stamped: true, title: "Again" });
  assert.equal((await save(id, "Late", 7, null)).status, "ok");
  assert.deepEqual(await state(), { w: 7, s: 2028, stamped: true, title: "Late" });
  await rows("update public.redemption_events set published_at = null where id = $1", [id]);
  assert.equal((await save(id, "Late", 9, null)).status, "closed");
});

test("redemption_save_wheel touches only this league's wheels, and only the service role may run it", async () => {
  const [old] = await rows<{ id: string }>("select id from public.redemption_events where title = 'Old'");
  assert.equal((await save(old.id, "Taken over", 3, null)).status, "not_found");
  const id = (await save(null, "Wheel 4", 6, [reward("A", 1, 10)])).id!;
  assert.equal((await save(id, "Theirs", 6, null, OTHER)).status, "not_found");
  const [grant] = await rows<{ anon: boolean; service: boolean; trigger: boolean }>(
    "select has_function_privilege('anon', 'public.redemption_save_wheel(uuid, uuid, text, integer, text, jsonb, integer)', 'execute') as anon, has_function_privilege('service_role', 'public.redemption_save_wheel(uuid, uuid, text, integer, text, jsonb, integer)', 'execute') as service, has_function_privilege('authenticated', 'public.redemptions_wheel_assigned()', 'execute') as trigger");
  assert.deepEqual(grant, { anon: false, service: true, trigger: false });
});
