// The automatic audit posts (discord/autoAudit.ts): keys that hold from one sync to the next, only new findings
// posted, the quiet first run, a new season, the switch, and failures that stay inside the step.
import { test } from "node:test";
import assert from "node:assert/strict";
import { runAudit, type AuditKind } from "../src/lib/discord/audit";
import { AUTO_HEADING, auditView, newMessages, postNewFindings, type AutoAuditDeps, type Posted } from "../src/lib/discord/autoAudit";
import { postToChannel, type Message } from "../src/lib/discord/api";
import type { Finding } from "../src/lib/league/audit";
import { findingKey, isMoveFinding } from "../src/lib/league/auditKeys";
import type { LeagueHistory } from "../src/lib/league/history";
import { parseRules, presetRules, RULE_PRESETS, rulesOf, rulesVersion, saveRules, type LeagueRules, type PresetKey } from "../src/lib/league/rules";
import { fromForm, templateOf, toForm } from "../src/lib/league/rulesForm";
import type { LeagueData } from "../src/lib/league/types";
import { auditHistory, auditLeague, makePlayer, makeTeam } from "./fixtures/auditLeague";

const KINDS: AuditKind[] = ["abilities", "games", "players"];

/** Strict, with the switch on. */
function on(change: (r: LeagueRules) => void = () => {}): LeagueRules {
  const r = presetRules("strict");
  r.autoAudit.on = true;
  change(r);
  return r;
}
const keysOf = (kind: AuditKind, d: LeagueData, h: LeagueHistory | null = auditHistory(), rules: LeagueRules = on()) => {
  const abbr = new Map(d.teams.map((t) => [t.id, t.abbr]));
  const findings = runAudit(kind, d, h, { rules }).findings;
  return { findings, keys: findings.map((f) => findingKey(kind, f, abbr.get(f.team) ?? String(f.team))) };
};
const keyOf = (kind: AuditKind, d: LeagueData, rule: string, rules: LeagueRules = on()) => {
  const { findings, keys } = keysOf(kind, d, auditHistory(), rules);
  return keys.filter((_, i) => findings[i].rule === rule);
};

// ---------- keys ----------

test("the same findings keep their keys on the next sync, numbers moved or not", () => {
  for (const kind of KINDS) {
    const a = keysOf(kind, auditLeague());
    assert.ok(a.keys.length, kind);
    assert.equal(new Set(a.keys).size, a.keys.length, `${kind}: every finding has its own key`);
    assert.deepEqual(keysOf(kind, auditLeague()).keys, a.keys, kind);
    assert.ok(a.keys.every((k) => /^(s:)?[0-9a-f]{12}$/.test(k)));
  }
  const rules = on((r) => { r.roster = { on: true, size: 53 }; r.cap = { on: true, min: 0, window: { from: "always", until: "offseason" } }; });
  const d1 = auditLeague();
  d1.teams[0] = makeTeam(1, "AAA", "user-one", -1_000_000);
  const d2 = auditLeague();
  d2.teams[0] = makeTeam(1, "AAA", "user-one", -9_500_000);
  d2.players.push(makePlayer(90, 1, "FB")); // one more on the roster
  d2.players[0].ratings = undefined;
  d2.season = { ...d2.season, week: 13, title: "Week 14" };
  assert.notDeepEqual(runAudit("players", d1, null, { rules }).findings, runAudit("players", d2, null, { rules }).findings);
  for (const rule of ["Cap space", "Roster size"]) assert.deepEqual(keyOf("players", d2, rule, rules), keyOf("players", d1, rule, rules), rule);
  // a duplicate ability, and a limited one, with the same holders
  for (const rule of ["Duplicate ability", "Limited ability", "Banned ability", "Team ability cap"]) {
    assert.deepEqual(keyOf("abilities", d2, rule), keyOf("abilities", d1, rule), rule);
  }
  // EA renumbering the team ids changes nothing
  const d3 = auditLeague();
  d3.teams = d3.teams.map((t) => ({ ...t, id: t.id + 500 }));
  d3.players = d3.players.map((p) => ({ ...p, team: p.team + 500 }));
  assert.deepEqual(keysOf("abilities", d3).keys, keysOf("abilities", auditLeague()).keys);
});

