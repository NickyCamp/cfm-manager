// The playoff calculator (Nick, 2026-12-26): the real picture is what it was, picks move the seeds, tiebreaks and marks,
// and the picks' link reads back. Made-up leagues only.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { playoffPicture, tieNote, type Picture } from "../src/lib/league/playoffs";
import { decodeScenario, encodeScenario, openGames, regularDone, scenarioPicture, seasonOver, type Picks, type ScData, type ScGame, type ScTeam } from "../src/lib/league/scenario";
import { appliedPicks, bracket, linkNote, type BracketPicks } from "../src/lib/league/scenarioBracket";
import { scenarioData } from "../src/lib/league/scenarioData";
import { renderScenario, scenarioNode, scenarioView } from "../src/lib/discord/scenarioImage";
import { scenarioImagePath, scenarioVersion } from "../src/lib/league/scenario";
import { canCheckAll, everyOutcome, exactNeed, GOALS, likelyLines, ownText, promises, resultText, simNeed, unpickedGames, type Likely, type NeedRow } from "../src/lib/league/scenarioNeeds";
import { IN_PLAYOFFS, oddsText, simulation, sureFrom, TOP_SEED, WON_DIVISION } from "../src/lib/league/scenarioOdds";
import { homeWinChances, marketBook } from "../src/lib/league/markets";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { Chances } from "../src/components/league/playoffs/Chances";
import { Exact } from "../src/components/league/playoffs/Needs";
import { standingsLeague } from "./fixtures/standingsLeague";
import { logged } from "./fakeLeagues";

(globalThis as { React?: unknown }).React = React;

const rows = (pic: Picture) => Object.values(pic.conf).flat().map((s) => [s.c.id, s.seed, s.mark, s.how, s.story.map((x) => [x.label, x.detail ?? "", (x.out || []).map((c) => c.id)]), s.c.w, s.c.l, s.c.t, s.c.leagueRank, s.c.confRank]);
const digest = (pic: Picture) => createHash("sha256").update(JSON.stringify(rows(pic))).digest("hex").slice(0, 16);

test("the real picture is what it was before the calculator (seeds, marks, tiebreak notes, ranks)", () => {
  // worked out with the standings code as it was before picks could be applied
  assert.equal(digest(playoffPicture(standingsLeague(14))), "d7f48043f3e51cd8");
  assert.equal(digest(playoffPicture(standingsLeague(17))), "8f5e7cc67d0a0f3b");
  assert.equal(digest(playoffPicture(standingsLeague(3))), "27441c1a3951b5ba");
});

test("the calculator with no picks shows the real picture, from the cut-down data alone", () => {
  for (const played of [0, 3, 14, 17]) {
    const d = standingsLeague(played);
    // touchdowns decide the last tiebreakers, so give some box scores
    d.lines = d.games.filter((g) => g.final).flatMap((g) => [{ g: g.id, p: 1, t: g.home, rtd: g.hs % 4, dtd: 1 }, { g: g.id, p: 2, t: g.away, rctd: g.as % 3 }]);
    const real = playoffPicture(d), sc = scenarioPicture(scenarioData(d));
    assert.deepEqual(rows(sc), rows(real));
    assert.deepEqual([...sc.divRows].map(([k, v]) => [k, v.map((r) => [r.c.id, tieNote(r)])]), [...real.divRows].map(([k, v]) => [k, v.map((r) => [r.c.id, tieNote(r)])]));
    assert.equal(sc.throughWeek, real.throughWeek);
  }
});

// ---------- a small hand-made league: two conferences, two divisions each, two teams each ----------

const DIVS = ["AFC East", "AFC West", "NFC East", "NFC West"];
const smallTeams: ScTeam[] = [1, 2, 3, 4, 5, 6, 7, 8].map((id) => ({
  id, abbr: `T${id}`, city: "City", name: `Team${id}`, conference: id <= 4 ? "AFC" : "NFC", division: DIVS[Math.floor((id - 1) / 2)], primary: "#000000", secondary: "#ffffff",
}));
let gid = 0;
const played = (w: number, h: number, a: number, homeWins: boolean): ScGame => ({ id: ++gid, w, h, a, f: 1, hs: homeWins ? 21 : 10, as: homeWins ? 10 : 21 });
const toPlay = (id: number, w: number, h: number, a: number): ScGame => ({ id, w, h, a, p: 0.5 });
const small: ScData = {
  year: 2030, teams: smallTeams, playoff: [],
  games: [
    played(0, 1, 2, true), played(0, 3, 4, true), played(0, 5, 6, true), played(0, 7, 8, true),
    played(1, 3, 1, true), played(1, 2, 4, true), played(1, 5, 7, true), played(1, 6, 8, true),
    toPlay(101, 2, 1, 4), toPlay(102, 2, 2, 3), toPlay(103, 2, 5, 8), toPlay(104, 2, 6, 7),
  ],
};
const east = (picks: Picks) => scenarioPicture(small, picks).divRows.get("AFC East")!;

test("picks change records and the division winner; a tie pick counts half", () => {
  // both East teams are 1-1; team 1 won the meeting
  assert.equal(east({})[0].c.id, 1);
  const two = east({ 101: "a", 102: "h" }); // 1 loses, 2 wins
  assert.deepEqual(two.map((r) => [r.c.id, r.c.w, r.c.l, r.c.t]), [[2, 2, 1, 0], [1, 1, 2, 0]]);
  const tied = east({ 101: "t", 102: "t" });
  assert.deepEqual(tied.map((r) => [r.c.id, r.c.w, r.c.l, r.c.t]), [[1, 1, 1, 1], [2, 1, 1, 1]]);
  assert.equal(tied[0].story.at(-1)!.label, "Head-to-head");
  assert.match(tieNote(tied[0]), /^Ahead of T2 on head-to-head/);
  // one tie, one loss: the tie is worth more than the loss
  assert.equal(east({ 101: "a", 102: "t" })[0].c.id, 2);
});

