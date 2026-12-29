// Alert videos on the automatic audit posts (/alertvideo, discord/autoAudit.ts): which findings get a clip, the posts
// being split by kind, every order the steps can happen in, each step failing, and what /alertvideo replies.
// The /cpugame side is in cpuGame.test.ts. Fakes only.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import React from "react";
import { discordWorld, json } from "./fixtures/discordWorld";
import { auditLeague, makePlayer } from "./fixtures/auditLeague";
import { ALERT_EVENTS, findingAlert, postGone, postToChannel, type AlertEvent, type AlertVideo, type FileUpload, type Message } from "../src/lib/discord/api";
import { alertMessages, auditView, newMessages, postNewFindings, type AutoAuditDeps, type Posted } from "../src/lib/discord/autoAudit";
import { runAudit, type AuditKind } from "../src/lib/discord/audit";
import { COMMANDS } from "../src/lib/discord/commands";
import { runCommand, type Interaction } from "../src/lib/discord/handlers";
import { findingKey } from "../src/lib/league/auditKeys";
import { presetRules, type LeagueRules } from "../src/lib/league/rules";
import type { LeagueData } from "../src/lib/league/types";

(globalThis as { React?: unknown }).React = React; // the pictures are .tsx

const AUDIT_EVENTS = ["seasonrule", "playcall", "blowout", "catches", "statcap", "ability"] as const;

/** Every games rule and the ability rules on, so one run breaks each kind that has a video. */
function rules(change: (r: LeagueRules) => void = () => {}): LeagueRules {
  const r = presetRules("strict");
  r.autoAudit.on = true;
  r.padding.blowout = { on: true, margin: 5 };
  r.padding.playerCaps = { on: true, scope: "all", caps: { recYds: 100 }, teamPoints: 20 };
  r.positions.on = false;
  r.roster.on = false;
  r.cap.on = false;
  change(r);
  return r;
}

/** The fixture league with its regular season over, so the season-long rules are final. */
function league(): LeagueData {
  const d = auditLeague();
  d.games = d.games.map((g) => ({ ...g, final: true }));
  return d;
}
/** The same while a game is still to be played. */
const inSeason = () => auditLeague();

const video = (event: AlertEvent): AlertVideo => ({ path: `demo/discord/${event}.mp4`, filename: `${event}.mp4`, contentType: "video/mp4", size: 3 });
const videos = (...events: AlertEvent[]) => Object.fromEntries(events.map((e) => [e, video(e)]));

const empty = (): Posted => ({ abilities: { season: 2028, keys: [] }, games: { season: 2028, keys: [] }, players: { season: 2028, keys: [] } });

type Post = { channel: string; message: Message; file?: string };
/** The rules in a post, in order. */
const rulesIn = (m: Message) => [...new Set([...m.embeds![0].description!.matchAll(/^(?:🚫|⚠️) ([^:]+):/gm)].map((x) => x[1]))].sort();
const linesIn = (m: Message) => m.embeds![0].description!.split("\n").filter((l) => l.startsWith("🚫") || l.startsWith("⚠️")).length;

