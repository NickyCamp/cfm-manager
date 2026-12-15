// Tests for the rivalry strip on the /tws and game-channel picture: who the two users are, the played record
// (sims aside), the last meeting, the line's cut to fit, and the signed link's render version.
// All made-up: gamertags like "TagOne", no league data.
import { test } from "node:test";
import assert from "node:assert/strict";
import { checkCardLink, matchupImageUrl } from "../src/lib/discord/cardLink";
import { lastMeetingText, matchupRivalry, rivalryLine } from "../src/lib/league/matchupRivalry";
import type { RivalGame, RivalPerson } from "../src/lib/league/rivalry";
import type { Rivalries } from "../src/lib/league/rivalry-load";
import type { Game } from "../src/lib/league/types";

const ONE: RivalPerson = { key: "tagone", tag: "TagOne", team: "AAA", current: true };
const TWO: RivalPerson = { key: "tagtwo", tag: "TagTwo", team: "BBB", current: true };
const THREE: RivalPerson = { key: "tagthree", tag: "TagThree", team: "CCC", current: true };
const teams = [
  { id: 1, abbr: "AAA", user: "TagOne" },
  { id: 2, abbr: "BBB", user: "TagTwo" },
  { id: 3, abbr: "CCC", user: "TagThree" },
  { id: 4, abbr: "DDD", user: "" }, // CPU
];

/** A game between two teams with the users who ran them; `pts` = [home, away]. */
function rg(id: number, year: number, week: number, home: [number, string], away: [number, string], pts: [number, number], sim = false): RivalGame {
  return {
    id, year, week,
    home: { team: home[0], user: home[1], pts: pts[0] }, away: { team: away[0], user: away[1], pts: pts[1] },
    res: pts[0] > pts[1] ? 1 : pts[0] < pts[1] ? 0 : 0.5, sim, ...(sim ? { how: "sim" as const } : {}),
  };
}
const riv = (games: RivalGame[]): Rivalries => ({ year: 2027, people: [ONE, TWO, THREE], games, unknown: 0, years: [...new Set(games.map((g) => g.year))] });
const game = (id: number, home: number, away: number, final: boolean, week = 5): Game =>
  ({ id, stage: 1, week, home, away, hs: final ? 20 : 0, as: final ? 10 : 0, final, simmed: false, gotw: false });
const [T1, T2, , T4] = teams;

test("a CPU side, or one person on both sides, gives no strip", () => {
  const r = riv([rg(1, 2027, 0, [1, "tagone"], [2, "tagtwo"], [24, 17])]);
  assert.equal(matchupRivalry(r, game(50, 1, 4, false), T4, T1, teams), null, "away is CPU");
  assert.equal(matchupRivalry(r, game(50, 4, 1, false), T1, T4, teams), null, "home is CPU");
  assert.equal(matchupRivalry(r, game(50, 1, 1, false), T1, { ...T1 }, teams), null, "same person on both sides");
  assert.equal(matchupRivalry(r, game(50, 1, 1, false), T1, { ...T1, user: "TAGONE" }, teams), null, "same person, different case");
});

test("never met: First meeting, no record", () => {
  const r = riv([rg(1, 2027, 0, [1, "tagone"], [3, "tagthree"], [24, 17])]);
  const x = matchupRivalry(r, game(50, 1, 2, false), T2, T1, teams);
  assert.ok(x);
  assert.equal(x.awayTag, "TagTwo");
  assert.equal(x.homeTag, "TagOne");
  assert.equal(x.meetings, 0);
  assert.equal(x.last, null);
  assert.equal(lastMeetingText(x), "First meeting");
  assert.equal(x.lead, "No played games yet");
  assert.equal(rivalryLine(x, 80), "TagTwo vs TagOne");
});

