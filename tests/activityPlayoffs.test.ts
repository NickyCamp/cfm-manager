// How playoff games count for activity (leagues.settings.activityPlayoffs, picked on the admin panel's Activity tab): games played
// and misses ("all"), misses only, games played only, or not at all ("none", the old off switch). What doesn't count stays recorded,
// so every order of the steps has to come out right: the choice changed before or after a playoff game is played, forced or wrapped
// up, around free misses, the season rollover and a payment.
// The tracker runs on fixtures/discordWorld.ts (the real sync, /set update and Admin -> Activity actions), the money on
// fixtures/payoutWorld.ts. Every league, name and account is made up; no network, no database.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import React from "react";
import { discordWorld, smallLeague, type Row } from "./fixtures/discordWorld";
import { league, member, state, team, world } from "./fixtures/payoutWorld";
import { _test, activityAfterForce, activityChannelsCmd, freeEntries, keepSeason, playoffChoice, readActivity, safeFreeLedger, seasonUsers, seasonWeeks, syncActivity, weekResults, type ActivityState } from "../src/lib/discord/activity";
import { activityAdminAction, activityAdminData } from "../src/lib/discord/activityAdmin";
import { setForce } from "../src/lib/discord/forceResult";
import { postPayouts, realDeps } from "../src/lib/activityPayouts/api";
import { forgetLeagueData } from "../src/lib/league/load";
import type { LeagueData } from "../src/lib/league/types";

(globalThis as { React?: unknown }).React = React; // the pictures are .tsx

// ---------- the tracker's league ----------

type Game = { final?: boolean; disconnect?: boolean; forced?: { kind: "win" | "sim"; team?: number; by: string; at: string } };
/** Week index 17 is the last regular season week, 18 the first playoff week. Game 1 (LA @ CAR) was played and game 2 (MIA @ PIT)
 *  wasn't; in the playoffs game 3 (PIT @ CAR) and game 4 (MIA @ LA) are as given. */
