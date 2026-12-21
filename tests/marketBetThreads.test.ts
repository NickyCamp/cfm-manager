// The Markets "Bets" thread: where a bet announcement goes, how a saved threadId is merged, how Discord's answer to
// "start a thread from this message" is read, and that the bot keeps the thread permissions in the bot-only lock.
import { test } from "node:test";
import assert from "node:assert/strict";
import { announceInGame, betTarget, blockThreads, mergeThreadId, mergeEntrySigs, threadIdFromCreate, threadsBlocked, threadsReady, unblockThreads, type GameChannel, type MarketChannels } from "@/lib/discord/marketChannels";
import { botOnly } from "@/lib/discord/tradeChannels";

test("betTarget: the game's thread first, then its channel, then the feed", () => {
  assert.deepEqual(betTarget({ channelId: "ch", threadId: "th" }, "feed"), { kind: "thread", id: "th" });
  assert.deepEqual(betTarget({ channelId: "ch" }, "feed"), { kind: "channel", id: "ch" });
  assert.deepEqual(betTarget(undefined, "feed"), { kind: "feed", id: "feed" });
  assert.equal(betTarget(undefined, undefined), null);
  assert.equal(betTarget({ channelId: "", threadId: "" }, undefined), null);
});

test("threadIdFromCreate: a new thread, an existing one (160004), or nothing", () => {
  assert.equal(threadIdFromCreate({ ok: true, data: { id: "t1" } }, "hdr"), "t1");
  assert.equal(threadIdFromCreate({ ok: true, data: {} }, "hdr"), "hdr");
  assert.equal(threadIdFromCreate({ ok: false, data: { code: 160004, message: "A thread has already been created for this message" } }, "hdr"), "hdr");
  assert.equal(threadIdFromCreate({ ok: false, data: { code: 50013 } }, "hdr"), null);
  assert.equal(threadIdFromCreate({ ok: false, data: { retry_after: 3 } }, "hdr"), null);
  assert.equal(threadIdFromCreate({ ok: false }, "hdr"), null);
});

const row: GameChannel = { channelId: "ch", messageId: "hdr", entries: { a: { messageId: "m1", sig: "s1" } }, name: "week-9-x", week: 9, kickoff: "k" };

test("mergeThreadId: only when the channel and header still match, and the other fields stay", () => {
  const out = mergeThreadId(row, { channelId: "ch", messageId: "hdr" }, "hdr");
  assert.deepEqual(out, { ...row, threadId: "hdr" });
  assert.equal(mergeThreadId(row, { channelId: "ch", messageId: "newer" }, "hdr"), null); // the header was replaced
  assert.equal(mergeThreadId(row, { channelId: "other", messageId: "hdr" }, "hdr"), null);
  assert.equal(mergeThreadId({ ...row, messageId: null }, { channelId: "ch", messageId: "hdr" }, "hdr"), null);
});

test("mergeThreadId: undefined takes the id out; the row passed in isn't changed", () => {
  const withThread = { ...row, threadId: "hdr" };
  const out = mergeThreadId(withThread, { channelId: "ch", messageId: "hdr" }, undefined);
  assert.ok(out && !("threadId" in out));
  assert.equal(out?.name, "week-9-x");
  assert.equal(withThread.threadId, "hdr");
});

test("mergeEntrySigs keeps the row's threadId even when the refresh's copy of the game never had it", () => {
  const out = mergeEntrySigs({ ...row, threadId: "hdr" }, { ...row, entries: { a: { messageId: "m1", sig: "s2" } } });
  assert.equal(out.threadId, "hdr");
  assert.equal(out.entries?.a.sig, "s2");
});

const bit = (n: number) => BigInt(2) ** BigInt(n);
const mask = (...ns: number[]) => String(ns.reduce((a, n) => a | bit(n), BigInt(0)));

async function lockFor(rolePerms: string) {
  const realFetch = globalThis.fetch, token = process.env.DISCORD_BOT_TOKEN;
  process.env.DISCORD_BOT_TOKEN = "test";
  globalThis.fetch = (async (u: string | URL | Request) => {
    const url = String(u);
    const body = url.endsWith("/users/@me") ? { id: "bot" } : url.includes("/members/") ? { roles: ["botrole"] } : url.endsWith("/roles") ? [{ id: "guild", permissions: "0" }, { id: "botrole", permissions: rolePerms }] : {};
    return new Response(JSON.stringify(body), { status: 200 });
  }) as typeof fetch;
  try { return await botOnly("guild"); } finally {
    globalThis.fetch = realFetch;
    if (token === undefined) delete process.env.DISCORD_BOT_TOKEN; else process.env.DISCORD_BOT_TOKEN = token;
  }
}