test("a tie on record picks up the tiebreaker the picks create", () => {
  const both = east({ 101: "h", 102: "h" }); // both 2-1, team 1 won the meeting
  assert.equal(both[0].c.id, 1);
  assert.equal(both[0].story.at(-1)!.label, "Head-to-head");
});

test("clinch marks belong to the scenario", () => {
  // every game picked: the seeds are settled and the marks say so (every club is in this small field)
  const all: Picks = { 101: "h", 102: "a", 103: "h", 104: "h" };
  const pic = scenarioPicture(small, all);
  for (const seeds of Object.values(pic.conf)) assert.deepEqual(seeds.map((s) => s.mark), ["*", "z", "x", "x"]);
  assert.equal(pic.regularSeasonDone, true);

  // a 32-team league with a week left: picking a result can clinch or knock out, and never touches the real picture
  const d = standingsLeague(16), data = scenarioData(d);
  const before = rows(playoffPicture(d));
  const open = openGames(data);
  const homeWins: Picks = Object.fromEntries(open.map((g) => [g.id, "h"]));
  const settled = scenarioPicture(data, homeWins);
  for (const seeds of Object.values(settled.conf)) {
    assert.equal(seeds[0].mark, "*");
    assert.deepEqual(seeds.slice(1, 4).map((s) => s.mark), ["z", "z", "z"]);
    assert.deepEqual(seeds.slice(4, 7).map((s) => s.mark), ["x", "x", "x"]);
    assert.ok(seeds.slice(7).every((s) => s.mark === "e"));
  }
  assert.deepEqual(rows(playoffPicture(d)), before);
  // all but one game picked: the conservative marks, from the scenario's records
  const most = { ...homeWins };
  delete most[open[0].id];
  const partial = Object.values(scenarioPicture(data, most).conf).flat();
  const real = Object.values(playoffPicture(d).conf).flat();
  assert.ok(partial.filter((s) => s.mark).length > real.filter((s) => s.mark).length, "picking games decides more clubs");
});

// ---------- the link ----------

test("the link reads back, keeps only what is picked and never ends in a dash", () => {
  const data = scenarioData(standingsLeague(15));
  const open = openGames(data);
  const picks: Picks = { [open[0].id]: "h", [open[3].id]: "t", [open[20].id]: "a" };
  const code = encodeScenario(data, picks);
  assert.match(code, /^1\.2028\.15\.[0-9a-z]+\.[aht-]+$/);
  assert.ok(!/[-.]$/.test(code));
  assert.deepEqual(decodeScenario(data, code), { ok: true, picks, bracket: {}, played: 0 });
  assert.equal(encodeScenario(data, {}), "");
});

test("a link made before games were played still applies; their real results count", () => {
  const then = scenarioData(standingsLeague(15)), now = scenarioData(standingsLeague(16));
  const first = openGames(then)[0], last = openGames(then).at(-1)!;
  const code = encodeScenario(then, { [first.id]: "a", [last.id]: "h" });
  assert.deepEqual(decodeScenario(now, code), { ok: true, picks: { [last.id]: "h" }, bracket: {}, played: 1 });
  // and a new link made from it starts at the new first week
  assert.match(encodeScenario(now, { [last.id]: "h" }), /^1\.2028\.16\./);
});

test("a changed schedule, another season or a mangled link is ignored", () => {
  const data = scenarioData(standingsLeague(15));
  const code = encodeScenario(data, { [openGames(data)[0].id]: "h" });
  const moved: ScData = { ...data, games: data.games.map((g, i) => (i === data.games.length - 1 ? { ...g, h: g.a, a: g.h } : g)) };
  assert.deepEqual(decodeScenario(moved, code), { ok: false });
  assert.deepEqual(decodeScenario({ ...data, year: 2029 }, code), { ok: false });
  for (const bad of ["", "1", "2.2028.15.abc.h", "1.2028.99.abc.h", "1.2028.15.abc.h", code.replace(/h$/, "q"), `${code}.x.y`, `${code}${"h".repeat(500)}`, "<script>"]) {
    assert.deepEqual(decodeScenario(data, bad), { ok: false }, bad.slice(0, 40));
  }
});

test("when the calculator has nothing left to pick", () => {
  assert.equal(regularDone(scenarioData(standingsLeague(17))), true);
  assert.equal(regularDone(scenarioData(standingsLeague(16))), false);
  const d = standingsLeague(17);
  d.games.push({ id: 900, stage: 1, week: 22, home: 1, away: 17, hs: 30, as: 20, final: true, simmed: false, gotw: false });
  assert.equal(seasonOver(scenarioData(d)), true);
});

// ---------- the bracket ----------

/** Picks the home side (or the first team) of every open slot, round by round. */
function playThrough(data: ScData, pic: Picture, side: "home" | "away" = "home") {
  const picks: BracketPicks = {};
  for (let i = 0; i < 4; i++) for (const s of bracket(data, pic, picks)!.slots) if (!s.real?.f && s[side]) picks[s.key] = s[side]!;
  return { picks, tree: bracket(data, pic, picks)! };
}

test("bracket from the seeds: Wild Card pairs, re-seeding, and picks through to the Super Bowl", () => {
  const d = standingsLeague(16), data = scenarioData(d), pic = scenarioPicture(data);
  const empty = bracket(data, pic)!;
  const [afc] = Object.values(pic.conf);
  const id = (seed: number) => afc[seed - 1].c.id;
  assert.deepEqual(empty.slots.slice(0, 3).map((s) => [s.home, s.away]), [[id(2), id(7)], [id(3), id(6)], [id(4), id(5)]]);
  assert.deepEqual([empty.slots[6].home, empty.slots[6].away], [id(1), undefined], "the bye waits for its opponent");
  assert.equal(empty.slots[12].home, undefined);

  // upsets by 7 and 6: the #1 seed plays the worst seed left, the other two meet
  const upsets = bracket(data, pic, { 0: id(7), 1: id(6), 2: id(4) })!;
  assert.deepEqual([upsets.slots[6].home, upsets.slots[6].away], [id(1), id(7)]);
  assert.deepEqual([upsets.slots[7].home, upsets.slots[7].away], [id(4), id(6)]);

  const { tree, picks } = playThrough(data, pic);
  assert.equal(tree.slots.filter((s) => s.winner).length, 13);
  assert.equal(tree.slots[12].winner, picks[12]);
  assert.deepEqual(appliedPicks(tree), picks);
});

