// /cpugame (discord/cpuGame.ts, cpuChecks.ts): a forced user plays the opponent's team against the CPU. The mark, the
// rules post, and the check of that user's side when the game syncs, in every order the steps can happen. The league is
// read as the site reads it (data file from a fake storage, /set results from the fake database). Fakes only.
import { test } from "node:test";
import assert from "node:assert/strict";
import React from "react";
import { discordWorld, json, smallLeague, type Call, type Row } from "./fixtures/discordWorld";
import { savedRules } from "./fixtures/savedRules";
import { forgetLeagueData, getLeagueData } from "../src/lib/league/load";
import { forgetStorageObject } from "../src/lib/storageCache";
import { standInSupabaseAdmin } from "../src/lib/supabase/server";
import { updateLeagueSettings } from "../src/lib/leagueSettings";
import { auditGames, findingGames, type Finding } from "../src/lib/league/audit";
import { cpuGamesFor, type CpuGames } from "../src/lib/league/cpuGames";
import { applyForced, eaSimmedOf } from "../src/lib/league/simSeen";
import type { LeagueRules } from "../src/lib/league/rules";
import type { LeagueData } from "../src/lib/league/types";
import { sources } from "../src/lib/discord/pictures";
import { cpuCard, cpuGameCmd } from "../src/lib/discord/cpuGame";
import { removeForce, setForce } from "../src/lib/discord/forceResult";
import { gameChannelFinals } from "../src/lib/discord/gameFinals";
import type { GameChannels } from "../src/lib/discord/gameChannels";
import { syncActivity, type ActivityState } from "../src/lib/discord/activity";
import { postNewFindings } from "../src/lib/discord/autoAudit";
import type { Message } from "../src/lib/discord/api";
import { runCommand, type Interaction } from "../src/lib/discord/handlers";
import { NOT_ADMIN } from "../src/lib/discord/admin";
import { COMMANDS } from "../src/lib/discord/commands";
import { helpReply } from "../src/lib/discord/help";
import { settingsOnNewTeamIds } from "../worker/renumber";
import { rulesCards } from "../src/lib/league/rulesCards";
import { rulesToText } from "../src/lib/league/rulesText";

(globalThis as { React?: unknown }).React = React; // the pictures are .tsx
sources.rivalries = async () => null as never;

const STORE = "https://storage.test";
const BASE = "https://example.test";
const noPicture = async () => undefined;

/** The league's rules: a real saved document (CPU stat limits, catches, play calling), one change at will. */
function rules(change: (r: LeagueRules) => void = () => {}): LeagueRules {
  const r = savedRules();
  change(r);
  return r;
}

/** Week 2: game 3 is CAR (team 1, user1) at PIT (team 3, user3), not yet played. */
function unplayed(): LeagueData {
  const d = smallLeague();
  const qb = { ...d.players[0], id: 105, pos: "QB", last: "Passer" };
  d.players.push(qb, { ...qb, id: 106, team: 3 });
  return d;
}
/** The same after the sync that saw it played: both sides broke the rules. */
function playIt(d: LeagueData, simmed: boolean | null = false) {
  d.games = d.games.map((g) => (g.id === 3 ? { ...g, final: true, simmed, as: 56, hs: 10 } : g));
  d.lines = [
    { g: 3, p: 101, t: 1, rc: 12, rcy: 300 },
    { g: 3, p: 105, t: 1, pa: 40, pc: 30, py: 450, ra: 2 },
    { g: 3, p: 103, t: 3, rc: 12, rcy: 350 },
    { g: 3, p: 106, t: 3, pa: 30, py: 500 },
  ];
  d.pulledAt = new Date().toISOString();
}

let people = 0;

