// The games audit counts only the season being played: nothing after the Super Bowl, and nothing left of last season's
// games. Run through the sync's own merge (build.ts mergeHistory) across a year change and the automatic posts.
import { test } from "node:test";
import assert from "node:assert/strict";
import { runAudit } from "../src/lib/discord/audit";
import { postNewFindings, type AutoAuditDeps, type Posted } from "../src/lib/discord/autoAudit";
import type { Message } from "../src/lib/discord/api";
import { auditGames, OUT_OF_SEASON } from "../src/lib/league/audit";
import { mergeHistory } from "../src/lib/league/build";
import { cpuGamesFor, cpuMarks } from "../src/lib/league/cpuGames";
import { presetRules, type LeagueRules } from "../src/lib/league/rules";
import type { Game, LeagueData, StatLine } from "../src/lib/league/types";
import { auditLeague, makePlayer, makeTeam } from "./fixtures/auditLeague";

const PRESEASON = 0, REGULAR = 1, OFFSEASON = 2;

/** One per-game rule (catches in a game) and one season one (catch share), with the automatic posts on. */
function rules(change: (r: LeagueRules) => void = () => {}): LeagueRules {
  const r = presetRules("blank");
  r.games.catchGame = { on: true, catches: 10, share: 0.5 };
  r.games.seasonCatch = { on: true, share: 0.4 };
  r.autoAudit.on = true;
  change(r);
  return r;
}

const game = (id: number, week: number, final: boolean, over: Partial<Game> = {}): Game =>
  ({ id, stage: 1, week, home: 1, away: 2, hs: final ? 21 : 0, as: final ? 14 : 0, final, simmed: final ? false : null, gotw: false, ...over });
/** Team AAA's catches in a game: `star` (a player id) 18, two others 3 each. */
const catches = (g: number, star = 1): StatLine[] => [star, 2, 3].map((p) => ({ g, p, t: 1, rc: p === star ? 18 : 3 }));

function pull(year: number, stage: number, week: number, games: Game[], lines: StatLine[] = []): LeagueData {
  return {
    ...auditLeague(), teams: [makeTeam(1, "AAA", "user-one"), makeTeam(2, "BBB", "user-two")],
    players: [1, 2, 3, 4].map((id) => makePlayer(id, 1, "WR")),
    season: { year, stage, week, title: "", secsSinceAdvance: null }, games, lines,
  };
}
// EA reuses game ids every season: 1 was last season's Week 1 game, 2 its Week 18 game.
const lastGames = [game(1, 0, true), game(2, 17, true)];
const lastLines = [...catches(1), ...catches(2)];
const week18 = () => pull(2027, REGULAR, 17, lastGames, lastLines);
const offseason = () => mergeHistory(week18(), pull(2027, OFFSEASON, 0, []));
/** This season's Week 1, game 1 (the reused id) still to be played. */
const week1 = () => pull(2028, REGULAR, 0, [game(1, 0, false)]);

const audit = (d: LeagueData, settings: Record<string, unknown> = {}) => runAudit("games", d, null, { rules: rules(), ...settings });
const listed = (d: LeagueData) => audit(d).findings.map((f) => `${f.severity} ${f.rule}`);

function fake(extra: Record<string, unknown> = {}, use: LeagueRules = rules()) {
  const empty: Posted = { abilities: { season: 2027, keys: [] }, games: { season: 2027, keys: [] }, players: { season: 2027, keys: [] } };
  const state = {
    settings: { rules: use, discord: { guildId: "g" }, auditChannels: { channels: { games: "ch-g" } }, auditPosted: empty, ...extra } as Record<string, unknown>,
    posts: [] as string[],
    logs: [] as string[],
    saveFails: false,
  };
  const deps: AutoAuditDeps = {
    settings: async () => structuredClone(state.settings),
    save: async (mutate) => { if (state.saveFails) return { ok: false, error: "no database" }; const next = mutate(structuredClone(state.settings)); if (next) state.settings = next; return { ok: true }; },
    channelGuild: async () => "g",
    post: async (_channel: string, message: Message) => { state.posts.push(message.embeds![0].description!); return null; },
    video: async () => null,
    storeUses: async () => new Set(),
  };
  const sync = async (d: LeagueData) => {
    const n = state.posts.length;
    await postNewFindings({ slug: "demo", name: "Demo" }, d, null, "https://x.test", deps, (s) => state.logs.push(s));
    // a step that broke would also post nothing
    assert.ok(!state.logs.some((l) => /failed/.test(l)), state.logs.join("\n"));
    return state.posts.slice(n).join("\n");
  };
  const games = () => (state.settings.auditPosted as Posted).games!;
  return { state, sync, games };
}