test("bracket picks follow the team: one that leaves the matchup stops counting", () => {
  const data = scenarioData(standingsLeague(16)), pic = scenarioPicture(data);
  const seventh = Object.values(pic.conf)[0][6].c.id, tenth = Object.values(pic.conf)[0][9].c.id;
  const tree = bracket(data, pic, { 0: tenth, 1: seventh, 12: tenth })!;
  assert.deepEqual(appliedPicks(tree), {}, "neither is in that game");
});

test("bracket after the season: Madden's games, real results over picks, and our seeds where it has none yet", () => {
  const d = standingsLeague(17);
  const real = playoffPicture(d);
  const [afc, nfc] = Object.values(real.conf).map((s) => s.map((x) => x.c.id));
  // Madden has the #8 seed in instead of the #7, and one Wild Card game is played
  const po = (id: number, week: number, home: number, away: number, final = false, hs = 0, as = 0) => d.games.push({ id, stage: 1, week, home, away, hs, as, final, simmed: false, gotw: false });
  po(901, 18, afc[1], afc[7], true, 10, 24);
  po(902, 18, afc[2], afc[5]);
  po(903, 18, afc[3], afc[4]);
  const data = scenarioData(d), pic = scenarioPicture(data);
  const tree = bracket(data, pic, { 0: afc[1], 1: afc[2], 2: afc[3], 3: nfc[1] })!;
  assert.deepEqual([tree.slots[0].home, tree.slots[0].away, tree.slots[0].winner], [afc[1], afc[7], afc[7]], "the played game's winner, not the pick");
  assert.equal(tree.seedOf.get(afc[7]), 7);
  assert.equal(tree.byes[0].team, afc[0]);
  assert.deepEqual(appliedPicks(tree), { 1: afc[2], 2: afc[3], 3: nfc[1] });
  assert.deepEqual([tree.slots[3].home, tree.slots[3].away], [nfc[1], nfc[6]], "no NFC games yet: from the seeds");
  assert.deepEqual([tree.slots[6].home, tree.slots[6].away], [afc[0], afc[7]]);

  // the next round's matchups, as Madden sets them
  po(910, 19, afc[0], afc[3]);
  const later = scenarioData(d), next = bracket(later, scenarioPicture(later), { 6: afc[3] })!;
  assert.deepEqual([next.slots[6].home, next.slots[6].away, next.slots[6].winner], [afc[0], afc[3], afc[3]]);
});

test("bracket picks travel in the link, during the season and after it", () => {
  for (const played of [16, 17]) {
    const data = scenarioData(standingsLeague(played)), pic = scenarioPicture(data);
    const { picks } = playThrough(data, pic, "away");
    const code = encodeScenario(data, {}, picks);
    assert.match(code, played === 17 ? /^1\.2028\.18\.[0-9a-z]+\.-\.[0-9a-v]{13}$/ : /^1\.2028\.16\.[0-9a-z]+\.-\.[0-9a-v]{13}$/);
    assert.deepEqual(decodeScenario(data, code), { ok: true, picks: {}, bracket: picks, played: 0 });
    assert.deepEqual(decodeScenario(data, `${code}00`), { ok: false }, "too many slots");
  }
});

// ---------- the odds ----------

const run = (data: ScData, picks: Picks = {}, sims = 200) => { const s = simulation(data, picks, sims); s.step(sims); return s; };
const conferences = (data: ScData) => [...new Set(data.teams.map((t) => t.conference))].map((cf) => data.teams.filter((t) => t.conference === cf).map((t) => t.id));

test("odds: the same scenario gives the same numbers, in one go or in slices", () => {
  const data = scenarioData(standingsLeague(15));
  const whole = run(data), sliced = simulation(data, {}, 200);
  while (sliced.step(7) < sliced.sims);
  assert.deepEqual([...sliced.odds()], [...whole.odds()]);
  assert.deepEqual([...run(data).odds()], [...whole.odds()]);
});

test("odds add up: seven playoff clubs, four division winners and one #1 seed in each conference", () => {
  const data = scenarioData(standingsLeague(14));
  const odds = run(data).odds();
  for (const ids of conferences(data)) {
    const sum = (k: "playoffs" | "division" | "top") => ids.reduce((a, id) => a + odds.get(id)![k], 0);
    assert.ok(Math.abs(sum("playoffs") - 7) < 1e-9);
    assert.ok(Math.abs(sum("division") - 4) < 1e-9);
    assert.ok(Math.abs(sum("top") - 1) < 1e-9);
  }
  for (const o of odds.values()) assert.ok(o.top <= o.division && o.division <= o.playoffs);
});

test("odds follow the picks: with every game picked they match the seeds", () => {
  const data = scenarioData(standingsLeague(16));
  const picks: Picks = Object.fromEntries(openGames(data).map((g, i) => [g.id, (["h", "a", "t"] as const)[i % 3]]));
  const sim = run(data, picks, 5);
  assert.equal(sim.games.length, 0);
  for (const seeds of Object.values(scenarioPicture(data, picks).conf)) {
    for (const s of seeds) {
      const want = (s.seed <= 7 ? IN_PLAYOFFS : 0) | (s.seed <= 4 ? WON_DIVISION : 0) | (s.seed === 1 ? TOP_SEED : 0);
      assert.equal(sim.flags(0, s.c.id), want, `seed ${s.seed}`);
    }
  }
});