/** A league with a channel for game 3, a #game-audits channel, and Discord users linked to CAR and PIT. */
function world(o: { rules?: LeagueRules; final?: boolean; audits?: boolean; settings?: Row; data?: LeagueData } = {}) {
  const data = o.data ?? unplayed();
  if (o.final) playIt(data);
  const w = discordWorld({ data, settings: o.settings });
  delete process.env.LOCAL_LEAGUE_DATA;
  process.env.SUPABASE_SERVICE_ROLE_KEY = "test";
  process.env.NEXT_PUBLIC_SUPABASE_URL = STORE;
  standInSupabaseAdmin(w.db.client);
  const discord = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = String(input);
    if (!url.startsWith(STORE)) return discord(input, init);
    return url.includes("/data.json.gz") ? new Response(JSON.stringify(w.data)) : new Response("", { status: 404 });
  }) as typeof fetch;
  const cat = w.discord.add({ name: "2027 - Week 2", type: 4 });
  const game = w.discord.add({ name: "panthers-at-steelers", parent_id: cat });
  const audits = w.discord.add({ name: "game-audits" });
  Object.assign(w.settings(), {
    rules: o.rules ?? rules(),
    gameChannels: { weeks: { "2027:1:1": { categoryId: cat, name: "2027 - Week 2", games: { 3: { channelId: game, messageId: "m" } } } } } satisfies GameChannels,
    ...(o.audits === false ? {} : { auditChannels: { categoryId: "audits", channels: { games: audits } } }),
  });
  const link = (name: string) => {
    const n = ++people, discordId = `9000000000000${n}`;
    w.db.users.push({ id: `site-${n}`, app_metadata: { discord_id: discordId } });
    (w.db.tables.ea_connections ||= []).push({ user_id: `site-${n}`, persona_name: name });
    return discordId;
  };
  const car = link("user1"), pit = link("user3"), rams = link("user2");
  w.db.tables.league_members = [];
  const fresh = () => { forgetStorageObject("league-data", `${w.slug}/data.json.gz`); forgetLeagueData(w.slug); };
  const load = async () => { fresh(); return (await getLeagueData(w.slug))!; };
  const sync = async () => { fresh(); return gameChannelFinals(w.slug); };
  const mark = async (user = car, over: { game?: unknown; channelId?: string; draw?: typeof noPicture } = {}) =>
    cpuGameCmd(w.lg(), await load(), { user, game: "game" in over ? over.game : 3, channelId: over.channelId, by: "admin-1" }, { base: BASE, draw: over.draw ?? noPicture });
  /** A change to the saved settings between runs (the revision goes up, as the database's trigger does). */
  const change = (f: (s: Row) => void) => { f(w.settings()); w.row().settings_rev = Number(w.row().settings_rev) + 1; };
  const force = async (kind = "win") => setForce(w.lg(), await load(), { game: 3, kind, team: kind === "sim" ? null : "CAR", by: "an admin" });
  const posts = (ch: string) => w.discord.sent("POST", new RegExp(`^/channels/${ch}/messages$`));
  const text = (c: Call) => `${c.body.content ?? ""}\n${((c.body.embeds as { description?: string }[] | undefined) ?? []).map((e) => e.description ?? "").join("\n")}`;
  /** The check's posts in a channel (not the rules post, box score or /set notes). */
  const checks = (ch: string) => posts(ch).map(text).filter((t) => /vs-CPU check/.test(t) && !/^⚖️/.test(t));
  const marked = () => cpuGamesFor(w.settings(), 2027)["3"];
  return { ...w, game, audits, cat, car, pit, rams, load, sync, mark, change, force, posts, checks, marked, text };
}

const count = (s: string, re: RegExp) => s.match(new RegExp(re, "g"))?.length ?? 0;
/** The five rules CAR broke, once each way the game is posted. */
function assertCarFindings(posts: string[]) {
  assert.equal(posts.length, 1, posts.join("\n---\n"));
  const t = posts[0];
  assert.match(t, /\*\*5 violations\*\* on 1 team/);
  for (const re of [/Catches in a game: Pat Player1/, /Play-calling split: 95\.2% passing/, /300 receiving yards/, /450 passing yards/, /Team points cap: scored 56/]) assert.equal(count(t, re), 1, String(re));
  assert.doesNotMatch(t, /PIT Steelers|350 receiving|500 passing/);
}

// ---------- the audit itself ----------

const gameFindings = (fs: Finding[]) => fs.filter((f) => findingGames.get(f) === 3);