function fake(saved: AlertEvent[] = [], o: { rules?: LeagueRules; posted?: Posted | null } = {}) {
  const state = {
    settings: {
      rules: o.rules ?? rules(), discord: { guildId: "g", videos: videos(...saved) },
      auditChannels: { channels: { abilities: "ch-a", games: "ch-g", players: "ch-p" } },
      ...(o.posted === null ? {} : { auditPosted: o.posted ?? empty() }),
    } as Record<string, unknown>,
    /** Posts Discord took. */
    posts: [] as Post[],
    /** Every post asked for, taken or not. */
    tried: [] as Post[],
    loads: [] as string[],
    logs: [] as string[],
    saveFails: null as null | ((next: Record<string, unknown>) => boolean),
    answer: (() => null) as (p: Post, signal: AbortSignal) => string | null | Promise<string | null>,
    load: (async (v) => ({ data: Buffer.from("mp4"), filename: v.filename, contentType: v.contentType })) as (v: AlertVideo) => Promise<FileUpload | null>,
  };
  const deps: AutoAuditDeps = {
    settings: async () => structuredClone(state.settings),
    save: async (mutate) => {
      const next = mutate(structuredClone(state.settings));
      if (next && state.saveFails?.(next)) return { ok: false, error: "no database" };
      if (next) state.settings = next;
      return { ok: true };
    },
    channelGuild: async () => "g",
    post: async (channel, message, signal, file) => {
      const p = { channel, message, ...(file ? { file: file.filename } : {}) };
      state.tried.push(p);
      const err = await state.answer(p, signal);
      if (!err) state.posts.push(p);
      return err;
    },
    video: async (v) => { state.loads.push(v.path); return state.load(v); },
    storeUses: async () => new Set(),
  };
  const run = async (d: LeagueData = league(), limits?: { callMs?: number; videoMs?: number; uploadMs?: number; budgetMs?: number }) => {
    const n = state.posts.length;
    await postNewFindings({ slug: "demo", name: "Demo" }, d, null, "https://x.test", deps, (s) => state.logs.push(s), limits);
    return state.posts.slice(n);
  };
  const keys = (kind: AuditKind) => (state.settings.auditPosted as Posted)[kind]!.keys;
  const setVideos = (...events: AlertEvent[]) => { (state.settings.discord as { videos: unknown }).videos = videos(...events); };
  return { state, deps, run, keys, setVideos };
}

/** The keys of the current games findings under these rules. */
function gameKeys(d: LeagueData, only?: (rule: string) => boolean) {
  const abbr = new Map(d.teams.map((t) => [t.id, t.abbr]));
  return runAudit("games", auditView(d, null, {}), null, { rules: rules() }).findings
    .filter((f) => !only || only(f.rule)).map((f) => findingKey("games", f, abbr.get(f.team)!));
}
const same = (a: string[], b: string[]) => assert.deepEqual([...a].sort(), [...new Set(b)].sort());
const gamePosts = (posts: Post[]) => posts.filter((p) => p.channel === "ch-g");
/** Each games post as "file: rules". */
const shape = (posts: Post[]) => gamePosts(posts).map((p) => `${p.file ?? "-"}: ${rulesIn(p.message).join(", ")}`);
const PLAIN_GAMES = "-: Catches in a game, Play-calling split, Player game cap, Team points cap";
const ALL_GAMES_RULES = ["Blowout margin", "Catches in a game", "Pass/rush TD split", "Play-calling split", "Player game cap", "Season catch share", "Team points cap"];

// ---------- which findings have a video ----------

test("each rule in the brief has its event, only as a violation", () => {
  const map: Record<string, AlertEvent> = {
    "Pass/rush TD split": "seasonrule", "Season catch share": "seasonrule", "Play-calling split": "playcall",
    "Blowout margin": "blowout", "Catches in a game": "catches", "Player game cap": "statcap", "Team points cap": "statcap",
    "Banned ability": "ability", "Limited ability": "ability", "Duplicate ability": "ability", "Team ability cap": "ability",
    "Ability tier cap": "ability", "Ability side cap": "ability",
  };
  // a renamed rule would silently lose its video
  const source = fs.readFileSync("src/lib/league/audit.ts", "utf8");
  for (const [rule, event] of Object.entries(map)) {
    assert.ok(source.includes(`"${rule}"`), rule);
    assert.equal(findingAlert({ rule, severity: "violation" }), event, rule);
    for (const severity of ["watch", "review", "approval"]) assert.equal(findingAlert({ rule, severity }), undefined, `${rule} ${severity}`);
  }
  for (const rule of ["Roster size", "Cap space", "Position change window", "toString"]) assert.equal(findingAlert({ rule, severity: "violation" }), undefined, rule);
  same(gameRules(), ALL_GAMES_RULES);
});
const gameRules = () => [...new Set(runAudit("games", league(), null, { rules: rules() }).findings.map((f) => f.rule))];

test("/alertvideo's choices stay inside Discord's limits", () => {
  for (const name of ["alertvideo", "removealertvideo"]) {
    const c = COMMANDS.find((x) => x.name === name) as { description: string; options: { name: string; choices?: { name: string; value: string }[] }[] };
    const choices = c.options.find((o) => o.name === "event")!.choices!;
    assert.deepEqual(choices.map((x) => x.value), ["overcap", "trade", "advance", ...AUDIT_EVENTS]);
    assert.ok(choices.length <= 25 && choices.every((x) => x.name.length <= 100), name);
    assert.ok(c.description.length <= 100, name);
  }
});