test("odds follow the picks: a pick is played out every time, and the other games keep their draws", () => {
  const data = scenarioData(standingsLeague(16)), [g] = openGames(data);
  const free = run(data), picked = run(data, { [g.id]: "h" });
  assert.equal(picked.games.length, free.games.length - 1);
  assert.ok(!picked.games.some((x) => x.id === g.id));
  for (let s = 0; s < 50; s++) for (let i = 0; i < picked.games.length; i++) assert.equal(picked.homeWon(s, i), free.homeWon(s, i + 1));
});

test("a chance reads 100% or 0% only when it's certain", () => {
  assert.equal(oddsText(1, null), ">99%");
  assert.equal(oddsText(0, null), "<1%");
  assert.equal(oddsText(0.4, "in"), "100%");
  assert.equal(oddsText(0.4, "out"), "0%");
  assert.equal(oddsText(0.505, null), "51%");
});

test("the calculator's chances are the ones Markets prices the games at, and Markets' prices are what they were", () => {
  const d = standingsLeague(14);
  d.players = [{ id: 1, team: 1, pos: "QB", ovr: 90, first: "A", last: "B", abilities: [], yearsPro: 3 } as never];
  d.suspended = { "14": [1] };
  const chances = homeWinChances(d);
  const games = marketBook(d).markets.filter((m) => m.key.startsWith("game-"));
  assert.ok(games.length >= 16);
  for (const m of games) {
    const g = d.games.find((x) => x.id === m.gameId)!;
    assert.equal(m.outcomes.find((o) => o.id === String(g.home))!.p, chances.get(g.id), m.key);
  }
  // every price of a whole book, worked out before the per-game model was factored out of the simulation
  const book = marketBook(standingsLeague(14, 11));
  const prices = book.markets.map((m) => [m.key, m.outcomes.map((o) => [o.id, o.p, o.history])]);
  assert.equal(createHash("sha256").update(JSON.stringify(prices)).digest("hex").slice(0, 16), "e82b6e111df210f0");
});

// ---------- what my team needs ----------

/** The flags the real standings code gives a team in one combination of the unpicked games. */
function fromPicture(data: ScData, picks: Picks, team: number, mask: number) {
  const all: Picks = { ...picks };
  unpickedGames(data, picks).forEach((g, i) => { all[g.id] = (mask >> i) & 1 ? "h" : "a"; });
  const s = Object.values(scenarioPicture(data, all).conf).flat().find((x) => x.c.id === team)!;
  return (s.seed <= 7 ? IN_PLAYOFFS : 0) | (s.seed <= 4 ? WON_DIVISION : 0) | (s.seed === 1 ? TOP_SEED : 0);
}

test("needs: every combination matches the standings code, whether records or tiebreakers settle it", () => {
  for (const [played, seed, left] of [[16, 7, 9], [16, 3, 9], [15, 5, 8]]) {
    const data = scenarioData(standingsLeague(played, seed)), open = openGames(data);
    const picks: Picks = Object.fromEntries(open.slice(left).map((g, i) => [g.id, i % 2 ? "h" : "a"]));
    // the clubs around the top seed and the cut line, where the tiebreakers have work to do
    const [afc, nfc] = Object.values(scenarioPicture(data, picks).conf);
    for (const t of [afc[0], afc[3], afc[6], afc[7], nfc[8]].map((s) => s.c.team)) {
      assert.ok(canCheckAll(data, picks, t.id));
      const check = everyOutcome(data, picks, t.id);
      assert.equal(check.total, 2 ** left);
      while (check.step(100) < check.total);
      for (let m = 0; m < check.total; m++) assert.equal(check.table[m], fromPicture(data, picks, t.id, m), `${played}/${seed} ${t.abbr} mask ${m}`);
    }
  }
});

/** Team 1 and team 2 fight for a division; the only other games left are theirs and two that don't matter. */
test("needs on the small league: the shortest way in", () => {
  // AFC East: both 1-1, team 1 has the head-to-head. Left: T1 v T4, T2 v T3 (and two NFC games).
  const picks: Picks = {};
  assert.ok(canCheckAll(small, picks, 2));
  const check = everyOutcome(small, picks, 2);
  check.step(check.total);
  const need = exactNeed(check, 2, WON_DIVISION);
  assert.equal(need.status, "open");
  assert.equal(need.ownGames, 1);
  const rows = need.rows.map((r) => [ownText(small, 2, r, 1), Array.isArray(r.help) ? r.help.map((set) => set.map((x) => resultText(small, x, false)).join(" + ")).join(" | ") : r.help]);
  // team 2 takes the division only by winning while team 1 loses
  assert.deepEqual(rows, [["Beat the Team3", "Team4 beat Team1"], ["Lose to the Team3", "no help is enough"]]);
  // a four-club conference: everyone is in the playoffs
  assert.equal(exactNeed(check, 2, IN_PLAYOFFS).status, "clinched");
});

test("needs words: wins are counted when every way of getting them is the same", () => {
  const game = (id: number, h: number, a: number): ScGame => ({ id, w: id, h, a });
  const g1 = game(1, 1, 2), g2 = game(2, 3, 1);
  const res = (w1: boolean, w2: boolean) => [{ game: g1, home: w1 }, { game: g2, home: !w2 }];
  const row = (...own: ReturnType<typeof res>[]) => ({ own, wins: own.map((r) => Number(r[0].home) + Number(!r[1].home)), help: "none needed" as const, more: false });
  assert.equal(ownText(small, 1, row(res(true, true)), 2), "Win out");
  assert.equal(ownText(small, 1, row(res(false, false)), 2), "Lose out");
  assert.equal(ownText(small, 1, row(res(true, false), res(false, true)), 2), "Win 1 of 2");
  assert.equal(ownText(small, 1, row(res(true, true), res(true, false), res(false, true)), 2), "Win 1 or more of 2");
  assert.equal(ownText(small, 1, row(res(true, false)), 2), "Beat the Team2 and lose to the Team3");
});