test("audit: a marked game is checked for the marked side only, and a forced one only when EA says it was played", () => {
  const d = unplayed();
  playIt(d);
  const marks = new Map([[3, 1]]);
  const plain = gameFindings(auditGames(d, rules()).findings);
  assert.ok(plain.some((f) => f.team === 3), "unmarked, the other side's per-game rules count");
  const mine = gameFindings(auditGames(d, rules(), undefined, marks).findings);
  assert.deepEqual([...new Set(mine.map((f) => f.team))], [1]);
  assert.equal(mine.length, 5);
  assert.equal(gameFindings(auditGames(d, rules(), 3, marks).findings).length, 0, "/audit games team:PIT leaves it out");

  // /set forces it: skipped without the mark, checked with it
  applyForced(d.games, { 3: { kind: "win", team: 1 } });
  assert.equal(d.games.find((g) => g.id === 3)!.simmed, true);
  assert.equal(gameFindings(auditGames(d, rules()).findings).length, 0);
  assert.deepEqual(gameFindings(auditGames(d, rules(), undefined, marks).findings).map((f) => f.text), mine.map((f) => f.text));
  assert.match(auditGames(d, rules(), undefined, marks).notes.join(" "), /\/cpugame: 1 game/);

  for (const ea of [true, null]) {
    const x = unplayed();
    playIt(x, ea);
    applyForced(x.games, { 3: { kind: "win", team: 1 } });
    assert.equal(gameFindings(auditGames(x, rules(), undefined, marks).findings).length, 0, `EA ${ea}`);
  }
  // a mark for a team that isn't in the game is no mark
  const y = unplayed();
  playIt(y);
  assert.deepEqual(auditGames(y, rules(), undefined, new Map([[3, 4]])), auditGames(y, rules()));
});

test("audit: season totals are the same with a mark, and a real CPU opponent isn't counted twice", () => {
  const d = unplayed();
  playIt(d);
  const season = (fs: Finding[]) => fs.filter((f) => !findingGames.has(f)).map((f) => `${f.team} ${f.text}`);
  const all = rules((r) => { r.games.seasonCatch.on = true; });
  assert.deepEqual(season(auditGames(d, all, undefined, new Map([[3, 1]])).findings), season(auditGames(d, all).findings));
  // PIT truly has no user: what's found for CAR is what was found before
  d.teams[2].user = "";
  d.games = d.games.map((g) => (g.id === 3 ? { ...g, hadUser: { home: false, away: true } } : g));
  const before = auditGames(d, rules()).findings, after = auditGames(d, rules(), undefined, new Map([[3, 1]])).findings;
  assert.deepEqual(after, before);
  assert.equal(new Set(after.map((f) => `${f.team} ${f.text}`)).size, after.length);
});

test("audit: what EA said is kept under a force, however often it's laid over", () => {
  for (const ea of [true, false, null]) {
    const d = unplayed();
    playIt(d, ea);
    const g = d.games.find((x) => x.id === 3)!;
    applyForced(d.games, { 3: { kind: "sim" } });
    applyForced(d.games, { 3: { kind: "sim" } });
    assert.equal(g.simmed, true);
    assert.equal(eaSimmedOf(g), ea);
  }
});

// ---------- the command ----------

const command = (w: ReturnType<typeof world>, user: string, o: { roles?: string[]; channel?: string } = {}) =>
  ({ type: 2, application_id: "app", token: "t", guild_id: w.guild, channel_id: o.channel ?? w.game, data: { name: "cpugame", options: [{ name: "user", value: user }] }, member: { roles: o.roles ?? ["role-admin"], user: { id: "admin-1", username: "admin" } } }) as unknown as Interaction;

test("/cpugame: admins only", async () => {
  const x = world();
  const r = await runCommand(command(x, x.car, { roles: [] }), BASE);
  assert.equal(r.content, NOT_ADMIN);
  assert.equal(x.settings().cpuGames, undefined);
  assert.equal(x.posts(x.game).length, 0);
});