test("a changed finding gets a new key", () => {
  const before = new Set(keysOf("abilities", auditLeague()).keys);
  // a third Edge Threat joins the two: the limited finding is a different one
  const d = auditLeague();
  d.players.push(makePlayer(91, 1, "LEDG", ["Edge Threat"]));
  const limited = keyOf("abilities", d, "Limited ability");
  assert.ok(limited.some((k) => !before.has(k)));
  // another banned ability on the same player
  const d2 = auditLeague();
  d2.players[0].abilities.push({ title: "Film Study", tier: "Gold" });
  assert.equal(keysOf("abilities", d2).keys.filter((k) => !before.has(k)).length >= 1, true);
  // the same player again in another game, and another stat in the same game
  const caps = on((r) => { r.padding.playerCaps = { on: true, scope: "all", caps: { recYds: 100, recTds: 2 }, teamPoints: null }; });
  const d3 = auditLeague();
  d3.lines = [{ g: 100, p: 3, t: 1, rc: 12, rcy: 160, rctd: 4 }];
  const one = keyOf("games", d3, "Player game cap", caps);
  assert.equal(new Set(one).size, 2);
  d3.lines.push({ g: 102, p: 3, t: 1, rc: 12, rcy: 160, rctd: 4 });
  assert.equal(new Set(keyOf("games", d3, "Player game cap", caps)).size, 4);
  // the same move made again in another week is another finding
  const h = auditHistory();
  const first = keysOf("players", auditLeague(), h).keys;
  h.events = h.events.map((e) => (e.p === 5 ? { ...e, wk: { ...e.wk, week: 5, title: "Week 6" } } : e));
  assert.equal(keysOf("players", auditLeague(), h).keys.filter((k) => !first.includes(k)).length >= 1, true);
});

test("a finding with an id is known by it, whatever its words say", () => {
  const f: Finding = { team: 1, severity: "review", rule: "Cut needs permission", text: "cut A (90 OVR)", once: true, id: "log:cut:1" };
  assert.equal(findingKey("players", f, "AAA"), findingKey("players", { ...f, text: "other words", team: 2 }, "BBB"));
  assert.notEqual(findingKey("players", f, "AAA"), findingKey("players", { ...f, id: "log:cut:2" }, "AAA"));
  assert.equal(isMoveFinding(f), false);
  const moves = keysOf("players", auditLeague()).findings.filter(isMoveFinding);
  assert.ok(moves.length && moves.every((m) => m.text.includes("→")));
});

// ---------- the step ----------

function fake(rules: unknown = on(), extra: Record<string, unknown> = {}) {
  const state = {
    settings: {
      rules, discord: { guildId: "g" }, auditChannels: { categoryId: "c", channels: { abilities: "ch-a", games: "ch-g", players: "ch-p" } }, ...extra,
    } as Record<string, unknown>,
    posts: [] as { channel: string; message: Message }[],
    logs: [] as string[],
    saves: 0,
    fail: (() => null) as (channel: string, posted: number) => string | null,
  };
  const deps: AutoAuditDeps = {
    settings: async () => structuredClone(state.settings),
    save: async (mutate) => { const next = mutate(structuredClone(state.settings)); if (next) { state.settings = next; state.saves++; } return { ok: true }; },
    channelGuild: async () => "g",
    post: async (channel, message) => {
      const err = state.fail(channel, state.posts.length);
      if (!err) state.posts.push({ channel, message });
      return err;
    },
    video: async () => null,
    storeUses: async () => new Set(),
  };
  const run = (d: LeagueData = auditLeague(), h: LeagueHistory | null = auditHistory(), limits?: { callMs?: number; budgetMs?: number }) =>
    postNewFindings({ slug: "demo", name: "Demo" }, d, h, "https://x.test", deps, (s) => state.logs.push(s), limits);
  const posted = () => state.settings.auditPosted as Posted;
  return { state, deps, run, posted };
}
const text = (m: Message) => `${m.content}\n${m.embeds![0].description}`;