test("needs from the simulation: wins needed, help that matters, and only certain things called certain", () => {
  const data = scenarioData(standingsLeague(14));
  assert.equal(canCheckAll(data, {}, 1), false, "three weeks of games are too many to check outright");
  const sim = run(data, {}, 400);
  const seeds = Object.values(scenarioPicture(data).conf)[0];
  const bubble = seeds[7].c.id; // the first team out
  const likely = simNeed(sim, bubble, IN_PLAYOFFS);
  assert.equal(likely.ownGames, 3);
  assert.equal(likely.byWins.reduce((a, r) => a + r.seasons, 0), 400);
  assert.ok(likely.byWins[0].wins === 3 && likely.byWins[0].rate > likely.byWins.at(-1)!.rate);
  assert.ok(likely.help.length > 0 && likely.help.every((h) => h.with > h.without && !(h.result.game.h === bubble || h.result.game.a === bubble)));
  const eliminated = seeds.find((s) => s.mark === "e");
  if (eliminated) assert.equal(promises(data, {}, eliminated.c.id).current, "e");
  const best = seeds[0].c.id;
  assert.ok(["*", "z", "x"].includes(promises(data, {}, best).winOut));
});

// ---------- the picture ----------

test("the scenario picture is a PNG as tall as worked out, with and without a bracket", async () => {
  const data = scenarioData(standingsLeague(16));
  const picks: Picks = Object.fromEntries(openGames(data).map((g) => [g.id, "a"]));
  const { picks: rounds } = playThrough(data, scenarioPicture(data, picks));
  const code = encodeScenario(data, picks, rounds);
  for (const s of [encodeScenario(data, picks), code, ""]) {
    const res = await renderScenario(data, "Test League", s, "public, max-age=600");
    const png = Buffer.from(await res.arrayBuffer());
    assert.equal(res.headers.get("content-type"), "image/png");
    assert.equal(res.headers.get("cache-control"), "public, max-age=600");
    assert.ok(png.length > 1000);
    assert.equal(png.subarray(1, 4).toString("latin1"), "PNG");
    assert.equal(png.readUInt32BE(16), 1000);
    assert.equal(png.readUInt32BE(20), scenarioNode(data, "Test League", s).height);
  }
  const full = scenarioView(data, code);
  assert.equal(full.note, "16 games picked · 13 playoff picks");
  assert.equal(full.tree!.slots[12].winner, rounds[12]);
  assert.equal(scenarioView(data, encodeScenario(data, picks)).tree, null, "no bracket until one is picked");
  assert.equal(scenarioView(data, "1.2028.16.nope.h").note, "This link is out of date: today's picture");
  assert.deepEqual(rows(scenarioView(data, "garbage").pic), rows(scenarioPicture(data)));
});

test("the picture's address changes with the data", () => {
  const a = scenarioVersion({ builtAt: "x", pulledAt: "1" }), b = scenarioVersion({ builtAt: "x", pulledAt: "2" });
  assert.notEqual(a, b);
  assert.equal(scenarioImagePath("ncl", "1.2028.15.abc.h-a", a), `/api/discord/scenario?l=ncl&s=1.2028.15.abc.h-a&v=${a}`);
});

// ---------- marks and exact needs, against every outcome ----------

const marksHold = (mark: string, seed: number) => (mark === "*" ? seed === 1 : mark === "z" ? seed <= 4 : mark === "x" ? seed <= 7 : mark === "e" ? seed > 7 : true);
const seedsOf = (pic: Picture) => new Map(Object.values(pic.conf).flat().map((s) => [s.c.id, s]));
/** Every way the given games can end, ties included. */
function* endings(games: ScGame[]): Generator<Picks> {
  for (let n = 0; n < 3 ** games.length; n++) yield Object.fromEntries(games.map((g, i) => [g.id, (["h", "a", "t"] as const)[Math.floor(n / 3 ** i) % 3]]));
}

test("a partly picked scenario's clinch marks hold however the rest ends, ties included", () => {
  const seen = new Set<string>();
  for (const [played, seed] of [[16, 7], [16, 3], [15, 5]]) {
    const data = scenarioData(standingsLeague(played, seed)), open = openGames(data);
    // all but six games picked, every third one a tie
    const picks: Picks = Object.fromEntries(open.slice(6).map((g, i) => [g.id, i % 3 === 2 ? "t" : i % 2 ? "h" : "a"]));
    const marked = [...seedsOf(scenarioPicture(data, picks)).values()].filter((s) => s.mark);
    assert.ok(marked.length);
    marked.forEach((s) => seen.add(s.mark));
    for (const rest of endings(open.slice(0, 6))) {
      const after = seedsOf(scenarioPicture(data, { ...picks, ...rest }));
      for (const s of marked) assert.ok(marksHold(s.mark, after.get(s.c.id)!.seed), `${played}/${seed} ${s.c.name} "${s.mark}" but seed ${after.get(s.c.id)!.seed} with ${JSON.stringify(rest)}`);
    }
    // nothing left: every club's mark says exactly where it finished
    for (const s of seedsOf(scenarioPicture(data, { ...picks, ...Object.fromEntries(open.slice(0, 6).map((g) => [g.id, "t" as const])) })).values()) {
      assert.equal(s.mark, s.seed === 1 ? "*" : s.seed <= 4 ? "z" : s.seed <= 7 ? "x" : "e");
    }
  }
  assert.deepEqual([...seen].sort(), ["*", "e", "x", "z"], "the scenarios cover every mark");
});

