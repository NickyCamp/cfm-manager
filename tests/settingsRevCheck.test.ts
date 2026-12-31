// When it can't be checked whether settings writes can be guarded, nothing is written, and the failed check isn't
// remembered. In its own file: the answer is remembered per process. An in-memory leagues table; every id is made up.
import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { SETTINGS_UNCHECKED, settingsRevAvailable, updateSettings } from "../src/lib/leagueSettingsCore";
import { LOCK_UNREAD, withLeagueLock } from "../src/lib/discord/lock";
import { requestSync } from "../src/lib/sync";
import { standInSupabaseAdmin } from "../src/lib/supabase/server";
import { fakeLeagues, logged } from "./fakeLeagues";

afterEach(() => standInSupabaseAdmin(null));

/** The column check fails; everything else answers. */
const failing = () => {
  const w = fakeLeagues("a", { kept: 1 });
  w.hooks.fail = (op) => op.cols.startsWith("settings_rev") && !op.filtered;
  return w;
};

test("a write is refused, with 'try again', while the check fails; the next check asks again", async () => {
  const w = failing();
  const change = () => updateSettings(w.client(), "a", (s) => ({ ...s, added: 1 }));
  const { result, log } = await logged(change);
  assert.deepEqual(result, { ok: false, changed: false, settings: null, error: SETTINGS_UNCHECKED });
  assert.match(SETTINGS_UNCHECKED, /Try again/);
  assert.match(log, /couldn't check settings_rev timeout/);
  assert.equal(w.writes, 0);

  // a job that takes the lock doesn't run either
  let ran = 0;
  const lock = await logged(() => withLeagueLock<string>("a", "job", "busy", async () => { ran++; return "ran"; }, { unread: LOCK_UNREAD, db: w.client }));
  assert.deepEqual([lock.result, ran, w.writes], [LOCK_UNREAD, 0, 0]);
});

test("a sync request writes nothing while the check fails", async () => {
  const was = process.env.GITHUB_DISPATCH_TOKEN, real = globalThis.fetch;
  process.env.GITHUB_DISPATCH_TOKEN = "test-token";
  let dispatched = 0;
  globalThis.fetch = (async () => { dispatched++; return new Response(null, { status: 204 }); }) as typeof fetch;
  const w = failing();
  const none = () => {
    const q: Record<string, unknown> = {};
    for (const m of ["select", "eq", "order", "limit"]) q[m] = () => q;
    q.maybeSingle = async () => ({ data: null, error: null });
    return q;
  };
  const leagues = w.client() as { from: (t: string) => unknown };
  standInSupabaseAdmin({ from: (t: string) => (t === "leagues" ? leagues.from(t) : none()) });
  try {
    const { result } = await logged(() => requestSync("a", { minGapMs: 0, mode: "auto", by: "test" }));
    assert.deepEqual(result, { started: false, reason: "failed" });
    assert.deepEqual([w.writes, dispatched], [0, 0]);
  } finally {
    globalThis.fetch = real;
    if (was === undefined) delete process.env.GITHUB_DISPATCH_TOKEN; else process.env.GITHUB_DISPATCH_TOKEN = was;
  }
});

test("once the check works, writes go through, guarded", async () => {
  const w = fakeLeagues("a", { kept: 1 });
  assert.equal(await settingsRevAvailable(w.client()), true);
  const r = await updateSettings(w.client(), "a", (s) => ({ ...s, added: 1 }));
  assert.equal(r.ok, true);
  assert.deepEqual(w.row.settings, { kept: 1, added: 1 });
});

test("a sync request whose claim can't be saved says it failed, not that one was just asked for", async () => {
  const was = process.env.GITHUB_DISPATCH_TOKEN, real = globalThis.fetch;
  process.env.GITHUB_DISPATCH_TOKEN = "test-token";
  let dispatched = 0;
  globalThis.fetch = (async () => { dispatched++; return new Response(null, { status: 204 }); }) as typeof fetch;
  const w = fakeLeagues("b", {});
  w.hooks.fail = (op) => op.kind === "update";
  const none = () => {
    const q: Record<string, unknown> = {};
    for (const m of ["select", "eq", "order", "limit"]) q[m] = () => q;
    q.maybeSingle = async () => ({ data: null, error: null });
    return q;
  };
  const leagues = w.client() as { from: (t: string) => unknown };
  standInSupabaseAdmin({ from: (t: string) => (t === "leagues" ? leagues.from(t) : none()) });
  try {
    const { result } = await logged(() => requestSync("b", { minGapMs: 60_000, mode: "full", by: "test" }));
    assert.equal(result.reason, "failed");
    assert.deepEqual([result.started, w.writes, dispatched], [false, 0, 0]);
  } finally {
    globalThis.fetch = real;
    if (was === undefined) delete process.env.GITHUB_DISPATCH_TOKEN; else process.env.GITHUB_DISPATCH_TOKEN = was;
  }
});