// ---------- the split ----------

test("no saved video: the posts are exactly as before, and nothing is read", async () => {
  const t = fake();
  const posts = await t.run();
  const d = auditView(league(), null, {});
  const before = newMessages("games", runAudit("games", d, null, { rules: rules() }).findings, d, { url: (p = "") => `https://x.test/l/demo${p}`, footer: { text: `Demo · 2028 ${d.season.title}` } });
  assert.deepEqual(gamePosts(posts).map((p) => p.message), before.map((m) => m.message));
  assert.deepEqual([t.state.loads, posts.filter((p) => p.file)], [[], []]);
});

test("a video for each kind: every kind posts on its own with its own clip", async () => {
  const t = fake([...AUDIT_EVENTS]);
  const posts = await t.run();
  assert.deepEqual(shape(posts), [
    "seasonrule.mp4: Pass/rush TD split, Season catch share", "playcall.mp4: Play-calling split", "blowout.mp4: Blowout margin",
    "catches.mp4: Catches in a game", "statcap.mp4: Player game cap, Team points cap",
  ]);
  const abilities = posts.filter((p) => p.channel === "ch-a");
  assert.deepEqual(abilities.map((p) => p.file), ["ability.mp4"]);
  assert.ok(posts.every((p) => p.message.content === "**New since the last sync**" && p.message.allowed_mentions));
  same(t.keys("games"), gameKeys(league()));
  assert.ok(t.keys("abilities").length);
  assert.equal(new Set(t.state.loads).size, t.state.loads.length);
  assert.equal(t.state.loads.length, 6);
});

test("season + blowout + kinds with no video: the plain post goes first, then one post for each clip", async () => {
  const t = fake(["seasonrule", "blowout"]);
  const posts = await t.run();
  assert.deepEqual(shape(posts), [PLAIN_GAMES, "seasonrule.mp4: Pass/rush TD split, Season catch share", "blowout.mp4: Blowout margin"]);
  same(t.keys("games"), gameKeys(league()));
  assert.equal(gamePosts(posts).reduce((n, p) => n + linesIn(p.message), 0), runAudit("games", league(), null, { rules: rules() }).findings.length);
});

test("while the season runs its rules are only watched, so no video; the final violation is news and plays it", async () => {
  const t = fake(["seasonrule"]);
  const soFar = await t.run(inSeason());
  assert.ok(gamePosts(soFar).some((p) => rulesIn(p.message).includes("Season catch share")), "the watch item posts");
  assert.deepEqual([soFar.filter((p) => p.file), t.state.loads], [[], []]);
  const final = await t.run(league());
  assert.ok(gamePosts(final).some((p) => p.file === "seasonrule.mp4" && rulesIn(p.message).includes("Pass/rush TD split")), shape(final).join("\n"));
  // and never again
  assert.deepEqual(await t.run(league()), []);
});

test("Season catch share on its own also replays with the clip at final", async () => {
  const t = fake(["seasonrule"], { rules: rules((r) => { r.games.tdSplit.on = false; }) });
  const soFar = await t.run(inSeason());
  assert.ok(gamePosts(soFar).some((p) => rulesIn(p.message).includes("Season catch share")));
  assert.deepEqual(soFar.filter((p) => p.file), []);
  const final = await t.run(league());
  assert.deepEqual(final.filter((p) => p.file).map((p) => [p.file, rulesIn(p.message)]), [["seasonrule.mp4", ["Season catch share"]]]);
});

test("a finding only to review has no video", () => {
  const d = auditLeague();
  const findings = [{ team: 1, severity: "review" as const, rule: "Player game cap", text: "x" }];
  const out = alertMessages("games", findings, d, { url: () => "", footer: { text: "" } }, () => true);
  assert.deepEqual(out.map((m) => m.event), [undefined]);
});

test("first run with the switch on: records, posts nothing, reads no video", async () => {
  const t = fake([...AUDIT_EVENTS], { posted: null });
  await t.run();
  assert.deepEqual([t.state.tried, t.state.loads], [[], []]);
  same(t.keys("games"), gameKeys(league()));
});