test("a. the finished regular season lists its season totals, up to the Super Bowl", async () => {
  assert.deepEqual(listed(week18()).filter((x) => /season/i.test(x)), ["violation Season catch share"]);
  const superBowl = mergeHistory(week18(), pull(2027, REGULAR, 22, [game(3, 22, true)]));
  assert.ok(listed(superBowl).includes("violation Season catch share"));
  assert.match(await fake().sync(week18()), /Season catch share/);
});

test("b. after the Super Bowl /audit checks nothing, and the posts send nothing that was already sent", async () => {
  const t = fake();
  await t.sync(week18());
  const had = structuredClone(t.games());
  assert.ok(had.keys.some((k) => k.startsWith("s:")) && had.keys.some((k) => !k.startsWith("s:")));
  assert.equal(had.regularYear, 2027);
  const r = audit(offseason());
  assert.deepEqual([r.findings, r.notes, r.checked, r.notChecked], [[], [OUT_OF_SEASON], "0 games", true]);
  assert.equal(await t.sync(offseason()), "");
  assert.deepEqual(t.games(), had);
});

test("c. a new year's first pull and preseason still listing last season's finals: nothing listed or posted", async () => {
  const t = fake();
  await t.sync(week18());
  await t.sync(offseason());
  const first = mergeHistory(offseason(), pull(2028, PRESEASON, 0, lastGames, lastLines));
  assert.equal(first.games.filter((g) => g.final).length, 2, "the merge takes the new year's pull as it is");
  assert.deepEqual(listed(first), []);
  assert.equal(await t.sync(first), "");
  assert.deepEqual(t.games(), { season: 2028, keys: [], regularYear: 2027 });
  // the next preseason pull lists game 1 as this season's, unplayed: the merge keeps last season's final
  const preseason = mergeHistory(first, pull(2028, PRESEASON, 1, [game(1, 0, false)]));
  assert.equal(preseason.games.find((g) => g.id === 1)!.final, true);
  assert.equal(await t.sync(preseason), "");
});

// KNOWN GAP, in build.ts (not changed here): a stale final of the same week as the one now being played gets through.
test("d. Week 1: last season's final kept under a reused id is still listed; a later week's is left out", async () => {
  const first = mergeHistory(offseason(), pull(2028, PRESEASON, 0, lastGames, lastLines));
  const d = mergeHistory(mergeHistory(first, pull(2028, PRESEASON, 1, [game(1, 0, false)])), week1());
  assert.deepEqual(d.games.find((g) => g.id === 1), lastGames[0], "this season's unplayed game 1 was thrown away");
  const t = fake();
  const posted = await t.sync(d);
  assert.match(posted, /Catches in a game.*in Wk 1/);
  assert.match(posted, /18 of 24 team catches/, "game 1 only: the Week 18 final is left out of the season totals too");
  assert.doesNotMatch(posted, /Wk 18/);
  // once the new game 1 is played it takes the entry over, but lines of last season's it doesn't overwrite stay
  const played = mergeHistory(d, pull(2028, REGULAR, 0, [game(1, 0, true)], [{ g: 1, p: 4, t: 1, rc: 2 }]));
  assert.ok(played.lines.some((l) => l.g === 1 && l.p === 1 && l.rc === 18), "last season's line is still on the new game");
  assert.ok(listed(played).includes("violation Catches in a game"));
});

test("d. when the new year's pulls list those games unplayed, Week 1 is clean", () => {
  const clean = mergeHistory(offseason(), pull(2028, PRESEASON, 0, [game(1, 0, false), game(2, 17, false)], lastLines));
  const d = mergeHistory(clean, week1());
  assert.equal(d.lines.length, lastLines.length, "last season's lines are there to be ignored");
  assert.deepEqual(listed(d), []);
});

