import { test } from "node:test";
import assert from "node:assert/strict";
import type { SupabaseClient } from "@supabase/supabase-js";
import { loadPackStats, recordPack, type Pull } from "../src/lib/discord/packStore";
import { movePackStats } from "../src/lib/discord/packImport";

type Row = Record<string, unknown>;
type DbError = { message: string; code?: string };
const KEYS: Record<string, string[]> = { pack_users: ["league_id", "discord_user_id"], pack_pulls: ["league_id", "discord_user_id", "pulled_at"], leagues: ["id"] };

/** Just enough of supabase-js. Every request waits a turn before it runs, so concurrent saves really interleave. */
function fakeDb(files: Record<string, string> = {}) {
  const tables: Record<string, Row[]> = { pack_users: [], pack_pulls: [], leagues: [{ id: "L1", slug: "one" }] };
  const fail: Record<string, DbError | undefined> = {};
  const turn = () => new Promise((r) => setImmediate(r));
  const same = (table: string, a: Row, b: Row) => KEYS[table].every((k) => a[k] === b[k]);

  const from = (table: string) => {
    let op: "select" | "insert" | "update" | "upsert" = "select", payload: Row[] = [], one = false, max = Infinity;
    const filters: [string, unknown][] = [], orders: [string, boolean][] = [];
    const run = async () => {
      await turn();
      const error = fail[`${table}.${op}`];
      if (error) return { data: null, error };
      const rows = tables[table];
      const hit = () => rows.filter((r) => filters.every(([k, v]) => r[k] === v));
      if (op === "insert" || op === "upsert") {
        for (const p of payload) {
          if (!rows.some((r) => same(table, r, p))) rows.push({ ...p });
          else if (op === "insert") return { data: null, error: { code: "23505", message: "duplicate key" } };
        }
        return { data: null, error: null };
      }
      if (op === "update") {
        const found = hit();
        found.forEach((r) => Object.assign(r, payload[0]));
        return { data: found.map((r) => ({ ...r })), error: null };
      }
      const found = hit().sort((a, b) => {
        for (const [k, asc] of orders) {
          const x = a[k] as number | string, y = b[k] as number | string;
          if (x !== y) return (x < y ? -1 : 1) * (asc ? 1 : -1);
        }
        return 0;
      }).slice(0, max).map((r) => ({ ...r }));
      return { data: one ? found[0] ?? null : found, error: null };
    };
    const q = {
      select: () => q,
      insert: (row: Row) => { op = "insert"; payload = [row]; return q; },
      update: (row: Row) => { op = "update"; payload = [row]; return q; },
      upsert: (list: Row[]) => { op = "upsert"; payload = list; return q; },
      eq: (k: string, v: unknown) => { filters.push([k, v]); return q; },
      order: (k: string, o: { ascending: boolean }) => { orders.push([k, o.ascending]); return q; },
      limit: (n: number) => { max = n; return q; },
      maybeSingle: () => { one = true; return q; },
      then: <T>(ok: (v: Awaited<ReturnType<typeof run>>) => T, no?: (e: unknown) => T) => run().then(ok, no),
    };
    return q;
  };

  const bucket = {
    list: async (prefix: string) => {
      if (fail.list) return { data: null, error: fail.list };
      const names = new Map<string, string | null>();
      for (const path of Object.keys(files)) {
        if (prefix && !path.startsWith(`${prefix}/`)) continue;
        const [name, ...rest] = path.slice(prefix ? prefix.length + 1 : 0).split("/");
        names.set(name, rest.length ? null : path);
      }
      return { data: [...names].map(([name, id]) => ({ name, id })), error: null };
    },
    download: async (path: string) => (fail.download ? { data: null, error: fail.download } : { data: new Blob([files[path]]), error: null }),
    remove: async (paths: string[]) => { paths.forEach((p) => delete files[p]); return { error: null }; },
  };

  return { db: { from, storage: { from: () => bucket } } as unknown as SupabaseClient, tables, files, fail };
}

const pull = (name: string, points: number, at: string): Pull => ({ name, points, legendaries: 1, bestPull: `card worth ${points}`, hits: `hits ${points}`, at });
const T1 = "2026-01-01T00:00:00.000Z", T2 = "2026-01-02T00:00:00.000Z", T3 = "2026-01-03T00:00:00.000Z";

test("a failed read throws instead of looking empty, and nothing is written", async () => {
  const f = fakeDb();
  await recordPack("L1", "u1", pull("A", 30, T1), f.db);
  f.fail["pack_users.select"] = { message: "timeout" };
  await assert.rejects(loadPackStats("L1", "u1", f.db), /timeout/);
  await assert.rejects(recordPack("L1", "u1", pull("A", 5, T2), f.db), /timeout/);
  delete f.fail["pack_users.select"];
  assert.equal((await loadPackStats("L1", "u1", f.db)).me?.points, 30);
});

test("a failed board read throws too", async () => {
  const f = fakeDb();
  f.fail["pack_pulls.select"] = { message: "relation does not exist", code: "PGRST205" };
  await assert.rejects(loadPackStats("L1", "u1", f.db), /does not exist/);
});

