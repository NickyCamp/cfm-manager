// The league lock and the settings reads behind it: a read or a write that fails must never run the job unlocked.
// An in-memory leagues table; no network, no real Supabase client; every id is made up.
import { test } from "node:test";
import assert from "node:assert/strict";
import { LOCK_UNREAD, withLeagueLock } from "../src/lib/discord/lock";
import { leagueSerial } from "../src/lib/discord/redemptionTracker";
import { updateSettings } from "../src/lib/leagueSettingsCore";
import { fakeLeagues, logged } from "./fakeLeagues";

const run = async (w: ReturnType<typeof fakeLeagues>, id: string) => {
  let ran = 0;
  const { result, log } = await logged(() => withLeagueLock<string>(id, "job", "busy", async () => { ran++; return "ran"; }, { unread: LOCK_UNREAD, db: w.client }));
  return { result, log, ran };
};

test("a free lock is claimed, the job runs, and the lock is let go", async () => {
  const w = fakeLeagues("free");
  const { result, ran } = await run(w, "free");
  assert.deepEqual([result, ran, w.row.settings.lock_job, w.writes], ["ran", 1, undefined, 2]);
});

test("a held lock is busy; a league that isn't there lets the job report it", async () => {
  const w = fakeLeagues("held", { lock_job: new Date().toISOString() });
  assert.deepEqual([(await run(w, "held")).result, (await run(fakeLeagues("other"), "nobody")).result], ["busy", "ran"]);
});

test("a settings read or claim that fails runs nothing and says to try again", async () => {
  for (const [id, column, write] of [["rev-read", "settings_rev", false], ["full-read", "settings,", false], ["claim", "", true]] as const) {
    const w = fakeLeagues(id);
    // the first select of all asks whether the column is there
    w.hooks.fail = (op) => (write ? op.kind === "update" : op.kind === "select" && op.filtered && op.cols.includes(column));
    const { result, ran, log } = await run(w, id);
    assert.deepEqual([result, ran], [LOCK_UNREAD, 0], id);
    assert.match(log, /league lock job not checked, nothing run/, id);
  }
});

test("a failed settings read is not 'No such league'", async () => {
  const w = fakeLeagues("unread");
  w.hooks.fail = (op) => op.kind === "select" && op.filtered;
  const { result } = await logged(() => updateSettings(w.client(), "unread", (s) => s));
  assert.deepEqual([result.ok, result.error], [false, "Couldn't read the league's settings."]);
});

test("redemption posts are not written without a lock that could be checked", async () => {
  const w = fakeLeagues("posts");
  w.hooks.fail = (op) => op.kind === "select" && op.filtered;
  let ran = 0;
  await logged(() => assert.rejects(leagueSerial("posts", async () => { ran++; }, w.client), /Couldn't check the league's settings/));
  assert.equal(ran, 0);
});