test("a new finding next to posted ones: only it goes, with its clip", async () => {
  const t = fake();
  await t.run();
  t.setVideos(...AUDIT_EVENTS);
  assert.deepEqual(await t.run(), [], "a video added later doesn't post old findings again");
  assert.deepEqual(t.state.loads, []);
  const d = league();
  d.players.push(makePlayer(92, 2, "QB", ["Omaha"]));
  const posts = await t.run(d);
  assert.deepEqual(posts.map((p) => [p.channel, p.file, linesIn(p.message)]), [["ch-a", "ability.mp4", 1]]);
  assert.deepEqual(t.state.loads, ["demo/discord/ability.mp4"]);
});

test("a video removed, or added, between syncs applies to what's new from then on", async () => {
  const t = fake(["ability"]);
  await t.run();
  t.setVideos();
  t.state.loads.length = 0;
  const d = league();
  d.players.push(makePlayer(92, 2, "QB", ["Omaha"]));
  const without = await t.run(d);
  assert.deepEqual([without.map((p) => p.file), t.state.loads], [[undefined], []]);
  t.setVideos("ability");
  d.players.push(makePlayer(93, 3, "QB", ["Film Study"]));
  assert.deepEqual((await t.run(d)).map((p) => [p.file, linesIn(p.message)]), [["ability.mp4", 1]]);
});

test("a kind too long for one message: each has the clip, downloaded once a sync", async () => {
  const d = league();
  for (let i = 0; i < 90; i++) d.players.push(makePlayer(1000 + i, 1 + (i % 2), "QB", ["Film Study"]));
  const use = rules((r) => { r.abilities.teamCaps.on = false; r.abilities.duplicates.on = false; });
  const t = fake(["ability"], { rules: use });
  const posts = (await t.run(d)).filter((p) => p.channel === "ch-a");
  assert.ok(posts.length > 1);
  assert.ok(posts.every((p) => p.file === "ability.mp4"));
  assert.deepEqual(t.state.loads, ["demo/discord/ability.mp4"]);
  d.players.push(makePlayer(92, 2, "QB", ["Omaha"]));
  await t.run(d);
  assert.equal(t.state.loads.length, 2, "read again at the next sync");
});

// ---------- each step failing ----------

test("a clip that won't go up is tried once a sync, however many messages its kind fills; all of them post", { timeout: 5000 }, async () => {
  const d = league();
  for (let i = 0; i < 90; i++) d.players.push(makePlayer(1000 + i, 1 + (i % 2), "QB", ["Film Study"]));
  const t = fake(["ability"], { rules: rules((r) => { r.abilities.teamCaps.on = false; r.abilities.duplicates.on = false; }) });
  t.state.answer = (p) => (p.file ? "Discord said 500: oops" : null);
  const posts = (await t.run(d)).filter((p) => p.channel === "ch-a");
  assert.ok(posts.length > 1 && posts.every((p) => !p.file));
  assert.equal(t.state.tried.filter((p) => p.file).length, 1);
  assert.equal(t.keys("abilities").length, posts.reduce((n, p) => n + linesIn(p.message), 0));
});

