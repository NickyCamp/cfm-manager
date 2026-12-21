// A command that outlives the 100 s "Still working" note: the real reply must replace the note's text, and the
// channel lock must not run (and record channels as locked) when the bot's own id can't be read.
import { test } from "node:test";
import assert from "node:assert/strict";
import { lateEdit, lateFallback } from "@/lib/discord/api";
import { lockMarketChannels, type MarketChannels } from "@/lib/discord/marketChannels";

test("lateEdit sends an empty content when the reply has none, so the note's text goes", () => {
  assert.equal(lateEdit({ embeds: [{ title: "x" }] }).content, "");
  assert.equal(lateEdit({ content: "done" }).content, "done");
  assert.equal(lateEdit({ content: "" }).content, "");
});

test("lateEdit keeps everything else as it was", () => {
  const m = { embeds: [{ title: "x" }], components: [{ type: 1 }], flags: 64 };
  assert.deepEqual(lateEdit(m), { ...m, content: "" });
});

test("lateFallback also clears embeds, buttons and attachments that are missing", () => {
  assert.deepEqual(lateFallback({ content: "hi" }), { content: "hi", embeds: [], components: [], attachments: [] });
  assert.deepEqual(lateFallback({ embeds: [{ title: "x" }] }), { content: "", embeds: [{ title: "x" }], components: [], attachments: [] });
});

test("lockMarketChannels skips the run, sending nothing, when the bot's id can't be read", async () => {
  const realFetch = globalThis.fetch, token = process.env.DISCORD_BOT_TOKEN;
  process.env.DISCORD_BOT_TOKEN = "test";
  const urls: string[] = [];
  globalThis.fetch = (async (u: string | URL | Request) => { urls.push(String(u)); return new Response("{}", { status: 500 }); }) as typeof fetch;
  try {
    const state: MarketChannels = { categoryId: "cat", weekKey: "", games: {}, locked: ["old"] };
    const err = await lockMarketChannels("guild", state, ["cat", "c1"]);
    assert.equal(err, "");
    assert.deepEqual(state.locked, ["old"]);
    assert.ok(urls.every((u) => u.endsWith("/users/@me")), urls.join(","));
    assert.ok(!urls.some((u) => u.includes("/permissions/")));
  } finally {
    globalThis.fetch = realFetch;
    if (token === undefined) delete process.env.DISCORD_BOT_TOKEN; else process.env.DISCORD_BOT_TOKEN = token;
  }
});