test("botOnly: a bot role with thread permissions is allowed to start and post in threads; @everyone is denied them", async () => {
  const ows = await lockFor(mask(10, 11, 14, 15, 16, 35, 36, 38));
  const everyone = ows.find((o) => o.id === "guild")!, bot = ows.find((o) => o.id === "bot")!;
  for (const n of [11, 35, 36, 38]) assert.ok(BigInt(everyone.deny) & bit(n), `@everyone is denied bit ${n}`);
  assert.equal(everyone.allow, "0");
  for (const n of [10, 11, 35, 38]) assert.ok(BigInt(bot.allow) & bit(n), `the bot is allowed bit ${n}`);
  assert.equal(BigInt(bot.deny), BigInt(0));
});

test("botOnly: a bot role without the thread permissions gets neither bit (Discord refuses an overwrite using one the bot lacks)", async () => {
  const ows = await lockFor(mask(10, 11, 14, 15, 16));
  const everyone = ows.find((o) => o.id === "guild")!, bot = ows.find((o) => o.id === "bot")!;
  for (const n of [35, 38]) {
    assert.equal(BigInt(bot.allow) & bit(n), BigInt(0), `bit ${n} not allowed`);
    assert.equal(BigInt(everyone.deny) & bit(n), BigInt(0), `bit ${n} not denied`);
  }
  assert.ok(BigInt(bot.allow) & bit(11));
});

test("threadsReady: only after the current lock revision reached the channel", () => {
  const st = (lockRev: number | undefined, locked: string[]): Pick<MarketChannels, "lockRev" | "locked"> => ({ lockRev, locked });
  assert.equal(threadsReady(st(undefined, ["ch"]), "ch"), false); // locked under the old rules
  assert.equal(threadsReady(st(2, []), "ch"), false);
  assert.equal(threadsReady(st(2, ["other"]), "ch"), false);
  assert.equal(threadsReady(st(2, ["ch"]), "ch"), true);
});

test("the no-threads pause lasts 10 minutes per league", () => {
  const k = "league-a";
  unblockThreads(k);
  assert.equal(threadsBlocked(k), false);
  blockThreads(k, 1_000);
  assert.equal(threadsBlocked(k, 1_000 + 9 * 60_000), true);
  assert.equal(threadsBlocked(k, 1_000 + 10 * 60_000 + 1), false);
  assert.equal(threadsBlocked("league-b", 1_000), false);
  unblockThreads(k);
});

// announceInGame with a scripted Discord: each call is answered by `answer`, and logged as "POST <path> [capped]".
type Res = { ok: boolean; status: number; data: Record<string, unknown> };
const res = (status: number, data: Record<string, unknown> = {}): Res => ({ ok: status >= 200 && status < 300, status, data });
function script(answer: (path: string, n: number) => Res | Error) {
  const calls: string[] = [], saves: (string | undefined)[] = [];
  const counts = new Map<string, number>();
  const dcFake = (async (_m: string, path: string, _b?: unknown, _f?: unknown, opts?: { maxWaitMs?: number }) => {
    calls.push(`${path}${opts?.maxWaitMs ? " [capped]" : ""}`);
    const n = (counts.get(path) ?? 0) + 1; counts.set(path, n);
    const a = answer(path, n);
    if (a instanceof Error) throw a;
    return a;
  }) as unknown as Parameters<typeof announceInGame>[5]["dc"];
  return { calls, saves, io: { dc: dcFake, saveThread: async (t: string | undefined) => { saves.push(t); } } };
}
const game = (extra: Partial<GameChannel> = {}): GameChannel => ({ channelId: "ch", messageId: "hdr", ...extra });
const body = { content: "bet" };
let keyN = 0;
const key = () => `l${++keyN}`;

test("announceInGame: a saved thread gets the post, capped on a rate limit; the channel gets nothing", async () => {
  const s = script(() => res(200));
  await announceInGame(key(), 1, game({ threadId: "th" }), "feed", body, s.io);
  assert.deepEqual(s.calls, ["/channels/th/messages [capped]"]);
});

test("announceInGame: no thread yet starts one from the header, saves it, and posts there", async () => {
  const gc = game();
  const s = script((p) => (p.endsWith("/threads") ? res(201, { id: "hdr" }) : res(200)));
  await announceInGame(key(), 1, gc, "feed", body, s.io);
  assert.deepEqual(s.calls, ["/channels/ch/messages/hdr/threads", "/channels/hdr/messages [capped]"]);
  assert.deepEqual(s.saves, ["hdr"]);
  assert.equal(gc.threadId, "hdr");
});