test("a clip that can't be downloaded, isn't there or hangs: posted without it, recorded, logged", { timeout: 5000 }, async () => {
  for (const [load, said] of [
    [async () => { throw new Error("storage 500"); }, /blowout video couldn't be read \(storage 500\); posted without it/],
    [async () => null, /blowout video is missing from storage; posted without it/],
    [() => new Promise<null>(() => {}), /blowout video couldn't be read \(reading the video timed out\); posted without it/],
  ] as [() => Promise<null>, RegExp][]) {
    const t = fake(["blowout"]);
    t.state.load = load;
    const posts = await t.run(league(), { callMs: 40 });
    // still its own post, without the clip
    assert.equal(shape(posts).length, 2);
    assert.equal(shape(posts)[1], "-: Blowout margin");
    assert.ok(gamePosts(posts).every((p) => !p.file));
    same(t.keys("games"), gameKeys(league()));
    assert.ok(t.state.logs.some((l) => said.test(l)), t.state.logs.join("\n"));
  }
});

const REFUSALS = [
  "The bot can't post in that channel. Give the CFM Manager role View Channel and Send Messages there.",
  "The video is too big for Discord (10 MB limit for bots).",
  "Discord said 400: {\"code\":50035}",
];

test("a clip Discord refuses (no Attach Files, too big, not accepted): the post goes without it", async () => {
  for (const refusal of REFUSALS) {
    const t = fake(["blowout"]);
    t.state.answer = (p) => (p.file ? refusal : null);
    const posts = await t.run();
    assert.deepEqual(shape(posts).slice(-1), ["-: Blowout margin"], refusal);
    same(t.keys("games"), gameKeys(league()));
    assert.ok(t.state.logs.includes(`- Audit posts: #game-audits: the blowout video post failed (${refusal}); sent without the video. If this repeats, the bot owner runs /removealertvideo.`), t.state.logs.join("\n"));
  }
});

const hang = () => new Promise<string>(() => {});
const down = () => { throw new Error("network down"); };
/** Ways a post fails that aren't the channel being gone, and whether it may have arrived. */
const FAILURES: [() => string | Promise<string>, string][] = [
  [() => "Discord said 429: slow down", "failed (Discord said 429: slow down)"],
  [() => "Discord said 500: oops", "failed (Discord said 500: oops)"],
  [down, "may not have gone up (network down)"],
  [hang, "may not have gone up (the post timed out)"],
];

test("a clip post that times out, is rate limited, hits a 500 or throws: sent bare in the same run and recorded", { timeout: 5000 }, async () => {
  for (const [bad, said] of FAILURES) {
    const t = fake(["blowout", "catches"]);
    t.state.answer = (p) => (p.file === "blowout.mp4" ? bad() : null);
    const posts = await t.run(league(), { videoMs: 40 });
    assert.deepEqual(shape(posts).slice(1), ["-: Blowout margin", "catches.mp4: Catches in a game"], said);
    same(t.keys("games"), gameKeys(league()));
    assert.ok(t.state.logs.some((l) => l.includes(`#game-audits: the blowout video post ${said}; sent without the video.`)), t.state.logs.join("\n"));
    assert.deepEqual(await t.run(), [], "nothing is owed");
  }
});

test("a clip post and the bare one both failing: unrecorded, and the next sync sends it with the clip", { timeout: 5000 }, async () => {
  for (const [bad, said] of FAILURES) {
    const t = fake(["blowout", "catches"]);
    t.state.answer = (p) => (p.file === "blowout.mp4" ? bad() : p.channel === "ch-g" && rulesIn(p.message).includes("Blowout margin") ? "Discord said 502: no" : null);
    const posts = await t.run(league(), { videoMs: 40 });
    assert.deepEqual(shape(posts).map((s) => s.split(":")[0]), ["-", "catches.mp4"], said);
    same(t.keys("games"), gameKeys(league(), (r) => r !== "Blowout margin"));
    assert.ok(t.state.logs.some((l) => l.includes(`the blowout video post ${said}; sending without the video failed too.`)), t.state.logs.join("\n"));
    t.state.answer = () => null;
    assert.deepEqual(shape(await t.run()), ["blowout.mp4: Blowout margin"]);
  }
});

test("a clip post finding the channel gone (404) isn't sent again", async () => {
  const t = fake(["blowout"]);
  t.state.answer = (p) => (p.file ? "That channel no longer exists, or the bot can't see it." : null);
  await t.run();
  assert.equal(t.state.tried.filter((p) => p.channel === "ch-g" && rulesIn(p.message).includes("Blowout margin")).length, 1);
  same(t.keys("games"), gameKeys(league(), (r) => r !== "Blowout margin"));
});

test("two hung clips don't stop a later kind: time is kept back to send without them", { timeout: 5000 }, async () => {
  const t = fake(["ability", "seasonrule", "blowout"]);
  t.state.answer = (p) => (p.file === "ability.mp4" || p.file === "seasonrule.mp4" ? hang() : null);
  const posts = await t.run(league(), { videoMs: 900, uploadMs: 300, budgetMs: 1800 });
  assert.equal(t.state.tried.filter((p) => p.file === "ability.mp4" || p.file === "seasonrule.mp4").length, 2);
  assert.deepEqual(gamePosts(posts).map((p) => rulesIn(p.message).join(", ")), [
    "Catches in a game, Play-calling split, Player game cap, Team points cap", "Pass/rush TD split, Season catch share", "Blowout margin",
  ]);
  same(t.keys("games"), gameKeys(league()));
  assert.ok(t.keys("abilities").length);
});

test("a post with a clip gets longer than other calls", { timeout: 5000 }, async () => {
  const t = fake(["blowout"]);
  t.state.answer = (p) => (p.file ? new Promise<null>((r) => setTimeout(() => r(null), 120)) : null);
  const posts = await t.run(league(), { callMs: 60, videoMs: 2000 });
  assert.ok(posts.some((p) => p.file === "blowout.mp4"), t.state.logs.join("\n"));
});

test("clips go after every audit's other posts, so a hung one delays none of them", { timeout: 5000 }, async () => {
  const t = fake(["ability"]);
  t.state.answer = (p) => (p.file ? hang() : null);
  await t.run(league(), { uploadMs: 300, budgetMs: 1200 });
  const clipAt = t.state.tried.findIndex((p) => p.file);
  assert.ok(clipAt > t.state.tried.findIndex((p) => p.channel === "ch-g"), "abilities come first in the run, and games posted before its clip");
  same(t.keys("games"), gameKeys(league()));
  assert.ok(t.keys("abilities").length, "and then without it");
});

/** Runs `go` with a clock `later()` can move on. */
async function clock(go: (later: (ms: number) => void) => Promise<void>) {
  const real = Date.now;
  let ahead = 0;
  Date.now = () => real() + ahead;
  try { await go((ms) => { ahead += ms; }); }
  finally { Date.now = real; }
}

test("time running out between the split posts: the rest wait, unrecorded, and post next sync", async () => {
  const t = fake(["seasonrule", "blowout", "catches"]);
  await clock(async (later) => {
    t.state.answer = (p) => {
      if (p.channel !== "ch-g" || !rulesIn(p.message).includes("Blowout margin")) return null;
      if (!p.file) later(120_000);
      return "Discord said 500: oops";
    };
    const posts = await t.run();
    assert.deepEqual(shape(posts).map((s) => s.split(":")[0]), ["-", "seasonrule.mp4"]);
  });
  assert.ok(!t.state.tried.some((p) => p.file === "catches.mp4"));
  assert.ok(t.state.logs.some((l) => l.includes("the rest of #game-audits waits for the next sync")), t.state.logs.join("\n"));
  same(t.keys("games"), gameKeys(league(), (r) => r !== "Blowout margin" && r !== "Catches in a game"));
  t.state.answer = () => null;
  assert.deepEqual(shape(await t.run()).map((s) => s.split(":")[0]), ["blowout.mp4", "catches.mp4"]);
});

test("a download that leaves no time to upload: the post goes bare, and no later clip is read", async () => {
  const t = fake(["seasonrule", "blowout"]);
  await clock(async (later) => {
    t.state.load = async (v) => { later(50_000); return { data: Buffer.from("mp4"), filename: v.filename, contentType: v.contentType }; };
    await t.run();
  });
  assert.equal(t.state.loads.length, 1);
  assert.ok(!t.state.tried.some((p) => p.file));
  same(t.keys("games"), gameKeys(league()));
  for (const event of ["seasonrule", "blowout"]) assert.ok(t.state.logs.includes(`- Audit posts: the ${event} video wasn't tried (not enough time left); posted without it.`), t.state.logs.join("\n"));
});

test("a hung download is given up on in time to post without the clip", { timeout: 8000 }, async () => {
  const t = fake(["blowout"]);
  t.state.load = () => new Promise(() => {});
  const posts = await t.run(league(), { budgetMs: 2000 });
  assert.equal(t.state.loads.length, 1);
  assert.equal(shape(posts).length, 2);
  assert.equal(shape(posts)[1], "-: Blowout margin", "its own post, without the clip");
  same(t.keys("games"), gameKeys(league()));
  assert.ok(t.state.logs.some((l) => l.includes("reading the video timed out")), t.state.logs.join("\n"));
});

test("too little time left to upload a clip: the post goes bare, and the clip isn't blamed", async () => {
  // of the 60 s step, 15 s is kept back: 40 s in there are 5 s for an upload, 30 s in there are 15 s
  for (const [spent, file] of [[40_000, undefined], [30_000, "blowout.mp4"]] as const) {
    const t = fake(["blowout"]);
    await clock(async (later) => {
      t.state.load = async (v) => { later(spent); return { data: Buffer.from("mp4"), filename: v.filename, contentType: v.contentType }; };
      await t.run();
    });
    assert.equal(gamePosts(t.state.tried).find((p) => rulesIn(p.message).includes("Blowout margin"))!.file, file, String(spent));
    same(t.keys("games"), gameKeys(league()));
    assert.equal(t.state.logs.includes("- Audit posts: the blowout video wasn't tried (not enough time left); posted without it."), !file, t.state.logs.join("\n"));
    assert.ok(!t.state.logs.some((l) => l.includes("/removealertvideo")), t.state.logs.join("\n"));
  }
});

test("the budget running out in a download: nothing is sent, and it isn't said to have posted without the clip", async () => {
  const t = fake(["blowout"]);
  await clock(async (later) => {
    t.state.load = async () => { later(120_000); return null; };
    await t.run();
  });
  same(t.keys("games"), gameKeys(league(), (r) => r !== "Blowout margin"));
  assert.ok(!t.state.logs.some((l) => l.includes("without")), t.state.logs.join("\n"));
  assert.ok(t.state.logs.some((l) => l.includes("#game-audits: out of time")), t.state.logs.join("\n"));
});

test("a channel that loses the plain post isn't sent clips that run", async () => {
  const t = fake(["blowout"]);
  t.state.answer = (p) => (p.channel === "ch-g" ? "Discord said 500: oops" : null);
  await t.run();
  assert.equal(t.state.tried.filter((p) => p.channel === "ch-g").length, 1);
  assert.deepEqual([t.keys("games"), t.state.loads], [[], []]);
});

test("a post that went up but couldn't be recorded is said, and goes again with its clip", async () => {
  const t = fake(["blowout"]);
  t.state.saveFails = () => true;
  await t.run();
  assert.ok(t.state.logs.some((l) => l.includes("may be posted again")));
  t.state.saveFails = null;
  assert.ok(shape(await t.run()).includes("blowout.mp4: Blowout margin"));
});

test("only the clip post's record failing: the plain posts stay recorded", async () => {
  const t = fake(["blowout"]);
  const blowout = gameKeys(league(), (r) => r === "Blowout margin");
  t.state.saveFails = (next) => Boolean((next.auditPosted as Posted).games?.keys.some((k) => blowout.includes(k)));
  await t.run();
  same(t.keys("games"), gameKeys(league(), (r) => r !== "Blowout margin"));
  t.state.saveFails = null;
  assert.deepEqual(shape(await t.run()), ["blowout.mp4: Blowout margin"]);
});

test("switched off between the plain post and the clip post: nothing is written back", async () => {
  const t = fake(["blowout"]);
  t.state.answer = (p) => {
    if (p.file) { t.state.settings.rules = rules((r) => { r.autoAudit.on = false; }); delete t.state.settings.auditPosted; }
    return null;
  };
  await t.run();
  assert.equal(t.state.settings.auditPosted, undefined);
});

test("no audit channel: no clip is read", async () => {
  const t = fake([...AUDIT_EVENTS]);
  delete t.state.settings.auditChannels;
  await t.run();
  assert.deepEqual([t.state.tried, t.state.loads], [[], []]);
});

test("postGone knows postToChannel's own words", async (c) => {
  let status = 403;
  c.mock.method(globalThis, "fetch", async () => new Response("{}", { status }));
  for (const [code, gone] of [[403, false], [413, false], [400, false], [404, true], [500, false]] as const) {
    status = code;
    assert.equal(postGone((await postToChannel("t", "c", { content: "x" }))!), gone, String(code));
  }
});

// ---------- /alertvideo ----------

const OWNER = "800000000000001";

async function command(event: AlertEvent, o: { notify?: boolean; autoAudit?: boolean; channels?: boolean; remove?: boolean; settings?: Record<string, unknown> } = {}) {
  const w = discordWorld({ settings: o.settings });
  const discordSettings = w.settings().discord as Record<string, unknown>;
  if (o.notify) discordSettings.channelId = w.discord.add({ name: "league-news" });
  if (o.remove) discordSettings.videos = videos(event);
  w.settings().rules = rules((r) => { r.autoAudit.on = o.autoAudit ?? true; });
  if (o.channels) w.settings().auditChannels = { channels: { abilities: "111", games: "222" } };
  const files: string[] = [];
  Object.assign(w.db.client, { storage: { from: () => ({ upload: async (path: string) => { files.push(path); return { error: null }; }, remove: async () => ({}) }) } });
  const discord = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url === "https://files.test/clip") return new Response("mp4");
    if (url.endsWith("/applications/@me")) return json({ owner: { id: OWNER } });
    return discord(input, init);
  }) as typeof fetch;
  process.env.DISCORD_BOT_TOKEN = "test";
  const i = {
    application_id: "app", guild_id: w.guild, context: 0, member: { user: { id: OWNER }, permissions: "32" },
    data: {
      name: o.remove ? "removealertvideo" : "alertvideo",
      options: [{ name: "event", value: event }, ...(o.remove ? [] : [{ name: "video", value: "a1" }])],
      resolved: { attachments: { a1: { url: "https://files.test/clip", filename: "boo.mp4", size: 3, content_type: "video/mp4" } } },
    },
  } as unknown as Interaction;
  const reply = (await runCommand(i, "https://x.test")).content!;
  const tests = w.discord.sent("POST", /\/messages$/).map((c) => (c.body.embeds as { description: string }[])[0].description);
  return { reply, tests, files, saved: (w.settings().discord as { videos?: Record<string, unknown> }).videos, w };
}

