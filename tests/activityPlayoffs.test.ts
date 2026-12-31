// "Playoff games count for activity" (leagues.settings.activityPlayoffs, switched on the admin panel's Activity tab). Off, a playoff
// game is neither played nor missed anywhere, but stays recorded, so every order of the steps has to come out right: the switch
// flipped before or after a playoff game is played, forced or wrapped up, around the season rollover, and around a payment.
// The tracker runs on fixtures/discordWorld.ts (the real sync, /set update and Admin -> Activity actions), the money on
// fixtures/payoutWorld.ts. Every league, name and account is made up; no network, no database.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import React from "react";
import { discordWorld, smallLeague, type Row } from "./fixtures/discordWorld";
import { league, state, team, world } from "./fixtures/payoutWorld";
import { _test, activityAfterForce, activityChannelsCmd, freeEntries, keepSeason, playoffsCount, readActivity, safeFreeLedger, seasonUsers, seasonWeeks, syncActivity, weekResults, type ActivityState } from "../src/lib/discord/activity";
import { activityAdminAction, activityAdminData } from "../src/lib/discord/activityAdmin";
import { postPayouts, realDeps } from "../src/lib/activityPayouts/api";
import { forgetLeagueData } from "../src/lib/league/load";
import type { LeagueData } from "../src/lib/league/types";

(globalThis as { React?: unknown }).React = React; // the pictures are .tsx

// ---------- the tracker's league ----------

type Game = { final?: boolean; forced?: { kind: "win" | "sim"; team?: number; by: string; at: string } };
/** Week index 17 is the last regular season week, 18 the first playoff week. Game 1 (LA @ CAR) was played and game 2 (MIA @ PIT)
 *  wasn't; in the playoffs game 3 (PIT @ CAR) and game 4 (MIA @ LA) are as given. */
function data(week: number, o: { g3?: Game; g4?: Game; year?: number; stage?: number } = {}): LeagueData {
  const base = smallLeague();
  const game = (id: number, w: number, away: number, home: number, g: Game = {}) =>
    ({ id, stage: 1, week: w, away, home, as: g.final ? 17 : 0, hs: g.final ? 21 : 0, final: Boolean(g.final), simmed: g.final ? false : null, gotw: false, ...(g.forced ? { forced: g.forced } : {}) });
  const stage = o.stage ?? 1;
  return {
    ...base, pulledAt: `2027-12-${10 + week}T00:00:00.000Z`,
    season: { year: o.year ?? 2027, stage, week, title: stage === 2 ? "Offseason" : `Week ${week + 1}`, secsSinceAdvance: null },
    games: [game(1, 17, 2, 1, { final: true }), game(2, 17, 4, 3), game(3, 18, 3, 1, o.g3), game(4, 18, 4, 2, o.g4)],
  } as LeagueData;
}
const force = { kind: "sim" as const, by: "Commish", at: "2027-12-28T00:00:00.000Z" };

