// A Markets sync must finish inside its route limit: a long 429 wait is refused instead of slept through,
// and each run logs how long its phases took.
import { test } from "node:test";
import assert from "node:assert/strict";
import { dc, shouldWaitOn429, withMaxWait } from "@/lib/discord/rest";
import { phaseLine } from "@/lib/discord/marketChannels";

test("no cap: always wait, as long as Discord asks", () => {
  assert.equal(shouldWaitOn429(1), true);
  assert.equal(shouldWaitOn429(600), true);
  assert.equal(shouldWaitOn429(600, Infinity), true);
});

test("with a cap: short waits are kept, a long one is refused", () => {
  assert.equal(shouldWaitOn429(0.5, 10_000), true);
  assert.equal(shouldWaitOn429(9.5, 10_000), true);
  assert.equal(shouldWaitOn429(10, 10_000), false); // 10 s + the 100 ms pad is over the cap
  assert.equal(shouldWaitOn429(287.4, 10_000), false);
});

async function with429(retryAfter: number, run: () => Promise<unknown>) {
  const realFetch = globalThis.fetch;
  const token = process.env.DISCORD_BOT_TOKEN;
  process.env.DISCORD_BOT_TOKEN = "test";
  let calls = 0;
  globalThis.fetch = (async () => { calls++; return new Response(JSON.stringify({ retry_after: retryAfter }), { status: 429 }); }) as typeof fetch;
  const t0 = Date.now();
  try { return { result: await run(), calls, ms: Date.now() - t0 }; }
  finally { globalThis.fetch = realFetch; if (token === undefined) delete process.env.DISCORD_BOT_TOKEN; else process.env.DISCORD_BOT_TOKEN = token; }
}

test("dc returns a long 429 at once (one request, no sleep) with the option or inside withMaxWait", async () => {
  const a = await with429(300, () => dc("PATCH", "/channels/1", { name: "x" }, undefined, { maxWaitMs: 10_000 }));
  assert.deepEqual({ ok: (a.result as { ok: boolean }).ok, status: (a.result as { status: number }).status, calls: a.calls }, { ok: false, status: 429, calls: 1 });
  assert.ok(a.ms < 1000);
  const b = await with429(300, () => withMaxWait(10_000, () => dc("PATCH", "/channels/1", { name: "x" })));
  assert.equal((b.result as { status: number }).status, 429);
  assert.equal(b.calls, 1);
  assert.ok(b.ms < 1000);
});

test("phaseLine: one line, phases in order, total last", () => {
  assert.equal(phaseLine("ncl", [["load", 4200], ["setup", 61000.4], ["fill", 150000]], 233000), "market sync ncl: load 4200 setup 61000 fill 150000 total 233000");
  assert.equal(phaseLine("ncl", [["load", 10]], 5010, ["fill", 5000]), "market sync ncl: load 10 fill 5000+ (still running) total 5010");
  assert.equal(phaseLine("ncl", [], 3), "market sync ncl: total 3");
});