test("two packs saved at once by different users are both kept", async () => {
  const f = fakeDb();
  await Promise.all([recordPack("L1", "u1", pull("A", 10, T1), f.db), recordPack("L1", "u2", pull("B", 20, T2), f.db)]);
  assert.equal((await loadPackStats("L1", "u1", f.db)).me?.points, 10);
  const two = await loadPackStats("L1", "u2", f.db);
  assert.equal(two.me?.points, 20);
  assert.deepEqual(two.top.map((t) => t.uid), ["u2", "u1"]);
});

test("two packs saved at once by one user both count, new row or old", async () => {
  const f = fakeDb();
  const both = () => Promise.all([recordPack("L1", "u1", pull("A", 10, T1), f.db), recordPack("L1", "u1", pull("A", 40, T2), f.db)]);
  await both();
  let me = (await loadPackStats("L1", "u1", f.db)).me!;
  assert.deepEqual([me.packs, me.points, me.best, me.legendaries], [2, 50, 40, 2]);
  await Promise.all([recordPack("L1", "u1", pull("A", 1, T3), f.db), recordPack("L1", "u1", pull("A", 2, "2026-01-04T00:00:00.000Z"), f.db)]);
  me = (await loadPackStats("L1", "u1", f.db)).me!;
  assert.deepEqual([me.packs, me.points, me.best, me.bestPull], [4, 53, 40, "card worth 40"]);
});

test("a pack's place: the earlier one wins a tie, and a board that can't be saved doesn't lose the totals", async () => {
  const f = fakeDb();
  assert.equal((await recordPack("L1", "u1", pull("A", 20, T1), f.db)).place, 1);
  assert.equal((await recordPack("L1", "u2", pull("B", 20, T2), f.db)).place, 2);
  f.fail["pack_pulls.insert"] = { message: "no" };
  const r = await recordPack("L1", "u1", pull("A", 99, T3), f.db);
  assert.deepEqual([r.place, r.user.packs, r.user.points], [0, 2, 119]);
});

const OLD = JSON.stringify({
  users: { u1: { name: "A", points: 100, packs: 4, best: 60, legendaries: 2, last: T1, bestPull: "old card" } },
  top: [{ uid: "u1", name: "A", points: 60, hits: "old hits", at: T1 }],
});
const PATH = "one/discord/packs.json";

test("moving the old file: added once on top of packs opened since, then deleted", async () => {
  const f = fakeDb({ [PATH]: OLD, "one/data.json.gz": "x" });
  await recordPack("L1", "u1", pull("A", 10, T2), f.db);
  const log: string[] = [];
  assert.equal(await movePackStats(f.db, (s) => log.push(s), T3), true);
  assert.deepEqual(Object.keys(f.files), ["one/data.json.gz"]);
  // the same file again (a run that died before deleting it) adds nothing
  f.files[PATH] = OLD;
  assert.equal(await movePackStats(f.db, (s) => log.push(s), T3), true);
  const { me, top } = await loadPackStats("L1", "u1", f.db);
  assert.deepEqual([me?.packs, me?.points, me?.best, me?.bestPull, me?.legendaries], [5, 110, 60, "old card", 3]);
  assert.deepEqual(top.map((t) => t.points), [60, 10]);
  assert.ok(log.every((s) => !s.includes("u1")), "no user ids in the log");
});

test("an older file without a board seeds it from each user's best", async () => {
  const f = fakeDb({ [PATH]: JSON.stringify({ users: { u1: { name: "A", points: 9, packs: 1, best: 9, legendaries: 0, last: T1, bestPull: "c" } } }) });
  assert.equal(await movePackStats(f.db, () => {}, T3), true);
  assert.deepEqual((await loadPackStats("L1", "u1", f.db)).top, [{ uid: "u1", name: "A", points: 9, hits: "c", at: T1 }]);
});

test("moving the old file: anything that fails leaves it where it is", async () => {
  for (const [key, files] of [["download", { [PATH]: OLD }], ["pack_users.insert", { [PATH]: OLD }], ["pack_pulls.upsert", { [PATH]: OLD }], ["leagues.select", { [PATH]: OLD }]] as const) {
    const f = fakeDb({ ...files });
    f.fail[key] = { message: "no" };
    assert.equal(await movePackStats(f.db, () => {}, T3), false, key);
    assert.ok(f.files[PATH], key);
  }
  const bad = fakeDb({ [PATH]: "not json" });
  assert.equal(await movePackStats(bad.db, () => {}, T3), false);
  assert.deepEqual(Object.keys(bad.files), [PATH]);
});

test("a file no league owns is listed and left, without failing the run", async () => {
  const f = fakeDb({ [PATH]: OLD, "gone/discord/packs.json": OLD, "older/discord/packs.json": "not json" });
  const log: string[] = [];
  assert.equal(await movePackStats(f.db, (s) => log.push(s), T3), true);
  assert.deepEqual(Object.keys(f.files), ["gone/discord/packs.json", "older/discord/packs.json"]);
  assert.match(log.at(-1)!, /^::warning::.*: gone, older$/);
});

test("two board entries for one user at one time: the higher one is kept", async () => {
  const entry = (points: number) => ({ uid: "u1", name: "A", points, hits: `hits ${points}`, at: T1 });
  const f = fakeDb({ [PATH]: JSON.stringify({ users: {}, top: [entry(5), entry(40), entry(12)] }) });
  assert.equal(await movePackStats(f.db, () => {}, T3), true);
  assert.deepEqual((await loadPackStats("L1", "u1", f.db)).top, [entry(40)]);
});