function tracked(first: LeagueData = data(18), settings: Row = {}) {
  const w = discordWorld({ data: first, settings });
  const [week, season, cycle] = ["activity-tracker-week", "activity-tracker-season", "activity-tracker-cycle"].map((name) => w.discord.add({ name }));
  w.settings().activity = { lock: 2, categoryId: "cat", channelId: week, seasonChannelId: season, cycleChannelId: cycle, totalsMessageId: "totals", season: 2027, start: "1:17", games: {}, wrapped: [] } satisfies ActivityState;
  let now = first;
  const use = (next: LeagueData) => {
    now = next;
    fs.writeFileSync(path.join(process.env.LOCAL_LEAGUE_DATA!, `${w.slug}.json`), JSON.stringify(next));
    forgetLeagueData(w.slug);
  };
  const act = async (b: Row) => {
    const r = await activityAdminAction(w.slug, "Commish", b);
    assert.equal(r.ok, true, r.text);
    return r.text;
  };
  /** The state as the tracker reads it, the league's rule on it. */
  const st = () => readActivity(w.lg() as never)!;
  /** [played, missed] by user. */
  const totals = () => Object.fromEntries([..._test.totals(now, st())].map(([k, e]) => [k, [e.p, e.m]]));
  /** The same from the season chart's rows. */
  const chart = () => Object.fromEntries(_test.seasonRows(now, st()).map((r) => [r.user, [r.played, r.missed]]));
  const texts = (channel: string) => w.discord.sent("POST", new RegExp(`/channels/${channel}/messages$`)).map((c) => JSON.stringify(c.body));
  const embeds = () => [...texts(week), ...w.discord.sent("PATCH", new RegExp(`/channels/${week}/messages/`)).map((c) => JSON.stringify(c.body))];
  return {
    ...w, use, act, st, totals, chart, data: () => now, sync: () => syncActivity(w.slug),
    off: () => act({ op: "playoffs", on: false }), on: () => act({ op: "playoffs", on: true }),
    posts: () => texts(week), weekSaid: embeds, seasonPosts: () => texts(season), channels: { week, season, cycle },
    /** Drops what's been sent so far, so the next look is at what came after. */
    clear: () => { w.discord.calls.length = 0; },
  };
}

/** After game 3 is played in the first playoff week, and after that week is wrapped up (game 4 never played). */
const played = () => data(18, { g3: { final: true } });
const advanced = () => data(19, { g3: { final: true } });

const ON_TOTALS = { user1: [2, 0], user2: [1, 1], user3: [1, 1], user4: [0, 2] };
const OFF_TOTALS = { user1: [1, 0], user2: [1, 0], user3: [0, 1], user4: [0, 1] };

/** The regular season week wrapped up, then a playoff game played and its week wrapped up, all with playoffs as they are. */
async function season(x: ReturnType<typeof tracked>) {
  await x.sync();
  x.use(played());
  await x.sync();
  x.use(advanced());
  await x.sync();
}

// ---------- the switch ----------

test("the switch is on unless the league's setting is exactly false", () => {
  for (const settings of [null, undefined, {}, { activityPlayoffs: true }, { activityPlayoffs: "false" }, { activityPlayoffs: 0 }, { activityPlayoffs: null }]) {
    assert.equal(playoffsCount(settings), true, JSON.stringify(settings));
  }
  assert.equal(playoffsCount({ activityPlayoffs: false }), false);
});

