// The Free Agents tab's fit rule, ask and ordering (freeAgentBoard.ts). Made-up players and teams.
import { test } from "node:test";
import assert from "node:assert/strict";
import { askOf, freeAgentBoard, needFor, rosterDepth, startersAt, teamFits } from "../src/lib/league/freeAgentBoard";
import { calculateOffer } from "../src/lib/league/cap";
import arch from "../src/lib/league/archetypes.json";
import type { CalcArch } from "../src/lib/league/archetypeCalc";
import { RATING_KEYS } from "../src/lib/league/ratings";
import type { LeagueData, Player, Team } from "../src/lib/league/types";

const A = arch as unknown as CalcArch;

let nextId = 1000;
const player = (pos: string, ovr: number, o: Partial<Player> = {}): Player => ({
  id: nextId++, team: 1, first: "Sample", last: `Player${nextId}`, pos, age: 27, ovr, dev: 0, jersey: 1, yearsPro: 4, college: "", height: 72, weight: 220,
  draft: { round: 1, pick: 1, year: 2022 }, ps: false, ir: false, injury: 0,
  contract: { length: 1, yearsLeft: 1, salary: 0, bonus: 0, capHit: 0, releasePenalty: 0, releaseSavings: 0 },
  abilities: [], desired: { salary: 5_000_000, bonus: 0, length: 1 }, ...o,
});
const agent = (pos: string, ovr: number, o: Partial<Player> = {}) => player(pos, ovr, { team: 0, ...o });
const team = (id: number, available = 100_000_000, o: Partial<Team["cap"]> = {}) =>
  ({ id, abbr: `T${id}`, name: `Team ${id}`, cap: { room: 300_000_000, spent: 300_000_000 - available, available, ...o } }) as Team;
const league = (players: Player[], teams: Team[] = [team(1)]) => ({ players, teams, season: { year: 2028, stage: 2 } }) as unknown as LeagueData;

/** The fits of one free agent, on a roster given as OVRs at his position. */
function fitsFor(p: Player, ovrs: number[], o: { teams?: Team[]; extra?: Player[] } = {}) {
  const depth = rosterDepth([...ovrs.map((v) => player(p.pos, v)), ...(o.extra ?? [])]);
  return teamFits(p, depth, o.teams ?? [team(1)], askOf(p)?.capHit ?? null);
}

// ---------- starter or backup ----------

test("starter: better than the weakest starter, and the upgrade is over that man", () => {
  assert.deepEqual(fitsFor(agent("QB", 80), [75, 60]), [{ team: 1, starter: true, upgrade: 5 }]);
  // level with him isn't beating him
  assert.deepEqual(fitsFor(agent("QB", 75), [75, 74]), []);
});

test("backup: beats the first backup by 3 or more", () => {
  assert.deepEqual(fitsFor(agent("QB", 73), [90, 70]), [{ team: 1, starter: false, upgrade: 3 }]);
  assert.deepEqual(fitsFor(agent("QB", 78), [90, 70]), [{ team: 1, starter: false, upgrade: 8 }]);
});

test("backup by 2 is no fit", () => {
  assert.deepEqual(fitsFor(agent("QB", 72), [90, 70]), []);
});

test("short roster: fewer players than starting spots is a starter's job", () => {
  assert.deepEqual(fitsFor(agent("WR", 60), [90, 85]), [{ team: 1, starter: true, upgrade: 60 }]);
  assert.deepEqual(fitsFor(agent("K", 60), []), [{ team: 1, starter: true, upgrade: 60 }]);
});

test("no first backup: a backup fit at any rating, worth no upgrade", () => {
  assert.deepEqual(fitsFor(agent("QB", 55), [90]), [{ team: 1, starter: false, upgrade: 0 }]);
});

