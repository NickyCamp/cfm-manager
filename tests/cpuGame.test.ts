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
import { rulesFrom } from "../src/lib/league/rules";
import { cpuGameChecks } from "../src/lib/discord/cpuChecks";
import { runAudit } from "../src/lib/discord/audit";
import { applyForced, eaSimmedOf } from "../src/lib/league/simSeen";
import type { LeagueRules } from "../src/lib/league/rules";
import type { LeagueData } from "../src/lib/league/types";
import { sources } from "../src/lib/discord/pictures";
import { cpuCard, cpuGameCmd } from "../src/lib/discord/cpuGame";
import { removeForce, setForce } from "../src/lib/discord/forceResult";
import { gameChannelFinals, gameChannelsCron } from "../src/lib/discord/gameFinals";
import type { GameChannels } from "../src/lib/discord/gameChannels";
import { syncActivity, type ActivityState } from "../src/lib/discord/activity";
import { postNewFindings } from "../src/lib/discord/autoAudit";
import { findingKey } from "../src/lib/league/auditKeys";
import type { Message } from "../src/lib/discord/api";
import { autocomplete, runCommand, type Interaction } from "../src/lib/discord/handlers";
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
  const storage = { down: false };
  globalThis.fetch = (async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = String(input);
    if (!url.startsWith(STORE)) return discord(input, init);
    return url.includes("/data.json.gz") && !storage.down ? new Response(JSON.stringify(w.data)) : new Response("", { status: 404 });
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
  const mark = async (user = car, over: { game?: unknown; channelId?: string; draw?: typeof noPicture; action?: string } = {}) =>
    cpuGameCmd(w.lg(), await load(), { user, game: "game" in over ? over.game : 3, action: over.action, channelId: over.channelId, by: "admin-1" }, { base: BASE, draw: over.draw ?? noPicture });
  const unmark = () => mark("", { action: "remove" });
  const cron = async () => { fresh(); return (await gameChannelsCron())[w.slug]; };
  const state = () => w.settings().gameChannels as GameChannels;
  /** A change to the saved settings between runs (the revision goes up, as the database's trigger does). */
  const change = (f: (s: Row) => void) => { f(w.settings()); w.row().settings_rev = Number(w.row().settings_rev) + 1; };
  const force = async (kind = "win") => setForce(w.lg(), await load(), { game: 3, kind, team: kind === "sim" ? null : "CAR", by: "an admin" });
  const posts = (ch: string) => w.discord.sent("POST", new RegExp(`^/channels/${ch}/messages$`));
  const text = (c: Call) => `${c.body.content ?? ""}\n${((c.body.embeds as { description?: string }[] | undefined) ?? []).map((e) => e.description ?? "").join("\n")}`;
  /** The check's posts in a channel (not the rules post, box score or /set notes). */
  const checks = (ch: string) => posts(ch).map(text).filter((t) => /vs-CPU check/.test(t) && !/^⚖️/.test(t));
  const marked = () => cpuGamesFor(w.settings(), 2027)["3"];
  return { ...w, game, audits, cat, car, pit, rams, storage, load, sync, cron, state, fresh, mark, unmark, change, force, posts, checks, marked, text };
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

/** One run of the automatic audit posts; what it posted. */
async function autoAudit(x: ReturnType<typeof world>): Promise<string> {
  const auto: string[] = [];
  await postNewFindings({ slug: x.slug, name: "Test League" }, structuredClone(x.data), null, BASE, {
    settings: async () => structuredClone(x.settings()),
    save: (mutate) => updateLeagueSettings(x.id, mutate),
    channelGuild: async () => x.guild,
    post: async (_c, msg: Message) => { auto.push(`${msg.embeds![0].description}`); return null; },
    video: async () => null,
    storeUses: async () => null,
  }, () => {});
  return auto.join("\n");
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
  d.lines = d.lines.map((l) => (l.p === 101 ? { ...l, rc: 24, rctd: 5 } : l.p === 105 ? { ...l, ptd: 5 } : l));
  const season = (fs: Finding[]) => fs.filter((f) => !findingGames.has(f)).map((f) => `${f.team} ${f.rule} ${f.text}`);
  const all = rules((r) => { r.games.seasonCatch.on = true; r.games.tdSplit.on = true; });
  const plain = season(auditGames(d, all).findings);
  assert.ok(plain.some((t) => /^1 Season catch share .*24 of 24/.test(t)), plain.join("\n"));
  assert.ok(plain.some((t) => /^1 Pass\/rush TD split/.test(t)), plain.join("\n"));
  assert.deepEqual(season(auditGames(d, all, undefined, new Map([[3, 1]])).findings), plain);
  // PIT truly has no user: what's found for CAR is what was found before
  d.teams[2].user = "";
  d.games = d.games.map((g) => (g.id === 3 ? { ...g, hadUser: { home: false, away: true } } : g));
  const before = auditGames(d, all).findings, after = auditGames(d, all, undefined, new Map([[3, 1]])).findings;
  assert.ok(before.length >= 7);
  assert.deepEqual(after, before);
  assert.equal(new Set(after.map((f) => `${f.team} ${f.text}`)).size, after.length);
});

test("audit: a marked playoff game is checked, the league's other playoff games still aren't, and season totals don't move", () => {
  const d = unplayed();
  playIt(d);
  d.games = d.games.map((g) => (g.id === 3 ? { ...g, week: 18 } : g.id === 4 ? { ...g, week: 18, final: true, simmed: false, as: 56, hs: 3 } : g));
  d.lines.push({ g: 4, p: 102, t: 2, rc: 12, rcy: 300 }, { g: 1, p: 101, t: 1, rc: 30, rcy: 100 });
  const all = rules((r) => { r.games.seasonCatch.on = true; });
  assert.equal(all.games.includePlayoffs, false);
  const plain = auditGames(d, all).findings;
  assert.equal(plain.filter((f) => [3, 4].includes(findingGames.get(f)!)).length, 0, "both playoff games left out");
  const marked = auditGames(d, all, undefined, new Map([[3, 1]])).findings;
  assert.equal(marked.filter((f) => findingGames.get(f) === 3).length, 5);
  assert.equal(marked.filter((f) => findingGames.get(f) === 4).length, 0);
  assert.match(marked.find((f) => findingGames.get(f) === 3)!.text, /Wild Card CAR @ PIT/);
  assert.deepEqual(marked.filter((f) => findingGames.get(f) !== 3), plain, "everything else, season totals too, is as before");
});