test("announceInGame: thread already exists (160004) is reused", async () => {
  const s = script((p) => (p.endsWith("/threads") ? res(400, { code: 160004 }) : res(200)));
  await announceInGame(key(), 1, game(), "feed", body, s.io);
  assert.deepEqual(s.calls.at(-1), "/channels/hdr/messages [capped]");
  assert.equal(s.calls.length, 2);
});

test("announceInGame: thread 404 clears it, recreates once and posts in the new one", async () => {
  const gc = game({ threadId: "old" });
  const s = script((p) => (p === "/channels/old/messages" ? res(404) : p.endsWith("/threads") ? res(201, { id: "new" }) : res(200)));
  await announceInGame(key(), 1, gc, "feed", body, s.io);
  assert.deepEqual(s.calls, ["/channels/old/messages [capped]", "/channels/ch/messages/hdr/threads", "/channels/new/messages [capped]"]);
  assert.deepEqual(s.saves, [undefined, "new"]);
});

test("announceInGame: thread 403 and the recreate gives the same id: no second pass, the channel gets it uncapped", async () => {
  const gc = game({ threadId: "hdr" });
  const s = script((p) => (p === "/channels/hdr/messages" ? res(403) : p.endsWith("/threads") ? res(400, { code: 160004 }) : res(200)));
  await announceInGame(key(), 1, gc, "feed", body, s.io);
  assert.deepEqual(s.calls, ["/channels/hdr/messages [capped]", "/channels/ch/messages/hdr/threads", "/channels/ch/messages"]);
  assert.equal(gc.threadId, "hdr"); // the 160004 answer put the id back; it is not retried within this bet
});

test("announceInGame: a thread post that throws falls through to the channel", async () => {
  const gc = game({ threadId: "th" });
  const s = script((p) => (p === "/channels/th/messages" ? new Error("timeout") : res(200)));
  await announceInGame(key(), 1, gc, "feed", body, s.io);
  assert.deepEqual(s.calls, ["/channels/th/messages [capped]", "/channels/ch/messages"]);
  assert.equal(gc.threadId, "th"); // a hiccup doesn't drop the saved thread
});

test("announceInGame: thread 400 drops the stale id and the channel gets the post", async () => {
  const gc = game({ threadId: "stale" });
  const s = script((p) => (p === "/channels/stale/messages" ? res(400, { code: 50035 }) : res(200)));
  await announceInGame(key(), 1, gc, "feed", body, s.io);
  assert.deepEqual(s.calls, ["/channels/stale/messages [capped]", "/channels/ch/messages"]);
  assert.equal(gc.threadId, undefined);
  assert.deepEqual(s.saves, [undefined]);
});

test("announceInGame: a rate-limited thread post (429) goes to the channel and keeps the thread", async () => {
  const gc = game({ threadId: "th" });
  const s = script((p) => (p === "/channels/th/messages" ? res(429, { retry_after: 60 }) : res(200)));
  await announceInGame(key(), 1, gc, "feed", body, s.io);
  assert.deepEqual(s.calls, ["/channels/th/messages [capped]", "/channels/ch/messages"]);
  assert.equal(gc.threadId, "th");
});

test("announceInGame: a 403 on thread create pauses creating for the league, and the channel gets the post", async () => {
  const k = key();
  const s = script((p) => (p.endsWith("/threads") ? res(403, { code: 50013 }) : res(200)));
  await announceInGame(k, 1, game(), "feed", body, s.io);
  assert.deepEqual(s.calls, ["/channels/ch/messages/hdr/threads", "/channels/ch/messages"]);
  assert.equal(threadsBlocked(k), true);
  const s2 = script(() => res(200));
  await announceInGame(k, 1, game(), "feed", body, s2.io); // paused: no create call at all
  assert.deepEqual(s2.calls, ["/channels/ch/messages"]);
  unblockThreads(k);
});

test("announceInGame: no header yet means no thread: the channel; a bet with no game goes to the feed", async () => {
  const s = script(() => res(200));
  await announceInGame(key(), 1, game({ messageId: null }), "feed", body, s.io);
  assert.deepEqual(s.calls, ["/channels/ch/messages"]);
  const f = script(() => res(200));
  await announceInGame(key(), undefined, undefined, "feed", body, f.io);
  assert.deepEqual(f.calls, ["/channels/feed/messages"]);
});