test("e. this season's Week 1 game, once played, is listed and posts once", async () => {
  const t = fake();
  await t.sync(week18());
  await t.sync(offseason());
  const before = mergeHistory(mergeHistory(offseason(), pull(2028, PRESEASON, 0, [game(1, 0, false)])), week1());
  assert.equal(await t.sync(before), "");
  const d = mergeHistory(before, pull(2028, REGULAR, 0, [game(1, 0, true)], [...catches(1, 4), { g: 1, p: 1, t: 1, rc: 2 }]));
  assert.ok(d.lines.some((l) => l.g === 1 && l.p === 1), "player 1 has a line, under both limits");
  const posted = await t.sync(d);
  assert.match(posted, /Catches in a game: Player No4 .*18 of 26/);
  assert.match(posted, /Season catch share: Player No4/);
  assert.doesNotMatch(posted, /Player No1/);
  assert.equal(await t.sync(d), "");
});

// ---------- the offseason catch-up: what the posts still send once the league has moved on ----------

const playoffRules = () => rules((r) => { r.games.includePlayoffs = true; });
/** The first pull after the advance, with a Super Bowl no sync had seen: player 4 broke the per-game rule in it. */
const superBowlUnseen = () => mergeHistory(week18(), pull(2027, OFFSEASON, 0, [game(3, 22, true)], catches(3, 4)));

test("catch-up a. a Super Bowl the league moved on from before a sync saw it posts once", async () => {
  const t = fake({}, playoffRules());
  await t.sync(week18());
  const d = superBowlUnseen();
  assert.equal(runAudit("games", d, null, { rules: playoffRules() }).notChecked, true, "/audit and the site show nothing");
  const posted = await t.sync(d);
  assert.match(posted, /Catches in a game: Player No4 .*in Super Bowl/);
  assert.doesNotMatch(posted, /Wk 1|Season catch share/);
  assert.equal(await t.sync(d), "");
  assert.equal(await t.sync(mergeHistory(d, pull(2027, OFFSEASON, 1, []))), "");
});

test("catch-up b. a season limit the last sync saw as a watch posts as a violation once", async () => {
  // Week 18 still to be played at the last sync, and the next one is in the offseason
  const before = pull(2027, REGULAR, 17, [game(1, 0, true), game(2, 17, false)], catches(1));
  const t = fake();
  assert.match(await t.sync(before), /⚠️ Season catch share/);
  const after = mergeHistory(before, pull(2027, OFFSEASON, 0, [game(2, 17, true)], catches(2)));
  assert.match(await t.sync(after), /🚫 Season catch share/);
  assert.equal(await t.sync(after), "");
});

test("catch-up c. the year changing while still in the offseason posts nothing of the old season, then or later", async () => {
  const t = fake({}, playoffRules());
  await t.sync(week18());
  await t.sync(offseason());
  const flipped = mergeHistory(offseason(), pull(2028, OFFSEASON, 0, [...lastGames, game(3, 22, true)], [...lastLines, ...catches(3, 4)]));
  assert.equal(await t.sync(flipped), "");
  assert.deepEqual(t.games(), { season: 2028, keys: [], regularYear: 2027 });
  assert.equal(await t.sync(flipped), "");
  assert.equal(await t.sync(mergeHistory(flipped, pull(2028, OFFSEASON, 1, []))), "");
});

test("catch-up d. a record from before the season was kept posts nothing in the offseason", async () => {
  const t = fake({ auditPosted: { games: { season: 2027, keys: ["s:000000000000", "111111111111"] } } }, playoffRules());
  assert.equal(await t.sync(superBowlUnseen()), "");
  assert.deepEqual(t.games(), { season: 2027, keys: ["111111111111"] }, "as an empty audit: season keys go, game keys stay");
  assert.equal(await t.sync(superBowlUnseen()), "");
});

test("catch-up e. preseason posts nothing, whatever the record says", async () => {
  for (const regularYear of [2027, 2028]) {
    const t = fake({ auditPosted: { games: { season: regularYear, keys: [], regularYear } } }, playoffRules());
    assert.equal(await t.sync(mergeHistory(offseason(), pull(2028, PRESEASON, 0, lastGames, lastLines))), "");
  }
});