test("on (the default): playoff games count, post and caption as before, and nothing new is saved", async () => {
  const x = tracked();
  await season(x);
  assert.deepEqual(x.totals(), ON_TOTALS);
  assert.deepEqual(x.chart(), ON_TOTALS);
  assert.match(x.posts().join(), /PIT \(user3\)/);
  assert.match(x.posts().join(), /Week 19: activity wrap-up/);
  assert.match(x.seasonPosts().join(), /\(regular season and playoffs; preseason doesn't count\)/);
  assert.equal("activityPlayoffs" in x.settings(), false);
  assert.equal("playoffsOff" in (x.settings().activity as Row), false);
});

test("a stale rule saved on the state by another writer is ignored: the setting decides", () => {
  const stored = { ...state([]), playoffsOff: true };
  assert.equal(readActivity({ settings: { activity: stored } } as never)!.playoffsOff, undefined);
  assert.equal(stored.playoffsOff, true, "the cached settings aren't changed");
  assert.equal(readActivity({ settings: { activity: state([]), activityPlayoffs: false } } as never)!.playoffsOff, true);
});

test("switching is saved outside the activity state, logged with who and when, and never saved on the state", async () => {
  const x = tracked();
  await x.sync();
  await x.off();
  assert.equal(x.settings().activityPlayoffs, false);
  const st = x.settings().activity as ActivityState;
  assert.equal("playoffsOff" in st, false);
  assert.equal(st.admin!.log![0].by, "Commish");
  assert.ok(Date.parse(st.admin!.log![0].at));
  assert.match(st.admin!.log![0].text, /don't count/);
  assert.match(x.posts().join(), /Commish\*\* \(site admin\): Playoff games \*\*don't count\*\*/);
  await x.on();
  assert.equal("activityPlayoffs" in x.settings(), false);
  assert.match((x.settings().activity as ActivityState).admin!.log![0].text, /\*\*count\*\* for activity again/);
});

test("a switch that changes nothing, or says nothing, is refused; a failed save changes nothing", async (t) => {
  t.mock.method(console, "error", () => {});
  const x = tracked();
  await x.sync();
  for (const on of [true, "false", undefined]) assert.equal((await activityAdminAction(x.slug, "Commish", { op: "playoffs", on })).ok, false, String(on));
  assert.equal("activityPlayoffs" in x.settings(), false);
  x.failSave(x.changes("activityPlayoffs"));
  const r = await activityAdminAction(x.slug, "Commish", { op: "playoffs", on: false });
  assert.equal(r.ok, false);
  assert.match(r.text, /Nothing was changed/);
  assert.equal("activityPlayoffs" in x.settings(), false);
});

test("switching redraws the charts, updates the totals message and the season channel's topic, with nothing to recount", async () => {
  const x = tracked();
  await season(x);
  x.clear();
  await x.off();
  assert.match(x.seasonPosts().join(), /\(regular season only; playoffs and preseason don't count\)/);
  const totals = x.discord.sent("PATCH", new RegExp(`/channels/${x.channels.week}/messages/totals$`));
  assert.match(JSON.stringify(totals[0].body), /\(CAR\): 1 played · 0 missed/);
  assert.match(x.discord.channels.find((c) => c.id === x.channels.season)!["topic" as "name"], /\(regular season only\)/);
  x.clear();
  await x.on();
  assert.match(x.seasonPosts().join(), /\(regular season and playoffs; preseason doesn't count\)/);
  assert.match(x.discord.channels.find((c) => c.id === x.channels.season)!["topic" as "name"], /\(regular season \+ playoffs\)/);
});

test("a topic Discord won't take doesn't stop the switch", async (t) => {
  t.mock.method(console, "error", () => {});
  const x = tracked();
  await x.sync();
  x.discord.on = (method, p) => (method === "PATCH" && p === `/channels/${x.channels.season}` ? "throw" : undefined);
  await x.off();
  assert.equal(x.settings().activityPlayoffs, false);
  assert.match(x.seasonPosts().join(), /regular season only/);
});

// ---------- off, then the playoffs ----------

test("off before the playoffs: a playoff game played is recorded but not posted or counted", async () => {
  const x = tracked();
  await x.sync();
  await x.off();
  x.clear();
  x.use(played());
  assert.equal(await x.sync(), "Activity: nothing new.");
  assert.deepEqual(x.posts(), []);
  assert.ok(x.st().games["3"], "kept for switching back on");
  assert.deepEqual(x.totals(), OFF_TOTALS);
  assert.deepEqual(x.chart(), OFF_TOTALS);
});

test("off before the advance: no wrap-up post, no unknown flag, no miss; the week is wrapped", async () => {
  const x = tracked();
  await x.sync();
  await x.off();
  x.use(played());
  await x.sync();
  x.clear();
  x.use(advanced());
  assert.equal(await x.sync(), "Activity: nothing new.");
  assert.doesNotMatch(x.weekSaid().join(), /wrap-up|not played|Not counted/);
  assert.deepEqual(x.st().wrapped, ["1:17", "1:18"]);
  assert.deepEqual(x.totals(), OFF_TOTALS);
  assert.deepEqual(x.chart(), OFF_TOTALS);
  // wrapped while off, then on: it counts
  await x.on();
  assert.deepEqual(x.totals(), ON_TOTALS);
  assert.deepEqual(x.chart(), ON_TOTALS);
});

test("played on, then off, then on: the recorded games drop out and come back exactly", async () => {
  const x = tracked();
  await x.sync();
  x.use(played());
  await x.sync();
  const games = structuredClone(x.st().games);
  await x.off();
  assert.deepEqual(x.totals(), OFF_TOTALS);
  assert.deepEqual(x.st().games, games);
  x.use(advanced());
  await x.sync();
  await x.on();
  assert.deepEqual(x.totals(), ON_TOTALS);
});

test("wrapped up on, then off, then on: the playoff misses drop out and come back", async () => {
  const x = tracked();
  await season(x);
  await x.off();
  assert.deepEqual(x.totals(), OFF_TOTALS);
  assert.deepEqual(x.chart(), OFF_TOTALS);
  await x.on();
  assert.deepEqual(x.totals(), ON_TOTALS);
});

test("switched off after the advance but before a sync records it: the switch's own run wraps the week up silently", async () => {
  const x = tracked();
  await x.sync();
  x.use(played());
  await x.sync();
  x.use(advanced());
  x.clear();
  await x.off();
  assert.deepEqual(x.st().wrapped, ["1:17", "1:18"]);
  assert.doesNotMatch(x.weekSaid().join(), /wrap-up/);
  assert.deepEqual(x.totals(), OFF_TOTALS);
});

test("a regular season wrap-up is posted and counted as ever while off", async () => {
  const x = tracked(data(17), { activityPlayoffs: false });
  await x.sync();
  x.use(data(18));
  await x.sync();
  assert.match(x.posts().join(), /Week 18: activity wrap-up/);
  assert.deepEqual(x.totals(), OFF_TOTALS);
});

// ---------- /set and Admin -> Activity fixes ----------

test("off: /set on a playoff game says it doesn't count, before and after the advance, and the record follows it", async () => {
  const x = tracked();
  await x.sync();
  await x.off();
  x.use(data(18, { g4: { forced: force } }));
  assert.match(await activityAfterForce(x.slug, 4), /Playoff games don't count/);
  x.use(data(19, { g4: { forced: force } }));
  await x.sync();
  assert.equal(x.st().games["4"].how, "forced");
  x.clear();
  // forced again after the wrap-up: the record follows, nothing is posted
  x.use(data(19, { g4: { forced: { ...force, kind: "win", team: 4 } } }));
  assert.match(await activityAfterForce(x.slug, 4), /Playoff games don't count/);
  assert.deepEqual([x.st().games["4"].by["4"].s, x.st().games["4"].by["2"].s], ["P", "M"]);
  assert.match(await activityAfterForce(x.slug, 4), /Playoff games don't count/, "nothing to change says the same");
  assert.deepEqual(x.discord.calls.filter((c) => c.method !== "GET"), []);
  assert.deepEqual(x.totals(), OFF_TOTALS);
  await x.on();
  assert.deepEqual(x.totals().user4, [1, 1]);
});

test("/set forced with playoffs on, then switched off and on: the force counts only while on", async () => {
  const x = tracked();
  await x.sync();
  x.use(data(19, { g4: { forced: { ...force, kind: "win", team: 4 } } }));
  await x.sync();
  const on = x.totals();
  await x.off();
  assert.deepEqual(x.totals(), OFF_TOTALS);
  await x.on();
  assert.deepEqual(x.totals(), on);
});

test("off: a force taken off after the wrap-up is recounted at the next sync without a post", async () => {
  const x = tracked();
  await x.sync();
  x.use(data(19, { g4: { forced: { ...force, kind: "win", team: 4 } } }));
  await x.sync();
  await x.off();
  x.clear();
  x.use(data(19, { g4: { forced: force } }));
  assert.equal(await x.sync(), "Activity: nothing new.");
  assert.equal(x.st().games["4"].by["4"].s, "M");
  assert.doesNotMatch(x.weekSaid().join(), /Recounted/);
});

test("off: an admin's fix on a playoff game is kept, says it changes no count, and the panel shows it as not counted", async () => {
  const x = tracked();
  await season(x);
  await x.off();
  x.clear();
  assert.match(await x.act({ op: "fix", game: 4, team: "LA", s: "P" }), /changes no count/);
  assert.doesNotMatch(x.weekSaid().join(), /Recounted/);
  assert.deepEqual(x.totals(), OFF_TOTALS);
  const panel = (await activityAdminData(x.slug))!;
  assert.equal(panel.playoffs, false);
  assert.deepEqual(panel.games.find((g) => g.id === 4)!.sides.map((s) => s.s), [null, null]);
  assert.deepEqual(panel.games.find((g) => g.id === 2)!.sides.map((s) => s.s), ["M", "M"], "a regular season game still shows");
  assert.doesNotMatch(await x.act({ op: "fix", game: 2, team: "PIT", s: "M" }), /changes no count/);
  await x.on();
  assert.deepEqual(x.totals().user2, [2, 0]);
  assert.equal((await activityAdminData(x.slug))!.playoffs, true);
});

test("a playoff wrap-up Discord didn't take isn't tried again once switched off", async (t) => {
  t.mock.method(console, "error", () => {});
  const x = tracked();
  await x.sync();
  x.discord.on = (method, p, body) => (method === "POST" && p === `/channels/${x.channels.week}/messages` && JSON.stringify(body).includes("wrap-up") ? new Response("{}", { status: 500 }) : undefined);
  x.use(advanced());
  await x.sync();
  assert.equal(x.st().unsent!.length, 1);
  x.discord.on = undefined;
  x.clear();
  await x.off();
  assert.doesNotMatch(x.weekSaid().join(), /wrap-up/);
  assert.equal(x.st().unsent, undefined);
});

// ---------- the season rollover ----------

/** The next season's first sync: nothing played yet, so nothing new is counted. */
async function rollOver(x: ReturnType<typeof tracked>) {
  const next = data(0, { year: 2028 });
  x.use({ ...next, games: next.games.map((g) => ({ ...g, week: g.week - 17, final: false, simmed: null })) });
  await x.sync();
  assert.equal((x.settings().activity as ActivityState).season, 2028);
}
const kept = (x: ReturnType<typeof tracked>) => [x.st().history!["2027"], x.st().historyPlayoffMisses?.["2027"]];
const regular = (x: ReturnType<typeof tracked>) => Object.fromEntries(freeEntries(x.st(), x.data()).filter((e) => e.year === 2027).map((e) => [e.key, e.misses]));

test("rollover while off: the kept season has no playoff games, and switching on later doesn't change it", async () => {
  const x = tracked();
  await season(x);
  await x.off();
  assert.deepEqual(regular(x), { user1: 0, user2: 0, user3: 1, user4: 1 }, "no playoff miss is taken off twice");
  await rollOver(x);
  const history = { user1: [1, 0], user2: [1, 0], user3: [0, 1], user4: [0, 1] };
  assert.deepEqual(kept(x), [history, undefined]);
  await x.on();
  assert.deepEqual(kept(x), [history, undefined]);
  assert.deepEqual(regular(x), { user1: 0, user2: 0, user3: 1, user4: 1 });
});

test("rollover while on, then off: the kept season stays as recorded", async () => {
  const x = tracked();
  await season(x);
  await rollOver(x);
  const before = structuredClone(kept(x));
  assert.deepEqual(before, [ON_TOTALS, { user2: 1, user4: 1 }]);
  await x.off();
  assert.deepEqual(kept(x), before);
  assert.deepEqual(seasonUsers(x.st(), x.data(), 2027).map((u) => [u.key, u.missed]).sort(), [["user1", 0], ["user2", 1], ["user3", 1], ["user4", 2]]);
  assert.deepEqual(regular(x), { user1: 0, user2: 0, user3: 1, user4: 1 });
});

test("off and nothing but playoff games counted: it isn't kept as a season, and the all-seasons chart has no column for it", () => {
  const st = state([{ 1: ["Alpha", "M"] }]);
  Object.values(st.games)[0].wk = "1:18";
  st.playoffsOff = true;
  const d = league({}, [team(1, "AAA", "Alpha")]);
  assert.deepEqual(_test.cycleRows(d, st).labels, []);
  assert.equal(keepSeason(st, d), false);
  assert.equal(st.history, undefined);
});

// ---------- free misses, the streak and the weekly bonuses ----------

/** 2027, over: all 18 regular weeks, Alpha missing `regular` of them, then one playoff week he missed; Bravo played all. */
function year(regular = 0) {
  const st = state(Array.from({ length: 19 }, (_, w) => ({ 1: ["Alpha", w < regular || w === 18 ? "M" : "P"] as [string, "P" | "M"], 2: ["Bravo", "P"] as [string, "P" | "M"] })));
  st.seed = { seasons: ["Season 1"], gamesPerSeason: 17, rows: ["Alpha", "Bravo"].map((name, k) => ({ name, team: k ? "BBB" : "AAA", ea: name, misses: [0] })) };
  return st;
}

test("free misses cover the same regular season misses either way, and never a playoff one", () => {
  const st = year(1);
  st.admin = { freeMisses: [{ person: "alpha", name: "Alpha", count: 3, label: "Vibes Wheel", season: 2027, onward: true, at: "2027-01-01T00:00:00.000Z", by: "Commish" }] };
  const look = () => {
    const ledger = safeFreeLedger(st, league(), [], []).ledger!;
    return [ledger.freeFor(2027, ["alpha"]), ledger.grants[0].left];
  };
  assert.deepEqual(look(), [1, 2]);
  st.playoffsOff = true;
  assert.deepEqual(look(), [1, 2]);
});

test("weekly bonuses are regular season only either way", () => {
  const st = year();
  const on = weekResults(st, 2027);
  st.playoffsOff = true;
  assert.deepEqual(weekResults(st, 2027), on);
});

test("off: a team only run in the playoffs isn't counted as theirs for the season's weeks", () => {
  const st = state([{ 1: ["Alpha", "P"] }, { 3: ["Alpha", "P"] }]);
  Object.values(st.games)[1].wk = "1:18";
  const d = league({}, [team(1, "AAA", "Alpha"), team(3, "CCC", "")]);
  // CCC's byes can't be told (no schedule), so running it makes them unsure
  st.byes = { year: 2027, teams: { "1": 0 } };
  assert.deepEqual(seasonWeeks(st, d, 2027)!.users.alpha, [1, 1]);
  st.playoffsOff = true;
  assert.deepEqual(seasonWeeks(st, d, 2027)!.users.alpha, [1, 0]);
});

test("off: a playoff game doesn't say which account played under a team's name", () => {
  const st = state([{ 1: ["first", "P"] }, { 1: ["second", "P"] }]);
  Object.values(st.games)[1].wk = "1:18";
  st.seed = { seasons: [], gamesPerSeason: 17, rows: [], teamNames: { AAA: "Quill" } };
  const d = league({}, [team(1, "AAA", "first")]);
  assert.deepEqual(seasonUsers(st, d, 2027)[0].tags, [], "two accounts: it can't be told");
  st.playoffsOff = true;
  assert.deepEqual(seasonUsers(st, d, 2027)[0].tags, ["first"]);
});

// ---------- money ----------

const RATES = { base: 100_000, perMiss: 15_000 };
/** Alpha misses one regular season week and both playoff weeks: 55,000 with playoffs, 85,000 without. */
function money(o: { off?: boolean; settings?: Record<string, unknown>; st?: ActivityState; d?: LeagueData } = {}) {
  const st = o.st ?? state([{ 1: ["Alpha", "M"] }, { 1: ["Alpha", "M"] }, { 1: ["Alpha", "M"] }]);
  if (!o.st) Object.values(st.games).forEach((g, i) => { g.wk = `1:${17 + i}`; });
  if (!o.st) st.wrapped = ["1:17", "1:18", "1:19"];
  const x = world({ st, d: o.d, settings: { activityPayout: RATES, ...(o.off ? { activityPlayoffs: false } : {}), ...o.settings } });
  // as the site reads it: the league's rule on the state (realDeps.league is checked below)
  x.deps.league = async () => ({ st: readActivity({ settings: { ...x.w.settings, activity: x.w.st } } as never), d: x.w.d, settings: x.w.settings, confirmed: true });
  const flip = (on: boolean) => { x.w.settings = { ...x.w.settings, activityPlayoffs: on }; };
  const send = (kind: string, expect: number, season = 2027) => postPayouts("tst", { op: "pay", season, key: "alpha", kind, expect }, x.deps);
  const sent = () => x.w.calls.map((c) => c.amount);
  const look = async () => { const r = (await x.view(2027)).rows.find((v) => v.key === "alpha")!; return [r.misses, r.payout, r.paid, r.difference]; };
  return { ...x, flip, send, sent, look };
}
/** Every way to ask for more, none of which may send any. */
async function refuses(x: ReturnType<typeof money>, what: string) {
  const had = x.w.calls.length;
  for (const [kind, expect] of [["pay", 55_000], ["pay", 85_000], ["difference", 30_000], ["difference", -30_000], ["bonus", 10_000]] as const) {
    assert.equal((await x.send(kind, expect)).status, 409, `${what}: ${kind} ${expect}`);
  }
  assert.equal(x.w.calls.length, had, what);
}

test("the site's payout tab reads the rule from the league's settings", async () => {
  const w = discordWorld({ settings: { activity: state([]), activityPlayoffs: false } });
  assert.equal((await realDeps.league(w.slug)).st!.playoffsOff, true);
});

test("not paid yet: the switch changes what's owed, and the tab says which way it is", async () => {
  const x = money();
  assert.equal((await x.view()).playoffs, true);
  assert.deepEqual(await x.look(), [3, 55_000, 0, 0]);
  x.flip(false);
  assert.equal((await x.view()).playoffs, false);
  assert.deepEqual(await x.look(), [1, 85_000, 0, 0]);
});

// the same as an admin fixing those playoff misses to played: the difference, once, and never the payout again
test("paid, then off: only the playoff misses' difference can be sent, once, whatever is flipped afterwards", async () => {
  const x = money();
  assert.equal((await x.pay("alpha", 55_000)).status, 200);
  x.flip(false);
  assert.deepEqual(await x.look(), [1, 85_000, 55_000, 30_000]);
  assert.equal((await x.send("pay", 85_000)).status, 409);
  assert.equal((await x.send("difference", 30_000)).status, 200);
  await refuses(x, "difference sent");
  x.flip(true);
  assert.deepEqual(await x.look(), [3, 55_000, 85_000, -30_000]);
  await refuses(x, "switched back on");
  x.flip(false);
  assert.deepEqual(await x.look(), [1, 85_000, 85_000, 0]);
  await refuses(x, "switched off again");
  assert.deepEqual(x.sent(), [55_000, 30_000]);
});

test("paid while off, then on: nothing more can be sent, then or back off", async () => {
  const x = money({ off: true });
  assert.equal((await x.pay("alpha", 85_000)).status, 200);
  x.flip(true);
  assert.deepEqual(await x.look(), [3, 55_000, 85_000, -30_000]);
  await refuses(x, "on after paying");
  x.flip(false);
  assert.deepEqual(await x.look(), [1, 85_000, 85_000, 0]);
  await refuses(x, "off again");
  assert.deepEqual(x.sent(), [85_000]);
});

test("paid and rolled over while on: switching off changes nothing for that season", async () => {
  const x = money();
  await x.pay("alpha", 55_000);
  keepSeason(x.w.st, x.w.d);
  Object.assign(x.w.st, { season: 2028, games: {}, wrapped: [] });
  x.w.d = league({ year: 2028, stage: 1, week: 0 });
  x.flip(false);
  assert.deepEqual(await x.look(), [3, 55_000, 55_000, 0]);
  await refuses(x, "kept season");
  assert.deepEqual(x.sent(), [55_000]);
});

test("off: a season still can't be paid until its playoffs are done", async () => {
  const x = money({ off: true, d: league({ stage: 1, week: 19 }) });
  const v = await x.view();
  assert.equal(v.payable, false);
  assert.ok(v.rows.every((r) => r.status === "projected" && !r.canPay));
  assert.equal((await x.pay("alpha", 85_000)).status, 409);
});

test("a playoff miss spoils a No Miss streak only while playoffs count", async () => {
  const x = money({ st: year(), settings: { activityStreakBonus: { on: true } } });
  let r = await x.row("Alpha");
  assert.deepEqual([r.streak, r.bonus, r.payout], [0, 0, 85_000]);
  x.flip(false);
  r = await x.row("Alpha");
  assert.deepEqual([r.streak, r.bonus, r.payout], [2, 10_000, 110_000]);
});

// ---------- channels ----------

test("/activitychannels Remove keeps the switch, and the new channels and counts follow it", async () => {
  const x = tracked(played(), { activityPlayoffs: false });
  await activityChannelsCmd(x.slug, true);
  assert.equal(x.settings().activity, undefined);
  assert.equal(x.settings().activityPlayoffs, false);
  const said = await activityChannelsCmd(x.slug, false);
  assert.match(said, /preseason and playoff games never count/);
  const season = x.discord.channels.find((c) => c.name === "activity-tracker-season" && c.id !== x.channels.season)!;
  assert.match(season["topic" as "name"], /\(regular season only\)/);
  assert.equal("playoffsOff" in (x.settings().activity as Row), false);
  assert.deepEqual(x.totals(), {});
});

// ---------- between a step and the sync that records it ----------

test("switched off after a playoff game is played but before a sync records it: recorded by the switch's run, never posted", async () => {
  const x = tracked();
  await x.sync();
  x.use(played());
  x.clear();
  await x.off();
  assert.ok(x.st().games["3"]);
  assert.doesNotMatch(x.posts().join(), /PIT \(user3\)/);
  assert.deepEqual(x.totals(), OFF_TOTALS);
});

test("switched on after a playoff game played while off but before a sync records it: the switch's run posts and counts it", async () => {
  const x = tracked(data(18), { activityPlayoffs: false });
  await x.sync();
  x.use(played());
  x.clear();
  await x.on();
  assert.match(x.posts().join(), /PIT \(user3\)/);
  assert.deepEqual(x.totals().user1, [2, 0]);
});

// the season is kept by whichever run sees the new one first, under the switch as it is then
test("switched after the new season's data arrives but before a sync keeps the old one: it's kept the new way", async () => {
  const x = tracked();
  await season(x);
  const next = data(0, { year: 2028 });
  x.use({ ...next, games: next.games.map((g) => ({ ...g, week: g.week - 17, final: false, simmed: null })) });
  await x.off();
  assert.deepEqual(kept(x), [{ user1: [1, 0], user2: [1, 0], user3: [0, 1], user4: [0, 1] }, undefined]);
});

// switching off a paid season offers what an admin fixing that playoff miss to played would, and no more
test("paid with no streak bonus, then off: the same difference and bonus as an admin fix, each sent once", async () => {
  const streak = () => money({ st: year(), settings: { activityStreakBonus: { on: true } } });
  const x = streak(), fixed = streak();
  for (const w of [x, fixed]) assert.equal((await w.pay("alpha", 85_000)).status, 200);
  x.flip(false);
  fixed.w.st.games["118"].by["1"].s = "P";
  const offered = async (w: ReturnType<typeof money>) => {
    const r = await w.row("Alpha");
    return [r.payout, r.difference, r.canPayDifference, r.topUp, r.canTopUp];
  };
  assert.deepEqual(await offered(x), await offered(fixed));
  assert.deepEqual(await offered(x), [100_000, 15_000, true, 10_000, true]);
  assert.equal((await x.send("difference", 15_000)).status, 200);
  assert.equal((await x.send("bonus", 10_000)).status, 200);
  for (const on of [true, false]) {
    x.flip(on);
    for (const [kind, expect] of [["pay", 110_000], ["difference", 15_000], ["bonus", 10_000]] as const) assert.equal((await x.send(kind, expect)).status, 409, `${on} ${kind}`);
  }
  assert.deepEqual(x.sent(), [85_000, 15_000, 10_000]);
});