test("exact needs: every listed way in works, and nothing is left out unless it says so", () => {
  const data = scenarioData(standingsLeague(16));
  const picks: Picks = Object.fromEntries(openGames(data).slice(9).map((g, i) => [g.id, i % 2 ? "h" : "a"]));
  assert.equal(unpickedGames(data, picks).length, 9);
  const kinds = new Set<string>();
  for (const t of data.teams) {
    assert.ok(canCheckAll(data, picks, t.id));
    const check = everyOutcome(data, picks, t.id);
    check.step(check.total);
    for (const { bit, goal } of GOALS) {
      const need = exactNeed(check, t.id, bit), where = `${t.name} ${goal}`;
      const wins = (m: number) => Boolean(check.table[m] & bit);
      const all = Array.from({ length: check.total }, (_, m) => m);
      const at = (g: ScGame) => check.games.findIndex((x) => x.id === g.id);
      const matches = (m: number, results: { game: ScGame; home: boolean }[]) => results.every((r) => Boolean((m >> at(r.game)) & 1) === r.home);
      assert.equal(need.ownGames, check.games.filter((g) => g.h === t.id || g.a === t.id).length);
      kinds.add(`own ${need.ownGames}`);
      if (need.status !== "open") {
        assert.ok(all.every((m) => wins(m) === (need.status === "clinched")), where);
        continue;
      }
      // the rows split every way the team's own games can go between them
      const own = need.rows.flatMap((r) => r.own.map((results) => results.map((x) => `${x.game.id}${x.home}`).join()));
      assert.equal(new Set(own).size, 2 ** need.ownGames, where);
      assert.equal(own.length, 2 ** need.ownGames, where);
      for (const row of need.rows) {
        kinds.add(typeof row.help === "string" ? row.help : row.more ? "sets and more" : "sets");
        for (const results of row.own) {
          const these = all.filter((m) => matches(m, results));
          if (row.help === "none needed") assert.ok(these.every(wins), where);
          else if (row.help === "no help is enough") assert.ok(!these.some(wins), where);
          else if (row.help === "many results") assert.ok(these.some(wins) && !these.every(wins), where);
          else {
            const sets = row.help;
            const listed = these.filter((m) => sets.some((set) => matches(m, set)));
            assert.ok(sets.every((set) => set.length) && listed.length && listed.every(wins), `${where}: a listed set doesn't get there`);
            assert.equal(these.some((m) => wins(m) && !listed.includes(m)), row.more, `${where}: "other combinations also work"`);
          }
        }
        const text = ownText(data, t.id, row, need.ownGames);
        assert.equal(text === "", need.ownGames === 0, where);
        if (need.ownGames && row.own.length === 2 ** need.ownGames) assert.equal(text, "Whatever it does", where);
      }
    }
  }
  for (const k of ["own 0", "own 1", "none needed", "no help is enough", "sets"]) assert.ok(kinds.has(k), `no case of ${k}`);
});

test("every combination is checked up to 16 unpicked games and 4 of the team's own", () => {
  const data = scenarioData(standingsLeague(15)), open = openGames(data);
  const pickFirst = (n: number): Picks => Object.fromEntries(open.slice(0, n).map((g) => [g.id, "h" as const]));
  assert.equal(unpickedGames(data, pickFirst(16)).length, 16);
  assert.ok(canCheckAll(data, pickFirst(16), 1));
  assert.ok(!canCheckAll(data, pickFirst(15), 1));
  const five = scenarioData(standingsLeague(12));
  const own = openGames(five).filter((g) => g.h === 1 || g.a === 1);
  assert.equal(own.length, 5);
  const others: Picks = Object.fromEntries(openGames(five).filter((g) => !own.includes(g)).map((g) => [g.id, "h" as const]));
  assert.ok(!canCheckAll(five, others, 1));
  assert.ok(canCheckAll(five, { ...others, [own[0].id]: "h" }, 1));
});

test("a row that covers winning and losing doesn't read as if losing ended it", () => {
  const game = (id: number, h: number, a: number): ScGame => toPlay(id, 2, h, a);
  const one = game(101, 1, 4), two = game(105, 3, 1);
  const row = (own: NeedRow["own"], wins: number[]): NeedRow => ({ own, wins, help: "many results", more: false });
  const win = { game: one, home: true }, loss = { game: one, home: false }, win2 = { game: two, home: false }, loss2 = { game: two, home: true };
  assert.equal(ownText(small, 1, row([[win], [loss]], [1, 0]), 1), "Whatever it does");
  assert.equal(ownText(small, 1, row([[win]], [1]), 1), "Beat the Team4");
  assert.equal(ownText(small, 1, row([[win, win2], [loss, win2], [win, loss2], [loss, loss2]], [2, 1, 1, 0]), 2), "Whatever it does");
});