test("the switch is off in every template and for saved rules, and off means nothing happens", async () => {
  for (const key of Object.keys(RULE_PRESETS) as PresetKey[]) assert.equal(RULE_PRESETS[key].autoAudit.on, false, key);
  for (const settings of [null, {}, { rules: { preset: "strict" } }, { audit: { abilities: { banned: "x" } } }]) assert.equal(rulesOf(settings).autoAudit.on, false);
  for (const rules of [null, presetRules("strict"), { preset: "ncl" }]) {
    const t = fake(rules);
    await t.run();
    assert.deepEqual([t.state.posts.length, t.state.saves, t.state.logs], [0, 0, []]);
  }
  const bad = parseRules({ autoAudit: { on: "yes" } });
  assert.ok(!bad.ok);
  // the editor's form carries it, and it doesn't make a template "custom"
  const f = toForm(presetRules("standard"));
  f.autoAudit.on = true;
  const p = parseRules(fromForm(f));
  assert.ok(p.ok && p.rules.autoAudit.on);
  assert.equal(templateOf(f), "standard");
});

test("the first run posts nothing and records what's there; after that only what's new", async () => {
  const t = fake();
  await t.run();
  assert.equal(t.state.posts.length, 0);
  for (const kind of KINDS) assert.deepEqual(t.posted()[kind], { season: 2028, keys: [...new Set(keysOf(kind, auditLeague()).keys)], ...(kind === "games" ? { regularYear: 2028 } : {}) }, kind);

  const saves = t.state.saves;
  await t.run();
  assert.deepEqual([t.state.posts.length, t.state.saves], [0, saves]);

  const d = auditLeague();
  d.players.push(makePlayer(92, 2, "QB", ["Omaha"]));
  await t.run(d);
  assert.equal(t.state.posts.length, 1);
  const { channel, message } = t.state.posts[0];
  assert.equal(channel, "ch-a");
  assert.equal(message.content, AUTO_HEADING);
  assert.deepEqual(message.allowed_mentions, { parse: [] });
  assert.match(text(message), /No92 \(QB\) has \*\*Omaha\*\*/);
  assert.doesNotMatch(text(message), /No1 \(QB\)/);
  assert.equal(message.embeds![0].url, "https://x.test/l/demo/admin/audit?k=abilities");
  assert.equal(message.embeds![0].fields, undefined);
  await t.run(d);
  assert.equal(t.state.posts.length, 1);
  // the store's records aren't names: nothing kept has a name in it
  assert.doesNotMatch(JSON.stringify(t.posted()), /No92|Omaha|user-/);
});

test("a new season starts the keys over, but last season's posted position changes stay", async () => {
  const t = fake();
  await t.run();
  const d = auditLeague();
  d.season = { ...d.season, year: 2029, week: 0, title: "Week 1" };
  const moves = keysOf("players", d);
  assert.ok(moves.findings.some(isMoveFinding), "last season's moves are still listed");
  await t.run(d);
  const channels = t.state.posts.map((p) => p.channel);
  assert.ok(channels.includes("ch-a"), "standing ability findings are news again");
  assert.ok(!t.state.posts.some((p) => p.channel === "ch-p" && text(p.message).includes("→")), "no old moves again");
  for (const kind of KINDS) assert.equal(t.posted()[kind]!.season, 2029, kind);
  for (const k of moves.keys.filter((_, i) => isMoveFinding(moves.findings[i]))) assert.ok(t.posted().players!.keys.includes(k));
});

test("switching off forgets what was seen, so switching on again is quiet", async () => {
  const t = fake();
  await t.run();
  t.state.settings.rules = presetRules("strict");
  await t.run();
  assert.equal(t.posted(), undefined);
});

test("rules that can't be read post nothing and forget nothing", async () => {
  const kept = { abilities: { season: 2028, keys: ["a"] } };
  const t = fake({ positions: { lastWeek: "soon" } }, { auditPosted: kept });
  await t.run();
  assert.deepEqual([t.state.posts.length, t.state.saves, t.posted()], [0, 0, kept]);
});

test("a key is kept only once its message was posted, and a failure doesn't get out", async () => {
  const empty: Posted = { abilities: { season: 2028, keys: [] }, games: { season: 2028, keys: [] }, players: { season: 2028, keys: [] } };
  const t = fake(on(), { auditPosted: structuredClone(empty) });
  t.state.fail = (channel) => (channel === "ch-a" ? "Discord said 500" : null);
  await t.run();
  assert.deepEqual(t.posted().abilities!.keys, []);
  assert.ok(t.posted().games!.keys.length, "the other audits still posted");
  assert.ok(t.state.logs.some((l) => l.includes("Discord said 500")));
  t.state.fail = () => null;
  t.state.posts.length = 0;
  await t.run();
  assert.deepEqual(t.state.posts.map((p) => p.channel), ["ch-a"]);

  // a throw, anywhere
  const broken = fake(on(), { auditPosted: structuredClone(empty) });
  broken.deps.post = async () => { throw new Error("network down"); };
  await broken.run();
  // nothing posted, so no keys; the games record still says which season was being played
  assert.deepEqual(broken.posted(), { ...empty, games: { season: 2028, keys: [], regularYear: 2028 } });
  assert.equal(broken.state.logs.filter((l) => l.includes("network down")).length, 3);
  const unread = fake();
  unread.deps.settings = async () => { throw new Error("no database"); };
  await unread.run();
  assert.deepEqual(unread.state.logs, ["- Audit posts failed: no database"]);
});