test("/cpugame in the game's channel: marks the user's team and posts the rules picture there, with ids only saved", async () => {
  const x = world();
  const r = await runCommand(command(x, x.car), BASE);
  assert.match(r.content!, /is marked as playing the CPU as \*\*CAR\*\* in 2027 Week 2: CAR @ PIT/);
  const [post] = x.posts(x.game);
  assert.equal(x.posts(x.game).length, 1);
  assert.match(String(post.body.content), new RegExp(`<@${x.car}> is playing the CPU as \\*\\*Carolina Panthers\\*\\* \\(CAR\\)`));
  assert.ok((post.body.attachments as unknown[]).length >= 1, "the picture is attached");
  assert.deepEqual(post.body.allowed_mentions, { parse: [] });
  const saved = x.marked();
  assert.deepEqual({ team: saved.team, user: saved.user, by: saved.by, card: saved.card }, { team: 1, user: x.car, by: "admin-1", card: true });
  assert.doesNotMatch(JSON.stringify(x.settings().cpuGames), /user1|Carolina|admin"/);
  // again, same user: not posted twice
  assert.match((await runCommand(command(x, x.car), BASE)).content!, /already posted/);
  assert.equal(x.posts(x.game).length, 1);
});

test("/cpugame: the picture is the Playing the CPU section, and a league without one gets its stat limits card", () => {
  const r = rules();
  assert.equal(cpuCard(rulesCards(rulesToText(r), r))!.title, "Playing the CPU");
  r.sections = [];
  assert.ok(cpuCard(rulesCards(rulesToText(r), r))!.caps);
});

test("/cpugame refuses someone who runs neither team, hasn't linked, or a channel that isn't a game's", async () => {
  const x = world();
  assert.match(await x.mark(x.rams), /doesn't run either team in 2027 Week 2: CAR @ PIT\. Nothing was changed/);
  assert.match(await x.mark("123456"), /hasn't linked their Discord with `\/connect`/);
  assert.match(await x.mark(x.car, { game: undefined, channelId: x.audits }), /Run this in a game's channel/);
  assert.equal(x.settings().cpuGames, undefined);
  assert.equal(x.posts(x.game).length, 0);
});

test("/cpugame: a refused post keeps the mark and says to run it again; a failed save posts nothing", async () => {
  const x = world();
  x.failSave(x.changes("cpuGames"));
  assert.match(await x.mark(), /Couldn't save that/);
  assert.equal(x.posts(x.game).length, 0);
  x.db.hooks.fail = undefined;
  x.discord.on = (m, p) => (m === "POST" && p === `/channels/${x.game}/messages` ? json({}, 500) : undefined);
  assert.match(await x.mark(), /couldn't post .* run `\/cpugame` again/);
  assert.equal(x.marked().card, undefined);
  x.discord.on = undefined;
  assert.match(await x.mark(), /Posted the rules/);
});

test("/cpugame again before the game is final changes who is marked, and only they are checked", async () => {
  const x = world();
  await x.mark(x.car);
  await x.mark(x.pit);
  assert.equal(x.marked().team, 3);
  assert.equal(x.posts(x.game).length, 2);
  playIt(x.data);
  await x.sync();
  const [found] = x.checks(x.game);
  assert.match(found, /PIT Steelers/);
  assert.doesNotMatch(found, /Carolina Panthers|CAR Panthers|300 receiving/);
});

// ---------- the orders things happen in ----------

test("the game syncs: box score, then the findings in the game channel and #game-audits, once, however often it syncs", async () => {
  const x = world();
  await x.mark();
  await x.sync();
  assert.equal(x.checks(x.game).length, 0, "not played yet");
  playIt(x.data);
  const said = await x.sync();
  assertCarFindings(x.checks(x.game));
  assertCarFindings(x.checks(x.audits));
  const inGame = x.posts(x.game).map(x.text);
  assert.ok(inGame.findIndex((t) => /Final\./.test(t)) < inGame.findIndex((t) => /vs-CPU check/.test(t)), "after the box score");
  assert.match(said, /5 findings posted in the game channel; .*5 findings posted in #game-audits/);
  assert.doesNotMatch(said, /user1|<@|9000000000000/, "the sync's report is public");
  await x.sync();
  await x.sync();
  assert.equal(x.checks(x.game).length, 1);
  assert.equal(x.checks(x.audits).length, 1);
  assert.ok((x.settings().gameChannels as GameChannels).finalsAt);
});

test("mark before the force and force before the mark post the same findings", async () => {
  const run = async (order: "mark" | "force") => {
    const x = world();
    if (order === "mark") { await x.mark(); await x.force(); } else { await x.force(); await x.mark(); }
    playIt(x.data);
    await x.sync();
    assert.equal((await x.load()).games.find((g) => g.id === 3)!.simmed, true, "the force shows it simmed");
    assertCarFindings(x.checks(x.game));
    assertCarFindings(x.checks(x.audits));
  };
  await run("mark");
  await run("force");
});

test("/set remove on a marked game: the mark stays, and nothing posts twice", async () => {
  const x = world();
  await x.force();
  await x.mark();
  playIt(x.data);
  await x.sync();
  await removeForce(x.lg(), await x.load(), { game: 3 });
  await x.sync();
  assert.equal(x.marked().team, 1);
  assert.equal(x.checks(x.game).length, 1);
  assert.equal(x.checks(x.audits).length, 1);
});

test("marked after the game is final: checked at once, not again at the next sync, and the mark then stays", async () => {
  const x = world({ final: true });
  await x.sync(); // the box score
  const r = await x.mark();
  assert.match(r, /already final, so it was checked now/);
  assertCarFindings(x.checks(x.game));
  assertCarFindings(x.checks(x.audits));
  await x.sync();
  assert.equal(x.checks(x.game).length + x.checks(x.audits).length, 2);
  assert.match(await x.mark(x.pit), /already final and its vs-CPU check is posted .* mark stays/);
  assert.equal(x.marked().team, 1);
});

test("EA reports the game simmed: one line in the channel, no findings", async () => {
  const x = world();
  await x.force();
  await x.mark();
  playIt(x.data, true);
  await x.sync();
  await x.sync();
  assert.equal(x.checks(x.game).length, 1);
  assert.match(x.checks(x.game)[0], /EA reports this game as simmed, so there was nothing to check/);
  assert.equal(x.checks(x.audits).length, 0);
});

test("EA hasn't said: one line, and it's checked once the live check learns it was played", async () => {
  const x = world();
  await x.force();
  await x.mark();
  playIt(x.data, null);
  await x.sync();
  await x.sync();
  assert.equal(x.checks(x.game).length, 1);
  assert.match(x.checks(x.game)[0], /hasn't said whether this game was played or simmed/);
  x.change((s) => { s.simSeen = { 3: [0, 1, 1, "2027-09-11T00:00:00Z"] }; });
  await x.sync();
  assertCarFindings(x.checks(x.game).slice(1));
  assertCarFindings(x.checks(x.audits));
});

test("no violations: one line in the game channel, none in #game-audits; and not before the stats are in", async () => {
  const x = world();
  await x.mark();
  playIt(x.data);
  const lines = x.data.lines;
  x.data.games = x.data.games.map((g) => (g.id === 3 ? { ...g, as: 20 } : g));
  x.data.lines = [];
  await x.sync();
  assert.equal(x.checks(x.game).length, 0);
  assert.equal(lines.length, 4);
  x.data.lines = [{ g: 3, p: 101, t: 1, rc: 2, rcy: 30 }, { g: 3, p: 105, t: 1, pa: 20, py: 200, ra: 20 }];
  await x.sync();
  await x.sync();
  assert.deepEqual(x.checks(x.game).map((t) => t.trim()), [`✅ vs-CPU check: no violations for <@${x.car}> (CAR).`]);
  assert.equal(x.checks(x.audits).length, 0);
});

test("the game channel is already gone: #game-audits only", async () => {
  const x = world();
  await x.mark();
  playIt(x.data);
  x.discord.channels = x.discord.channels.filter((c) => c.id !== x.game);
  x.discord.on = (m, p) => (p === `/channels/${x.game}/messages` ? json({ message: "Unknown Channel" }, 404) : undefined);
  await x.sync();
  await x.sync();
  assertCarFindings(x.checks(x.audits));
});

test("no game channels at all any more: the marked game still posts in #game-audits", async () => {
  const x = world();
  await x.mark();
  playIt(x.data);
  x.change((s) => { delete s.gameChannels; });
  assert.match(await x.sync(), /^No game channels\.; .*#game-audits/);
  await x.sync();
  assertCarFindings(x.checks(x.audits));
  assert.equal(x.settings().gameChannels, undefined);
});

test("no #game-audits channel: the game channel only, none is made, and it posts there once one exists", async () => {
  const x = world({ audits: false });
  assert.match(await x.mark(), /no #game-audits channel yet/);
  playIt(x.data);
  const said = await x.sync();
  assert.match(said, /no #game-audits channel, so it's in the game channel only/);
  assertCarFindings(x.checks(x.game));
  assert.equal(x.discord.sent("POST", /^\/guilds\//).length, 0);
  assert.ok((x.settings().gameChannels as GameChannels).finalsAt, "nothing to retry every 15 minutes");
  x.change((s) => { s.auditChannels = { categoryId: "a", channels: { games: x.audits } }; });
  await x.sync();
  assert.equal(x.checks(x.game).length, 1);
  assertCarFindings(x.checks(x.audits));
});

test("automatic audit posts off or on: the marked game posts once, and the automatic audit leaves it alone", async () => {
  for (const autoOn of [false, true]) {
    const r = rules((c) => { c.autoAudit = { on: autoOn }; });
    const x = world({ rules: r });
    // as after an earlier sync: the automatic audit has a record, so anything new to it posts
    x.change((s) => { s.auditPosted = { games: { season: 2027, keys: [] } }; });
    await x.mark();
    playIt(x.data);
    await x.sync();
    const auto: string[] = [];
    const run = () => postNewFindings({ slug: x.slug, name: "Test League" }, structuredClone(x.data), null, BASE, {
      settings: async () => structuredClone(x.settings()),
      save: (mutate) => updateLeagueSettings(x.id, mutate),
      channelGuild: async () => x.guild,
      post: async (_c, msg: Message) => { auto.push(`${msg.embeds![0].description}`); return null; },
      storeUses: async () => null,
    }, () => {});
    await run();
    await run();
    assert.equal(auto.filter((t) => /in Wk 2 CAR @ PIT/.test(t)).length, 0, `auto ${autoOn}`);
    assertCarFindings(x.checks(x.audits));
    // without the mark, the same run would have posted both sides' game
    if (autoOn) {
      x.change((s) => { delete s.cpuGames; });
      await run();
      assert.match(auto.join("\n"), /PIT Team|Steelers[\s\S]*in Wk 2 CAR @ PIT/);
    }
  }
});

test("/cpugame while a sync is posting: each finding still goes out once in each place", async () => {
  const x = world({ final: true });
  await Promise.all([x.sync(), x.mark()]);
  await x.sync();
  assertCarFindings(x.checks(x.game));
  assertCarFindings(x.checks(x.audits));
});

test("/set on a marked game doesn't say audits skip it", async () => {
  const x = world();
  await x.mark();
  assert.match(await x.force(), /leaves it out \(except the vs-CPU check set with \/cpugame\)/);
  assert.match(x.posts(x.game).map(x.text).join("\n"), /or audits \(except the vs-CPU check set with \/cpugame\)/);
  const unmarked = world();
  assert.doesNotMatch(await unmarked.force(), /cpugame/);
});

test("preseason games are refused, and a playoff game the audit leaves out says so", async () => {
  const data = unplayed();
  data.games = data.games.map((g) => (g.id === 3 ? { ...g, stage: 0 } : g));
  const pre = world({ data });
  assert.match(await pre.mark(), /Only regular season and playoff games are audited/);
  assert.equal(pre.settings().cpuGames, undefined);

  const playoffs = unplayed();
  playoffs.games = playoffs.games.map((g) => (g.id === 3 ? { ...g, week: 18 } : g));
  const x = world({ data: playoffs });
  assert.match(await x.mark(), /leaves playoff games out, so this one won't be checked/);
  playIt(x.data);
  await x.sync();
  await x.sync();
  assert.equal(x.checks(x.game).length, 1);
  assert.match(x.checks(x.game)[0], /leaves playoff games out/);
  assert.equal(x.checks(x.audits).length, 0);
});

// ---------- failures stay here ----------

test("a check that can't post costs nothing else: box score, closing and the retry", async () => {
  for (const how of ["500", "throw"] as const) {
    const x = world();
    await x.mark();
    playIt(x.data);
    x.discord.on = (m, p, body) => (m === "POST" && /vs-CPU check/.test(String(body.content)) ? (how === "throw" ? "throw" : json({}, 500)) : undefined);
    const said = await x.sync();
    assert.match(said, /1 box score posted/);
    assert.match(said, /couldn't post in the game channel/);
    const state = () => x.settings().gameChannels as GameChannels;
    assert.ok(state().weeks["2027:1:1"].games["3"].finalPostedAt);
    assert.equal(state().finalsAt, undefined, "the 15-minute cron tries again");
    assert.deepEqual(x.marked().posted?.channel, []);
    // 12 hours on, the channel still closes; what's owed then goes to #game-audits
    x.change((s) => { (s.gameChannels as GameChannels).weeks["2027:1:1"].games["3"].finalPostedAt = new Date(Date.now() - 13 * 3_600_000).toISOString(); });
    await x.sync();
    assert.ok(state().weeks["2027:1:1"].games["3"].closedAt, how);
    x.discord.on = undefined;
    const tried = x.checks(x.audits).length; // the refused tries are in the call list too
    await x.sync();
    await x.sync();
    assertCarFindings(x.checks(x.audits).slice(tried));
  }
});

test("unreadable marks or a failing table stop only this feature", async () => {
  for (const cpuGames of ["junk", { 2027: "junk" }, { 2027: { 3: "junk", 4: null } }, { 2027: { 3: { team: "CAR" } } }] as unknown[]) {
    const x = world({ final: true });
    x.change((s) => { s.cpuGames = cpuGames; });
    assert.match(await x.sync(), /1 box score posted/);
    assert.equal(x.checks(x.game).length + x.checks(x.audits).length, 0);
  }
  const x = world({ final: true });
  x.change((s) => { s.cpuGames = { 2027: { 3: { team: 1, user: x.car, by: "a", at: "" } } } satisfies CpuGames; });
  x.failSave((next) => Boolean((next.cpuGames as CpuGames)["2027"]["3"].posted?.channel?.length));
  assert.match(await x.sync(), /1 box score posted/);
  assert.equal(x.checks(x.game).length, 1, "a post that couldn't be recorded stops there");
  assert.equal(x.checks(x.audits).length, 0);
});

test("the league advances: the findings are posted before the week's channels are deleted", async () => {
  const x = world();
  await x.mark();
  playIt(x.data);
  x.data.season = { ...x.data.season, week: 2, title: "Week 3" };
  await x.sync();
  const at = (f: (c: Call) => boolean) => x.discord.calls.findIndex(f);
  const posted = at((c) => c.method === "POST" && c.path === `/channels/${x.game}/messages` && /vs-CPU check/.test(String(c.body.content)));
  const deleted = at((c) => c.method === "DELETE" && c.path === `/channels/${x.game}`);
  assert.ok(posted >= 0 && deleted > posted);
  assertCarFindings(x.checks(x.audits));
});

// ---------- credit and misses don't change ----------

test("activity counts a forced game the same with and without a /cpugame mark", async () => {
  const run = async (withMark: boolean) => {
    const x = world();
    const channel = x.discord.add({ name: "activity-tracker-week" });
    x.change((s) => { s.activity = { lock: 2, categoryId: "cat", channelId: channel, seasonChannelId: channel, cycleChannelId: channel, totalsMessageId: "totals", season: 2027, start: "1:0", games: {}, wrapped: [] } satisfies ActivityState; });
    await x.force();
    if (withMark) await x.mark();
    playIt(x.data);
    x.data.season = { ...x.data.season, week: 2, title: "Week 3" };
    await x.load();
    await syncActivity(x.slug);
    const st = x.settings().activity as ActivityState;
    return { games: st.games, wrapped: st.wrapped, posts: x.posts(channel).map(x.text) };
  };
  const without = await run(false), withIt = await run(true);
  assert.equal(without.games["3"].how, "forced");
  assert.deepEqual(without.games["3"].by, { 1: { u: "user1", s: "P" }, 3: { u: "user3", s: "M" } });
  assert.deepEqual(withIt, without);
});

// ---------- the rest ----------

test("an EA team renumbering moves the mark with everything else", () => {
  const s = { cpuGames: { 2027: { 3: { team: 1, user: "u", by: "a", at: "" } } } };
  const out = settingsOnNewTeamIds(s, new Map([[1, 501]]))!;
  assert.equal((out.cpuGames as CpuGames)["2027"]["3"].team, 501);
});

test("/cpugame is registered with a required user, and /help explains it", () => {
  const c = (COMMANDS as { name: string; description: string; options?: { name: string; type: number; required?: boolean; autocomplete?: boolean }[] }[]).find((x) => x.name === "cpugame")!;
  assert.ok(c.description.length <= 100);
  assert.deepEqual(c.options!.map((o) => [o.name, o.type, Boolean(o.required)]), [["user", 6, true], ["game", 3, false]]);
  for (const o of c.options!) assert.ok((o as { description?: string }).description!.length <= 100);
  const help = JSON.stringify(helpReply({ command: "cpugame" }));
  assert.match(help, /League admins/);
  assert.match(help, /only that user's side is checked/);
  assert.match(JSON.stringify(helpReply({})), /\/cpugame/);
});
