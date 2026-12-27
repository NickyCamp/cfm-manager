// The playoff calculator (Nick, 2026-12-26): the real picture is what it was, picks move the seeds, tiebreaks and marks,
// and the picks' link reads back. Made-up leagues only.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { playoffPicture, tieNote, type Picture } from "../src/lib/league/playoffs";
import { decodeScenario, encodeScenario, openGames, regularDone, scenarioPicture, seasonOver, type Picks, type ScData, type ScGame, type ScTeam } from "../src/lib/league/scenario";
import { appliedPicks, bracket, type BracketPicks } from "../src/lib/league/scenarioBracket";
import { scenarioData } from "../src/lib/league/scenarioData";
import { renderScenario, scenarioNode, scenarioView } from "../src/lib/discord/scenarioImage";
import { scenarioImagePath, scenarioVersion } from "../src/lib/league/scenario";
import { canCheckAll, everyOutcome, exactNeed, ownText, promises, resultText, simNeed, unpickedGames } from "../src/lib/league/scenarioNeeds";
import { IN_PLAYOFFS, oddsText, simulation, TOP_SEED, WON_DIVISION } from "../src/lib/league/scenarioOdds";
import { homeWinChances, marketBook } from "../src/lib/league/markets";
import { standingsLeague } from "./fixtures/standingsLeague";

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