test("kickers and punters: starting jobs only, never a backup fit", () => {
  for (const pos of ["K", "P"]) {
    assert.deepEqual(fitsFor(agent(pos, 70), [80]), []); // no second man to carry
    assert.deepEqual(fitsFor(agent(pos, 70), [80, 50]), []); // nor in place of one
    assert.deepEqual(fitsFor(agent(pos, 85), [80]), [{ team: 1, starter: true, upgrade: 5 }]);
    assert.deepEqual(fitsFor(agent(pos, 60), []), [{ team: 1, starter: true, upgrade: 60 }]);
  }
});

test("starting spots: three receivers and corners, two tackles, one everywhere else", () => {
  assert.deepEqual(["QB", "HB", "FB", "WR", "TE", "LT", "LG", "C", "RG", "RT", "LEDG", "REDG", "DT", "SAM", "MIKE", "WILL", "CB", "FS", "SS", "K", "P", "LS"].map(startersAt),
    [1, 1, 1, 3, 1, 1, 1, 1, 1, 1, 1, 1, 2, 1, 1, 1, 3, 1, 1, 1, 1, 1]);
  // the third receiver is the weakest starter
  assert.deepEqual(needFor(80, "WR", [95, 90, 70, 60]), { starter: true, upgrade: 10 });
  assert.deepEqual(needFor(70, "WR", [95, 90, 70, 60]), { starter: false, upgrade: 10 });
  assert.deepEqual(needFor(80, "DT", [90, 70, 60]), { starter: true, upgrade: 10 });
  assert.deepEqual(needFor(80, "CB", [90, 85, 82, 70]), { starter: false, upgrade: 10 });
});

test("offensive line and linebacker spots count on their own", () => {
  // a great left tackle doesn't fill right tackle, and a MIKE doesn't fill SAM
  const others = [player("LT", 95), player("LT", 90), player("MIKE", 95), player("MIKE", 90)];
  assert.deepEqual(fitsFor(agent("RT", 70), [80, 75], { extra: others }), []);
  assert.deepEqual(fitsFor(agent("RT", 82), [80, 75], { extra: others }), [{ team: 1, starter: true, upgrade: 2 }]);
  assert.deepEqual(fitsFor(agent("SAM", 70), [80, 60], { extra: others }), [{ team: 1, starter: false, upgrade: 10 }]);
  // behind the left tackle and only 2 better than his backup
  assert.deepEqual(fitsFor(agent("LT", 92), [], { extra: others }), []);
});

// ---------- who counts as rostered ----------

test("practice squad is left off the depth chart; injured reserve is on it", () => {
  const ps = [player("QB", 99, { ps: true }), player("QB", 98, { ps: true })];
  assert.deepEqual(fitsFor(agent("QB", 70), [], { extra: ps }), [{ team: 1, starter: true, upgrade: 70 }]);
  assert.deepEqual(fitsFor(agent("QB", 70), [], { extra: [player("QB", 90, { ir: true }), player("QB", 80)] }), []);
  assert.deepEqual(fitsFor(agent("QB", 70), [], { extra: [player("QB", 90, { gone: true })] }), [{ team: 1, starter: true, upgrade: 70 }]);
});

// ---------- cap space ----------

test("cap space too small for the first-year hit: no fit; exactly enough is enough", () => {
  const p = agent("QB", 80);
  assert.deepEqual(fitsFor(p, [70], { teams: [team(1, 4_999_999)] }), []);
  assert.equal(fitsFor(p, [70], { teams: [team(1, 5_000_000)] }).length, 1);
  // the team's whole cap (cap.room) is not its space
  assert.deepEqual(fitsFor(p, [70], { teams: [team(1, -100_000)] }), []);
});

test("a team whose space isn't known can't be said to cover an ask", () => {
  const unknown = [team(1, 0, { room: 0, fromContracts: true })];
  assert.deepEqual(fitsFor(agent("QB", 80), [70], { teams: unknown }), []);
  assert.equal(fitsFor(agent("QB", 80, { desired: undefined }), [70], { teams: unknown }).length, 1);
});