test("catch-up f. a save that fails never lets an old season's findings post later", async () => {
  // the only sync of the season's games couldn't save: no year on record, so the offseason doesn't catch up
  const a = fake({}, playoffRules());
  a.state.saveFails = true;
  await a.sync(week18());
  a.state.saveFails = false;
  assert.equal(await a.sync(superBowlUnseen()), "");

  // the next season's syncs never saved: the record still names last season, which isn't the data's
  const b = fake({}, playoffRules());
  await b.sync(week18());
  const flipped = mergeHistory(offseason(), pull(2028, OFFSEASON, 0, lastGames, lastLines));
  for (const fails of [true, false]) {
    b.state.saveFails = fails;
    assert.equal(await b.sync(flipped), "", `year changed, saves ${fails ? "failing" : "working"}`);
  }
  b.state.saveFails = true;
  await b.sync(pull(2028, REGULAR, 0, [game(1, 0, false)]));
  b.state.saveFails = false;
  assert.equal(await b.sync(pull(2028, OFFSEASON, 0, lastGames, lastLines)), "", "a year the record never saw played");

  // a catch-up post that went out but wasn't recorded repeats, within the same season, until it saves
  const c = fake({}, playoffRules());
  await c.sync(week18());
  c.state.saveFails = true;
  assert.match(await c.sync(superBowlUnseen()), /in Super Bowl/);
  c.state.saveFails = false;
  assert.match(await c.sync(superBowlUnseen()), /in Super Bowl/);
  assert.equal(await c.sync(superBowlUnseen()), "");
});

test("f. a /cpugame mark from last season doesn't apply to this season's game with the same id", () => {
  const settings = { cpuGames: { "2027": { "1": { team: 1, user: "1", by: "2", at: "2027-09-01T00:00:00Z" } } } };
  assert.equal(cpuMarks(settings, 2027).size, 1);
  assert.equal(cpuMarks(settings, 2028).size, 0);
  assert.deepEqual(cpuGamesFor(settings, 2028), {}, "cpuChecks.ts reads this season's marks only");
  const d = pull(2028, REGULAR, 0, [game(1, 0, true)], catches(1));
  const r = audit(d, settings);
  assert.ok(!r.notes.some((n) => /cpugame/.test(n)));
  assert.deepEqual(r, audit(d));
  // and in the offseason a mark lists nothing
  assert.deepEqual(audit(offseason(), settings).findings, []);
});

test("a game of a later week is left out everywhere: per game, season totals, marks and counts", () => {
  const d = pull(2028, REGULAR, 2, [game(1, 2, true), game(2, 17, true, { simmed: true }), game(3, 3, true), game(4, 18, true)],
    [...catches(1), ...catches(2), ...catches(3), ...catches(4)]);
  const every = rules((r) => { r.games.includePlayoffs = true; });
  // the same league with those later games still to be played
  const only = { ...d, games: d.games.map((g) => (g.week > 2 ? game(g.id, g.week, false) : g)), lines: catches(1) };
  const marks = new Map([[3, 1]]);
  const r = auditGames(d, every, undefined, marks, { thisSeason: true });
  assert.deepEqual(r.findings, auditGames(only, every, undefined, undefined, { thisSeason: true }).findings);
  assert.match(r.notes[0], /^1 played game checked.*; 0 simmed games/);
  assert.ok(!r.notes.some((n) => /cpugame/.test(n)));
  // games not yet playable also keep the season open: still a watch, not a violation
  assert.equal(r.findings.find((f) => f.rule === "Season catch share")!.severity, "watch");
});

test("/cpugame's check isn't scoped: a marked game still has its findings after the league moves on", () => {
  const found = auditGames(offseason(), rules(), undefined, new Map([[2, 1]])).findings;
  assert.ok(found.some((f) => f.rule === "Catches in a game"));
});

test("preseason and offseason list nothing whatever the data holds", () => {
  for (const stage of [PRESEASON, OFFSEASON]) assert.deepEqual(listed(pull(2028, stage, 0, lastGames, lastLines)), []);
});
