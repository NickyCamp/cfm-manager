// The league lock and the settings reads behind it: a read or a write that fails must never run the job unlocked.
// An in-memory leagues table; no network, no real Supabase client; every id is made up.
import { test } from "node:test";
import assert from "node:assert/strict";
import { LOCK_UNREAD, namedLock, withLeagueLock } from "../src/lib/discord/lock";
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
  let ran = 0, waits = 0;
  await logged(() => assert.rejects(leagueSerial("posts", async () => { ran++; }, w.client, async () => { waits++; }), /Couldn't check the league's settings/));
  assert.deepEqual([ran, waits], [0, 12], "tried twelve times, then nothing is run");
});

test("once the lock couldn't be checked, posting never goes ahead unlocked, however busy it is after", async () => {
  const w = fakeLeagues("mixed", { lock_redemption: new Date().toISOString() });
  let down = true, ran = 0;
  w.hooks.fail = (op) => down && op.kind === "select" && op.filtered;
  await logged(() => assert.rejects(leagueSerial("mixed", async () => { ran++; }, w.client, async () => { down = false; }), /Couldn't check the league's settings/));
  assert.equal(ran, 0);
});

test("a lock that is only ever busy was left behind: posting goes ahead after 12 tries", async () => {
  const w = fakeLeagues("stuck", { lock_redemption: new Date().toISOString() });
  let waits = 0;
  const { result, log } = await logged(() => leagueSerial("stuck", async () => "posted", w.client, async () => { waits++; }));
  assert.deepEqual([result, waits], ["posted", 12]);
  assert.match(log, /still holds the posting lock; going ahead/);
});

test("a lock that can be checked again a moment later is waited for", async () => {
  const w = fakeLeagues("again");
  let down = true, ran = 0;
  w.hooks.fail = (op) => down && op.kind === "select" && op.filtered;
  const { result } = await logged(() => leagueSerial("again", async () => { ran++; return "posted"; }, w.client, async () => { down = false; }));
  assert.deepEqual([result, ran], ["posted", 1]);
});

test("a named lock answers 'couldn't check' apart from 'busy'", async () => {
  const w = fakeLeagues("named");
  w.hooks.fail = (op) => op.kind === "select" && op.filtered;
  const { result } = await logged(() => namedLock("job", w.client)<string>("named", "busy", async () => "ran", "unread"));
  assert.equal(result, "unread");
});

test("settings that keep changing are busy, not unreadable: the settings were read", async () => {
  const w = fakeLeagues("churn");
  // another writer gets in between every read and write
  const moving = () => { const db = w.client() as unknown as { from(t: string): { update(p: unknown): unknown } }; return { from: (t: string) => { const q = db.from(t); const update = q.update.bind(q); q.update = (p) => { w.row.settings_rev++; return update(p); }; return q; } } as never; };
  let ran = 0;
  const { result } = await logged(() => withLeagueLock<string>("churn", "job", "busy", async () => { ran++; return "ran"; }, { unread: LOCK_UNREAD, db: moving }));
  assert.deepEqual([result, ran], ["busy", 0]);
});

test("a lock that can't be let go is logged, and the job's answer still comes back", async () => {
  for (const [id, down] of [["held-write", "update"], ["held-read", "select"]] as const) {
    const w = fakeLeagues(id);
    const { result, log } = await logged(() => withLeagueLock<string>(id, "job", "busy", async () => {
      w.hooks.fail = (op) => op.kind === down && op.filtered;
      return "ran";
    }, { db: w.client }));
    assert.equal(result, "ran", id);
    assert.match(log, /league lock job not released, it expires on its own/, id);
  }
});
