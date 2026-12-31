// The bot mustn't lose state or report success after a failed save: trades, /set, box scores, game channels, activity,
// admin checks, /prizerules and the "couldn't read it" replies. Fakes only (tests/fixtures/discordWorld.ts).
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import React from "react";
import { discordWorld, json, smallLeague, type Row } from "./fixtures/discordWorld";
import { forgetLeagueData, getLeagueData } from "../src/lib/league/load";
import { sources } from "../src/lib/discord/pictures";
import { postTradeProposal, tradeVote, type TradeChannels, type TradeProposal } from "../src/lib/discord/tradeChannels";
import { removeForce, setForce } from "../src/lib/discord/forceResult";
import { _test, activityAdminRun, activityAfterForce, activityChannelsCmd, syncActivity, unwrappedWeeks, type ActivityState } from "../src/lib/discord/activity";
import { gameChannelFinals } from "../src/lib/discord/gameFinals";
import { removeGameChannels, syncGameChannels, type GameChannels } from "../src/lib/discord/gameChannels";
import { isLeagueAdmin, notAdmin, NOT_ADMIN, ROLES_UNREADABLE } from "../src/lib/discord/admin";
import { withLeagueLock } from "../src/lib/discord/lock";
import { runCommand, type Interaction } from "../src/lib/discord/handlers";
import { repostVoids } from "../src/lib/discord/voidPosts";
import { verifyKickoff } from "../src/lib/marketStore";
import { realDeps } from "../src/lib/activityPayouts/api";
import { marketBook } from "../src/lib/league/markets";
import type { ComponentInteraction } from "../src/lib/discord/marketButtons";

(globalThis as { React?: unknown }).React = React; // the pictures are .tsx
sources.rivalries = async () => null as never;

const DAY = 86_400_000;

// ---------- trades ----------

function tradeLeague() {
  const w = discordWorld();
  const cat = w.discord.add({ name: "Trades", type: 4 });
  const [channelId, approvalsId, transactionsId, blockId] = ["trade-proposals", "trade-approvals", "trade-transactions", "trade-block"].map((name) => w.discord.add({ name, parent_id: cat }));
  w.settings().tradeChannels = { categoryId: cat, channelId, approvalsId, transactionsId, blockId } satisfies TradeChannels;
  const trades = () => w.settings().tradeChannels as TradeChannels;
  const posts = () => w.discord.sent("POST", new RegExp(`^/channels/${channelId}/messages$`));
  const submit = () => postTradeProposal(w.slug, { a: "CAR", b: "LA", pa: "101", pb: "102" }, { name: "a manager" });
  return { ...w, trades, posts, submit, channelId, approvalsId };
}

test("trade: a double tap on Submit posts one proposal", async () => {
  const x = tradeLeague();
  const both = await Promise.allSettled([x.submit(), x.submit()]);
  assert.equal(x.posts().length, 1);
  assert.deepEqual(both.map((r) => r.status).sort(), ["fulfilled", "rejected"]);
  assert.match(String((both.find((r) => r.status === "rejected") as PromiseRejectedResult).reason), /just posted/);
  assert.equal(Object.keys(x.trades().proposals!).length, 1);
});

test("trade: a post that fails lets go of the claim, so it can be submitted again", async () => {
  const x = tradeLeague();
  x.discord.on = (m, p) => (m === "POST" && p === `/channels/${x.channelId}/messages` ? json({}, 500) : undefined);
  await assert.rejects(x.submit(), /Discord said 500/);
  x.discord.on = undefined;
  assert.match(await x.submit(), /^Posted/);
});

/** The post's answer never comes; `look` is what reading the channel then gives. */
function noAnswer(x: ReturnType<typeof tradeLeague>, look: (footer: string) => Response) {
  let footer = "";
  x.discord.on = (m, p, body) => {
    if (p !== `/channels/${x.channelId}/messages`) return undefined;
    if (m === "GET") return look(footer);
    footer = (body.embeds as { footer: { text: string } }[])[0].footer.text;
    return "throw";
  };
}

test("trade: an unanswered post that did go up is found and saved", async () => {
  const x = tradeLeague();
  noAnswer(x, (text) => json([{ id: "other", author: { id: "bot" }, embeds: [{ footer: { text: "Proposal zzz" } }] }, { id: "made", author: { id: "bot" }, embeds: [{ footer: { text } }] }]));
  assert.match(await x.submit(), /^Posted/);
  assert.deepEqual(Object.values(x.trades().proposals!).map((p) => p.messageId), ["made"]);
  await assert.rejects(x.submit(), /just posted/);
});

