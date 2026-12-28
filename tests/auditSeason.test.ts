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

function fake(extra: Record<string, unknown> = {}) {
  const empty: Posted = { abilities: { season: 2027, keys: [] }, games: { season: 2027, keys: [] }, players: { season: 2027, keys: [] } };
  const state = {
    settings: { rules: rules(), discord: { guildId: "g" }, auditChannels: { channels: { games: "ch-g" } }, auditPosted: empty, ...extra } as Record<string, unknown>,
    posts: [] as string[],
  };
  const deps: AutoAuditDeps = {
    settings: async () => structuredClone(state.settings),
    save: async (mutate) => { const next = mutate(structuredClone(state.settings)); if (next) state.settings = next; return { ok: true }; },
    channelGuild: async () => "g",
    post: async (_channel: string, message: Message) => { state.posts.push(message.embeds![0].description!); return null; },
    storeUses: async () => new Set(),
  };
  const sync = async (d: LeagueData) => {
    const n = state.posts.length;
    await postNewFindings({ slug: "demo", name: "Demo" }, d, null, "https://x.test", deps, () => {});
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

test("b. after the Super Bowl the games audit is empty: nothing posts, season keys go, game keys stay", async () => {
  const t = fake();
  await t.sync(week18());
  const had = t.games().keys;
  assert.ok(had.some((k) => k.startsWith("s:")) && had.some((k) => !k.startsWith("s:")));
  const r = audit(offseason());
  assert.deepEqual([r.findings, r.notes, r.checked], [[], [OUT_OF_SEASON], "0 games"]);
  assert.equal(await t.sync(offseason()), "");
  assert.deepEqual(t.games(), { season: 2027, keys: had.filter((k) => !k.startsWith("s:")) });
});

test("c. a new year's first pull and preseason still listing last season's finals: nothing listed or posted", async () => {
  const t = fake();
  await t.sync(week18());
  await t.sync(offseason());
  const first = mergeHistory(offseason(), pull(2028, PRESEASON, 0, lastGames, lastLines));
  assert.equal(first.games.filter((g) => g.final).length, 2, "the merge takes the new year's pull as it is");
  assert.deepEqual(listed(first), []);
  assert.equal(await t.sync(first), "");
  assert.deepEqual(t.games(), { season: 2028, keys: [] });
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
  const clean = mergeHistory(offseason(), pull(2028, PRESEASON, 0, [game(1, 0, false), game(2, 17, false)]));
  assert.deepEqual(listed(mergeHistory(clean, week1())), []);
});

test("e. this season's Week 1 game, once played, is listed and posts once", async () => {
  const t = fake();
  await t.sync(week18());
  await t.sync(offseason());
  const before = mergeHistory(mergeHistory(offseason(), pull(2028, PRESEASON, 0, [game(1, 0, false)])), week1());
  assert.equal(await t.sync(before), "");
  const d = mergeHistory(before, pull(2028, REGULAR, 0, [game(1, 0, true)], catches(1, 4)));
  const posted = await t.sync(d);
  assert.match(posted, /Catches in a game: Player No4 .*18 of 24/);
  assert.match(posted, /Season catch share: Player No4/);
  assert.doesNotMatch(posted, /Player No1/);
  assert.equal(await t.sync(d), "");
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