test("record from the away user's side, who leads, sims kept out of it, playoffs and the streak", () => {
  // TagOne (away this time) vs TagTwo: W W L W W, a sim win, a sim loss twice, and a playoff win (week 19)
  const g = [
    rg(1, 2026, 0, [2, "tagtwo"], [1, "tagone"], [10, 20]),             // TagOne wins (away)
    rg(2, 2026, 6, [1, "tagone"], [2, "tagtwo"], [27, 13]),             // TagOne wins
    rg(3, 2026, 12, [2, "tagtwo"], [1, "tagone"], [31, 14]),            // TagTwo wins
    rg(4, 2027, 1, [1, "tagone"], [2, "tagtwo"], [17, 16]),             // TagOne wins
    rg(5, 2027, 3, [1, "tagone"], [2, "tagtwo"], [0, 0], true),         // sim: a tie by score, not counted
    rg(6, 2027, 4, [2, "tagtwo"], [1, "tagone"], [3, 28], true),        // sim win for TagOne
    rg(7, 2027, 5, [2, "tagtwo"], [1, "tagone"], [3, 30], true),        // sim win for TagOne
    rg(8, 2027, 19, [1, "tagone"], [2, "tagtwo"], [21, 20]),            // playoff win
  ];
  const x = matchupRivalry(riv(g), game(50, 2, 1, false, 8), T1, T2, teams);
  assert.ok(x);
  assert.equal(x.awayTag, "TagOne");
  assert.deepEqual(x.rec, { w: 4, l: 1, t: 0 }, "4-1 played; the three sims are not in it");
  assert.equal(x.leader, "away");
  assert.equal(x.lead, "TagOne leads 4-1");
  assert.equal(x.sims, "2 sim wins, 1 sim tie");
  assert.deepEqual(x.playoff, { w: 1, l: 0, t: 0 });
  assert.deepEqual(x.streak, { tag: "TagOne", n: 2 }, "the loss in 2026 ended the run; sims do not extend or break it");
  assert.equal(x.meetings, 8, "every game, sims too");
  assert.deepEqual([x.last?.year, x.last?.week, x.last?.weekText], [2027, 19, "Divisional"]);
  assert.equal(lastMeetingText(x), "Last: 2027 Divisional · BBB 20 @ AAA 21");

  // the other way round: the away user is the one behind, the lead belongs to the home user
  const y = matchupRivalry(riv(g), game(50, 1, 2, false, 8), T2, T1, teams);
  assert.ok(y);
  assert.deepEqual(y.rec, { w: 1, l: 4, t: 0 });
  assert.equal(y.awayTag, "TagTwo");
  assert.equal(y.leader, "home");
  assert.equal(y.lead, "TagOne leads 4-1");
  assert.equal(y.sims, "2 sim losses, 1 sim tie", "the sim record is the away user's");
});

test("an even record reads Even, and a streak under 2 is left out", () => {
  const g = [
    rg(1, 2027, 0, [1, "tagone"], [2, "tagtwo"], [24, 17]),
    rg(2, 2027, 2, [1, "tagone"], [2, "tagtwo"], [10, 17]),
  ];
  const x = matchupRivalry(riv(g), game(50, 1, 2, false, 8), T2, T1, teams);
  assert.ok(x);
  assert.equal(x.lead, "Even at 1-1");
  assert.equal(x.leader, null);
  assert.equal(x.streak, null);
  assert.equal(x.playoff, null);
  assert.equal(x.sims, "");
  assert.equal(rivalryLine(x, 80), "Even at 1-1");
});

test("a finished game: the record includes it, the last meeting is the game before it, never this one", () => {
  const g = [
    rg(1, 2026, 3, [2, "tagtwo"], [1, "tagone"], [10, 20]),
    rg(2, 2027, 1, [1, "tagone"], [2, "tagtwo"], [27, 13]),
    rg(3, 2027, 4, [2, "tagtwo"], [1, "tagone"], [21, 17]),              // this game
  ];
  const x = matchupRivalry(riv(g), game(3, 2, 1, true, 4), T1, T2, teams);
  assert.ok(x);
  assert.equal(x.meetings, 3);
  assert.deepEqual(x.rec, { w: 2, l: 1, t: 0 }, "includes this game");
  assert.deepEqual([x.last?.year, x.last?.week], [2027, 1], "the game before this one");
  assert.equal(lastMeetingText(x), "Last: 2027 Week 2 · BBB 13 @ AAA 27");
  // a later game does not hide the one being viewed: the most recent OTHER game is still shown
  const later = [...g, rg(4, 2027, 8, [1, "tagone"], [2, "tagtwo"], [9, 6])];
  assert.deepEqual([matchupRivalry(riv(later), game(3, 2, 1, true, 4), T1, T2, teams)?.last?.week], [8]);
  // a finished game that is their only one: First meeting (and its result is the whole record)
  const only = matchupRivalry(riv([g[2]]), game(3, 2, 1, true, 4), T1, T2, teams);
  assert.ok(only);
  assert.equal(only.last, null);
  assert.equal(lastMeetingText(only), "First meeting");
  assert.equal(only.lead, "TagTwo leads 1-0");
});