test("trade: an unanswered post that isn't in the channel can be submitted again", async () => {
  const x = tradeLeague();
  // someone else's message with the same footer isn't the bot's post
  noAnswer(x, (text) => json([{ id: "copy", author: { id: "a-member" }, embeds: [{ footer: { text } }] }]));
  await assert.rejects(x.submit(), /isn't in #trade-proposals/);
  x.discord.on = undefined;
  assert.match(await x.submit(), /^Posted/);
});

test("trade: an unanswered post stays claimed when the channel can't be read", async () => {
  const x = tradeLeague();
  noAnswer(x, () => json({}, 500));
  await assert.rejects(x.submit(), /couldn't check #trade-proposals/);
  x.discord.on = undefined;
  await assert.rejects(x.submit(), /just posted/);
});

test("trade: nothing is posted when the claim can't be saved, and a post that can't be recorded is taken down", async () => {
  const x = tradeLeague();
  x.failSave(x.changes("tradeChannels"));
  await assert.rejects(x.submit(), /nothing was posted/);
  assert.equal(x.posts().length, 0);
  // the claim saves, the proposal doesn't
  x.failSave((next) => Boolean((next.tradeChannels as TradeChannels).proposals));
  await assert.rejects(x.submit(), /Couldn't save the trade/);
  assert.equal(x.posts().length, 1);
  assert.equal(x.discord.sent("DELETE", new RegExp(`^/channels/${x.channelId}/messages/`)).length, 1);
});

function voting(yes: string[]) {
  const x = tradeLeague();
  const p: TradeProposal = { id: "p1", at: new Date().toISOString(), query: {}, a: "CAR", b: "LA", pa: [101], pb: [102], by: "a manager", messageId: "m0", yes, no: [], status: "open" };
  x.trades().proposals = { p1: p };
  const tap = (message: Row = {}) => tradeVote({
    guild_id: x.guild, data: { custom_id: `tv|${x.slug}|p1|y` }, member: { roles: ["role-admin"], user: { id: "voter", username: "voter" } }, message: { id: "m0", embeds: [{}], ...message },
  } as unknown as ComponentInteraction);
  const approvals = () => x.discord.sent("POST", new RegExp(`^/channels/${x.approvalsId}/messages$`));
  return { ...x, tap, approvals };
}

test("trade vote: a retried save after someone else approved it posts no second approval", async () => {
  const x = voting(["a", "b"]);
  let raced = false;
  x.db.hooks.before = (op) => {
    if (raced || op.table !== "leagues" || op.kind !== "update") return;
    raced = true; // another admin's approval lands between this vote's read and its write
    const t = x.trades();
    t.proposals!.p1 = { ...t.proposals!.p1, yes: ["a", "b", "c"], status: "approved" };
    x.row().settings_rev = Number(x.row().settings_rev) + 1;
  };
  const r = await x.tap();
  assert.equal(r.reply, "This trade was already approved.");
  assert.equal(x.approvals().length, 0);
});

test("trade vote: a save that fails says so and posts nothing", async () => {
  const x = voting(["a", "b"]);
  x.failSave(x.changes("tradeChannels"));
  const r = await x.tap();
  assert.deepEqual(r, { reply: "Couldn't save your vote. Try again." });
  assert.equal(x.approvals().length, 0);
  assert.equal(x.discord.sent("PATCH", /messages/).length, 0);
});

test("trade vote: a picture that can't be downloaded in time doesn't stop the approval post", async () => {
  const x = voting(["a", "b"]);
  let signal: unknown;
  const discord = globalThis.fetch;
  globalThis.fetch = (async (input: string, init?: RequestInit) => {
    if (!String(input).startsWith("https://cdn.example/")) return discord(input, init);
    signal = init?.signal;
    throw new DOMException("The operation timed out.", "TimeoutError");
  }) as typeof fetch;
  await x.tap({ attachments: [{ url: "https://cdn.example/trade.png", filename: "trade.png" }] });
  assert.ok(signal instanceof AbortSignal);
  assert.equal(x.approvals().length, 1);
});

test("trade vote: picks recorded at approval are noted, so the sync's catch-up leaves them alone", async () => {
  const x = voting(["a", "b"]);
  x.trades().proposals!.p1 = { ...x.trades().proposals!.p1, pa: [], pb: [], query: { ka: "2028-1" } };
  await x.tap();
  assert.equal((x.settings().pickMoves as unknown[]).length, 1);
  assert.deepEqual(x.settings().proposalPicks, { p1: "moves" });
});

test("trade vote: picks written onto a trade a sync had already seen are noted against it", async () => {
  const x = voting(["a", "b"]);
  const at = new Date(Date.now() + DAY).toISOString();
  const event = (p: number, from: number, to: number) => ({ id: `${p}`, kind: "trade", at, wk: { year: 2027, stage: 1, week: 1, title: "Week 2" }, p, name: "A", pos: "WR", age: 25, ovr: 80, dev: 0, from, to });
  writeData(`${x.slug}.history`, { version: 1, trackedSince: at, events: [event(101, 1, 2), event(102, 2, 1)] });
  x.trades().proposals!.p1 = { ...x.trades().proposals!.p1, query: { ka: "2028-1" } };
  await x.tap();
  assert.deepEqual(Object.keys(x.settings().tradePicks as Row), [`${at}:1-2`]);
  assert.deepEqual(x.settings().proposalPicks, { p1: `${at}:1-2` });
});

// ---------- /set ----------

test("/set: a save that fails renames, posts and settles nothing", async () => {
  const w = discordWorld();
  const ch = w.discord.add({ name: "panthers-at-steelers" });
  w.settings().gameChannels = { weeks: { "2027:1:1": { categoryId: "cat", name: "2027 - Week 2", games: { 3: { channelId: ch, messageId: "m" } } } } } satisfies GameChannels;
  const d = (await getLeagueData(w.slug))!;
  w.failSave(w.changes("forcedGames"));
  const said = await setForce(w.lg(), d, { game: 3, kind: "sim", team: null, by: "an admin" });
  assert.equal(said, "Couldn't save that. Nothing was changed. Try again.");
  for (const kind of ["dc", "played"]) {
    const g = kind === "played" ? { ...d, games: d.games.map((x) => (x.id === 3 ? { ...x, final: true } : x)) } : d;
    assert.equal(await setForce(w.lg(), g, { game: 3, kind, team: null, by: "an admin" }), said, kind);
  }
  w.settings().forcedGames = { 2027: { 3: { kind: "sim", by: "x", at: "" } } };
  assert.equal(await removeForce(w.lg(), d, { game: 3 }), said);
  assert.deepEqual(w.discord.calls.filter((c) => c.method !== "GET"), []);
});

test("activity backfill: results that can't be saved stop the run", async () => {
  const w = discordWorld({ slug: "eml-test" });
  const d = (await getLeagueData(w.slug))!;
  const st = { season: 2027, start: "1:1", games: {}, wrapped: [] } as unknown as ActivityState;
  w.failSave(w.changes("forcedGames"));
  await assert.rejects(_test.applyBackfill(w.lg(), st, d), /backfilled results/);
  assert.equal(st.backfilled, undefined);
});

// ---------- activity ----------

function tracked() {
  const w = discordWorld();
  const ids = ["activity-tracker-week", "activity-tracker-season", "activity-tracker-cycle"].map((name) => w.discord.add({ name }));
  w.settings().activity = { lock: 2, categoryId: "cat", channelId: ids[0], seasonChannelId: ids[1], cycleChannelId: ids[2], totalsMessageId: "totals", season: 2027, start: "1:0", games: {}, wrapped: [] } satisfies ActivityState;
  const st = () => w.settings().activity as ActivityState;
  return { ...w, st, channel: ids[0] };
}
const wrapUp = (body: Row) => JSON.stringify(body).includes("activity wrap-up");

const wrapPosts = (x: ReturnType<typeof tracked>) => x.discord.sent("POST", /messages$/).filter((c) => wrapUp(c.body)).length;
const writeData = (slug: string, data: unknown) => fs.writeFileSync(path.join(process.env.LOCAL_LEAGUE_DATA!, `${slug}.json`), JSON.stringify(data));

test("activity: a refused (or unanswered) wrap-up still counts the week, and only the post is tried again", async () => {
  for (const how of ["refused", "timeout"]) {
    const x = tracked();
    x.discord.on = (m, _p, body) => (m === "POST" && wrapUp(body) ? (how === "timeout" ? "throw" : json({}, 403)) : undefined);
    assert.match(await syncActivity(x.slug), /couldn't be posted/, how);
    assert.deepEqual(x.st().wrapped, ["1:0"], how);
    assert.equal(x.st().games["2"].how, "missed", how);
    assert.ok(!unwrappedWeeks(x.st(), x.data).includes("1:0"), "a payout doesn't wait for the post");
    assert.equal(x.st().unsent!.length, 1, how);
    x.discord.on = undefined;
    const before = wrapPosts(x);
    await syncActivity(x.slug);
    assert.equal(wrapPosts(x), before + 1, how);
    assert.match(JSON.stringify(x.discord.sent("POST", /messages$/).filter((c) => wrapUp(c.body)).at(-1)!.body), /Results may have changed since; see the totals/);
    assert.equal(x.st().unsent, undefined, how);
    assert.deepEqual(x.st().wrapped, ["1:0"], how);
    await syncActivity(x.slug);
    assert.equal(wrapPosts(x), before + 1, "it isn't posted twice");
  }
});

test("activity: a wrap-up that's always refused keeps its misses into the season's totals, and is dropped after 5 retries", async (t) => {
  const logged = t.mock.method(console, "error", () => {});
  const x = tracked();
  x.discord.on = (m, _p, body) => (m === "POST" && wrapUp(body) ? json({}, 403) : undefined);
  const said: string[] = [];
  for (let k = 0; k < 7; k++) said.push(await syncActivity(x.slug));
  assert.equal(wrapPosts(x), 6, "the first try and 5 retries");
  assert.equal(said.findIndex((s) => /was dropped/.test(s)), 5);
  assert.equal(x.st().unsent, undefined);
  assert.equal(logged.mock.calls.filter((c) => /was dropped/.test(String(c.arguments[0]))).length, 1);
  writeData(x.slug, { ...x.data, season: { ...x.data.season, year: 2028, week: 0 } });
  forgetLeagueData(x.slug);
  await syncActivity(x.slug);
  assert.equal(x.st().season, 2028);
  assert.ok(Object.values(x.st().history!["2027"]).some(([, missed]) => missed === 1), "the miss is in the season's totals");
});

test("activity: site edits and /activitychannels retry a wrap-up without using up its retries", async () => {
  const x = tracked();
  x.discord.on = (m, _p, body) => (m === "POST" && wrapUp(body) ? json({}, 403) : undefined);
  await syncActivity(x.slug);
  for (let k = 0; k < 6; k++) assert.equal((await activityAdminRun(x.slug, "an admin", () => "Changed something.")).ok, true);
  await activityChannelsCmd(x.slug, false);
  assert.equal(wrapPosts(x), 8, "each run still tries the post");
  assert.equal(x.st().unsent?.[0].tries, 0);
});

test("/set: a post that times out doesn't lose the recount of a wrapped week", async () => {
  const x = tracked();
  await syncActivity(x.slug);
  assert.equal(x.st().games["2"].how, "missed");
  writeData(x.slug, { ...x.data, games: x.data.games.map((g) => (g.id === 2 ? { ...g, final: true, simmed: false, as: 3, hs: 7 } : g)) });
  x.discord.on = (m) => (m === "POST" || m === "PATCH" ? "throw" : undefined);
  assert.match(await activityAfterForce(x.slug, 2), /^ Activity tracker updated\. Activity charts couldn't be posted: .*; the next advance or an admin edit draws them again\.$/);
  assert.equal(x.st().games["2"].how, "played");
});

test("activity: a save that fails is reported, and a site admin's edit posts nothing", async () => {
  const x = tracked();
  x.failSave(x.changes("activity"));
  assert.match(await syncActivity(x.slug), /Activity failed: couldn't save/);
  const before = x.discord.sent("POST", /messages/).length;
  const r = await activityAdminRun(x.slug, "an admin", () => "Changed something.");
  assert.deepEqual(r, { ok: false, text: "Couldn't save that. Nothing was changed. Try again." });
  assert.equal(x.discord.sent("POST", /messages/).length, before);
});

// ---------- box scores ----------

function finals() {
  const data = smallLeague();
  data.games = data.games.map((g) => (g.week === 1 ? { ...g, final: true, as: 10, hs: 13 } : g));
  const w = discordWorld({ data });
  const [one, two] = ["a", "b"].map((name) => w.discord.add({ name }));
  w.settings().gameChannels = { weeks: { "2027:1:1": { categoryId: "cat", name: "2027 - Week 2", games: { 3: { channelId: one, messageId: "m" }, 4: { channelId: two, messageId: "m" } } } } } satisfies GameChannels;
  const state = () => w.settings().gameChannels as GameChannels;
  const games = () => state().weeks["2027:1:1"].games;
  const posts = (ch: string) => w.discord.sent("POST", new RegExp(`^/channels/${ch}/messages$`)).length;
  return { ...w, one, two, state, games, posts };
}

test("box scores: a run cut off after the first post doesn't post it again", async () => {
  const x = finals();
  let cut!: () => void;
  const reached = new Promise<void>((r) => { cut = r; });
  x.discord.on = (m, p) => {
    if (m !== "POST" || p !== `/channels/${x.two}/messages`) return undefined;
    cut();
    return "hang"; // the route is killed here
  };
  void gameChannelFinals(x.slug);
  await reached;
  assert.ok(x.games()["3"].finalPostedAt, "saved before the next post");
  x.discord.on = undefined;
  delete x.settings().lock_gameChannels; // the dead run's lock runs out
  x.row().settings_rev = Number(x.row().settings_rev) + 1;
  await gameChannelFinals(x.slug);
  assert.deepEqual([x.posts(x.one), x.posts(x.two)], [1, 2]);
});

test("box scores: finalsAt only when every post went up; a long rate limit isn't slept through", async () => {
  const x = finals();
  x.discord.on = (m, p) => (m === "POST" && p === `/channels/${x.two}/messages` ? json({ retry_after: 600 }, 429) : undefined);
  const t0 = Date.now();
  assert.match(await gameChannelFinals(x.slug), /couldn't post game 4/);
  assert.ok(Date.now() - t0 < 60_000);
  assert.ok(x.games()["3"].finalPostedAt);
  assert.equal(x.state().finalsAt, undefined);
  x.discord.on = undefined;
  await gameChannelFinals(x.slug);
  assert.ok(x.state().finalsAt);
});

test("box scores: a save that fails stops the posting and is said", async () => {
  const x = finals();
  x.failSave(x.changes("gameChannels"));
  assert.match(await gameChannelFinals(x.slug), /couldn't save/);
  assert.deepEqual([x.posts(x.one), x.posts(x.two)], [1, 0]);
});

test("box scores: a channel delete or rename that times out doesn't skip the save", async () => {
  const x = finals();
  const old = new Date(Date.now() - DAY).toISOString();
  x.state().weeks["2027:1:1"].games = {
    3: { channelId: x.one, messageId: "m", finalPostedAt: old, scoreName: "x", renamed: true },
    4: { channelId: x.two, messageId: "m", finalPostedAt: old, scoreName: "y", renamed: true },
  };
  x.discord.on = (m, p) => (m === "DELETE" && p === `/channels/${x.two}` ? "throw" : undefined);
  await gameChannelFinals(x.slug, false);
  assert.ok(x.games()["3"].closedAt);
  assert.ok(!x.games()["4"].closedAt);
});

// ---------- making and removing game channels ----------

test("gamechannels: a timeout partway leaves what was made recorded, and a rerun continues in the same category", async () => {
  const w = discordWorld();
  const made = () => w.discord.sent("POST", new RegExp(`^/guilds/${w.guild}/channels$`)).map((c) => `${c.body.type}:${c.body.name}`);
  let channels = 0;
  w.discord.on = (m, p, body) => (m === "POST" && p === `/guilds/${w.guild}/channels` && body.type === 0 && ++channels === 2 ? "throw" : undefined);
  assert.match(await syncGameChannels(w.slug), /^Stopped/);
  const week = () => (w.settings().gameChannels as GameChannels).weeks["2027:1:1"];
  assert.deepEqual(Object.keys(week().games), ["3"]);
  assert.ok(week().games["3"].messageId);
  assert.match(await syncGameChannels(w.slug), /\(1 new\)/);
  assert.deepEqual(made(), ["4:2027 - Week 2", "0:panthers-at-steelers", "0:rams-at-dolphins", "0:rams-at-dolphins"]);
  assert.deepEqual(Object.keys(week().games), ["3", "4"]);
});

test("gamechannels: a timeout on the first channel still leaves the category recorded", async () => {
  const w = discordWorld();
  w.discord.on = (m, p, body) => (m === "POST" && p === `/guilds/${w.guild}/channels` && body.type === 0 ? "throw" : undefined);
  await syncGameChannels(w.slug);
  w.discord.on = undefined;
  await syncGameChannels(w.slug);
  assert.equal(w.discord.sent("POST", new RegExp(`^/guilds/${w.guild}/channels$`)).filter((c) => c.body.type === 4).length, 1);
});

test("gamechannels: a run stopped before the opening message posts it on the rerun", async () => {
  const w = discordWorld();
  const cat = w.discord.add({ name: "2027 - Week 2", type: 4 });
  const ch = w.discord.add({ name: "panthers-at-steelers", parent_id: cat });
  w.settings().gameChannels = { weeks: { "2027:1:1": { categoryId: cat, name: "2027 - Week 2", games: { 3: { channelId: ch, messageId: null } } } } } satisfies GameChannels;
  await syncGameChannels(w.slug);
  assert.equal(w.discord.sent("POST", new RegExp(`^/channels/${ch}/messages$`)).length, 1);
});

test("gamechannels: a recorded channel whose game is over gets the box score, not a schedule-it ping", async () => {
  const data = smallLeague();
  data.games = data.games.map((g) => (g.week === 1 ? { ...g, final: true, as: 10, hs: 13 } : g));
  const w = discordWorld({ data });
  const cat = w.discord.add({ name: "2027 - Week 2", type: 4 });
  const [one, two] = ["a", "b"].map((name) => w.discord.add({ name, parent_id: cat }));
  w.settings().gameChannels = { weeks: { "2027:1:1": { categoryId: cat, name: "2027 - Week 2", games: { 3: { channelId: one, messageId: null }, 4: { channelId: two, messageId: null } } } } } satisfies GameChannels;
  await syncGameChannels(w.slug);
  const posts = w.discord.sent("POST", /messages$/);
  assert.equal(posts.filter((c) => JSON.stringify(c.body).includes("Schedule it here")).length, 0);
  assert.equal(posts.length, 2);
  assert.ok(Object.values((w.settings().gameChannels as GameChannels).weeks["2027:1:1"].games).every((g) => g.finalPostedAt));
});

test("gamechannels: a new channel for a game that's already over opens without a ping or 'Schedule it here'", async () => {
  const data = smallLeague();
  data.games = data.games.map((g) => (g.week === 1 ? { ...g, final: true, as: 10, hs: 13 } : g));
  const w = discordWorld({ data });
  w.discord.roles.push({ id: "role-pit", name: "Steelers", permissions: "0" });
  await syncGameChannels(w.slug);
  const posts = w.discord.sent("POST", /messages$/);
  const openings = posts.filter((c) => String(c.body.content).includes(" game."));
  assert.equal(openings.length, 2);
  assert.doesNotMatch(JSON.stringify(posts.map((c) => c.body)), /Schedule it here|<@/);
  assert.ok(openings.every((c) => JSON.stringify(c.body.allowed_mentions) === JSON.stringify({ roles: [], users: [] })));
  assert.equal(posts.length, 4, "the box scores follow");
});

test("gamechannels: an opening post that can't be recorded is taken back down, and the run stops", async () => {
  const w = discordWorld();
  w.failSave((next) => Object.values((next.gameChannels as GameChannels | undefined)?.weeks["2027:1:1"]?.games ?? {}).some((g) => g.messageId));
  assert.match(await syncGameChannels(w.slug), /couldn't save a game channel's opening post/);
  assert.equal(w.discord.sent("DELETE", /\/messages\//).length, 1);
  assert.equal(w.discord.sent("POST", /messages$/).length, 1);
});

test("gamechannels: a channel that can't be recorded is taken back down, and the run stops", async () => {
  const w = discordWorld();
  w.failSave((next) => Object.keys((next.gameChannels as GameChannels | undefined)?.weeks["2027:1:1"]?.games ?? {}).length > 0);
  assert.match(await syncGameChannels(w.slug), /couldn't save a new game channel/);
  assert.deepEqual(w.discord.channels.map((c) => c.type), [4]);
});

test("gamechannels remove: the week stays recorded unless every delete is done or already gone", async () => {
  const w = discordWorld();
  const cat = w.discord.add({ name: "2027 - Week 2", type: 4 });
  const ch = w.discord.add({ name: "a", parent_id: cat });
  w.settings().gameChannels = { weeks: { "2027:1:1": { categoryId: cat, name: "2027 - Week 2", games: { 3: { channelId: ch, messageId: "m" }, 4: { channelId: "already-gone", messageId: "m" } } } } } satisfies GameChannels;
  w.discord.on = (m, p) => (m === "DELETE" && p === `/channels/${ch}` ? json({}, 500) : undefined);
  assert.match(await removeGameChannels(w.slug), /Couldn't delete all/);
  assert.ok((w.settings().gameChannels as GameChannels).weeks["2027:1:1"]);
  assert.equal(w.discord.sent("DELETE", new RegExp(`^/channels/${cat}$`)).length, 0);
  w.discord.on = undefined;
  assert.match(await removeGameChannels(w.slug), /^Deleted/);
  assert.equal(w.settings().gameChannels, undefined);
});

// ---------- admin checks, lock ----------

test("admin check: roles that can't be listed refuse, even a Discord Administrator", async () => {
  const w = discordWorld();
  const who = { guild_id: w.guild, member: { roles: [], permissions: "8" } };
  w.discord.on = (_m, p) => (p.endsWith("/roles") ? json({}, 500) : undefined);
  assert.equal(await isLeagueAdmin(who), false);
  // a server with no "admin" role is different: its Administrators count
  w.discord.on = undefined;
  w.discord.roles = [];
  assert.equal(await isLeagueAdmin(who), true);
});

test("admin check: a timeout uses the last role list; with none it says the roles couldn't be checked", async (t) => {
  const w = discordWorld();
  const who = { guild_id: w.guild, member: { roles: ["role-admin"], permissions: "0" } };
  const down = (_m: string, p: string) => (p.endsWith("/roles") ? ("throw" as const) : undefined);
  w.discord.on = down;
  assert.equal(await isLeagueAdmin(who), false);
  assert.equal(notAdmin(who), ROLES_UNREADABLE);
  assert.equal((await runCommand(command(w, "prizerules"), "https://example.test")).content, ROLES_UNREADABLE);
  w.discord.on = undefined;
  assert.equal(await isLeagueAdmin(who), true);
  assert.equal(notAdmin(who), NOT_ADMIN);
  const real = Date.now;
  t.mock.method(Date, "now", () => real() + 10 * 60_000); // past the cache's 5 minutes
  w.discord.on = down;
  assert.equal(await isLeagueAdmin(who), true);
});

test("admin check: a lookup that fails after another answered doesn't say the roles couldn't be checked", async () => {
  const w = discordWorld();
  const who = { guild_id: w.guild, member: { roles: ["role-admin"], permissions: "0" } };
  const discord = globalThis.fetch;
  let fail!: () => void, calls = 0;
  globalThis.fetch = (async (input: string, init?: RequestInit) => {
    if (!String(input).endsWith("/roles") || ++calls > 1) return discord(input, init);
    return new Promise<Response>((_ok, no) => { fail = () => no(new DOMException("The operation timed out.", "TimeoutError")); });
  }) as typeof fetch;
  const slow = isLeagueAdmin(who);
  assert.equal(await isLeagueAdmin(who), true);
  fail();
  assert.equal(await slow, true);
  assert.equal(notAdmin(who), NOT_ADMIN);
});

test("the league lock outlasts the interactions route", async () => {
  const w = discordWorld();
  w.settings().lock_gameChannels = new Date(Date.now() - 10.5 * 60_000).toISOString();
  assert.equal(await withLeagueLock(w.id, "gameChannels", "busy", async () => "ran"), "busy");
});

// ---------- reads that fail aren't "nothing there" ----------

const command = (w: ReturnType<typeof discordWorld>, name: string, options: { name: string; value: unknown }[] = []) =>
  ({ type: 2, application_id: "app", token: "t", guild_id: w.guild, data: { name, options }, member: { roles: ["role-admin"], user: { id: `discord-${w.id}`, username: "admin" } } }) as unknown as Interaction;
const failRead = (w: ReturnType<typeof discordWorld>, table: string) => { w.db.hooks.fail = (op) => (op.table === table && op.kind === "select" ? { message: "read failed" } : null); };

test("/prizerules: a wallet read that fails saves nothing", async () => {
  const w = discordWorld({ settings: { tickets: { mode: "prize" } } });
  failRead(w, "market_wallets");
  const r = await runCommand(command(w, "prizerules", [{ name: "weekly", value: 2000 }]), "https://example.test");
  assert.equal(r.content, "Couldn't save that. Try again.");
  assert.equal(w.settings().prizeRules, undefined);
  assert.equal(w.settings().prizeWeekStart, undefined);
});

test("/prizerules: a league with nothing synced can set rules; data that can't be read refuses", async () => {
  const set = (w: ReturnType<typeof discordWorld>) => runCommand(command(w, "prizerules", [{ name: "weekly", value: 2000 }]), "https://example.test");
  const fresh = discordWorld({ settings: { tickets: { mode: "prize" } } });
  fs.rmSync(path.join(process.env.LOCAL_LEAGUE_DATA!, `${fresh.slug}.json`));
  assert.match((await set(fresh)).content!, /changed the Option B prize rules/);
  assert.equal((fresh.settings().prizeRules as { start: number }).start, 2000);
  const broken = discordWorld({ settings: { tickets: { mode: "prize" } } });
  fs.writeFileSync(path.join(process.env.LOCAL_LEAGUE_DATA!, `${broken.slug}.json`), "{");
  assert.equal((await set(broken)).content, "Couldn't save that. Try again.");
  assert.equal(broken.settings().prizeRules, undefined);
});

test("/bets and /balance: a failed read isn't 'no open bets'", async () => {
  const w = discordWorld({ settings: { tickets: { mode: "prize" } } });
  w.db.users.push({ id: `user-${w.id}`, app_metadata: { discord_id: `discord-${w.id}` } });
  failRead(w, "market_positions");
  for (const name of ["bets", "balance"]) {
    const r = await runCommand(command(w, name), "https://example.test");
    assert.equal(r.content, "Couldn't read your bets right now. Try again in a minute.", name);
  }
});

test("repost voids: a log that can't be read throws", async () => {
  const w = discordWorld();
  failRead(w, "market_trade_voids");
  await assert.rejects(repostVoids(w.id, 1), /read failed/);
});

test("activity payouts: a linked-account lookup that fails isn't 'not linked'", async () => {
  const w = discordWorld({ tables: { league_members: [{ league_id: "x", user_id: "u1" }], ea_connections: [{ id: 1, user_id: "u1", persona_name: "Tag" }] } });
  w.db.tables.league_members[0].league_id = w.id;
  w.db.hooks.user = () => ({ data: { user: null }, error: { message: "auth is down" } });
  await assert.rejects(realDeps.members(w.id), /auth is down/);
});

// ---------- verified kickoff ----------

test("verifykickoff: a failed count isn't 'no bets'", async () => {
  const w = discordWorld();
  const d = (await getLeagueData(w.slug))!;
  failRead(w, "market_trades");
  const r = await verifyKickoff({ leagueId: w.id, season: 2027, d, book: marketBook(d), gameId: 3, kickoff: new Date(), tickets: false, by: { kind: "site", id: "a", name: "admin" } });
  assert.equal(r.ok, false);
  assert.match(r.ok ? "" : r.error, /couldn't be counted/);
  assert.equal(!r.ok && r.recorded, true);
});

test("verifykickoff: late bets that can't be read after the kickoff is recorded are a warning, not a throw", async () => {
  const w = discordWorld();
  const d = (await getLeagueData(w.slug))!;
  const book = marketBook(d);
  w.db.hooks.fail = (op) => {
    // only once the kickoff is on file: the reads before it (settling) still work
    return op.table === "market_trades" && op.kind === "select" && w.db.tables.market_game_close?.length ? { message: "read failed" } : null;
  };
  const r = await verifyKickoff({ leagueId: w.id, season: 2027, d, book, gameId: 1, kickoff: new Date(Date.now() - DAY), tickets: false, by: { kind: "site", id: "a", name: "admin" } });
  assert.equal(!r.ok && r.recorded, true);
  assert.match(r.ok ? "" : r.error, /couldn't be read, so none were voided/);
});

test("/verifykickoff: a kickoff recorded with a warning still refreshes the game's post", async (t) => {
  const w = discordWorld();
  const ch = w.discord.add({ name: "panthers-at-steelers" });
  w.settings().gameChannels = { weeks: { "2027:1:1": { categoryId: "cat", name: "2027 - Week 2", games: { 3: { channelId: ch, messageId: "m" } } } } } satisfies GameChannels;
  await getLeagueData(w.slug); // cached before local mode is switched off
  failRead(w, "market_trades");
  // /verifykickoff needs betting switched on, which local mode never is
  const before = { ...process.env };
  t.after(() => { process.env = before; });
  process.env = { ...before, NEXT_PUBLIC_SUPABASE_URL: "http://stand-in.invalid", NEXT_PUBLIC_SUPABASE_ANON_KEY: "stand-in", SUPABASE_SERVICE_ROLE_KEY: "stand-in" };
  delete process.env.LOCAL_LEAGUE_DATA;
  const r = await runCommand(command(w, "verifykickoff", [{ name: "team", value: "PIT" }, { name: "time", value: "1h ago" }]), "https://example.test");
  assert.match(r.content!, /couldn't be counted/);
  const edits = () => w.discord.sent("PATCH", new RegExp(`^/channels/${ch}/messages/m$`)).length;
  for (let k = 0; k < 100 && !edits(); k++) await new Promise((ok) => setTimeout(ok, 50));
  assert.equal(edits(), 1);
});

test("verifykickoff: an error partway still announces what was voided", async () => {
  const w = discordWorld({ settings: { marketChannels: { txChannelId: "tx" } } });
  const d = (await getLeagueData(w.slug))!;
  // game 1 was won by the Panthers, the home side
  const book = marketBook(d);
  const trade = (id: number) => ({ id, league_id: w.id, season: 2027, user_id: `u${id}`, market_key: "game-1", outcome_id: "1", side: "yes", kind: "buy", qty: 10, amount: 5, created_at: new Date().toISOString() });
  w.db.tables.market_trades = [trade(1), trade(2)];
  w.db.hooks.rpc = (name, args) => (name !== "market_void_trade" ? { data: null, error: null } : args.p_trade === 1 ? { data: "ok", error: null } : { data: null, error: { message: "boom" } });
  const r = await verifyKickoff({ leagueId: w.id, season: 2027, d, book, gameId: 1, kickoff: new Date(Date.now() - DAY), tickets: false, by: { kind: "site", id: "a", name: "admin" } });
  assert.match(r.ok ? "" : r.error, /1 bet was voided, then: boom/);
  assert.equal(w.discord.sent("POST", /^\/channels\/tx\/messages$/).length, 1);
});