test("many findings are split into messages that hold all of them; a later failure keeps the earlier keys", async () => {
  const d = auditLeague();
  for (let i = 0; i < 90; i++) d.players.push(makePlayer(1000 + i, 1 + (i % 2), "QB", ["Film Study"]));
  const rules = on((r) => { r.abilities.teamCaps.on = false; r.abilities.duplicates.on = false; });
  const all = runAudit("abilities", d, null, { rules }).findings;
  const messages = newMessages("abilities", all, auditView(d, null, {}), { url: () => "https://x.test", footer: { text: "Demo" } });
  assert.ok(messages.length > 1);
  assert.deepEqual(messages.flatMap((m) => m.findings).sort((a, b) => a - b), all.map((_, i) => i));
  for (const [n, m] of messages.entries()) {
    assert.equal(m.message.content, `${AUTO_HEADING} (${n + 1} of ${messages.length})`);
    const e = m.message.embeds![0];
    assert.ok(e.description!.length <= 4096);
    assert.equal(e.description!.split("\n").filter((l) => l.startsWith("🚫")).length, m.findings.length);
  }

  const t = fake(rules, { auditPosted: { abilities: { season: 2028, keys: [] } } });
  t.state.fail = (channel, n) => (channel === "ch-a" && n >= 1 ? "Discord said 500" : null);
  await t.run(d, null);
  assert.equal(t.posted().abilities!.keys.length, messages[0].findings.length);
});

test("no channel, or one in another server: nothing posted, nothing recorded, and a note for the admin", async () => {
  const seen = { abilities: { season: 2028, keys: [] } };
  for (const change of [
    (t: ReturnType<typeof fake>) => { delete t.state.settings.auditChannels; },
    (t: ReturnType<typeof fake>) => { t.deps.channelGuild = async () => "old-server"; },
    (t: ReturnType<typeof fake>) => { t.deps.channelGuild = async () => null; },
  ]) {
    const t = fake(on(), { auditPosted: structuredClone(seen) });
    change(t);
    await t.run();
    assert.equal(t.state.posts.length, 0);
    assert.deepEqual(t.posted().abilities!.keys, []);
    assert.ok(t.state.logs.some((l) => l.includes("/auditchannels")));
  }
});

test("without the transaction log the player audit waits", async () => {
  const t = fake();
  await t.run(auditLeague(), null);
  assert.equal(t.posted().players, undefined);
  assert.ok(t.posted().abilities && t.posted().games);
});

test("the audit sees games as the site does, without touching the sync's data", () => {
  const d = auditLeague(), copy = structuredClone(d);
  const view = auditView(d, auditHistory(), { forcedGames: { "2028": { "100": { kind: "win", team: 1 } } }, simSeen: { "102": [1, 1, 2, "2028-01-01"] } });
  assert.equal(view.games.find((g) => g.id === 100)!.simmed, true);
  assert.equal(view.games.find((g) => g.id === 102)!.simmed, true);
  assert.deepEqual(d, copy);
});

// ---------- time limits ----------

const unposted = (): Posted => ({ abilities: { season: 2028, keys: [] }, games: { season: 2028, keys: [] }, players: { season: 2028, keys: [] } });
const never = <T>() => new Promise<T>(() => {});

test("a hung post doesn't hang the step, and only what was posted is recorded", { timeout: 5000 }, async () => {
  const t = fake(on(), { auditPosted: unposted() });
  const post = t.deps.post, signals: AbortSignal[] = [];
  t.deps.post = (channel, message, signal) => { signals.push(signal); return channel === "ch-g" ? never() : post(channel, message, signal); };
  await t.run(auditLeague(), auditHistory(), { callMs: 40 });
  assert.deepEqual(t.state.posts.map((p) => p.channel), ["ch-a", "ch-p"], "the other audits still posted");
  assert.ok(t.posted().abilities!.keys.length && t.posted().players!.keys.length);
  assert.deepEqual(t.posted().games!.keys, []);
  assert.ok(t.state.logs.some((l) => l.includes("#game-audits: the post timed out")));
  assert.equal(signals[1].aborted, true);
});