test("a finished game takes its users from the game record when a team changed hands", () => {
  // team 1 was TagThree's that week; TagOne runs it now
  const g = [
    rg(1, 2027, 1, [1, "tagthree"], [2, "tagtwo"], [27, 13]),
    rg(2, 2027, 2, [1, "tagone"], [2, "tagtwo"], [30, 3]),
  ];
  const x = matchupRivalry(riv(g), game(1, 1, 2, true, 1), T2, T1, teams);
  assert.ok(x);
  assert.equal(x.awayTag, "TagTwo");
  assert.equal(x.homeTag, "TagThree", "whoever ran the home side that week, not TagOne");
  assert.equal(x.meetings, 1);
  assert.equal(x.last, null, "TagOne's game is another rivalry");
  // an unplayed game uses the teams' current users
  const next = matchupRivalry(riv(g), game(9, 1, 2, false, 8), T2, T1, teams);
  assert.equal(next?.homeTag, "TagOne");
  assert.equal(next?.meetings, 1, "TagOne vs TagTwo: just the game that is played");
});

test("EA reuses game ids every season: a finished game's users come from this season's game, not an older one with its id", () => {
  // game 5 in 2026 was TagThree (home) vs TagTwo; game 5 in 2027 (the one viewed) is TagOne vs TagTwo
  const g = [
    rg(5, 2026, 1, [1, "tagthree"], [2, "tagtwo"], [27, 13]),
    rg(5, 2027, 1, [1, "tagone"], [2, "tagtwo"], [30, 3]),
  ];
  const x = matchupRivalry(riv(g), game(5, 1, 2, true, 1), T2, T1, teams);
  assert.ok(x);
  assert.equal(x.homeTag, "TagOne", "this season's game, not the 2026 game that shares its id");
  assert.equal(x.meetings, 1);
});

test("EA reuses game ids every season: an older meeting that shares the viewed game's id is the last meeting", () => {
  const g = [
    rg(5, 2026, 3, [2, "tagtwo"], [1, "tagone"], [10, 20]),
    rg(5, 2027, 1, [1, "tagone"], [2, "tagtwo"], [30, 3]),   // the one viewed
  ];
  const x = matchupRivalry(riv(g), game(5, 1, 2, true, 1), T2, T1, teams);
  assert.ok(x);
  assert.equal(x.meetings, 2);
  assert.deepEqual([x.last?.year, x.last?.week], [2026, 3], "not First meeting");
  assert.notEqual(lastMeetingText(x), "First meeting");
  // an unplayed game that shares an old game's id: that old game is a past meeting too
  const next = matchupRivalry(riv([g[0]]), game(5, 1, 2, false, 8), T2, T1, teams);
  assert.equal(next?.last?.year, 2026);
});

test("a finished game that is not in the record (a CPU week) falls back to the current users", () => {
  const x = matchupRivalry(riv([]), game(7, 1, 2, true, 2), T2, T1, teams);
  assert.ok(x);
  assert.equal(x.meetings, 0);
  assert.equal(x.homeTag, "TagOne");
});

test("the line drops the least important pieces first when it is too long", () => {
  const g = [
    rg(1, 2026, 0, [2, "tagtwo"], [1, "tagone"], [10, 20]),
    rg(2, 2026, 6, [1, "tagone"], [2, "tagtwo"], [27, 13]),
    rg(3, 2026, 7, [1, "tagone"], [2, "tagtwo"], [0, 0], true),
    rg(4, 2027, 19, [1, "tagone"], [2, "tagtwo"], [21, 20]),
  ];
  const x = matchupRivalry(riv(g), game(50, 1, 2, false, 8), T1, T2, teams);
  assert.ok(x);
  const full = rivalryLine(x, 500);
  assert.equal(full, "TagOne leads 3-0 · *TagOne 1 sim tie · TagOne has won 3 straight · Playoffs TagOne 1-0");
  assert.equal(rivalryLine(x, full.length - 1), "TagOne leads 3-0 · *TagOne 1 sim tie · TagOne has won 3 straight");
  assert.equal(rivalryLine(x, 10), "TagOne leads 3-0", "the record is always kept");
  assert.doesNotMatch(full, /—/, "no em dashes");
});

test("the matchup link carries a render version, so Discord fetches the picture with the strip", (t) => {
  const before = process.env.EA_TOKEN_KEY;
  process.env.EA_TOKEN_KEY = "test-key-for-links";
  t.after(() => { if (before === undefined) delete process.env.EA_TOKEN_KEY; else process.env.EA_TOKEN_KEY = before; });
  const u = (v?: string) => matchupImageUrl("https://example.test", "ncl", 12, v);
  const q = new URL(u("v1")).searchParams;
  assert.ok(checkCardLink("ncl", "g12", Number(q.get("e")), q.get("s")!), "still a valid signed link");
  assert.ok(q.get("v"));
  assert.notEqual(new URL(u("v1")).searchParams.get("v"), new URL(u("v2")).searchParams.get("v"), "a sync still gives a new link");
});