test("exact needs say clinched and out for wins and losses only, since ties aren't checked", () => {
  const data = scenarioData(standingsLeague(16));
  const picks: Picks = Object.fromEntries(openGames(data).slice(3).map((g) => [g.id, "h" as const]));
  const seeds = Object.values(scenarioPicture(data, picks).conf)[0];
  const html = (team: number) => {
    const check = everyOutcome(data, picks, team);
    check.step(check.total);
    return renderToStaticMarkup(React.createElement(Exact, { data, team, check, weeks: false }));
  };
  const top = html(seeds[0].c.id), last = html(seeds.at(-1)!.c.id);
  assert.match(top, /In with any win\/loss result\./);
  assert.match(last, /Not with any win\/loss result\./);
  assert.ok(!/whatever happens|Can&#x27;t happen/.test(top + last));
});

// ---------- the sim's words ----------

test("winning out or losing out: the marks say what the enumeration says", () => {
  const data = scenarioData(standingsLeague(16)), open = openGames(data);
  const picks: Picks = Object.fromEntries(open.slice(6).map((g, i) => [g.id, (["h", "a", "h", "a", "t"] as const)[i % 5]]));
  const chargers = 16, chiefs = 14;
  assert.deepEqual(promises(data, picks, chargers), { current: "", winOut: "z", loseOut: "", ownGames: 1 });
  assert.deepEqual(promises(data, picks, chiefs), { current: "", winOut: "", loseOut: "e", ownGames: 1 });
  for (const [team, win, holds] of [[chargers, true, (seed: number) => seed <= 4], [chiefs, false, (seed: number) => seed > 7]] as const) {
    const own = open.slice(0, 6).find((g) => g.h === team || g.a === team)!;
    for (const rest of endings(open.slice(0, 6).filter((g) => g !== own))) {
      const all: Picks = { ...picks, ...rest, [own.id]: (own.h === team) === win ? "h" : "a" };
      assert.ok(holds(seedsOf(scenarioPicture(data, all)).get(team)!.seed), `${team} ${JSON.stringify(rest)}`);
    }
  }
});

test("the simulation's lines never say every time or never unless every season did", () => {
  const likely = (...rows: [wins: number, rate: number, seasons?: number][]): Likely =>
    ({ byWins: rows.map(([wins, rate, seasons = 200]) => ({ wins, rate, seasons })), help: [], ownGames: 3 });
  // more wins doing worse in the sample: no "1 or fewer: never" over a 40% row
  assert.deepEqual(likelyLines(likely([3, 1], [2, 0.5], [1, 0], [0, 0.4])), ["Win out: every time", "Win 2 of 3: 50% of the time", "Win 1 of 3: never", "Win 0 of 3: 40% of the time"]);
  // a few seasons that went the other way are still enough to stop "or more"
  assert.deepEqual(likelyLines(likely([3, 0.2, 5], [2, 1], [1, 1], [0, 0.5])), ["Win 2 of 3: every time", "Win 1 of 3: every time", "Win 0 of 3: 50% of the time"]);
  assert.deepEqual(likelyLines(likely([3, 0.5], [2, 0.5], [1, 0], [0, 0.2, 5])), ["Win 3 of 3: 50% of the time", "Win 2 of 3: 50% of the time", "Win 1 of 3: never"]);
  // too few seasons to quote by themselves
  assert.deepEqual(likelyLines(likely([3, 1, 5], [2, 0.7])), ["Win 2 of 3: 70% of the time"]);
  assert.deepEqual(likelyLines(likely([3, 1, 5], [2, 1], [1, 0.6])), ["Win 2 or more of 3: every time", "Win 1 of 3: 60% of the time"]);
  // nearly is not every
  assert.deepEqual(likelyLines(likely([3, 0.998], [2, 0.002])), ["Win 3 of 3: over 99% of the time", "Win 2 of 3: under 1% of the time"]);
  assert.deepEqual(likelyLines(likely([3, 1], [2, 1], [1, 1], [0, 1])), ["Whatever it does: every time"]);
  assert.deepEqual(likelyLines(likely([3, 1], [2, 1], [1, 1])), ["Win 1 or more of 3: every time"]);
  assert.deepEqual(likelyLines(likely([3, 0], [2, 0], [1, 0], [0, 0])), ["Whatever it does: never"]);
  assert.deepEqual(likelyLines(likely([3, 0.6], [2, 0], [1, 0], [0, 0])), ["Win 3 of 3: 60% of the time", "Win 2 or fewer of 3: never"]);
});

test("a clinch mark settles only the odds it promises", () => {
  const all = (mark: string) => (["playoffs", "division", "top"] as const).map((k) => sureFrom(mark, k));
  assert.deepEqual(["*", "z", "x", "e", ""].map(all), [["in", "in", "in"], ["in", "in", null], ["in", null, null], ["out", "out", "out"], [null, null, null]]);
});

test("without the model's chances there are no odds, and what a team needs stays", async () => {
  const d = standingsLeague(16);
  d.players = null as never; // the model can't be worked out
  d.suspended = { "16": [1] };
  const { result: data, log } = await logged(async () => scenarioData(d, "tst"));
  assert.ok(openGames(data).every((g) => g.p == null));
  assert.match(log, /playoff calculator chances tst 2028 /);
  const html = renderToStaticMarkup(React.createElement(Chances, { data, picks: {}, pic: scenarioPicture(data), priced: false }));
  assert.match(html, /Odds aren&#x27;t available right now/);
  assert.match(html, /What my team needs.*<select/);
  assert.ok(!html.includes("<table") && !html.includes("Simulating"));
});

// ---------- Markets with a suspension ----------

test("a suspension moves only that week's price and the live one, and Markets' prices with one are main's", () => {
  const qb = (id: number, team: number) => ({ id, team, pos: "QB", ovr: 90, first: "A", last: `Q${team}`, abilities: [], yearsPro: 3, age: 27 } as never);
  const league = (suspended?: Record<string, number[]>) => {
    const d = standingsLeague(14, 11);
    d.players = [qb(1, 11), qb(2, 23)];
    if (suspended) d.suspended = suspended;
    return d;
  };
  const before = league(), week = league({ "14": [1] }), sbWeek = league({ "22": [2] });
  const was = homeWinChances(before), now = homeWinChances(week);
  let moved = 0;
  for (const g of before.games.filter((x) => !x.final)) {
    if (g.week === 14 && (g.home === 11 || g.away === 11)) {
      const team = (p: number) => (g.home === 11 ? p : 1 - p);
      assert.ok(team(now.get(g.id)!) < team(was.get(g.id)!));
      moved++;
    } else assert.equal(now.get(g.id), was.get(g.id), `game ${g.id}`);
  }
  assert.equal(moved, 1);

  const prices = marketBook(before), after = marketBook(week);
  for (const m of after.markets) {
    const same = prices.markets.find((x) => x.key === m.key)!;
    for (const o of m.outcomes) assert.deepEqual(o.history.slice(0, -1), same.outcomes.find((x) => x.id === o.id)!.history.slice(0, -1), `${m.key} ${o.id}`);
  }

  // the Super Bowl is at a neutral site: a suspension that week moves that game and no conference's title
  const sb = marketBook(sbWeek);
  const p = (book: typeof sb, key: string) => book.markets.find((m) => m.key === key)!.outcomes.map((o) => [o.id, o.p] as const);
  const of23 = (book: typeof sb) => p(book, "sb").find(([id]) => id === "23")![1];
  assert.ok(of23(sb) < of23(prices), `${of23(sb)} < ${of23(prices)}`);
  for (const key of prices.markets.filter((m) => m.key.startsWith("conf-")).map((m) => m.key)) assert.deepEqual(p(sb, key), p(prices, key));

  // worked out with main's Markets code, a suspension in week 15 and one in the Super Bowl week
  const both = marketBook(league({ "14": [1], "22": [2] })).markets.map((m) => [m.key, m.outcomes.map((o) => [o.id, o.p, o.history])]);
  assert.equal(createHash("sha256").update(JSON.stringify(both)).digest("hex").slice(0, 16), "451a876e96fb049f");
});

// ---------- partial playoff rounds, the link ----------

/** A finished season, and a way to add its playoff games one at a time (AFC ids by seed). */
function postseason() {
  const d = standingsLeague(17);
  const [afc] = Object.values(playoffPicture(d).conf).map((s) => s.map((x) => x.c.id));
  const po = (id: number, week: number, home: number, away: number, hs?: number, as?: number) =>
    d.games.push({ id, stage: 1, week, home, away, hs: hs ?? 0, as: as ?? 0, final: hs != null, simmed: false, gotw: false });
  const tree = (picks: BracketPicks = {}) => { const data = scenarioData(d); return bracket(data, scenarioPicture(data), picks)!; };
  const seeds = (slot: number, picks: BracketPicks = {}) => { const t = tree(picks), s = t.slots[slot]; return [s.home, s.away].map((id) => (id ? t.seedOf.get(id) : "?")); };
  return { d, afc, po, tree, seeds };
}

test("a round Madden has only partly filled in keeps every team once, in the same places", () => {
  const one = postseason();
  one.po(902, 18, one.afc[2], one.afc[5]); // only 3 v 6
  assert.deepEqual([0, 1, 2].map((s) => one.seeds(s)), [[2, 7], [3, 6], [4, 5]]);
  assert.equal(one.tree().slots[1].real!.id, 902);
  assert.deepEqual(one.seeds(6), [1, "?"]);

  const two = postseason();
  two.po(901, 18, two.afc[1], two.afc[6]);
  two.po(903, 18, two.afc[3], two.afc[4]);
  assert.deepEqual([0, 1, 2].map((s) => two.seeds(s)), [[2, 7], [3, 6], [4, 5]]);

  const div = postseason();
  div.po(901, 18, div.afc[1], div.afc[6], 20, 10);
  div.po(902, 18, div.afc[2], div.afc[5], 20, 10);
  div.po(903, 18, div.afc[3], div.afc[4], 20, 10);
  div.po(910, 19, div.afc[1], div.afc[2]); // only 2 v 3: the bye still plays the other winner
  assert.deepEqual([6, 7].map((s) => div.seeds(s)), [[1, 4], [2, 3]]);
  assert.equal(div.tree().slots[7].real!.id, 910);
  assert.equal(div.tree().byes[0].team, div.afc[0]);
  for (const s of div.tree().slots) assert.ok(!s.home || s.home !== s.away);
});

test("real conference and Super Bowl games override picks", () => {
  const { d, afc, po, tree } = postseason();
  const nfc = Object.values(playoffPicture(d).conf)[1].map((s) => s.c.id);
  po(920, 20, afc[5], afc[6], 24, 17);
  assert.equal(tree({ 10: afc[0] }).slots[10].winner, afc[5]);
  assert.deepEqual([tree().slots[10].home, tree().slots[10].away], [afc[5], afc[6]]);
  po(921, 20, nfc[0], nfc[1], 10, 30);
  po(930, 22, nfc[1], afc[5]); // set, not played: its teams, and a pick between them
  assert.deepEqual([tree().slots[12].home, tree().slots[12].away], [nfc[1], afc[5]]);
  assert.equal(tree({ 12: afc[5] }).slots[12].winner, afc[5]);
  assert.equal(tree({ 12: nfc[0] }).slots[12].winner, undefined);
});

test("the longest link fits, and reads back", () => {
  const data = scenarioData(standingsLeague(0));
  const picks: Picks = Object.fromEntries(openGames(data).map((g, i) => [g.id, (["h", "a", "t"] as const)[i % 3]]));
  assert.equal(Object.keys(picks).length, 272);
  const { picks: rounds } = playThrough(data, scenarioPicture(data, picks));
  const code = encodeScenario(data, picks, rounds);
  assert.equal(Object.keys(rounds).length, 13);
  assert.ok(code.length <= 400, String(code.length));
  assert.deepEqual(decodeScenario(data, code), { ok: true, picks, bracket: rounds, played: 0 });
});

test("after the season a bracket link is tied to the year only; a pick applies only where its team plays", () => {
  const data = scenarioData(standingsLeague(17));
  const { picks } = playThrough(data, scenarioPicture(data));
  const code = encodeScenario(data, {}, picks);
  // no regular-season games are left to hash, so another schedule of the same year reads the link too
  const other = scenarioData(standingsLeague(17, 3));
  const read = decodeScenario(other, code);
  assert.ok(read.ok);
  const tree = bracket(other, scenarioPicture(other), read.bracket);
  for (const [slot, team] of Object.entries(appliedPicks(tree))) assert.ok([tree!.slots[Number(slot)].home, tree!.slots[Number(slot)].away].includes(team));
  assert.match(linkNote(read, tree), /playoff picks? in this link (is|are)n't applied/);
  assert.deepEqual(decodeScenario({ ...other, year: 2029 }, code), { ok: false });
});

test("a link says what it couldn't apply", () => {
  const data = scenarioData(standingsLeague(16)), pic = scenarioPicture(data);
  const afc = Object.values(pic.conf)[0].map((s) => s.c.id);
  const note = (bracketPicks: BracketPicks, played = 0) => linkNote({ ok: true, picks: {}, bracket: bracketPicks, played }, bracket(data, pic, bracketPicks));
  assert.equal(linkNote(null, null), "");
  assert.match(linkNote({ ok: false }, null), /doesn't match the current schedule/);
  assert.equal(note({ 0: afc[1] }), "");
  assert.equal(note({ 0: afc[9] }), "1 playoff pick in this link isn't applied: that team isn't in that game now.");
  assert.equal(note({ 0: afc[9], 1: afc[8] }, 2), "2 of the games picked in this link have been played since, so the real results count. 2 playoff picks in this link aren't applied: those teams aren't in those games now.");
});
