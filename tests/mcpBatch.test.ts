// An agent API batch is capped, and each call in it counts toward the key's rate limit. Fakes only
// (tests/fixtures/discordWorld.ts).
import { test } from "node:test";
import assert from "node:assert/strict";
import { discordWorld } from "./fixtures/discordWorld";
import { newKey, RATE_LIMIT } from "../src/lib/agent/keys";
import { MAX_BATCH, mcpPost } from "../src/lib/agent/mcp";

function world(id: string) {
  const w = discordWorld();
  const k = newKey(w.slug);
  w.settings().apiKeys = [{ id, name: "k", hash: k.hash, hint: k.hint, createdAt: "", createdBy: "u" }];
  const send = (n: number) => mcpPost(new Request("https://example.test/api/mcp", {
    method: "POST", headers: { authorization: `Bearer ${k.key}` },
    body: JSON.stringify(n === 1 ? { jsonrpc: "2.0", id: 0, method: "ping" } : Array.from({ length: n }, (_, i) => ({ jsonrpc: "2.0", id: i, method: "ping" }))),
  }));
  return { send };
}

test("a batch over the cap is refused; one at the cap runs", async () => {
  const { send } = world("batch-cap");
  const big = await send(MAX_BATCH + 1);
  assert.equal(big.status, 400);
  assert.equal((await big.json()).error.code, -32600);
  const full = await send(MAX_BATCH);
  assert.equal(full.status, 200);
  assert.equal((await full.json()).length, 20);
});

test("every call in a batch counts toward the rate limit", async () => {
  const { send } = world("batch-rate");
  for (let k = 0; k < RATE_LIMIT / MAX_BATCH; k++) assert.equal((await send(MAX_BATCH)).status, 200, `batch ${k}`);
  assert.equal((await send(1)).status, 429);
});