test("when the step's time is up it stops posting, says so, and keeps what was posted", { timeout: 5000 }, async () => {
  const t = fake(on(), { auditPosted: unposted() });
  const post = t.deps.post;
  t.deps.post = (channel, message, signal) => (channel === "ch-a" ? post(channel, message, signal) : never());
  const started = Date.now();
  await t.run(auditLeague(), auditHistory(), { callMs: 10_000, budgetMs: 150 });
  assert.ok(Date.now() - started < 2000);
  assert.ok(t.posted().abilities!.keys.length);
  assert.deepEqual([t.posted().games!.keys, t.posted().players!.keys], [[], []]);
  assert.ok(t.state.logs.some((l) => l.includes("#game-audits: out of time")));
  assert.ok(t.state.logs.some((l) => l.includes("the rest waits for the next sync")));
});

test("every other outside call is timed out too", { timeout: 5000 }, async () => {
  for (const hang of [
    (d: AutoAuditDeps) => { d.settings = () => never(); },
    (d: AutoAuditDeps) => { d.channelGuild = () => never(); },
    (d: AutoAuditDeps) => { d.save = () => never(); },
  ]) {
    const t = fake(on(), { auditPosted: unposted() });
    hang(t.deps);
    await t.run(auditLeague(), auditHistory(), { callMs: 30 });
    assert.ok(t.state.logs.some((l) => l.includes("timed out")));
  }
});

test("postToChannel gives up on its signal, in the request and in a rate-limit wait", { timeout: 5000 }, async (c) => {
  const calls: (AbortSignal | null | undefined)[] = [];
  c.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    calls.push(init.signal);
    init.signal?.throwIfAborted();
    return new Response(JSON.stringify({ retry_after: 600 }), { status: 429 });
  });
  const stop = new AbortController();
  setTimeout(() => stop.abort(new Error("too long")), 30);
  await assert.rejects(postToChannel("t", "c", { content: "x" }, undefined, stop.signal), /too long/);
  assert.equal(calls.length, 1);
});

// ---------- a fixed breach that comes back ----------

/** Only the roster check, switched on. */
function rosterRules() {
  const r = presetRules("blank");
  r.roster = { on: true, size: 53 };
  r.autoAudit.on = true;
  return r;
}
/** Team AAA with `n` on its active roster. */
function roster(n: number) {
  const d = auditLeague();
  d.players = Array.from({ length: n }, (_, i) => makePlayer(2000 + i, 1, "WR"));
  return d;
}
const noMoves: LeagueHistory = { version: 1, trackedSince: "2028-01-01T00:00:00Z", events: [] };
const playerPosts = (t: ReturnType<typeof fake>) => t.state.posts.filter((p) => p.channel === "ch-p").length;

test("a breach that was fixed and comes back is posted again", async () => {
  const t = fake(rosterRules(), { auditPosted: unposted() });
  await t.run(roster(52), noMoves);
  assert.equal(playerPosts(t), 1);
  await t.run(roster(52), noMoves);
  assert.equal(playerPosts(t), 1, "still the same breach");
  await t.run(roster(53), noMoves);
  assert.deepEqual(t.posted().players!.keys, []);
  await t.run(roster(52), noMoves);
  assert.equal(playerPosts(t), 2);
});

test("a breach that was there at the first run posts once it has been fixed and broken again, channel or not", async () => {
  const t = fake(rosterRules());
  await t.run(roster(52), noMoves);
  const channels = t.state.settings.auditChannels;
  delete t.state.settings.auditChannels;
  await t.run(roster(53), noMoves); // fixed: forgotten even though nothing could be posted
  t.state.settings.auditChannels = channels;
  await t.run(roster(52), noMoves);
  assert.equal(playerPosts(t), 1);
});

