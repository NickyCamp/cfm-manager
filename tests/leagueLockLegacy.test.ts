// The league lock before migration 0011 (no settings_rev column), in its own file: the answer is remembered per process.
// An in-memory leagues table; no network, no real Supabase client; every id is made up.
import { test } from "node:test";
import assert from "node:assert/strict";
import { LOCK_UNREAD, withLeagueLock } from "../src/lib/discord/lock";
import { fakeLeagues, logged } from "./fakeLeagues";

const run = async (w: ReturnType<typeof fakeLeagues>) => {
  let ran = 0;
  const { result } = await logged(() => withLeagueLock<string>("a", "job", "busy", async () => { ran++; return "ran"; }, { unread: LOCK_UNREAD, db: w.client }));
  return { result, ran };
};

test("without settings_rev: a failed read or claim runs nothing", async () => {
  const w = fakeLeagues("a", {}, false);
  assert.deepEqual(await run(w), { result: "ran", ran: 1 });
  for (const kind of ["select", "update"]) {
    w.hooks.fail = (op) => op.kind === kind && op.filtered;
    assert.deepEqual(await run(w), { result: LOCK_UNREAD, ran: 0 }, kind);
  }
});

test("without settings_rev: a lock that can't be let go is logged", async () => {
  for (const kind of ["select", "update"]) {
    const w = fakeLeagues("a", {}, false);
    const { result, log } = await logged(() => withLeagueLock<string>("a", "job", "busy", async () => {
      w.hooks.fail = (op) => op.kind === kind && op.filtered;
      return "ran";
    }, { db: w.client }));
    assert.equal(result, "ran", kind);
    assert.match(log, /league lock job not released, it expires on its own a timeout/, kind);
  }
});