function data(week: number, o: { g2?: Game; g3?: Game; g4?: Game; year?: number; stage?: number } = {}): LeagueData {
  const base = smallLeague();
  const game = (id: number, w: number, away: number, home: number, g: Game = {}) =>
    ({ id, stage: 1, week: w, away, home, as: g.final ? 17 : 0, hs: g.final ? 21 : 0, final: Boolean(g.final), simmed: g.final ? false : null, gotw: false, ...(g.forced ? { forced: g.forced } : {}), ...(g.disconnect ? { disconnect: true } : {}) });
  const stage = o.stage ?? 1;
  return {
    ...base, pulledAt: `2027-12-${10 + week}T00:00:00.000Z`,
    season: { year: o.year ?? 2027, stage, week, title: stage === 2 ? "Offseason" : `Week ${week + 1}`, secsSinceAdvance: null },
    games: [game(1, 17, 2, 1, { final: true }), game(2, 17, 4, 3, o.g2), game(3, 18, 3, 1, o.g3), game(4, 18, 4, 2, o.g4)],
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
    off: () => act({ op: "playoffs", choice: "none" }), on: () => act({ op: "playoffs", choice: "all" }),
    choose: (choice: string) => act({ op: "playoffs", choice }),
    posts: () => texts(week), weekSaid: embeds, seasonPosts: () => texts(season), cyclePosts: () => texts(cycle), channels: { week, season, cycle },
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

test("the saved choice: an old league reads as it did, and only the two new values are new", () => {
  for (const settings of [null, undefined, {}, { activityPlayoffs: true }, { activityPlayoffs: "false" }, { activityPlayoffs: 0 }, { activityPlayoffs: null }, { activityPlayoffs: "none" }, { activityPlayoffs: "all" }]) {
    assert.equal(playoffChoice(settings), "all", JSON.stringify(settings));
  }
  assert.equal(playoffChoice({ activityPlayoffs: false }), "none");
  assert.equal(playoffChoice({ activityPlayoffs: "misses" }), "misses");
  assert.equal(playoffChoice({ activityPlayoffs: "played" }), "played");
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
  assert.equal("playoffRule" in (x.settings().activity as Row), false);
});

test("a stale rule saved on the state by another writer is ignored: the setting decides", () => {
  const stored = { ...state([]), playoffRule: "none" as const };
  assert.equal(readActivity({ settings: { activity: stored } } as never)!.playoffRule, undefined);
  assert.equal(stored.playoffRule, "none", "the cached settings aren't changed");
  assert.equal(readActivity({ settings: { activity: state([]), activityPlayoffs: false } } as never)!.playoffRule, "none");
});

test("switching is saved outside the activity state, logged with who and when, and never saved on the state", async () => {
  const x = tracked();
  await x.sync();
  await x.off();
  assert.equal(x.settings().activityPlayoffs, false);
  const st = x.settings().activity as ActivityState;
  assert.equal("playoffRule" in st, false);
  assert.equal(st.admin!.log![0].by, "Commish");
  assert.ok(Date.parse(st.admin!.log![0].at));
  assert.match(st.admin!.log![0].text, /don't count/);
  assert.match(x.posts().join(), /Commish\*\* \(site admin\): Playoff games \*\*don't count\*\*/);
  await x.on();
  assert.equal("activityPlayoffs" in x.settings(), false);
  assert.match((x.settings().activity as ActivityState).admin!.log![0].text, /\*\*count in full\*\* for activity/);
});

test("a switch that changes nothing, or says nothing, is refused; a failed save changes nothing", async (t) => {
  t.mock.method(console, "error", () => {});
  const x = tracked();
  await x.sync();
  for (const choice of ["all", "off", "toString", false, undefined]) assert.equal((await activityAdminAction(x.slug, "Commish", { op: "playoffs", choice })).ok, false, String(choice));
  assert.equal("activityPlayoffs" in x.settings(), false);
  x.failSave(x.changes("activityPlayoffs"));
  const r = await activityAdminAction(x.slug, "Commish", { op: "playoffs", choice: "none" });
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
  assert.equal(panel.playoffs, "none");
  assert.deepEqual(panel.games.find((g) => g.id === 4)!.sides.map((s) => s.s), [null, null]);
  assert.deepEqual(panel.games.find((g) => g.id === 2)!.sides.map((s) => s.s), ["M", "M"], "a regular season game still shows");
  assert.doesNotMatch(await x.act({ op: "fix", game: 2, team: "PIT", s: "M" }), /changes no count/);
  await x.on();
  assert.deepEqual(x.totals().user2, [2, 0]);
  assert.equal((await activityAdminData(x.slug))!.playoffs, "all");
});

test("a playoff wrap-up Discord didn't take waits while switched off, using no try, and is posted once switched back on", async (t) => {
  t.mock.method(console, "error", () => {});
  const log = t.mock.method(console, "log", () => {});
  const x = tracked();
  await x.sync();
  x.discord.on = (method, p, body) => (method === "POST" && p === `/channels/${x.channels.week}/messages` && JSON.stringify(body).includes("wrap-up") ? new Response("{}", { status: 500 }) : undefined);
  x.use(advanced());
  await x.sync();
  assert.equal(x.st().unsent!.length, 1);
  x.discord.on = undefined;
  x.clear();
  await x.off();
  for (let k = 0; k < 7; k++) await x.sync();
  assert.doesNotMatch(x.weekSaid().join(), /wrap-up/);
  assert.deepEqual(x.st().unsent!.map((u) => [u.week, u.tries]), [["Week 19", 0]]);
  assert.ok(log.mock.calls.some((c) => /isn't posted while playoffs don't count/.test(String(c.arguments[0]))));
  await x.on();
  assert.match(x.posts().join(), /Week 19: activity wrap-up/);
  assert.equal(x.st().unsent, undefined);
});

test("while off, a kept regular season wrap-up is still posted; a playoff one is told by its week, numbered or named", async (t) => {
  t.mock.method(console, "log", () => {});
  const named = { ...data(19), weeks: [{ stage: 1, week: 0, title: "Kickoff", games: 2, played: 2 }, { stage: 1, week: 17, title: "Week 18", games: 2, played: 1 }, { stage: 1, week: 18, title: "Wild Card", games: 2, played: 0 }] } as unknown as LeagueData;
  for (const d of [named, data(19)]) {
    const x = tracked(d, { activityPlayoffs: false });
    // a regular season week under another name is known from the league's weeks
    const regularName = d === named ? ["Kickoff"] : [];
    const kept = [...regularName, "Week 18", "Wild Card", "Week 19", "Divisional"].map((week) => ({ week, title: `kept ${week}`, text: "kept", tries: 0 }));
    Object.assign(x.settings().activity as ActivityState, { wrapped: ["1:17", "1:18"], unsent: kept });
    await x.sync();
    assert.match(x.posts().join(), /kept Week 18/);
    for (const week of regularName) assert.match(x.posts().join(), new RegExp(`kept ${week}`));
    assert.doesNotMatch(x.posts().join(), /kept (Wild Card|Week 19|Divisional)/);
    assert.deepEqual(x.st().unsent!.map((u) => u.week), ["Wild Card", "Week 19", "Divisional"]);
  }
});

// ---------- a redraw that doesn't all go up ----------

const chartPosts = (x: ReturnType<typeof tracked>) => [x.seasonPosts().length, x.cyclePosts().length];
const due = (x: ReturnType<typeof tracked>) => (x.settings().activity as ActivityState).redrawDue;

test("a switch that redraws everything leaves no mark; an ordinary edit never sets one", async () => {
  const x = tracked();
  await x.sync();
  await x.act({ op: "fix", game: 2, team: "PIT", s: "P" });
  assert.equal("redrawDue" in (x.settings().activity as Row), false);
  await x.off();
  assert.equal(due(x), undefined);
});

test("the switch is saved but the recount throws: it says so, and the next sync redraws both charts and clears the mark", async (t) => {
  t.mock.method(console, "error", () => {});
  const x = tracked();
  await x.sync();
  x.use({ ...data(18), overlaysUnread: true });
  x.clear();
  const r = await activityAdminAction(x.slug, "Commish", { op: "playoffs", choice: "none" });
  assert.equal(r.ok, false);
  assert.match(r.text, /That edit is saved, but the tracker couldn't be updated/);
  assert.equal(x.settings().activityPlayoffs, false);
  assert.equal(due(x), true, "saved in the same write as the switch");
  assert.deepEqual(chartPosts(x), [0, 0]);
  x.use(data(18));
  x.clear();
  await x.sync();
  assert.deepEqual(chartPosts(x), [1, 1]);
  assert.match(x.seasonPosts().join(), /regular season only/);
  assert.equal(x.discord.sent("PATCH", /\/messages\/totals$/).length, 1);
  assert.equal(due(x), undefined);
  x.clear();
  await x.sync();
  assert.deepEqual(chartPosts(x), [0, 0], "nothing left to redraw");
});

for (const which of ["season", "cycle"] as const) {
  test(`a ${which} chart that doesn't go up after a switch is tried by each sync until it does`, async (t) => {
    t.mock.method(console, "error", () => {});
    const x = tracked();
    await x.sync();
    x.discord.on = (method, p) => (method === "POST" && p === `/channels/${x.channels[which]}/messages` ? new Response("{}", { status: 500 }) : undefined);
    assert.match(await x.off(), /Activity charts couldn't be posted: .*; the next update tries again/);
    assert.equal(due(x), true);
    x.clear();
    await x.sync();
    assert.deepEqual(chartPosts(x), [1, 1]);
    assert.equal(due(x), true);
    x.discord.on = undefined;
    x.clear();
    await x.sync();
    assert.deepEqual(chartPosts(x), [1, 1]);
    assert.equal(due(x), undefined);
  });
}

test("a totals message Discord won't update keeps the mark, and is updated by a later sync", async (t) => {
  const log = t.mock.method(console, "error", () => {});
  const x = tracked();
  await x.sync();
  x.discord.on = (method, p) => (method === "PATCH" && p.endsWith("/messages/totals") ? new Response("{}", { status: 500 }) : undefined);
  await x.off();
  assert.equal(due(x), true);
  assert.ok(log.mock.calls.some((c) => /totals message wasn't updated \(Discord 500\)/.test(String(c.arguments[0]))));
  x.discord.on = undefined;
  x.clear();
  await x.sync();
  assert.equal(x.discord.sent("PATCH", /\/messages\/totals$/).length, 1);
  assert.equal(due(x), undefined);
});

test("a topic rate limit isn't waited for, on the switch or /activitychannels, and is logged", { timeout: 30_000 }, async (t) => {
  const log = t.mock.method(console, "error", () => {});
  const x = tracked();
  await x.sync();
  x.discord.on = (method, p, body) => (method === "PATCH" && p === `/channels/${x.channels.season}` && "topic" in body ? new Response(JSON.stringify({ retry_after: 60 }), { status: 429 }) : undefined);
  await x.off();
  const said = () => log.mock.calls.map((c) => String(c.arguments[0]));
  assert.ok(said().includes("activity: the season channel's topic wasn't changed (Discord 429)"), said().join("\n"));
  assert.equal(due(x), undefined, "the topic alone doesn't keep the charts redrawing");
  await activityChannelsCmd(x.slug, false);
  assert.ok(said().includes("activity: #activity-tracker-season's topic wasn't set (Discord 429), repairing without it"), said().join("\n"));
});

// ---------- /activitychannels' repair ----------

const patches = (x: ReturnType<typeof tracked>, which: "week" | "season" | "cycle") => x.discord.calls.filter((c) => c.method === "PATCH" && c.path === `/channels/${x.channels[which]}`).map((c) => Object.keys(c.body as Row).sort());
/** A change made behind the tracker's back: the revision moves too, so the held copy of the settings is read again. */
const edit = (x: ReturnType<typeof tracked>, change: (s: Row) => void) => { change(x.settings()); x.row().settings_rev = Number(x.row().settings_rev) + 1; };
const lockNow = (x: ReturnType<typeof tracked>) => (x.settings().activity as ActivityState).lock;

test("a topic rate limit on the repair: the permissions and category are set without it", { timeout: 30_000 }, async (t) => {
  t.mock.method(console, "error", () => {});
  const x = tracked();
  await x.sync();
  x.discord.on = (method, p, body) => (method === "PATCH" && p === `/channels/${x.channels.season}` && "topic" in body ? new Response(JSON.stringify({ retry_after: 60 }), { status: 429 }) : undefined);
  x.clear();
  const reply = await activityChannelsCmd(x.slug, false);
  assert.deepEqual(patches(x, "season"), [["parent_id", "permission_overwrites", "topic"], ["parent_id", "permission_overwrites"]]);
  assert.deepEqual(patches(x, "week"), [["parent_id", "permission_overwrites", "topic"]], "no second try when the first one works");
  const channel = x.discord.channels.find((c) => c.id === x.channels.season) as unknown as Row;
  assert.ok((channel.permission_overwrites as unknown[]).length);
  assert.equal(channel.parent_id, (x.settings().activity as ActivityState).categoryId);
  assert.match(reply, /repaired and up to date/);
  assert.equal(lockNow(x), 2);
});

test("a channel whose permissions can't be set isn't reported as repaired or marked, and a later run retries while tracking goes on", async (t) => {
  t.mock.method(console, "error", () => {});
  const x = tracked();
  await x.sync();
  edit(x, (s) => { (s.activity as ActivityState).lock = 1; });
  x.discord.on = (method, p) => (method === "PATCH" && p === `/channels/${x.channels.cycle}` ? new Response("{}", { status: 403 }) : undefined);
  const reply = await activityChannelsCmd(x.slug, false);
  assert.doesNotMatch(reply, /repaired/);
  assert.match(reply, new RegExp(`couldn't set the permissions on <#${x.channels.cycle}>:`));
  assert.equal(lockNow(x), 1);
  x.use(played());
  x.clear();
  await x.sync();
  assert.equal(patches(x, "cycle").length, 2, "tried again");
  assert.equal(lockNow(x), 1);
  assert.ok(x.posts().length > 0, "the played game is still posted");
  x.discord.on = undefined;
  x.clear();
  await x.sync();
  assert.equal(lockNow(x), 2);
  x.clear();
  await x.sync();
  assert.deepEqual(patches(x, "cycle"), [], "nothing left to repair");
});

test("each switch redraws the all-seasons chart, with that way's totals", async () => {
  const x = tracked();
  await season(x);
  const all = () => Object.fromEntries(_test.cycleRows(x.data(), x.st()).rows.map((r) => [r.user, [r.played, r.missed]]));
  for (const [flip, want] of [[x.off, OFF_TOTALS], [x.on, ON_TOTALS], [x.off, OFF_TOTALS]] as const) {
    x.clear();
    await flip();
    assert.equal(x.cyclePosts().length, 1);
    assert.deepEqual(all(), want);
  }
});

test("#activity-payouts is redrawn after a switch", async (t) => {
  const had = process.env.UNBELIEVABOAT_TOKEN;
  process.env.UNBELIEVABOAT_TOKEN = "test";
  t.after(() => { if (had === undefined) delete process.env.UNBELIEVABOAT_TOKEN; else process.env.UNBELIEVABOAT_TOKEN = had; });
  const x = tracked(data(18), { tickets: { enabled: true, mode: "play" }, activityPayoutPosting: true });
  x.discord.channels.push({ id: "cat", name: "Activity", type: 4 });
  await x.sync();
  const channel = x.discord.channels.find((c) => c.name === "activity-payouts")!;
  assert.ok(channel, "made by the sync");
  const drawn = () => x.discord.calls.filter((c) => c.method !== "GET" && c.path.startsWith(`/channels/${channel.id}/messages`));
  x.clear();
  await x.off();
  assert.ok(drawn().length > 0);
});

// ---------- the week channel's first message ----------

test("a new week channel's first message says playoffs don't count only when they don't", async () => {
  for (const [settings, says] of [[{}, false], [{ activityPlayoffs: false }, true]] as const) {
    const w = discordWorld({ settings, data: data(18) });
    await activityChannelsCmd(w.slug, false);
    const first = w.discord.sent("POST", /\/messages$/).find((c) => JSON.stringify(c.body).includes("**User activity.**"))!;
    assert.equal(/Playoff games don't count in this league/.test(JSON.stringify(first.body)), says);
  }
});

test("first setup over a channel already there whose permissions can't be set: on, told so, and not marked", async (t) => {
  t.mock.method(console, "error", () => {});
  const w = discordWorld({ data: data(18) });
  w.discord.channels.push({ id: "cat", name: "Activity", type: 4 }, { id: "old-week", name: "activity-tracker-week", type: 0, parent_id: "cat" });
  w.discord.on = (method, p) => (method === "PATCH" && p === "/channels/old-week" ? new Response("{}", { status: 403 }) : undefined);
  const reply = await activityChannelsCmd(w.slug, false);
  assert.match(reply, /^Activity tracking is on:/);
  assert.match(reply, /couldn't set the permissions on <#old-week>:/);
  assert.equal((w.settings().activity as ActivityState).lock, undefined);
});

// ---------- /set ----------

/** /set run on the playoff game 4 or the regular season game 2, both with a game channel. The data file already shows the force,
 *  as the overlay would once it's saved. */
async function slashSet(x: ReturnType<typeof tracked>, game: 2 | 4, kind: "sim" | "win" | "dc" | "played", after: LeagueData, o: { team?: string; activity?: string } = {}) {
  x.use(after);
  x.clear();
  const reply = await setForce(x.lg() as never, after, { game, kind, team: o.team ?? null, activity: o.activity, by: "an admin" });
  const said = x.discord.sent("POST", new RegExp(`/channels/g${game}/messages$`)).map((c) => String((c.body as { content?: string }).content));
  return { reply, said: said.join("\n"), week: x.posts().join("\n") };
}
function setting(settings: Row = {}) {
  const x = tracked(data(18), { gameChannels: { weeks: { "2027:1:18": { categoryId: "gc", name: "", games: { "2": { channelId: "g2" }, "4": { channelId: "g4" } } } } }, ...settings });
  for (const id of ["g2", "g4"]) x.discord.channels.push({ id, name: id, type: 0 });
  return x;
}
const OFF_NOTE = /Playoff games don't count for activity in this league\./;
const CREDIT = /a miss for|counts as a game played|[Aa] game played|get a game played|get credit/;
/** The force on game 4 in each way /set takes it. */
const SETS = [
  ["sim", { g4: { forced: force } }, {}, /it's a miss for/, /Activity: a miss for/],
  ["win", { g4: { forced: { ...force, kind: "win" as const, team: 4 } } }, { team: "MIA", activity: "MIA" }, /counts as a game played for/, /Activity: a game played for/],
  ["dc", { g4: { disconnect: true } }, { team: "MIA" }, /get credit for playing it/, /Both users get a game played/],
  ["played", { g4: { final: true } }, {}, /marked this game as \*\*played\*\*/, /It counts as a game played/],
] as const;

test("/set on a playoff game while off: neither the game channel nor the reply says a miss or a game played", async () => {
  for (const [kind, games, args] of SETS) {
    const x = setting({ activityPlayoffs: false });
    await x.sync();
    const r = await slashSet(x, 4, kind, data(18, games), args);
    assert.doesNotMatch(r.reply, CREDIT, `${kind} reply: ${r.reply}`);
    assert.doesNotMatch(r.said, CREDIT, `${kind} post: ${r.said}`);
    assert.equal(r.reply.match(/Playoff games don't count/g)!.length, 1, r.reply);
    if (kind !== "played") assert.match(r.said, OFF_NOTE, kind);
    assert.equal(r.week, "", `${kind}: nothing in the tracker channel`);
  }
});

test("/set on a playoff game while on says what it always has", async () => {
  for (const [kind, games, args, post, reply] of SETS) {
    const x = setting();
    await x.sync();
    const r = await slashSet(x, 4, kind, data(18, games), args);
    assert.match(r.said, post, kind);
    assert.match(r.reply, reply, kind);
    assert.doesNotMatch(r.reply + r.said, /Playoff games don't count/, kind);
  }
});

test("/set disconnect winner changed on a playoff game while off says nothing about credit", async () => {
  const x = setting({ activityPlayoffs: false, forcedGames: { "2027": { "4": { kind: "dc", by: "an admin", at: force.at } } } });
  await x.sync();
  const r = await slashSet(x, 4, "dc", data(18, { g4: { disconnect: true } }), { team: "MIA" });
  assert.match(r.said, /Disconnect winner set: \*\*Miami Dolphins\*\* \(for tracking\)\./);
});

// what the tracker says when it couldn't do its part is kept: only its "playoffs don't count" sentence would be said twice
test("/set on a playoff game while off keeps the tracker's busy and couldn't-check notes", async (t) => {
  t.mock.method(console, "error", () => {});
  for (const [kind, games, args] of SETS) {
    const busy = setting({ activityPlayoffs: false });
    await busy.sync();
    edit(busy, (s) => { s.lock_activity = new Date().toISOString(); });
    assert.match((await slashSet(busy, 4, kind, data(18, games), args)).reply, /Activity tracking was busy/, kind);
    const unread = setting({ activityPlayoffs: false });
    await unread.sync();
    unread.use({ ...data(18, games), overlaysUnread: true });
    const reply = await setForce(unread.lg() as never, data(18, games), { game: 4, kind, team: "team" in args ? args.team : null, activity: "activity" in args ? args.activity : undefined, by: "an admin" });
    assert.match(reply, /Activity tracking couldn't be checked just now/, kind);
  }
});

test("/set on a playoff game while off keeps the couldn't-update note", async (t) => {
  t.mock.method(console, "error", () => {});
  for (const [kind, games, args] of SETS.filter(([k]) => k !== "played")) {
    const x = setting({ activityPlayoffs: false });
    // game 4 was played, so there's a record of it for the /set to change
    x.use(data(18, { g4: { final: true } }));
    await x.sync();
    x.failSave(x.changes("activity"));
    assert.match((await slashSet(x, 4, kind, data(18, games), args)).reply, /The activity tracker couldn't be updated just now/, kind);
  }
});

test("/set on a regular season game while off still says, posts and redraws as before", async () => {
  const x = setting({ activityPlayoffs: false });
  await x.sync();
  assert.deepEqual(x.totals().user3, [0, 1]);
  const r = await slashSet(x, 2, "win", data(18, { g2: { forced: { ...force, kind: "win", team: 3 } } }), { team: "PIT", activity: "PIT" });
  assert.match(r.said, /counts as a game played for/);
  assert.match(r.reply, /Activity: a game played for PIT \(user3\)\./);
  assert.match(r.reply, /Activity tracker updated/);
  assert.match(r.week, /Updated after \/set/);
  assert.deepEqual(chartPosts(x), [1, 1]);
  assert.deepEqual(x.totals().user3, [1, 0]);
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
  assert.deepEqual(before, [ON_TOTALS, undefined]);
  await x.off();
  assert.deepEqual(kept(x), before);
  assert.deepEqual(seasonUsers(x.st(), x.data(), 2027).map((u) => [u.key, u.missed]).sort(), [["user1", 0], ["user2", 1], ["user3", 1], ["user4", 2]]);
  // its playoff misses can still use a free miss: the season was being counted when free misses started to cover them
  assert.deepEqual(regular(x), { user1: 0, user2: 1, user3: 1, user4: 2 });
});

test("off and nothing but playoff games counted: it isn't kept as a season, and the all-seasons chart has no column for it", () => {
  const st = state([{ 1: ["Alpha", "M"] }]);
  Object.values(st.games)[0].wk = "1:18";
  st.playoffRule = "none";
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

test("free misses cover a playoff miss only while playoff misses count", () => {
  const st = year(1);
  st.admin = { freeMisses: [{ person: "alpha", name: "Alpha", count: 3, label: "Vibes Wheel", season: 2027, onward: true, at: "2027-01-01T00:00:00.000Z", by: "Commish" }] };
  const look = (choice?: "misses" | "played" | "none") => {
    const ledger = safeFreeLedger({ ...st, playoffRule: choice }, league(), [], []).ledger!;
    return [ledger.freeFor(2027, ["alpha"]), ledger.grants[0].left];
  };
  assert.deepEqual([look(), look("misses"), look("played"), look("none")], [[2, 1], [2, 1], [1, 2], [1, 2]]);
});

test("weekly bonuses are regular season only either way", () => {
  const st = year();
  const on = weekResults(st, 2027);
  st.playoffRule = "none";
  assert.deepEqual(weekResults(st, 2027), on);
});

test("off: a team only run in the playoffs isn't counted as theirs for the season's weeks", () => {
  const st = state([{ 1: ["Alpha", "P"] }, { 3: ["Alpha", "P"] }]);
  Object.values(st.games)[1].wk = "1:18";
  const d = league({}, [team(1, "AAA", "Alpha"), team(3, "CCC", "")]);
  // CCC's byes can't be told (no schedule), so running it makes them unsure
  st.byes = { year: 2027, teams: { "1": 0 } };
  assert.deepEqual(seasonWeeks(st, d, 2027)!.users.alpha, [1, 1]);
  st.playoffRule = "none";
  assert.deepEqual(seasonWeeks(st, d, 2027)!.users.alpha, [1, 0]);
});

test("off: a playoff game doesn't say which account played under a team's name", () => {
  const st = state([{ 1: ["first", "P"] }, { 1: ["second", "P"] }]);
  Object.values(st.games)[1].wk = "1:18";
  st.seed = { seasons: [], gamesPerSeason: 17, rows: [], teamNames: { AAA: "Quill" } };
  const d = league({}, [team(1, "AAA", "first")]);
  assert.deepEqual(seasonUsers(st, d, 2027)[0].tags, [], "two accounts: it can't be told");
  st.playoffRule = "none";
  assert.deepEqual(seasonUsers(st, d, 2027)[0].tags, ["first"]);
});

// ---------- money ----------

const RATES = { base: 100_000, perMiss: 15_000 };
/** Alpha misses one regular season week and both playoff weeks: 55,000 with playoffs, 85,000 without. */
function money(o: { off?: boolean; settings?: Record<string, unknown>; st?: ActivityState; d?: LeagueData; members?: ReturnType<typeof member>[] } = {}) {
  const st = o.st ?? state([{ 1: ["Alpha", "M"] }, { 1: ["Alpha", "M"] }, { 1: ["Alpha", "M"] }]);
  if (!o.st) Object.values(st.games).forEach((g, i) => { g.wk = `1:${17 + i}`; });
  if (!o.st) st.wrapped = ["1:17", "1:18", "1:19"];
  const x = world({ st, d: o.d, members: o.members, settings: { activityPayout: RATES, ...(o.off ? { activityPlayoffs: false } : {}), ...o.settings } });
  // as the site reads it: the league's rule on the state (realDeps.league is checked below)
  x.deps.league = async () => ({ st: readActivity({ settings: { ...x.w.settings, activity: x.w.st } } as never), d: x.w.d, settings: x.w.settings, confirmed: true });
  const flip = (on: boolean) => { x.w.settings = { ...x.w.settings, activityPlayoffs: on }; };
  const send = (kind: string, expect: number, season = 2027, key = "alpha") => postPayouts("tst", { op: "pay", season, key, kind, expect }, x.deps);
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
  assert.equal((await realDeps.league(w.slug)).st!.playoffRule, "none");
});

test("not paid yet: the switch changes what's owed, and the tab says which way it is", async () => {
  const x = money();
  assert.equal((await x.view()).playoffs, "all");
  assert.deepEqual(await x.look(), [3, 55_000, 0, 0]);
  x.flip(false);
  assert.equal((await x.view()).playoffs, "none");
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
  assert.equal("playoffRule" in (x.settings().activity as Row), false);
  assert.deepEqual(x.totals(), {});
  const week = x.discord.channels.find((c) => c.name === "activity-tracker-week" && c.id !== x.channels.week)!;
  const posted = () => x.discord.sent("POST", new RegExp(`/channels/${week.id}/messages$`)).map((c) => JSON.stringify(c.body));
  x.discord.calls.length = 0;
  x.use(advanced());
  await x.sync();
  assert.deepEqual(x.st().wrapped, ["1:18"]);
  assert.deepEqual(posted(), [], "no played game, no wrap-up");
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

// ---------- money: sends that didn't go through, joiners, renames, free misses, hand marks ----------

const fails = (error: string) => async () => ({ ok: false as const, id: 5, error });
const works = async () => ({ ok: true as const, id: 7 });

test("a send that was refused, then off: the higher figure is sent once", async () => {
  const x = money();
  x.w.answer = fails("UnbelievaBoat 404: Unknown user");
  assert.equal((await x.send("pay", 55_000)).body.result, "failed");
  x.flip(false);
  x.w.answer = works;
  assert.equal((await x.send("pay", 55_000)).status, 409, "the old figure");
  assert.equal((await x.send("pay", 85_000)).status, 200);
  await refuses(x, "sent");
  assert.deepEqual(x.w.rows.map((r) => [r.status, r.amount]), [["paid", 85_000]]);
});

test("a send with no clear answer, then off and on: nothing more is sent", async () => {
  for (const error of ["The operation was aborted due to timeout", "UnbelievaBoat 502: bad gateway"]) {
    const x = money();
    x.w.answer = fails(error);
    assert.equal((await x.send("pay", 55_000)).body.result, "unsure");
    x.w.answer = works;
    for (const on of [false, true, false]) { x.flip(on); await refuses(x, `${error} ${on}`); }
    assert.deepEqual(x.sent(), [55_000]);
  }
});

test("a refused difference, then on and off: it's offered again and sent once", async () => {
  const x = money();
  await x.pay("alpha", 55_000);
  x.flip(false);
  x.w.answer = fails("UnbelievaBoat 403: no access");
  assert.equal((await x.send("difference", 30_000)).body.result, "failed");
  x.flip(true);
  assert.deepEqual(await x.look(), [3, 55_000, 55_000, 0]);
  await refuses(x, "on");
  x.flip(false);
  assert.deepEqual(await x.look(), [1, 85_000, 55_000, 30_000]);
  x.w.answer = works;
  assert.equal((await x.send("difference", 30_000)).status, 200);
  await refuses(x, "sent");
  assert.deepEqual(x.sent(), [55_000, 30_000, 30_000], "the refused try and the one that went");
  assert.equal(x.w.rows[0].amount, 85_000);
});

/** Week 18 played by Alpha and Bravo, then two playoff weeks where `third` (on CCC) missed both. */
function joined(third: string, team3 = 3) {
  const st = state([{ 1: ["Alpha", "M"], 2: ["Bravo", "P"] }, { [team3]: [third, "M"], 2: ["Bravo", "P"] }, { [team3]: [third, "M"], 2: ["Bravo", "P"] }]);
  Object.values(st.games).forEach((g, i) => { g.wk = `1:${17 + i}`; });
  st.wrapped = ["1:17", "1:18", "1:19"];
  return st;
}
const teams = (third: string) => league({}, [team(1, "AAA", "Alpha"), team(2, "BBB", "Bravo"), team(3, "CCC", third)]);
const members = [member(1, "alpha"), member(2, "bravo"), member(3, "charlie")];

test("a user who only played in the playoffs: no row while off, and can't be paid", async () => {
  const x = money({ st: joined("Charlie"), d: teams("Charlie"), members, off: true });
  assert.equal((await x.view()).rows.find((r) => r.key === "charlie"), undefined);
  assert.equal((await x.send("pay", 70_000, 2027, "charlie")).status, 409);
  assert.equal(x.w.calls.length, 0);
});

test("a user who only played in the playoffs, paid while on, then off: the paid row stays and nothing more can be sent", async () => {
  const x = money({ st: joined("Charlie"), d: teams("Charlie"), members });
  assert.equal((await x.send("pay", 70_000, 2027, "charlie")).status, 200);
  x.flip(false);
  const row = (await x.view()).rows.find((r) => r.paid === 70_000)!;
  assert.deepEqual([row.status, row.paid, row.difference, row.canPay, row.canPayDifference, row.canTopUp], ["paid", 70_000, 0, false, false, false]);
  for (const [kind, expect] of [["pay", 70_000], ["pay", 100_000], ["difference", 30_000]] as const) assert.equal((await x.send(kind, expect, 2027, "charlie")).status, 409, kind);
  assert.deepEqual(x.sent(), [70_000]);
});

test("renamed during the playoffs, paid as one row, then off: only the difference, never a second payout", async () => {
  const x = money({ st: joined("Alpha-PC", 1), d: teams(""), members: [{ ...member(1, "alpha"), tags: ["alpha", "alpha-pc"] }, member(2, "bravo")] });
  x.w.d.teams[0].user = "Alpha-PC";
  const send = (kind: string, expect: number, key = "alpha-pc") => x.send(kind, expect, 2027, key);
  assert.equal((await send("pay", 55_000)).status, 200);
  x.flip(false);
  const rows = (await x.view()).rows.filter((r) => r.key.startsWith("alpha"));
  assert.deepEqual(rows.map((r) => [r.key, r.status, r.payout, r.paid, r.difference, r.canPay]), [["alpha", "paid", 85_000, 55_000, 30_000, false]], "the playoff-only name is gone from the key, not from the payment");
  for (const key of ["alpha-pc", "alpha"]) for (const expect of [85_000, 100_000]) assert.equal((await send("pay", expect, key)).status, 409, `${key} ${expect}`);
  assert.equal((await send("difference", 30_000, "alpha")).status, 200);
  for (const [kind, expect] of [["pay", 85_000], ["difference", 30_000]] as const) assert.equal((await send(kind, expect, "alpha")).status, 409, kind);
  x.flip(true);
  for (const [kind, expect] of [["pay", 55_000], ["difference", 30_000]] as const) assert.equal((await send(kind, expect)).status, 409, `on again, ${kind}`);
  assert.deepEqual(x.sent(), [55_000, 30_000]);
});

test("with free misses on playoff misses, paid on then off: the difference is offered once, and the one on a playoff miss is held again", async () => {
  const st = money().w.st;
  st.admin = { freeMisses: [{ person: "alpha", name: "Alpha", count: 2, label: "Vibes Wheel", season: 2027, onward: true, at: "2027-01-01T00:00:00.000Z", by: "Commish" }] };
  const x = money({ st });
  const grant = structuredClone(st.admin.freeMisses);
  const held = () => safeFreeLedger(readActivity({ settings: { ...x.w.settings, activity: x.w.st } } as never)!, x.w.d, [], []).ledger!.grants[0].left;
  assert.equal(held(), 0);
  assert.equal((await x.pay("alpha", 85_000)).status, 200);
  x.flip(false);
  assert.equal(x.w.st.admin!.freeSpends, undefined);
  assert.deepEqual(await x.look(), [1, 100_000, 85_000, 15_000]);
  assert.equal((await x.send("difference", 15_000)).status, 200);
  await refuses(x, "settled");
  assert.deepEqual(x.sent(), [85_000, 15_000]);
  assert.deepEqual([x.w.st.admin!.freeMisses, held()], [grant, 1]);
  x.flip(true);
  await refuses(x, "back on");
});

test("paid with a streak bonus while off, then on: bonus, difference and pay are all refused", async () => {
  const x = money({ st: year(), off: true, settings: { activityStreakBonus: { on: true } } });
  assert.equal((await x.pay("alpha", 110_000)).status, 200);
  x.flip(true);
  const r = await x.row("Alpha");
  assert.deepEqual([r.paid, r.difference, r.topUp, r.canPayDifference], [110_000, -15_000, 0, false]);
  for (const [kind, expect] of [["bonus", 10_000], ["difference", 15_000], ["difference", -15_000], ["pay", 95_000], ["pay", 110_000]] as const) assert.equal((await x.send(kind, expect)).status, 409, `${kind} ${expect}`);
  assert.deepEqual(x.sent(), [110_000]);
});

test("paid by hand, then off: the difference is offered once", async () => {
  const x = money();
  assert.equal((await x.mark("alpha", 55_000)).status, 200);
  x.flip(false);
  assert.deepEqual(await x.look(), [1, 85_000, 55_000, 30_000]);
  assert.equal((await x.send("difference", 30_000)).status, 200);
  await refuses(x, "settled");
  assert.deepEqual(x.sent(), [30_000]);
});

test("off after paying, the bonus top-up sent before the difference: each once, then nothing", async () => {
  const x = money({ st: year(), settings: { activityStreakBonus: { on: true } } });
  await x.pay("alpha", 85_000);
  x.flip(false);
  assert.equal((await x.send("bonus", 10_000)).status, 200);
  assert.equal((await x.send("difference", 15_000)).status, 200);
  for (const [kind, expect] of [["bonus", 10_000], ["difference", 15_000], ["pay", 110_000]] as const) assert.equal((await x.send(kind, expect)).status, 409, kind);
  assert.deepEqual(x.sent(), [85_000, 10_000, 15_000]);
  assert.equal(x.w.rows[0].amount, 110_000);
});

test("paid, then off, rolled over, then on: the difference can be sent once", async () => {
  const x = money();
  await x.pay("alpha", 55_000);
  x.flip(false);
  x.w.st.playoffRule = "none";
  keepSeason(x.w.st, x.w.d);
  delete x.w.st.playoffRule;
  Object.assign(x.w.st, { season: 2028, games: {}, wrapped: [] });
  x.w.d = league({ year: 2028, stage: 1, week: 0 });
  x.flip(true);
  assert.deepEqual(await x.look(), [1, 85_000, 55_000, 30_000]);
  assert.equal((await x.send("difference", 30_000)).status, 200);
  await refuses(x, "settled");
  x.flip(false);
  await refuses(x, "off again");
  assert.deepEqual(x.sent(), [55_000, 30_000]);
});

// ---------- the four choices ----------

type Choice = "all" | "misses" | "played" | "none";
/** As the settings hold each one. */
const SAVED = { all: {}, misses: { activityPlayoffs: "misses" }, played: { activityPlayoffs: "played" }, none: { activityPlayoffs: false } } as const;
/** [played, missed] after season(): the playoff week has PIT @ CAR played (user3, user1) and MIA @ LA missed (user4, user2). */
const TOTALS = {
  all: ON_TOTALS,
  misses: { user1: [1, 0], user2: [1, 1], user3: [0, 1], user4: [0, 2] },
  played: { user1: [2, 0], user2: [1, 0], user3: [1, 1], user4: [0, 1] },
  none: OFF_TOTALS,
};
const MOVES: [Choice, Choice][] = [["all", "misses"], ["misses", "none"], ["none", "misses"], ["all", "played"], ["played", "misses"]];
const chosen = (from: Choice, first = data(18)) => tracked(first, { ...SAVED[from] });
const cycle = (x: ReturnType<typeof tracked>) => Object.fromEntries(_test.cycleRows(x.data(), x.st()).rows.map((r) => [r.user, [r.played, r.missed, r.free ?? 0]]));
const coverable = (x: ReturnType<typeof tracked>, keys = ["user1", "user2", "user3", "user4"]) => {
  const l = safeFreeLedger(x.st(), x.data(), [], []).ledger;
  return keys.map((k) => l?.freeFor(2027, [k]) ?? 0);
};

test("each choice saves as its own value, and counts, draws and says it its own way", async () => {
  const WORDS = {
    all: [/\(regular season and playoffs; preseason doesn't count\)/, /\(regular season \+ playoffs\)/],
    misses: [/\(regular season, plus playoff misses; preseason doesn't count\)/, /\(regular season \+ playoff misses\)/],
    played: [/\(regular season, plus playoff games played; preseason doesn't count\)/, /\(regular season \+ playoff games played\)/],
    none: [/\(regular season only; playoffs and preseason don't count\)/, /\(regular season only\)/],
  };
  for (const to of ["misses", "played", "none", "all"] as const) {
    const x = chosen(to === "all" ? "none" : "all");
    await season(x);
    x.clear();
    await x.choose(to);
    assert.equal(x.settings().activityPlayoffs, (SAVED[to] as { activityPlayoffs?: unknown }).activityPlayoffs, to);
    assert.equal("activityPlayoffs" in x.settings(), to !== "all", to);
    assert.equal("playoffRule" in (x.settings().activity as Row), false, to);
    assert.deepEqual([x.totals(), x.chart()], [TOTALS[to], TOTALS[to]], to);
    assert.deepEqual(Object.fromEntries(Object.entries(cycle(x)).map(([u, [p, m]]) => [u, [p, m]])), TOTALS[to], to);
    assert.match(x.seasonPosts().join(), WORDS[to][0], to);
    assert.match(x.discord.channels.find((c) => c.id === x.channels.season)!["topic" as "name"], WORDS[to][1], to);
    assert.equal((await activityAdminData(x.slug))!.playoffs, to);
    assert.equal((await activityAdminAction(x.slug, "Commish", { op: "playoffs", choice: to })).ok, false, `${to} again`);
  }
});

/** advanced(), but EA says game 3 was simmed: it counts as played unless an admin says otherwise, so the wrap-up lists it to check. */
function simmedAdvance(o: Parameters<typeof data>[1] = { g3: { final: true } }) {
  const d = data(19, o);
  d.games[2].simmed = true;
  return d;
}

test("misses only: a playoff game played isn't posted, and the playoff wrap-up lists who missed", async () => {
  const x = chosen("misses");
  await x.sync();
  x.clear();
  x.use(played());
  assert.equal(await x.sync(), "Activity: nothing new.");
  assert.deepEqual(x.posts(), []);
  x.use(advanced());
  await x.sync();
  const [wrap, ...rest] = x.posts().filter((p) => p.includes("wrap-up"));
  assert.equal(rest.length, 0);
  assert.doesNotMatch(wrap, /No miss recorded/, "EA said this one was played: nothing to check");
  assert.match(wrap, /only misses count/);
  assert.match(wrap, /Not played: counted as a sim/);
  assert.match(wrap, /user4 \(MIA\) missed/);
  assert.match(wrap, /user2 \(LA\) missed/);
  assert.doesNotMatch(wrap, /user games? played this week|No misses|Counted as played/);

  const sim = chosen("misses");
  await sim.sync();
  sim.use(simmedAdvance());
  await sim.sync();
  const listed = sim.posts().filter((p) => p.includes("wrap-up") && p.includes("Week 19")).join();
  assert.match(listed, /No miss recorded \(no \/set\)\*\*: if any of these weren't played.*both users get a miss/);
  assert.match(listed, /user3\) 17 @.*EA says simmed/, "the games to check are still listed");
});

test("misses only: a playoff week nobody missed says so, and a forced game names only who missed", async () => {
  const clean = chosen("misses");
  await clean.sync();
  clean.use(data(19, { g3: { final: true }, g4: { final: true } }));
  await clean.sync();
  assert.match(clean.posts().filter((p) => p.includes("wrap-up")).join(), /No misses this week\./);

  const forced = chosen("misses");
  await forced.sync();
  forced.use(data(19, { g3: { disconnect: true, final: true }, g4: { forced: { ...force, kind: "win", team: 4 } } }));
  await forced.sync();
  const wrap = forced.posts().filter((p) => p.includes("wrap-up")).join();
  assert.match(wrap, /Set by admins/);
  assert.match(wrap, /user2 \(LA\) missed/);
  assert.doesNotMatch(wrap, /\) played|disconnect|No misses/);
});

test("games played only: playoff games post as they're played, and the playoff wrap-up has no missed list", async () => {
  const x = chosen("played");
  await x.sync();
  x.clear();
  x.use(played());
  await x.sync();
  assert.match(x.posts().join(), /PIT \(user3\)/);
  x.use(data(19, { g3: { final: true }, g4: { forced: { ...force, kind: "win", team: 4 } } }));
  await x.sync();
  const wrap = x.posts().filter((p) => p.includes("wrap-up")).join();
  assert.match(wrap, /only games played count/);
  assert.match(wrap, /user4 \(MIA\) played/);
  assert.match(wrap, /1 user game played this week\./);
  assert.doesNotMatch(wrap, /\) missed|Not played|no misses|get a miss/);

  const sim = chosen("played");
  await sim.sync();
  sim.use(simmedAdvance());
  await sim.sync();
  const listed = sim.posts().filter((p) => p.includes("wrap-up") && p.includes("Week 19")).join();
  assert.match(listed, /Counted as played \(no \/set\).*it isn't counted for either user/);
  assert.doesNotMatch(listed, /\) missed|Not played|Set by admins/);
});

test("a regular season wrap-up reads the same under every choice", async () => {
  const posts: string[] = [];
  for (const from of ["all", "misses", "played", "none"] as const) {
    const x = chosen(from, data(17));
    await x.sync();
    x.clear();
    x.use(data(18));
    await x.sync();
    posts.push(x.posts().join());
  }
  assert.equal(new Set(posts).size, 1, posts.join("\n"));
});

test("a playoff wrap-up kept while off is posted once misses only is picked", async (t) => {
  t.mock.method(console, "error", () => {});
  t.mock.method(console, "log", () => {});
  for (const to of ["misses", "played"] as const) {
    const x = chosen("none", data(19));
    await x.sync();
    Object.assign(x.settings().activity as ActivityState, { wrapped: ["1:17", "1:18"], unsent: [{ week: "Week 19", title: "kept Week 19", text: "kept", tries: 0 }] });
    edit(x, () => {});
    x.clear();
    await x.sync();
    assert.doesNotMatch(x.posts().join(), /kept Week 19/);
    await x.choose(to);
    assert.match(x.posts().join(), /kept Week 19/, to);
  }
});

test("a new week channel's first message and /activitychannels say the choice", async () => {
  for (const [to, first, reply] of [
    ["misses", /In the playoffs only misses count/, /in the playoffs only misses do/],
    ["played", /In the playoffs only games played count/, /in the playoffs only games played do/],
  ] as const) {
    const w = discordWorld({ settings: { ...SAVED[to] }, data: data(18) });
    const said = await activityChannelsCmd(w.slug, false);
    assert.match(said, reply);
    assert.match(JSON.stringify(w.discord.sent("POST", /\/messages$/).map((c) => c.body)), first);
  }
});

// ---------- /set and the fix page under one-sided choices ----------

test("/set on a playoff game says only what counts, under each one-sided choice", async () => {
  const note = { misses: /only misses count for activity in the playoffs/, played: /only games played count for activity in the playoffs/ };
  for (const to of ["misses", "played"] as const) {
    for (const [kind, games, args] of SETS) {
      const x = setting({ ...SAVED[to] });
      await x.sync();
      const r = await slashSet(x, 4, kind, data(18, games), args);
      const said = `${r.reply}\n${r.said}`;
      const gives = kind === "sim" ? "missed" : "played";
      const counts = (to === "misses") === (gives === "missed");
      if (counts) {
        assert.match(r.reply, kind === "sim" ? /Activity: a miss for/ : /game played/, `${to} ${kind}: ${r.reply}`);
        assert.doesNotMatch(said, /count for activity in the playoffs/, `${to} ${kind}: ${said}`);
      } else {
        assert.doesNotMatch(said, CREDIT, `${to} ${kind}: ${said}`);
        assert.equal(r.reply.match(new RegExp(note[to], "g"))!.length, 1, `${to} ${kind}: ${r.reply}`);
        assert.equal(r.week, "", `${to} ${kind}: nothing in the tracker channel`);
      }
    }
  }
});

test("an admin's fix on a playoff game says when it adds nothing, and the panel shows only what counts", async () => {
  for (const [to, quiet, loud, sides] of [
    ["misses", "P", "M", [["MIA", "M"], ["LA", "M"]]],
    ["played", "M", "P", [["MIA", null], ["LA", null]]],
  ] as const) {
    const x = chosen(to);
    await season(x);
    const g = (await activityAdminData(x.slug))!.games.find((v) => v.id === 4)!;
    assert.deepEqual(g.sides.map((s) => [s.abbr, s.s]), sides, to);
    x.clear();
    assert.match(await x.act({ op: "fix", game: 4, team: "LA", s: quiet }), /don't count for activity right now, so this adds no/, to);
    assert.doesNotMatch(await x.act({ op: "fix", game: 4, team: "LA", s: loud }), /right now/, to);
  }
});

// ---------- every order of the steps ----------

/** Each step as it happens in the league. The data only moves forward; a choice can be changed between any two. */
const forced4 = { g3: { final: true }, g4: { forced: { ...force, kind: "win" as const, team: 4 } } };
const STEPS: [string, (x: ReturnType<typeof tracked>) => Promise<unknown>][] = [
  ["free misses granted", async (x) => { await x.act({ op: "free", person: "user4", count: 2, label: "Vibes Wheel", season: 2027, onward: true }); await x.act({ op: "free", person: "user2", count: 1, label: "Turkey Day", season: 2027, onward: true }); }],
  ["a playoff game played", async (x) => { x.use(played()); await x.sync(); }],
  ["the playoff week missed", async (x) => { x.use(advanced()); await x.sync(); }],
  ["/set on a playoff game", async (x) => { x.use(data(19, forced4)); await activityAfterForce(x.slug, 4); }],
  ["an admin's fix", async (x) => { await x.act({ op: "fix", game: 4, team: "LA", s: "P" }); }],
  ["a grant taken back", async (x) => { await x.act({ op: "unfree", at: x.st().admin!.freeMisses![1].at }); }],
];
/** Runs the steps from `from`, changing to `to` before step `at` (after them all, when `at` is past the last). */
async function run(from: Choice, to: Choice, at: number) {
  const x = chosen(from);
  await x.sync();
  for (const [k, [, step]] of STEPS.entries()) {
    if (k === at && from !== to) await x.choose(to);
    await step(x);
  }
  if (at >= STEPS.length && from !== to) await x.choose(to);
  const games = x.st().games;
  return { totals: x.totals(), chart: x.chart(), cycle: cycle(x), free: coverable(x), games, spends: x.st().admin!.freeSpends };
}

for (const [from, to] of MOVES) {
  test(`order: ${from} to ${to}, before, between and after every step, ends as ${to} from the start`, async () => {
    const want = await run(to, to, 0);
    for (let at = 0; at <= STEPS.length; at++) assert.deepEqual(await run(from, to, at), want, `changed ${at < STEPS.length ? `before: ${STEPS[at][0]}` : "after every step"}`);
  });
}

test("order: the four choices end differently, and a free miss covers a playoff miss only where those count", async () => {
  const ends = {} as Record<Choice, Awaited<ReturnType<typeof run>>>;
  // one at a time: each league stands in for Discord while it runs
  for (const c of ["all", "misses", "played", "none"] as const) ends[c] = await run(c, c, 0);
  // the last steps leave MIA's user with a regular season miss alone (the force credited them), and LA's with none
  assert.deepEqual(ends.all.totals.user4, [1, 1]);
  assert.deepEqual(ends.misses.totals.user4, [0, 1]);
  assert.deepEqual([ends.all.free, ends.misses.free, ends.played.free, ends.none.free], [[0, 0, 0, 1], [0, 0, 0, 1], [0, 0, 0, 1], [0, 0, 0, 1]]);
});

for (const [from, to] of MOVES) {
  test(`order: ${from} to ${to} around the season rollover`, async () => {
    const start = async () => {
      const x = chosen(from);
      await season(x);
      await x.act({ op: "free", person: "user4", count: 2, label: "Vibes Wheel", season: 2027, onward: true });
      return x;
    };
    /** user4 missed a regular season game and a playoff one. */
    const covers = (c: Choice) => (c === "all" || c === "misses" ? 2 : 1);
    const before = await start();
    await before.choose(to);
    assert.deepEqual(coverable(before, ["user4"]), [covers(to)]);
    await rollOver(before);
    assert.deepEqual(before.st().history!["2027"], TOTALS[to]);
    assert.deepEqual(coverable(before, ["user4"]), [covers(to)], "kept as it was counted");

    // the new season's data is there but no sync has kept the old one: the change's own run keeps it, the new way
    const between = await start();
    const next = data(0, { year: 2028 });
    between.use({ ...next, games: next.games.map((g) => ({ ...g, week: g.week - 17, final: false, simmed: null })) });
    await between.choose(to);
    assert.deepEqual(between.st().history!["2027"], TOTALS[to]);
    assert.deepEqual(coverable(between, ["user4"]), [covers(to)]);

    const after = await start();
    await rollOver(after);
    const kept2027 = structuredClone([after.st().history!["2027"], after.st().historyPlayoffMisses, coverable(after, ["user4"])]);
    await after.choose(to);
    assert.deepEqual([after.st().history!["2027"], after.st().historyPlayoffMisses, coverable(after, ["user4"])], kept2027);
    assert.deepEqual(kept2027, [TOTALS[from], undefined, [covers(from)]]);
  });
}

// ---------- a free miss put on a playoff miss ----------

/** user4 holds one that doesn't reach 2027 by itself, so it can be put on 2027's playoff miss. */
async function spendable(from: Choice = "all") {
  const x = chosen(from);
  await season(x);
  // the regular season miss is fixed to played: the playoff one is the only miss left
  await x.act({ op: "fix", game: 2, team: "MIA", s: "P" });
  const at = "2027-01-01T00:00:00.000Z";
  edit(x, (s) => { (s.activity as ActivityState).admin!.freeMisses = [{ person: "user4", tags: ["user4"], name: "user4", count: 1, label: "Vibes Wheel", season: 2028, onward: true, at, by: "Commish" }]; });
  const spend = () => activityAdminAction(x.slug, "Commish", { op: "spend", grant: at, person: "user4", season: 2027 });
  const figures = () => {
    const l = safeFreeLedger(x.st(), x.data(), [], []).ledger!;
    return [l.spentFor(2027, ["user4"]), l.holding({ accounts: ["user4"] }).held];
  };
  const released = () => (x.st().admin!.freeSpends ?? []).map((s) => Boolean(s.released));
  return { ...x, spend, figures, released };
}

test("order: used on a playoff miss: once, and it stays through a change that still counts the miss", async () => {
  const x = await spendable();
  assert.equal((await x.spend()).ok, true);
  assert.deepEqual([x.figures(), x.released()], [[1, 0], [false]]);
  assert.equal((await x.spend()).ok, false, "nothing held to use again");
  for (const to of ["misses", "all", "misses"] as const) {
    await x.choose(to);
    assert.deepEqual([x.figures(), x.released()], [[1, 0], [false]], to);
  }
  await rollOver(x);
  await x.choose("none");
  assert.deepEqual([x.figures(), x.released()], [[1, 0], [false]], "a kept season doesn't change with the choice");
});

for (const to of ["played", "none"] as const) {
  test(`order: used on a playoff miss, then ${to}: held again for good`, async () => {
    const x = await spendable();
    await x.spend();
    await x.choose(to);
    assert.deepEqual([x.figures(), x.released()], [[0, 1], [true]]);
    assert.equal((await x.spend()).ok, false, "no miss to use it on");
    await x.choose("all");
    assert.deepEqual([x.figures(), x.released()], [[0, 1], [true]], "it isn't taken back");
    assert.equal((await x.spend()).ok, true, "but can be used again");
    assert.deepEqual(x.figures(), [1, 0]);
  });

  test(`order: ${to} first: there's no playoff miss to use one on`, async () => {
    const x = await spendable(to);
    assert.equal((await x.spend()).ok, false);
    await x.choose("misses");
    assert.equal((await x.spend()).ok, true);
  });
}

test("order: used on a playoff miss, then /set or a fix makes it played: held again", async () => {
  for (const make of [
    async (x: Awaited<ReturnType<typeof spendable>>) => { await x.act({ op: "fix", game: 4, team: "MIA", s: "P" }); },
    async (x: Awaited<ReturnType<typeof spendable>>) => { x.use(data(19, forced4)); await activityAfterForce(x.slug, 4); },
  ]) {
    const x = await spendable();
    await x.spend();
    await make(x);
    assert.deepEqual([x.figures(), x.released()], [[0, 1], [true]]);
  }
});

test("order: a season closed before this never gets a free miss on a playoff miss, whatever is picked", async () => {
  const x = await spendable();
  await rollOver(x);
  // as the code before this one kept it
  edit(x, (s) => {
    const st = s.activity as ActivityState;
    st.historyPlayoffMisses = { "2027": { user2: 1, user4: 1 } };
  });
  for (const to of ["misses", "played", "none", "all"] as const) {
    await x.choose(to);
    assert.equal((await x.spend()).ok, false, to);
    assert.deepEqual(coverable(x), [0, 0, 0, 0], to);
  }
  assert.equal(x.st().admin!.freeSpends, undefined);
});

// ---------- money under each move ----------

/** money()'s Alpha: one regular season miss and both playoff ones. */
const PAY = { all: 55_000, misses: 55_000, played: 85_000, none: 85_000 };
function paying(from: Choice, o: { st?: ActivityState; settings?: Record<string, unknown> } = {}) {
  const x = money({ st: o.st, settings: { ...SAVED[from], ...o.settings } });
  const pick = (c: Choice) => {
    const rest = { ...x.w.settings };
    delete rest.activityPlayoffs;
    x.w.settings = { ...rest, ...SAVED[c] };
  };
  const roll = () => {
    const st = readActivity({ settings: { ...x.w.settings, activity: x.w.st } } as never)!;
    keepSeason(st, x.w.d);
    delete st.playoffRule;
    x.w.st = Object.assign(st, { season: 2028, games: {}, wrapped: [] });
    x.w.d = league({ year: 2028, stage: 1, week: 0 });
  };
  /** Every send the tab could offer, at every figure in play; then what has gone out altogether. */
  const all = async () => {
    for (let k = 0; k < 2; k++) for (const [kind, expect] of [["pay", 55_000], ["pay", 85_000], ["difference", 30_000]] as const) await x.send(kind, expect);
    return x.w.rows.reduce((s, r) => s + Number(r.amount), 0);
  };
  return { ...x, pick, roll, all };
}

for (const [from, to] of MOVES) {
  for (const how of ["pay", "mark"] as const) {
    test(`order: ${from} to ${to} around a payment (${how}): the higher figure at most, once`, async () => {
      const most = Math.max(PAY[from], PAY[to]);
      const record = (x: ReturnType<typeof paying>, amount: number) => (how === "pay" ? x.pay("alpha", amount) : x.mark("alpha", amount));
      // changed, then paid
      const first = paying(from);
      first.pick(to);
      assert.equal((await record(first, PAY[to])).status, 200);
      assert.equal(await first.all(), PAY[to]);
      first.pick(from);
      assert.equal(await first.all(), most, "changed back");
      first.pick(to);
      assert.equal(await first.all(), most, "and again");
      // paid, then changed
      const second = paying(from);
      assert.equal((await record(second, PAY[from])).status, 200);
      second.pick(to);
      assert.deepEqual((await second.look()).slice(2), [PAY[from], PAY[to] - PAY[from]]);
      assert.equal(await second.all(), most);
      second.pick(from);
      assert.equal(await second.all(), most);
      assert.ok(second.sent().reduce((s, n) => s + n, 0) <= most);
      // the season closes between the two, either way round
      const closed = paying(from);
      await record(closed, PAY[from]);
      closed.roll();
      closed.pick(to);
      assert.equal(await closed.all(), PAY[from], "a closed season doesn't move with the choice");
      const late = paying(from);
      await record(late, PAY[from]);
      late.pick(to);
      late.roll();
      late.pick(from);
      assert.equal(await late.all(), most, "closed the new way");
    });
  }
}

test("misses only pays what all does: the same misses, payout and streak, with playoff-only users still paid", async () => {
  // Alpha played every regular week and one playoff game; Bravo missed a playoff game; Charlie and Dana are only in the playoffs,
  // where Charlie played and Dana missed
  const st = year();
  st.games["118"] = { wk: "1:18", how: "played", by: { 1: { u: "Alpha", s: "P" }, 2: { u: "Bravo", s: "M" }, 3: { u: "Charlie", s: "P" }, 4: { u: "Dana", s: "M" } } };
  const teamsNow = league({}, [team(1, "AAA", "Alpha"), team(2, "BBB", "Bravo"), team(3, "CCC", "Charlie"), team(4, "DDD", "Dana")]);
  const read = async (from: Choice) => {
    const x = money({ st: structuredClone(st), d: teamsNow, members: [...members, member(4, "dana")], settings: { ...SAVED[from], activityStreakBonus: { on: true } } });
    return (await x.view(2027)).rows.map((r) => [r.key, r.misses, r.free, r.payout, r.streak, r.bonus, r.status, r.canPay]);
  };
  const all = await read("all");
  assert.deepEqual(await read("misses"), all);
  assert.deepEqual(all.map((r) => r[0]), ["alpha", "bravo", "charlie", "dana"]);
  assert.deepEqual(all.map((r) => r[1]), [0, 1, 0, 1]);
  // under games played only, the playoff misses go, and someone with nothing else isn't listed
  assert.deepEqual((await read("played")).map((r) => [r[0], r[1]]), [["alpha", 0], ["bravo", 0], ["charlie", 0]]);
  assert.deepEqual((await read("none")).map((r) => r[0]), ["alpha", "bravo"]);
});

test("a free miss on a playoff miss makes the season a No Miss one and is paid for once", async () => {
  const st = year();
  st.admin = { freeMisses: [{ person: "alpha", name: "Alpha", count: 1, label: "Vibes Wheel", season: 2027, onward: true, at: "2027-01-01T00:00:00.000Z", by: "Commish" }] };
  for (const from of ["all", "misses"] as const) {
    const x = money({ st: structuredClone(st), settings: { ...SAVED[from], activityStreakBonus: { on: true } } });
    const r = await x.row("Alpha");
    assert.deepEqual([r.misses, r.free, r.streak, r.bonus, r.payout], [1, 1, 2, 10_000, 110_000], from);
    assert.equal((await x.pay("alpha", 110_000)).status, 200);
    for (const to of ["played", "none", "all", "misses"] as const) {
      x.w.settings = { ...x.w.settings, ...SAVED[to], ...(to === "all" ? { activityPlayoffs: true } : {}) };
      for (const [kind, expect] of [["pay", 110_000], ["difference", 15_000], ["bonus", 10_000]] as const) assert.equal((await x.send(kind, expect)).status, 409, `${from} ${to} ${kind}`);
    }
    assert.deepEqual(x.sent(), [110_000]);
  }
});

// ---------- what's posted when a record changes under a one-sided choice ----------

const totalsEdits = (x: ReturnType<typeof tracked>) => x.discord.sent("PATCH", /\/messages\/totals$/).map((c) => JSON.stringify(c.body));

test("misses only: a playoff game recorded with a miss isn't posted on its own, and the totals message is updated", async () => {
  const x = chosen("misses");
  await x.sync();
  x.use(data(18, { g3: { final: true } }));
  // the commissioner's fix is in before any sync records the game
  edit(x, (s) => { (s.activity as ActivityState).admin = { fixes: [{ game: "3", year: 2027, team: "PIT", s: "M", at: force.at, by: "Commish" }] }; });
  x.clear();
  await x.sync();
  assert.deepEqual(x.posts(), []);
  assert.match(totalsEdits(x).join(), /\(PIT\): 0 played · 2 missed/);

  // the week's wrap-up names the miss: recorded before the advance, then (EA says simmed) only judged by the wrap-up itself
  const fixedMissWrap = async (y: ReturnType<typeof tracked>, d: LeagueData) => {
    y.clear();
    y.use(d);
    await y.sync();
    return y.posts().filter((p) => p.includes("activity wrap-up")).join();
  };
  const both = { g3: { final: true }, g4: { final: true } };
  const recorded = await fixedMissWrap(x, data(19, both));
  const unrecorded = chosen("misses");
  await unrecorded.sync();
  edit(unrecorded, (s) => { (s.activity as ActivityState).admin = { fixes: [{ game: "3", year: 2027, team: "PIT", s: "M", at: force.at, by: "Commish" }] }; });
  for (const wrap of [recorded, await fixedMissWrap(unrecorded, simmedAdvance(both))]) {
    assert.match(wrap, /Set by admins\*\*\\n⚖️ PIT 17 @ CAR 21 · ❌ \w+ \(PIT\) missed/);
    assert.doesNotMatch(wrap, /No misses this week|both played/);
    // the game with the miss isn't also on the list of games with none
    assert.doesNotMatch(wrap.split("No miss recorded (no /set)")[1] ?? "", /PIT/);
  }
});

test("all: a played playoff game with a fixed miss is wrapped up as before", async () => {
  const x = chosen("all");
  await x.sync();
  edit(x, (s) => { (s.activity as ActivityState).admin = { fixes: [{ game: "3", year: 2027, team: "PIT", s: "M", at: force.at, by: "Commish" }] }; });
  x.clear();
  x.use(simmedAdvance({ g3: { final: true }, g4: { final: true } }));
  await x.sync();
  const wrap = x.posts().filter((p) => p.includes("activity wrap-up")).join();
  assert.doesNotMatch(wrap, /Set by admins/);
  assert.match(wrap.split("Counted as played (no /set)")[1] ?? "", /PIT/);
});

test("misses only: a recount with no miss before or after it says nothing; one that takes a miss away is posted", async () => {
  const x = chosen("misses");
  await x.sync();
  x.use(data(19, { g3: { final: true }, g4: { final: true } }));
  await x.sync();
  x.clear();
  // both users credited: played before and after
  const both = { kind: "win" as const, team: 3, activity: [3, 1], by: "Commish", at: force.at };
  x.use(data(19, { g3: { final: true, forced: both as never }, g4: { final: true } }));
  assert.equal(await x.sync(), "Activity: nothing new.");
  assert.deepEqual(x.posts(), []);
  assert.equal(x.st().games["3"].how, "forced");

  const miss = chosen("misses");
  await miss.sync();
  miss.use(advanced());
  await miss.sync();
  miss.clear();
  miss.use(data(19, { g3: { final: true }, g4: { forced: { ...force, activity: [4, 2] } as never } }));
  await miss.sync();
  assert.match(miss.posts().join(), /Recounted.*only misses count/);
  assert.deepEqual(miss.totals().user4, [0, 1]);
});

test("/set before the advance doesn't promise a count for a playoff result that won't be", async () => {
  for (const [to, kind, games, args] of [["played", "sim", SETS[0][1], SETS[0][2]], ["misses", "played", SETS[3][1], SETS[3][2]], ["none", "sim", SETS[0][1], SETS[0][2]]] as const) {
    const x = setting({ ...SAVED[to] });
    await x.sync();
    const r = await slashSet(x, 4, kind, data(18, games), args);
    assert.doesNotMatch(r.reply, /counts it in that week's wrap-up/, `${to} ${kind}: ${r.reply}`);
  }
});