test("/alertvideo says an audit event's clip plays with the audit posts, not in the update channel", async () => {
  for (const event of AUDIT_EVENTS) {
    const where = event === "ability" ? "#ability-audits" : "#game-audits";
    const cpu = ["playcall", "blowout", "catches", "statcap"].includes(event);
    for (const notify of [true, false]) {
      const x = await command(event, { notify });
      assert.match(x.reply, new RegExp(`^Saved\\. It'll play in the automatic audit posts in ${where}`), event);
      assert.ok(x.reply.includes(ALERT_EVENTS[event].toLowerCase()), x.reply);
      assert.equal(x.reply.includes("/cpugame"), cpu, x.reply);
      assert.equal(x.reply.includes("once the regular season is over"), event === "seasonrule");
      assert.doesNotMatch(x.reply, /\/notify|turned on|are off/);
      assert.equal(x.reply.includes("so you can see it"), notify);
      assert.equal(x.tests.length, notify ? 1 : 0);
      if (notify) assert.ok(x.tests[0].includes(where), x.tests[0]);
      assert.deepEqual(x.files, [`${x.w.slug}/discord/${event}.mp4`]);
      assert.ok(x.saved![event]);
    }
  }
});

test("/alertvideo says to make the audit channel when none is saved", async () => {
  for (const event of AUDIT_EVENTS) {
    const name = event === "ability" ? "#ability-audits" : "#game-audits";
    const want = `There's no ${name} channel saved yet: run \`/auditchannels\` (or \`/audit\`) once.`;
    for (const notify of [true, false]) assert.ok((await command(event, { notify })).reply.includes(want), event);
    assert.doesNotMatch((await command(event, { channels: true })).reply, /saved yet|auditchannels/);
  }
});

test("/alertvideo names the saved audit channel, and says when automatic posts are off", async () => {
  assert.match((await command("ability", { channels: true })).reply, /in <#111>/);
  assert.match((await command("blowout", { channels: true })).reply, /in <#222>/);
  assert.match((await command("seasonrule", { autoAudit: false })).reply, /Automatic audit posts are off, so it won't play until/);
  assert.match((await command("statcap", { autoAudit: false })).reply, /Automatic audit posts are off, so only `\/cpugame` checks post it/);
});

test("the update events reply as before, and /removealertvideo takes an audit clip off", async () => {
  const x = await command("trade", { notify: true });
  assert.match(x.reply, /^Saved\. It'll post in <#.+> every time a trade goes through\. I posted it there once/);
  assert.deepEqual(x.tests, ["This plays with that update from now on."]);
  assert.match((await command("advance")).reply, /once updates are on: run `\/notify channel:#channel`/);
  const gone = await command("catches", { remove: true });
  assert.equal(gone.reply, "Removed the video for when a catches-in-a-game limit is broken.");
  assert.deepEqual(gone.saved, {});
});