test("no ask: fits on need alone", () => {
  for (const desired of [undefined, { salary: 0, bonus: 0, length: 0 }, { salary: 0, bonus: 0, length: 1 }, { salary: 5_000_000, bonus: 0, length: 0 }]) {
    const p = agent("QB", 80, { desired });
    assert.equal(askOf(p), null);
    assert.equal(fitsFor(p, [70], { teams: [team(1, -1_000_000)] }).length, 1);
  }
});

test("the first-year cap hit is the site's new-deal math: salary and total are over the whole deal", () => {
  assert.equal(askOf(agent("QB", 80, { desired: { salary: 7_000_000, bonus: 500_000, length: 1 } }))!.capHit, 7_500_000);
  const a = askOf(agent("QB", 80, { desired: { salary: 30_000_000, bonus: 9_000_000, length: 3 } }))!;
  const first = calculateOffer({ startYear: 2028, length: 3, yearlySalary: 10_000_000, totalBonus: 9_000_000 }).rows[0].capHit;
  assert.equal(a.capHit, Math.round(first));
  assert.ok(a.capHit < 13_000_000, "a rising salary starts under the average");
});

// ---------- ranking and the board ----------

test("every starting job is ranked before every backup one, each by the size of the upgrade", () => {
  const teams = [team(1), team(2), team(3), team(4)];
  const roster = (t: number, ...ovrs: number[]) => ovrs.map((v) => player("QB", v, { team: t }));
  const depth = rosterDepth([...roster(1, 78, 60), ...roster(2, 90, 70), ...roster(3, 70, 60), ...roster(4, 90)]);
  assert.deepEqual(teamFits({ pos: "QB", ovr: 80 }, depth, teams, null), [
    { team: 3, starter: true, upgrade: 10 },
    { team: 1, starter: true, upgrade: 2 }, // a small starting upgrade is still ahead of a big backup one
    { team: 2, starter: false, upgrade: 10 },
    { team: 4, starter: false, upgrade: 0 },
  ]);
});

test("all 32 teams are weighed", () => {
  const teams = Array.from({ length: 32 }, (_, i) => team(i + 1));
  assert.equal(teamFits({ pos: "QB", ovr: 70 }, rosterDepth([]), teams, 1_000_000).length, 32);
});

test("the board: free agents only, in the Frenzy's order, with archetype, ask and signed fits", () => {
  const ratings = RATING_KEYS.map(() => 75);
  const d = league([
    agent("QB", 70, { id: 5 }),
    agent("QB", 82, { id: 6, ratings }),
    agent("K", 82, { id: 7, ratings, desired: undefined }),
    agent("QB", 99, { id: 8, ps: true }), agent("QB", 99, { id: 9, gone: true }), agent("QB", 99, { id: 10, archived: true }),
    player("QB", 75, { id: 11 }),
    player("QB", 60, { id: 12, team: 2 }), player("QB", 50, { id: 13, team: 2 }),
  ], [team(1), team(2)]);
  const rows = freeAgentBoard(d, A);
  assert.deepEqual(rows.map((r) => r.id), [6, 7, 5]); // same OVR: the bigger ask first
  assert.deepEqual(rows[0].fits, [2, 1]); // starter on both, the bigger upgrade first
  assert.deepEqual(rows[2].fits, [2, -1]); // backup behind team 1's only QB
  assert.equal(typeof rows[0].arch![0], "string");
  assert.equal(Number.isInteger(rows[0].arch![1]), true);
  assert.equal(rows[1].arch, null); // no formulas for kickers
  assert.equal(rows[2].arch, null); // no ratings
  assert.deepEqual(rows[2].ask, { years: 1, salary: 5_000_000, bonus: 0, capHit: 5_000_000 });
  assert.equal(rows[1].ask, null);
});

test("archetype formulas that can't be read cost the column, not the board", () => {
  const log = console.error;
  console.error = () => {};
  try {
    const rows = freeAgentBoard(league([agent("QB", 80, { ratings: RATING_KEYS.map(() => 75) })]), null as unknown as CalcArch);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].arch, null);
  } finally {
    console.error = log;
  }
});
