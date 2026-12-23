// A store queue setup that can't be read says "couldn't load", never "this league has no store".
import { test } from "node:test";
import assert from "node:assert/strict";
import { discordQueueAction, loadQueuePage, siteQueueAction, type SiteQueueDeps } from "../src/lib/store/queueSite";
import { storeSetupStrict } from "../src/lib/store/site";

const down = async (): Promise<never> => { throw new Error("database is down"); };
const rid = "123e4567-e89b-12d3-a456-426614174000";

async function quiet<T>(run: () => Promise<T>): Promise<{ result: T; log: string }> {
  const real = console.error, lines: string[] = [];
  console.error = (...a: unknown[]) => { lines.push(a.join(" ")); };
  try { return { result: await run(), log: lines.join("\n") }; } finally { console.error = real; }
}

test("storeSetupStrict: a failed league read throws; no league or no store is null", async () => {
  const token = process.env.UNBELIEVABOAT_TOKEN;
  process.env.UNBELIEVABOAT_TOKEN = "fake";
  try {
    await assert.rejects(storeSetupStrict("lg", down), /database is down/);
    assert.equal(await storeSetupStrict("lg", async () => null), null);
    const lg = { id: "1", slug: "lg", name: "L", is_public: true, settings: { discord: { guildId: "9" } } };
    assert.equal(await storeSetupStrict("lg", async () => lg), null, "tracker off");
    const on = { ...lg, settings: { ...lg.settings, storeTracker: { auditChannelId: "a", trackerChannelId: "t", seasonStarts: ["2026-01-01"] } } };
    assert.deepEqual((await storeSetupStrict("lg", async () => on))?.cfg.guildId, "9");
  } finally {
    if (token === undefined) delete process.env.UNBELIEVABOAT_TOKEN; else process.env.UNBELIEVABOAT_TOKEN = token;
  }
});

test("the site's queue route: an unread setup is a logged 503 and nothing runs", async () => {
  let ran = 0;
  const deps = { setup: down, run: async () => { ran++; return { status: 200, body: {} }; } } as unknown as SiteQueueDeps;
  const { result, log } = await quiet(() => siteQueueAction("lg", { action: "apply", requestId: rid }, deps));
  assert.equal(result.status, 503);
  assert.match(String(result.body.error), /Couldn't load/);
  assert.match(log, /database is down/);
  assert.equal(ran, 0);
});

test("the Discord buttons: an unread league or setup says couldn't load; no linked league says no store", async () => {
  const lg = { id: "1", slug: "lg", name: "L", is_public: true, settings: {} };
  for (const read of [{ league: down, setup: async () => null }, { league: async () => lg, setup: down }]) {
    const { result } = await quiet(() => discordQueueAction("9", "u", "apply", rid, undefined, read));
    assert.equal(result.status, 503);
    assert.match(String(result.body.error), /Couldn't load/);
  }
  const none = await discordQueueAction("9", "u", "apply", rid, undefined, { league: async () => null, setup: down });
  assert.equal(none.status, 404);
});

test("the queue page: an unread setup isn't 'off'", async () => {
  assert.deepEqual((await quiet(() => loadQueuePage("lg", down))).result, { state: "unread" });
  assert.deepEqual(await loadQueuePage("lg", async () => null), { state: "off" });
});