test("what happened in a game stays recorded when the audit no longer lists it", async () => {
  const caps = presetRules("blank");
  caps.padding.playerCaps = { on: true, scope: "all", caps: { recYds: 100 }, teamPoints: null };
  caps.autoAudit.on = true;
  const t = fake(caps, { auditPosted: unposted() });
  await t.run();
  const kept = t.posted().games!.keys;
  assert.ok(kept.length);
  const gone = auditLeague();
  gone.lines = [];
  await t.run(gone);
  assert.deepEqual(t.posted().games!.keys, kept);
});

test("a check that couldn't be made forgets nothing", async () => {
  const rules = presetRules("blank");
  rules.cap = { on: true, min: 0, window: { from: "always", until: "offseason" } };
  rules.autoAudit.on = true;
  const t = fake(rules, { auditPosted: unposted() });
  const over = auditLeague();
  over.teams[0] = makeTeam(1, "AAA", "user-one", -1);
  await t.run(over, noMoves);
  const kept = t.posted().players!.keys;
  assert.equal(kept.length, 1);
  const unknown = structuredClone(over);
  unknown.teams[0].cap.room = 0; // EA sent no cap for the team
  await t.run(unknown, noMoves);
  assert.deepEqual(t.posted().players!.keys, kept);
});

// ---------- the switch, from the editor ----------

test("saving the rules with the switch off forgets what was seen, so on again starts quietly", () => {
  const settings: Record<string, unknown> = { auditPosted: unposted() };
  const save = (on: boolean) => {
    const r = presetRules("standard");
    r.autoAudit.on = on;
    assert.ok(saveRules(settings, r, rulesVersion(settings), false).ok);
  };
  save(true);
  assert.deepEqual(settings.auditPosted, unposted());
  save(false);
  assert.ok(!("auditPosted" in settings));
  // a save that's refused changes nothing
  settings.auditPosted = unposted();
  assert.ok(!saveRules(settings, presetRules("standard"), "stale", false).ok);
  assert.deepEqual(settings.auditPosted, unposted());
});

test("a run that finds the switch turned off meanwhile records nothing", async () => {
  const t = fake(rosterRules(), { auditPosted: unposted() });
  const post = t.deps.post;
  t.deps.post = (channel, message, signal) => {
    t.state.settings.rules = presetRules("blank");
    delete t.state.settings.auditPosted; // the editor's save
    return post(channel, message, signal);
  };
  await t.run(roster(52), noMoves);
  assert.equal(t.posted(), undefined);
});

// ---------- position moves ----------

test("a move that turns from a violation into a review next season isn't posted again", async () => {
  const at = (week: number) => `2028-10-0${week}T00:00:00Z`;
  const event = (kind: "position" | "trade", week: number, over: object) => ({
    id: `${kind}-${week}`, kind, at: at(week), wk: { year: 2028, stage: 1, week: week - 1, title: `Week ${week}` },
    p: 500, name: "Player No500", pos: "CB", age: 26, ovr: 80, dev: 1, ...over,
  });
  const snap = { wt: 220, ht: 74, age: 26, r: [] };
  // moved away, traded in Week 4, moved back in Week 6 after his new team played in Week 5
  const h: LeagueHistory = { version: 1, trackedSince: at(1), events: [
    event("position", 2, { to: 2, move: ["CB", "S"], snap }),
    event("trade", 4, { from: 2, to: 1 }),
    event("position", 6, { to: 1, move: ["S", "CB"], snap }),
  ] };
  const rules = presetRules("standard");
  rules.autoAudit.on = true;
  const d = auditLeague();
  d.players = [makePlayer(500, 1, "CB")];
  d.games = [{ id: 300, stage: 1, week: 4, home: 1, away: 2, hs: 21, as: 14, final: true, simmed: false, gotw: false }];
  d.lines = [];
  const backIn = (year: LeagueData) => runAudit("players", year, h, { rules }).findings.find((f) => f.text.includes("S → CB"))!;
  const next = structuredClone(d);
  next.season = { ...next.season, year: 2029, week: 0, title: "Week 1" };
  next.games = [];
  assert.deepEqual([backIn(d).severity, backIn(next).severity], ["violation", "review"]);
  assert.equal(findingKey("players", backIn(d), "AAA"), findingKey("players", backIn(next), "AAA"));

  const t = fake(rules, { auditPosted: unposted() });
  await t.run(d, h);
  assert.equal(playerPosts(t), 1);
  await t.run(next, h);
  assert.ok(!t.state.posts.slice(1).some((p) => p.channel === "ch-p" && text(p.message).includes("S → CB")));
});
