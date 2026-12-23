// The bot mustn't lose state or report success after a failed save: trades, /set, box scores, game channels, activity,
// admin checks, /prizerules and the "couldn't read it" replies. Fakes only (tests/fixtures/discordWorld.ts).
import { test } from "node:test";
import assert from "node:assert/strict";
import React from "react";
import { discordWorld, json, smallLeague, type Row } from "./fixtures/discordWorld";
import { getLeagueData } from "../src/lib/league/load";
import { sources } from "../src/lib/discord/pictures";
import { postTradeProposal, tradeVote, type TradeChannels, type TradeProposal } from "../src/lib/discord/tradeChannels";
import { removeForce, setForce } from "../src/lib/discord/forceResult";
import { _test, activityAdminRun, syncActivity, type ActivityState } from "../src/lib/discord/activity";
import { gameChannelFinals } from "../src/lib/discord/gameFinals";
import { removeGameChannels, syncGameChannels, type GameChannels } from "../src/lib/discord/gameChannels";
import { isLeagueAdmin } from "../src/lib/discord/admin";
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
  const tap = () => tradeVote({
    guild_id: x.guild, data: { custom_id: `tv|${x.slug}|p1|y` }, member: { roles: ["role-admin"], user: { id: "voter", username: "voter" } }, message: { id: "m0", embeds: [{}] },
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

test("activity: a wrap-up Discord refuses (or never answers) isn't marked posted, and goes up next time", async () => {
  for (const how of ["refused", "timeout"]) {
    const x = tracked();
    x.discord.on = (m, _p, body) => (m === "POST" && wrapUp(body) ? (how === "timeout" ? "throw" : json({}, 500)) : undefined);
    assert.match(await syncActivity(x.slug), /couldn't be posted/, how);
    assert.deepEqual(x.st().wrapped, [], how);
    assert.equal(x.st().games["2"], undefined, "the miss counts once the wrap-up is up");
    x.discord.on = undefined;
    assert.match(await syncActivity(x.slug), /wrapped up \(0 forced, 1 missed\)/, how);
    assert.deepEqual(x.st().wrapped, ["1:0"], how);
    assert.equal(x.st().games["2"].how, "missed", how);
  }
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