test("audit: with the blowout rule on, or stat limits in every game, only the marked side of a marked game is flagged", () => {
  const d = unplayed();
  playIt(d);
  const all = rules((r) => { r.padding.blowout = { on: true, margin: 10 }; r.padding.playerCaps.scope = "all"; });
  const of = (marks?: Map<number, number>) => auditGames(d, all, undefined, marks).findings.filter((f) => findingGames.get(f) === 3);
  assert.ok(of().some((f) => f.team === 3 && /350 receiving/.test(f.text)), "unmarked, both sides' stat limits count");
  const car = of(new Map([[3, 1]]));
  assert.deepEqual([...new Set(car.map((f) => f.team))], [1]);
  assert.ok(car.some((f) => f.rule === "Blowout margin"));
  assert.ok(car.some((f) => /300 receiving/.test(f.text)));
  // the loser is marked: the winner's blowout isn't theirs
  const pit = of(new Map([[3, 3]]));
  assert.deepEqual([...new Set(pit.map((f) => f.team))], [3]);
  assert.ok(!pit.some((f) => f.rule === "Blowout margin"));
});

test("/audit games reads the marks from the settings", () => {
  const d = unplayed();
  playIt(d);
  const settings = { rules: rules(), cpuGames: { 2027: { 3: { team: 1, user: "u", by: "a", at: "" } } } };
  const of = (s: Row) => runAudit("games", d, null, s).findings.filter((f) => findingGames.get(f) === 3);
  assert.ok(of({ rules: rules() }).some((f) => f.team === 3));
  assert.deepEqual([...new Set(of(settings).map((f) => f.team))], [1]);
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

const command = (w: ReturnType<typeof world>, user: string, o: { roles?: string[]; channel?: string; options?: { name: string; value: string }[] } = {}) =>
  ({ type: 2, application_id: "app", token: "t", guild_id: w.guild, channel_id: o.channel ?? w.game, data: { name: "cpugame", options: o.options ?? [{ name: "user", value: user }] }, member: { roles: o.roles ?? ["role-admin"], user: { id: "admin-1", username: "admin" } } }) as unknown as Interaction;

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

test("/set remove on a marked game clears the mark; what was posted stays and nothing posts again", async () => {
  const x = world();
  await x.force();
  await x.mark();
  playIt(x.data);
  await x.sync();
  assert.match(await removeForce(x.lg(), await x.load(), { game: 3 }), /The \/cpugame mark is cleared too; anything it posted stays/);
  assert.equal(x.marked(), undefined);
  await x.sync();
  assertCarFindings(x.checks(x.game));
  assertCarFindings(x.checks(x.audits));
  assert.equal(x.discord.sent("DELETE", /messages/).length, 0);
  // marked again: it was all posted already
  assert.match(await x.mark(), /Already in the game channel\. Already in #game-audits\./);
  assert.equal(x.checks(x.game).length + x.checks(x.audits).length, 2);
});

test("/set remove on a marked game with no force takes the mark off, and its box lists that game", async () => {
  const x = world();
  const box = async () => autocomplete({ type: 4, guild_id: x.guild, channel_id: x.game, data: { name: "set", options: [{ type: 1, name: "remove", options: [{ type: 3, name: "game", value: "", focused: true }] }] }, member: { roles: ["role-admin"], user: { id: "admin-1", username: "admin" } } } as unknown as Interaction);
  assert.deepEqual(await box(), []);
  await x.mark();
  assert.deepEqual((await box()).map((c) => c.value), ["3"]);
  assert.match(await removeForce(x.lg(), await x.load(), { game: 3 }), /Removed the \/cpugame mark from CAR @ PIT.*had no force/);
  assert.equal(x.marked(), undefined);
  playIt(x.data);
  await x.sync();
  assert.equal(x.checks(x.game).length + x.checks(x.audits).length, 0);
  assert.match(await removeForce(x.lg(), await x.load(), { game: 3 }), /doesn't have a force/);
});

test("/cpugame action:Remove clears the mark before the game: nothing is checked", async () => {
  const x = world();
  await x.mark();
  const r = await runCommand(command(x, "", { options: [{ name: "action", value: "remove" }] }), BASE);
  assert.match(r.content!, /Removed the \/cpugame mark from 2027 Week 2: CAR @ PIT/);
  assert.equal(x.marked(), undefined);
  assert.match(await x.unmark(), /has no \/cpugame mark\. Nothing was changed/);
  playIt(x.data);
  await x.sync();
  assert.equal(x.checks(x.game).length + x.checks(x.audits).length, 0);
  assert.equal(x.posts(x.game).filter((c) => /is playing the CPU/.test(String(c.body.content))).length, 1, "the rules post stays");
});

test("/cpugame action:Remove after the findings posted: they stay, and the automatic audit doesn't post them again", async () => {
  const x = world({ rules: rules((c) => { c.autoAudit = { on: true }; }) });
  x.change((s) => { s.auditPosted = { games: { season: 2027, keys: [] } }; });
  await x.mark();
  playIt(x.data);
  await x.sync();
  await x.unmark();
  const auto = await autoAudit(x);
  assert.match(auto, /Pat Player3/, "PIT is audited as normal again");
  assert.doesNotMatch(auto, /Pat Player1|CAR Panthers/, "what the check posted for CAR isn't posted again");
  await x.sync();
  assertCarFindings(x.checks(x.audits));
});

test("/cpugame: a failed removal says so and keeps the mark", async () => {
  const x = world();
  await x.mark();
  x.failSave(x.changes("cpuGames"));
  assert.match(await x.unmark(), /Couldn't save that/);
  assert.equal(x.marked().team, 1);
});

test("/cpugame: the game box lists the games, newest channels first", async () => {
  const x = world();
  const got = await autocomplete({ type: 4, guild_id: x.guild, channel_id: x.game, data: { name: "cpugame", options: [{ type: 3, name: "game", value: "panthers", focused: true }] }, member: { roles: ["role-admin"], user: { id: "admin-1", username: "admin" } } } as unknown as Interaction);
  assert.deepEqual(got.map((c) => c.value), ["3"]);
  assert.match(got[0].name, /panthers-at-steelers/);
});

test("marked after the game is final: checked at once, and not again at the next sync", async () => {
  const x = world({ final: true });
  await x.sync(); // the box score
  const r = await x.mark();
  assert.match(r, /It's already final\. Checked: 5 violations\. Posted in the game channel\. Posted in #game-audits\./);
  assertCarFindings(x.checks(x.game));
  assertCarFindings(x.checks(x.audits));
  await x.sync();
  assert.equal(x.checks(x.game).length + x.checks(x.audits).length, 2);
});

test("re-marking a final game checks the new user and posts their findings; posts already made stay", async () => {
  const x = world({ final: true });
  await x.mark(x.car);
  const r = await x.mark(x.pit);
  assert.match(r, /marked as playing the CPU as \*\*PIT\*\*.*Checked: \d+ violations?\. Posted in the game channel\. Posted in #game-audits\./);
  assert.equal(x.marked().team, 3);
  for (const ch of [x.game, x.audits]) {
    const [first, second] = x.checks(ch);
    assert.equal(x.checks(ch).length, 2);
    assert.match(first, /300 receiving/);
    assert.match(second, /350 receiving/);
    assert.doesNotMatch(second, /300 receiving/);
  }
  await x.sync();
  assert.match(await x.mark(x.car), /Already in the game channel\. Already in #game-audits\./);
  assert.equal(x.checks(x.game).length, 2);
  assert.equal(x.checks(x.audits).length, 2);
});

test("re-marking a final game for a user with a clean side says so, after the other's findings", async () => {
  const x = world({ final: true });
  x.data.lines = x.data.lines.filter((l) => l.t === 1).concat({ g: 3, p: 103, t: 3, rc: 2, rcy: 30 }, { g: 3, p: 106, t: 3, pa: 20, py: 200, ra: 20 });
  await x.mark(x.car);
  assert.match(await x.mark(x.pit), /Checked: no violations\. Posted that in the game channel\./);
  assert.equal(x.checks(x.game).length, 2);
  assert.match(x.checks(x.game)[1], new RegExp(`no violations for <@${x.pit}>`));
  assert.equal(x.checks(x.audits).length, 1);
});

test("a final game with nothing to post in: the reply says what happened, never that it was posted", async () => {
  for (const [ea, said] of [[true, /EA reports this game as simmed/], [null, /EA hasn't said whether/], [false, /Checked: no violations\./]] as const) {
    const x = world();
    x.change((s) => { (s.gameChannels as GameChannels).weeks["2027:1:1"].games["3"].closedAt = new Date().toISOString(); });
    playIt(x.data, ea);
    x.data.games = x.data.games.map((g) => (g.id === 3 ? { ...g, as: 20 } : g));
    x.data.lines = [{ g: 3, p: 101, t: 1, rc: 2, rcy: 30 }, { g: 3, p: 105, t: 1, pa: 20, py: 200, ra: 20 }];
    const r = await x.mark();
    assert.match(r, said, `EA ${ea}`);
    assert.match(r, /Nothing was posted \(this game has no open channel\)/);
    assert.doesNotMatch(r, /Posted (in|that)/);
    assert.equal(x.checks(x.game).length + x.checks(x.audits).length, 0);
  }
});

test("posted by the automatic audit before the mark: the game channel gets all the findings, #game-audits only the new ones", async () => {
  // stat limits in every game: the automatic audit had posted all five. CPU-only limits: just the two it could see
  for (const scope of ["all", "vsCpuPlayed"] as const) {
    const x = world({ rules: rules((c) => { c.autoAudit = { on: true }; c.padding.playerCaps.scope = scope; }) });
    x.change((s) => { s.auditPosted = { games: { season: 2027, keys: [] } }; });
    playIt(x.data);
    await x.sync();
    assert.match(await autoAudit(x), /Pat Player1/);
    const r = await x.mark();
    assert.match(r, scope === "all" ? /Posted in the game channel\. Already in #game-audits\./ : /Posted in the game channel\. Posted in #game-audits\./);
    await x.sync();
    assertCarFindings(x.checks(x.game));
    if (scope === "all") assert.equal(x.checks(x.audits).length, 0);
    else {
      const [t, ...more] = x.checks(x.audits);
      assert.equal(more.length, 0);
      assert.match(t, /\*\*3 violations\*\*/);
      assert.doesNotMatch(t, /Catches in a game|Play-calling/);
    }
  }
});

test("another season's automatic record says nothing about this one", async () => {
  const x = world({ final: true, rules: rules((c) => { c.autoAudit = { on: true }; c.padding.playerCaps.scope = "all"; }) });
  x.change((s) => { s.auditPosted = { games: { season: 2027, keys: [] } }; });
  await autoAudit(x);
  x.change((s) => { (s.auditPosted as { games: { season: number } }).games.season = 2026; });
  await x.mark();
  assertCarFindings(x.checks(x.audits));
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

test("\"no violations\" on part of the stats, then the rest arrives: the findings post once in both places", async () => {
  const x = world();
  await x.mark();
  playIt(x.data);
  const all = x.data.lines;
  x.data.games = x.data.games.map((g) => (g.id === 3 ? { ...g, as: 20 } : g));
  x.data.lines = [{ g: 3, p: 101, t: 1, rc: 2, rcy: 30 }, { g: 3, p: 105, t: 1, pa: 20, py: 200, ra: 20 }];
  await x.sync();
  assert.match(x.checks(x.game)[0], /no violations/);
  x.data.games = x.data.games.map((g) => (g.id === 3 ? { ...g, as: 56 } : g));
  x.data.lines = all;
  await x.sync();
  await x.sync();
  assertCarFindings(x.checks(x.game).slice(1));
  assertCarFindings(x.checks(x.audits));
});

test("more findings than one message, the second fails, and a later new one: each posts once", async () => {
  const data = unplayed();
  const extra = Array.from({ length: 70 }, (_, n) => ({ ...data.players[0], id: 1000 + n, last: `Catcher${String(n).padStart(3, "0")}` }));
  data.players.push(...extra);
  const x = world({ data });
  await x.mark();
  playIt(x.data);
  x.data.lines = extra.slice(0, 69).map((p) => ({ g: 3, p: p.id, t: 1, rc: 1, rcy: 300 }));
  const refused = new Set<Row>();
  let sent = 0;
  x.discord.on = (m, p, body) => {
    if (m !== "POST" || p !== `/channels/${x.game}/messages` || !/vs-CPU check/.test(String(body.content)) || ++sent !== 2) return undefined;
    refused.add(body);
    return json({}, 500);
  };
  assert.match(await x.sync(), /couldn't post in the game channel \(Discord 500\)/);
  assert.equal(x.checks(x.audits).length, 0, "Discord is failing: the pass stops");
  assert.equal(x.state().finalsAt, undefined);
  await x.sync();
  await x.sync();
  const names = (ch: string) => x.posts(ch).filter((c) => !refused.has(c.body)).map(x.text).join("\n").match(/Catcher\d{3}/g) ?? [];
  const once = (ch: string, n: number) => {
    assert.equal(names(ch).length, n, ch);
    assert.equal(new Set(names(ch)).size, n, ch);
  };
  assert.ok(x.checks(x.audits).length >= 2, "more than one message");
  once(x.game, 69);
  once(x.audits, 69);
  x.data.lines.push({ g: 3, p: 1069, t: 1, rc: 1, rcy: 300 });
  await x.sync();
  await x.sync();
  once(x.game, 70);
  once(x.audits, 70);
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
      video: async () => null,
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

test("preseason games are refused", async () => {
  const data = unplayed();
  data.games = data.games.map((g) => (g.id === 3 ? { ...g, stage: 0 } : g));
  const pre = world({ data });
  assert.match(await pre.mark(), /Only regular season and playoff games are audited/);
  assert.equal(pre.settings().cpuGames, undefined);
});

test("a marked playoff game is checked, though the league's audits leave playoff games out", async () => {
  const playoffs = unplayed();
  playoffs.games = playoffs.games.map((g) => (g.id === 3 ? { ...g, week: 18 } : g));
  playoffs.season = { ...playoffs.season, week: 18, title: "Wild Card" };
  const x = world({ data: playoffs });
  assert.equal(rulesFrom(x.settings()).rules.games.includePlayoffs, false);
  assert.doesNotMatch(await x.mark(), /playoff/i);
  playIt(x.data);
  await x.sync();
  await x.sync();
  assertCarFindings(x.checks(x.game));
  assertCarFindings(x.checks(x.audits));
});

// ---------- the season's end, and games not reached ----------

test("a marked game checked after the league moved to the offseason still posts its violations", async () => {
  const x = world();
  await x.mark();
  playIt(x.data);
  x.data.season = { ...x.data.season, stage: 2, week: 0, title: "Offseason" };
  await x.sync();
  await x.sync();
  assertCarFindings(x.checks(x.game));
  assertCarFindings(x.checks(x.audits));
  assert.ok(![...x.checks(x.game), ...x.checks(x.audits)].some((t) => /no violations/.test(t)));
});

test("a marked game of a later week than the league is in isn't checked as final", async () => {
  const data = unplayed();
  data.games = data.games.map((g) => (g.id === 3 ? { ...g, week: 2 } : g));
  const x = world({ data });
  playIt(x.data); // a final left over from last season under this game's id: the league is in Week 2
  const said = await x.mark();
  assert.match(said, /Their side is checked when the game syncs/);
  assert.doesNotMatch(said, /already final/);
  await x.sync();
  assert.equal(x.checks(x.game).length + x.checks(x.audits).length, 0);
  assert.deepEqual(x.marked().posted, { channel: [], audit: [] });
  x.data.season = { ...x.data.season, week: 2, title: "Week 3" };
  await x.sync();
  assertCarFindings(x.checks(x.audits));
});

test("/audit games in the offseason says the rules aren't checked, never that there are no rule breaks", async () => {
  const x = world({ final: true });
  x.data.season = { ...x.data.season, stage: 2, week: 0, title: "Offseason" };
  await x.load();
  const reply = await runCommand({ type: 2, guild_id: x.guild, channel_id: x.game, data: { name: "audit", options: [{ type: 1, name: "games", options: [] }] }, member: { roles: ["role-admin"], user: { id: "admin-1", username: "admin" } } } as unknown as Interaction, BASE);
  assert.equal(reply.content, `Posted in <#${x.audits}>. Game rules aren't checked right now.`);
  const [post] = x.posts(x.audits);
  const embed = (post.body.embeds as { description: string; color: number; fields?: { name: string }[] }[])[0];
  assert.equal(embed.description, "**Game rules aren't checked right now.**\n\n_Game rules are checked from Week 1 of the regular season through the Super Bowl._");
  assert.equal(embed.color, 0x99a0a6);
  assert.equal(embed.fields![0].name, "Rules");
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

test("a 403 is reported with the place and what's needed, stays owed, and posts once when allowed", async () => {
  const cases = [
    { place: "the game channel", hit: (x: ReturnType<typeof world>, m: string, p: string, body: Row) => m === "POST" && p === `/channels/${x.game}/messages` && /vs-CPU check/.test(String(body.content)), other: "audits" },
    { place: "#game-audits", hit: (x: ReturnType<typeof world>, m: string, p: string) => m === "GET" && p === `/channels/${x.audits}`, other: "game" },
    { place: "#game-audits", hit: (x: ReturnType<typeof world>, m: string, p: string) => m === "POST" && p === `/channels/${x.audits}/messages`, other: "game" },
  ] as const;
  for (const c of cases) {
    const x = world();
    await x.mark();
    playIt(x.data);
    const refused = new Set<Row>();
    x.discord.on = (m, p, body) => (c.hit(x, m, p, body) ? (refused.add(body), json({ message: "Missing Permissions" }, 403)) : undefined);
    const said = await x.sync();
    assert.match(said, new RegExp(`couldn't (post in|reach) ${c.place} \\(Discord 403: the bot needs View Channel and Send Messages there\\)`));
    assert.match(said, /1 box score posted/);
    assert.equal(x.state().finalsAt, undefined, c.place);
    assertCarFindings(x.checks(x[c.other])); // the place that works still gets it
    x.discord.on = undefined;
    await x.sync();
    await x.sync();
    assert.ok(x.state().finalsAt);
    for (const ch of [x.game, x.audits]) assertCarFindings(x.posts(ch).filter((call) => !refused.has(call.body)).map(x.text).filter((t) => /vs-CPU check/.test(t)));
  }
});

test("/cpugame on a final game the bot can't post in says so", async () => {
  for (const clean of [false, true]) {
    const x = world({ final: true });
    if (clean) {
      x.data.games = x.data.games.map((g) => (g.id === 3 ? { ...g, as: 20 } : g));
      x.data.lines = [{ g: 3, p: 101, t: 1, rc: 2, rcy: 30 }, { g: 3, p: 105, t: 1, pa: 20, py: 200, ra: 20 }];
    }
    x.discord.on = (m) => (m === "POST" ? json({}, 403) : undefined);
    const r = await x.mark();
    assert.doesNotMatch(r, /Posted (in|that|the rules)|checked now/);
    assert.match(r, /couldn't post in <#/i);
    assert.match(r, clean ? /That couldn't be posted in the game channel \(Discord 403/ : /Couldn't post in the game channel \(Discord 403.*Couldn't post in #game-audits \(Discord 403/);
    assert.match(r, /goes out at the next sync/);
  }
});

test("Discord failing stops the pass at the first send; a refusal doesn't stop the other games", async () => {
  const two = async (status: number) => {
    const x = world();
    const second = x.discord.add({ name: "rams-at-dolphins", parent_id: x.cat });
    x.change((s) => { (s.gameChannels as GameChannels).weeks["2027:1:1"].games["4"] = { channelId: second, messageId: "m" }; });
    await x.mark();
    x.change((s) => { (s.cpuGames as CpuGames)["2027"]["4"] = { team: 2, user: x.rams, by: "a", at: "" }; });
    playIt(x.data);
    x.data.games = x.data.games.map((g) => (g.id === 4 ? { ...g, final: true, simmed: false, as: 10, hs: 7 } : g));
    x.data.lines.push({ g: 4, p: 102, t: 2, rc: 12, rcy: 300 });
    x.discord.on = (m, p, body) => (m === "POST" && p === `/channels/${x.game}/messages` && /vs-CPU check/.test(String(body.content)) ? json({}, status) : undefined);
    await x.sync();
    return x.checks(second).length;
  };
  assert.equal(await two(500), 0);
  assert.equal(await two(403), 1);
});

test("out of time: nothing more is started, and it's owed", async () => {
  const x = world();
  await x.mark();
  playIt(x.data);
  const r = await cpuGameChecks(x.slug, await x.load(), x.state(), { budgetMs: 0 });
  assert.equal(r.ok, false);
  assert.match(r.log.join("; "), /out of time, so the rest waits/);
  assert.equal(x.checks(x.game).length + x.checks(x.audits).length, 0);
});

test("a post that can't be recorded stops the pass, and a one-line answer isn't owed again", async () => {
  const x = world();
  const second = x.discord.add({ name: "rams-at-dolphins", parent_id: x.cat });
  x.change((s) => {
    (s.gameChannels as GameChannels).weeks["2027:1:1"].games["4"] = { channelId: second, messageId: "m" };
    s.cpuGames = { 2027: { 3: { team: 1, user: x.car, by: "a", at: "" }, 4: { team: 2, user: x.rams, by: "a", at: "" } } } satisfies CpuGames;
  });
  playIt(x.data, true);
  x.data.games = x.data.games.map((g) => (g.id === 4 ? { ...g, final: true, simmed: true } : g));
  x.failSave(x.changes("cpuGames"));
  const said = await x.sync();
  assert.match(said, /couldn't save after a post/);
  assert.equal(x.checks(x.game).length, 1);
  assert.equal(x.checks(second).length, 0);
  assert.equal(x.state().finalsAt, undefined, "the second game is still owed");

  // one game only: nothing left to do, so the cron doesn't repeat the line every 15 minutes
  const one = world();
  await one.mark();
  playIt(one.data, true);
  one.failSave(one.changes("cpuGames"));
  assert.match(await one.sync(), /couldn't save after a post/);
  assert.equal(one.checks(one.game).length, 1);
  assert.ok(one.state().finalsAt);
});

test("another check holds the lock: nothing posts and it stays owed", async () => {
  const x = world();
  await x.mark();
  playIt(x.data);
  x.change((s) => { s.lock_cpuGames = new Date().toISOString(); });
  assert.match(await x.sync(), /vs-CPU check is already running/);
  assert.equal(x.checks(x.game).length + x.checks(x.audits).length, 0);
  assert.equal(x.state().finalsAt, undefined);
  x.change((s) => { delete s.lock_cpuGames; });
  await x.sync();
  assertCarFindings(x.checks(x.game));
  assertCarFindings(x.checks(x.audits));
});

test("#game-audits couldn't be looked up: the cron posts it once", async () => {
  const x = world();
  await x.mark();
  playIt(x.data);
  x.discord.on = (m, p) => (m === "GET" && p === `/channels/${x.audits}` ? json({}, 500) : undefined);
  assert.match(await x.sync(), /couldn't reach #game-audits \(Discord 500\)/);
  assert.equal(x.checks(x.audits).length, 0);
  x.discord.on = undefined;
  await x.cron();
  await x.cron();
  assertCarFindings(x.checks(x.audits));
  assertCarFindings(x.checks(x.game));
});

test("no game channels: the cron posts what's owed, then waits for the next sync", async () => {
  const x = world();
  await x.mark();
  playIt(x.data);
  x.change((s) => { delete s.gameChannels; });
  x.discord.on = (m, p) => (m === "POST" && p === `/channels/${x.audits}/messages` ? json({}, 500) : undefined);
  assert.match((await x.cron())!, /couldn't post in #game-audits/);
  x.discord.on = undefined;
  const tried = x.checks(x.audits).length;
  await x.cron();
  assertCarFindings(x.checks(x.audits).slice(tried));
  assert.equal(await x.cron(), undefined);
  x.row().last_synced_at = new Date(Date.now() + 1000).toISOString();
  assert.match((await x.cron())!, /No game channels/);
  assertCarFindings(x.checks(x.audits).slice(tried));
});

test("league data that can't be read: the check is said to be waiting", async () => {
  for (const channels of [true, false]) {
    const x = world();
    await x.mark();
    playIt(x.data);
    if (!channels) x.change((s) => { delete s.gameChannels; });
    x.fresh();
    x.storage.down = true;
    const said = await gameChannelFinals(x.slug);
    assert.match(said, /vs-CPU check waits: the league data couldn't be read/);
    assert.doesNotMatch(said, /No game channels/);
    assert.equal(x.checks(x.game).length + x.checks(x.audits).length, 0);
  }
});

test("a league row that can't be read inside the run saves nothing over the game channels", async () => {
  const x = world({ final: true });
  const before = structuredClone(x.state());
  x.db.hooks.fail = (op) => (op.table === "leagues" && op.kind === "select" && x.settings().lock_gameChannels ? { message: "read failed" } : null);
  assert.match(await x.sync(), /Couldn't read the league just now/);
  assert.deepEqual(x.state(), before);
  x.db.hooks.fail = (op) => (op.table === "leagues" && op.kind === "select" ? { message: "read failed" } : null);
  assert.match(await x.sync(), /Couldn't read the league just now/);
  assert.deepEqual(x.state(), before);
});

test("/cpugame: a league read that fails isn't taken for a missing #game-audits", async () => {
  const x = world();
  x.discord.on = (m, p) => {
    if (m === "POST" && p === `/channels/${x.game}/messages`) x.db.hooks.fail = (op) => (op.table === "leagues" && op.kind === "select" ? { message: "read failed" } : null);
    return undefined;
  };
  const r = await x.mark();
  assert.match(r, /Posted the rules/);
  assert.doesNotMatch(r, /no #game-audits channel/);
});

test("/cpugame: only a link going out isn't the rules posted, and running it again posts them", async () => {
  const bare = rules((r) => { r.sections = []; r.padding.playerCaps.on = false; });
  assert.equal(cpuCard(rulesCards(rulesToText(bare), bare)), undefined);
  const x = world({ rules: bare });
  assert.match(await x.mark(), /Only the link to the league's rules went out/);
  assert.equal(x.marked().card, undefined);
  assert.match(String(x.posts(x.game)[0].body.content), /\/rules$/);
  x.change((s) => { s.rules = rules(); });
  assert.match(await x.mark(), /Posted the rules for playing the CPU/);
  assert.equal(x.marked().card, true);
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

test("unreadable marks don't stop an EA team renumbering", () => {
  for (const cpuGames of ["junk", [], { 2027: null }, { 2027: "junk" }, { 2027: { 4: null, 5: "junk", 6: { user: "u" } } }] as unknown[]) {
    // null: nothing to save
    assert.deepEqual((settingsOnNewTeamIds({ cpuGames }, new Map([[1, 501]])) ?? { cpuGames }).cpuGames, cpuGames);
  }
});

test("/cpugame is registered with a Remove action, and /help explains it", () => {
  const c = (COMMANDS as { name: string; description: string; options?: { name: string; type: number; required?: boolean; autocomplete?: boolean }[] }[]).find((x) => x.name === "cpugame")!;
  assert.ok(c.description.length <= 100);
  assert.deepEqual(c.options!.map((o) => [o.name, o.type, Boolean(o.required)]), [["user", 6, false], ["game", 3, false], ["action", 3, false]]);
  assert.deepEqual((c.options![2] as { choices?: unknown }).choices, [{ name: "Remove", value: "remove" }]);
  for (const o of c.options!) assert.ok((o as { description?: string }).description!.length <= 100);
  const help = JSON.stringify(helpReply({ command: "cpugame" }));
  assert.match(help, /League admins/);
  assert.match(help, /only that user's side is checked/);
  assert.match(JSON.stringify(helpReply({})), /\/cpugame/);
});

// ---------- alert videos (/alertvideo) ----------

type ClipEvent = "catches" | "playcall" | "statcap" | "blowout";

/** A marked game that's final, with clips saved for `events`. `storage`: what the clip store answers. */
function clipWorld(events: ClipEvent[] = ["playcall", "statcap"], o: { storage?: (path: string) => Response | "hang" | undefined } = {}) {
  const x = world({ final: true });
  const videos = Object.fromEntries(events.map((e) => [e, { path: `${x.slug}/discord/${e}.mp4`, filename: `${e}.mp4`, contentType: "video/mp4", size: 3 }]));
  (x.settings().discord as Row).videos = videos;
  x.settings().cpuGames = { "2027": { "3": { team: 1, user: x.car, by: "admin-1", at: "2027-09-10T00:00:00Z" } } } satisfies CpuGames;
  const reads: string[] = [];
  const inner = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = String(input);
    const path = url.startsWith(STORE) ? /\/(\w+)\.mp4/.exec(url)?.[1] : undefined;
    if (!path) return inner(input, init);
    if (init.method !== "HEAD") reads.push(path);
    const own = o.storage?.(path);
    if (own === "hang") return new Promise<Response>(() => {});
    return own?.clone() ?? new Response("mp4", { headers: { "content-type": "video/mp4" } });
  }) as typeof fetch;
  const check = async (opts: { budgetMs?: number; clipMs?: number } = {}) => cpuGameChecks(x.slug, await x.load(), x.state(), opts);
  const fileOf = (c: Call) => (c.body.attachments as { filename: string }[] | undefined)?.[0].filename;
  /** Each check post asked of a channel: "clip: rules". */
  const shape = (ch: string) => x.posts(ch).map((c) => {
    const t = x.text(c);
    const found = [["catches", /Catches in a game:/], ["playcall", /Play-calling split:/], ["statcap", /(Player game cap|Team points cap):/]].filter(([, re]) => (re as RegExp).test(t)).map(([n]) => n);
    return `${fileOf(c) ?? "-"}: ${found.join(" ")}`;
  });
  const keys = (to: "channel" | "audit") => x.marked().posted?.[to]?.length ?? 0;
  return { ...x, reads, check, shape, keys, fileOf };
}
const SPLIT = ["-: catches", "playcall.mp4: playcall", "statcap.mp4: statcap"];
const BARE = ["-: catches", "-: playcall", "-: statcap"];
const clipPost = (c: { body: Row }) => Boolean(c.body.attachments);

test("videos: each kind with a clip posts on its own, in the game channel and in #game-audits, once", async () => {
  const x = clipWorld();
  assert.equal((await x.check()).ok, true);
  assert.deepEqual([x.shape(x.game), x.shape(x.audits)], [SPLIT, SPLIT]);
  assert.deepEqual(x.reads.sort(), ["playcall", "statcap"], "each clip is read once for both places");
  assert.deepEqual([x.keys("channel"), x.keys("audit")], [5, 5]);
  for (const c of [...x.posts(x.game), ...x.posts(x.audits)]) assert.match(x.text(c), /vs-CPU check.*playing the CPU as \*\*CAR\*\*/);
  await x.check();
  assert.equal(x.posts(x.game).length + x.posts(x.audits).length, 6);
});

test("videos: none saved posts one message a place as before, and reads nothing; one added later posts nothing again", async () => {
  const x = clipWorld([]);
  await x.check();
  assert.deepEqual([x.shape(x.game), x.shape(x.audits)], [["-: catches playcall statcap"], ["-: catches playcall statcap"]]);
  x.change((s) => { (s.discord as Row).videos = { catches: { path: `${x.slug}/discord/catches.mp4`, filename: "catches.mp4", contentType: "video/mp4", size: 3 } }; });
  await x.check();
  assert.deepEqual([x.posts(x.game).length, x.posts(x.audits).length, x.reads], [1, 1, []]);
});

test("videos: a clip that isn't in storage is left off its post; the other clip still goes", async () => {
  const x = clipWorld(undefined, { storage: (p) => (p === "playcall" ? new Response("", { status: 404 }) : undefined) });
  const r = await x.check();
  assert.equal(r.ok, true);
  const want = ["-: catches", "-: playcall", "statcap.mp4: statcap"];
  assert.deepEqual([x.shape(x.game), x.shape(x.audits)], [want, want]);
  assert.equal(r.log.filter((l) => /playcall video couldn't be read from storage/.test(l)).length, 1, "asked for once a pass, both places");
});

test("videos: a clip read that hangs is given up on; everything posts without clips", { timeout: 5000 }, async () => {
  const x = clipWorld(undefined, { storage: () => "hang" });
  const r = await x.check({ clipMs: 40 });
  assert.equal(r.ok, true);
  assert.deepEqual([x.shape(x.game), x.shape(x.audits)], [BARE, BARE]);
  assert.equal(x.reads.length, 0, "stopped at the first request");
  assert.equal(r.log.filter((l) => /couldn't be read/.test(l)).length, 1, "one wait a pass, not one a clip");
  assert.equal(r.log.filter((l) => l === "vs-CPU check: no more videos are tried this pass").length, 1, r.log.join("\n"));
  assert.deepEqual([x.keys("channel"), x.keys("audit")], [5, 5]);
});

test("videos: refused in the game channel (no Attach Files), it posts bare there and #game-audits still gets the clip", async () => {
  for (const status of [403, 413, 400]) {
    const x = clipWorld();
    x.discord.on = (_m, path, body) => (clipPost({ body }) && path === `/channels/${x.game}/messages` ? json({ code: 50013 }, status) : undefined);
    const r = await x.check();
    assert.equal(r.ok, true, String(status));
    assert.deepEqual(x.shape(x.game), ["-: catches", "playcall.mp4: playcall", "-: playcall", "statcap.mp4: statcap", "-: statcap"]);
    assert.deepEqual(x.shape(x.audits), SPLIT);
    assert.deepEqual([x.keys("channel"), x.keys("audit")], [5, 5]);
    const said = `the game channel: the playcall video post failed (Discord ${status}); sent without the video. If this repeats, the bot owner runs /removealertvideo.`;
    assert.ok(r.log.some((l) => l.includes(said)), r.log.join("\n"));
    assert.ok(!r.log.some((l) => /no more videos/.test(l)));
  }
});

test("videos: a clip post that gets no answer or a 500 is sent again bare, and no more clips go this pass", async () => {
  for (const bad of ["throw", "500"] as const) {
    const x = clipWorld();
    x.discord.on = (_m, _p, body) => (clipPost({ body }) ? (bad === "throw" ? "throw" : json({}, 500)) : undefined);
    const r = await x.check();
    assert.equal(r.ok, true, bad);
    assert.deepEqual(x.shape(x.game), ["-: catches", "playcall.mp4: playcall", "-: playcall", "-: statcap"]);
    assert.deepEqual(x.shape(x.audits), BARE);
    assert.deepEqual([x.keys("channel"), x.keys("audit")], [5, 5]);
    const said = bad === "throw" ? "may not have gone up (no answer)" : "failed (Discord 500)";
    assert.ok(r.log.some((l) => l.includes(`the game channel: the playcall video post ${said}; sent without the video.`)), r.log.join("\n"));
    assert.equal(r.log.filter((l) => l === "vs-CPU check: no more videos are tried this pass").length, 1);
  }
});

test("videos: a rate limited clip post is sent bare, and no more clips go this pass", async () => {
  const x = clipWorld();
  x.discord.on = (_m, _p, body) => (clipPost({ body }) ? json({ retry_after: 600 }, 429) : undefined);
  const r = await x.check();
  assert.equal(r.ok, true);
  assert.deepEqual(x.shape(x.game), ["-: catches", "playcall.mp4: playcall", "-: playcall", "-: statcap"]);
  assert.deepEqual(x.shape(x.audits), BARE);
  assert.deepEqual([x.keys("channel"), x.keys("audit")], [5, 5]);
  assert.ok(r.log.some((l) => l.includes("the playcall video post failed (Discord 429); sent without the video.")), r.log.join("\n"));
});

test("videos: a clip removed between runs: what was owed goes without it, and it isn't read again", async () => {
  const x = clipWorld(["playcall"]);
  x.discord.on = (method, path, body) => (method === "POST" && path === `/channels/${x.game}/messages` && /Play-calling split:/.test(JSON.stringify(body)) ? json({}, 403) : undefined);
  assert.equal((await x.check()).ok, false);
  x.discord.on = undefined;
  x.change((s) => { (s.discord as Row).videos = {}; });
  const before = x.posts(x.game).length, reads = x.reads.length;
  assert.equal((await x.check()).ok, true);
  assert.deepEqual(x.shape(x.game).slice(before), ["-: playcall"]);
  assert.equal(x.reads.length, reads);
  assert.equal(x.keys("channel"), 5);
});

test("videos: a clip read that leaves no time to upload: posted without it, and it says so", async () => {
  const real = Date.now;
  let ahead = 0;
  // 20 s into the 30 s pass: too little left for an upload, not yet out of time
  const x = clipWorld(undefined, { storage: () => { ahead = 20_000; return undefined; } });
  Date.now = () => real() + ahead;
  let r;
  try { r = await x.check(); }
  finally { Date.now = real; }
  assert.equal(r.ok, true);
  assert.deepEqual([x.shape(x.game), x.shape(x.audits)], [BARE, BARE]);
  assert.equal(r.log.filter((l) => /not enough time left for the playcall video/.test(l)).length, 1, r.log.join("\n"));
  assert.ok(!x.reads.includes("statcap"), "no later clip is read");
});

test("videos: the clip post and the bare one both failing leaves it owed, and the next run sends the clip", async () => {
  for (const status of [403, 500]) {
    const x = clipWorld(["playcall"]);
    x.discord.on = (method, path, body) => (method === "POST" && path === `/channels/${x.game}/messages` && /Play-calling split:/.test(JSON.stringify(body)) ? json({}, status) : undefined);
    assert.equal((await x.check()).ok, false, String(status));
    assert.equal(x.keys("channel"), 4, "the plain post is kept");
    x.discord.on = undefined;
    const before = x.posts(x.game).length;
    assert.equal((await x.check()).ok, true);
    assert.deepEqual(x.shape(x.game).slice(before), ["playcall.mp4: playcall"]);
    assert.equal(x.keys("channel"), 5);
  }
});

test("videos: a clip post finding the game channel gone still reaches #game-audits", async () => {
  const x = clipWorld();
  x.discord.on = (_m, path, body) => (clipPost({ body }) && path === `/channels/${x.game}/messages` ? json({}, 404) : undefined);
  assert.equal((await x.check()).ok, true);
  assert.deepEqual(x.shape(x.game), ["-: catches", "playcall.mp4: playcall"], "not resent to a channel that isn't there");
  assert.deepEqual(x.shape(x.audits), SPLIT);
});

test("videos: a clip post that can't be recorded stops the pass", async () => {
  const x = clipWorld();
  x.failSave((next) => (cpuGamesFor(next, 2027)["3"]?.posted?.channel?.length ?? 0) > 1);
  const r = await x.check();
  assert.equal(r.ok, false);
  assert.deepEqual([x.shape(x.game), x.shape(x.audits)], [SPLIT.slice(0, 2), []]);
});

test("videos: time running out between the split posts leaves the rest owed, and they go next run with their clips", { timeout: 5000 }, async () => {
  const x = clipWorld();
  const real = Date.now;
  let ahead = 0;
  x.discord.on = (_m, _p, body) => { if (clipPost({ body })) ahead = 60_000; return undefined; };
  Date.now = () => real() + ahead;
  try { assert.equal((await x.check()).ok, false); }
  finally { Date.now = real; }
  assert.deepEqual([x.shape(x.game), x.shape(x.audits)], [SPLIT.slice(0, 2), []]);
  x.discord.on = undefined;
  assert.equal((await x.check()).ok, true);
  assert.deepEqual([x.shape(x.game), x.shape(x.audits)], [SPLIT, SPLIT]);
});

test("videos: what the automatic audit already posted isn't repeated in #game-audits; the game channel gets the clips", async () => {
  const x = clipWorld();
  const d = await x.load();
  const car = d.teams.find((t) => t.id === 1)!;
  const keys = auditGames(d, rules(), undefined, new Map([[3, 1]])).findings.filter((f) => findingGames.get(f) === 3).map((f) => findingKey("games", f, car.abbr));
  x.settings().auditPosted = { games: { season: 2027, keys } };
  await x.check();
  assert.deepEqual([x.shape(x.game), x.shape(x.audits)], [SPLIT, []]);
});
