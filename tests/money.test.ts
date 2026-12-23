// Money math checks (2026-12-09): run with `npm test` and on every pull request (.github/workflows/tests.yml).
// These pin down numbers league members act on: trade dead money, amnesty targets, Option B prizes,
// market prices and the Players table packing. If one fails after a change, the change moved money.
import { test } from "node:test";
import assert from "node:assert/strict";
import { capRows, cutDead, deadSplit, type TradePlayer, type TradeTeam } from "../src/lib/league/tradeMath";
import { amnestyPlan, amnestyRecipe, amnestyTarget } from "../src/lib/league/amnesty";
import { prices } from "../src/lib/league/marketTypes";
import { DEFAULT_PRIZE_RULES, nextPrize, prizeFor, prizeThreshold } from "../src/lib/marketMode";
import { packRows, unpackRows } from "../src/lib/league/packRows";

const M = 1_000_000;
const player = (o: Partial<TradePlayer>): TradePlayer => ({
  id: 1, n: "Test Player", pos: "WR", t: 1, age: 26, ovr: 80, dev: 1, ps: false, yl: 3,
  hits: [10 * M, 12 * M, 14 * M], bonus: [2 * M, 2 * M, 2 * M], dead: [0, 0, 0], pen: 6 * M,
  g: "WR", ur: 80, v: 0, spd: 90, acc: 90, h: 72, w: 200, ...o,
});
const team: TradeTeam = { id: 1, abbr: "SEA", name: "Seattle Seahawks", primary: "#002244", active: 53, committed: [300 * M, 280 * M, 250 * M], cap: [350 * M, 365 * M, 380 * M], slot: 16, slots: [] };

test("trade: dead money splits this season's bonus now, the rest next season (NCL BUF check)", () => {
  // BUF trading Hail + VanSumeren: $34.6M penalty, $8.65M of it this season's bonus share.
  assert.deepEqual(deadSplit(player({ pen: 34.6 * M, bonus: [8.65 * M] })), [8.65 * M, 25.95 * M]);
  // Bonus share bigger than the penalty: never charge more than the penalty.
  assert.deepEqual(deadSplit(player({ pen: 1 * M, bonus: [3 * M] })), [1 * M, 0]);
});

test("cut: Madden's savings set this season's dead money (guaranteed final year, plain bonus, no savings figure)", () => {
  // Guaranteed final year: all of it is savings-free salary, so all of it is dead this season.
  assert.deepEqual(cutDead(player({ hits: [101.2 * M], bonus: [0], sav: 0, pen: 101.2 * M, yl: 1 })), [101.2 * M, 0]);
  // Plain bonus: Madden saves 8M of the 10M hit, so only 2M is dead now and the rest of the 6M penalty next season.
  assert.deepEqual(cutDead(player({ hits: [10 * M], bonus: [8 * M], sav: 8 * M, pen: 6 * M })), [2 * M, 4 * M]);
  // No savings figure: same as a trade's split.
  const p = player({ pen: 6 * M, bonus: [2 * M] });
  assert.deepEqual(cutDead(p), deadSplit(p));
  // A savings figure missing from the export reads as 0: more dead now than the whole penalty can't be Madden's, so the trade split.
  const q = player({ hits: [10 * M], bonus: [2 * M], sav: 0, pen: 6 * M });
  assert.deepEqual(cutDead(q), deadSplit(q));
});

test("trade: cap rows add up for both teams", () => {
  const p = player({});
  const out = capRows(team, [p], [], [2028, 2029, 2030]);
  // This season: his whole cap hit leaves, this season's bonus stays as dead money.
  assert.equal(out[0].leaving, 10 * M);
  assert.equal(out[0].dead, 2 * M);
  assert.equal(out[0].after, 50 * M + 8 * M);
  // Next season: the rest of the penalty lands; after that nothing.
  assert.equal(out[1].dead, 4 * M);
  assert.equal(out[2].dead, 0);
  for (const r of out) assert.equal(r.after, r.before + r.leaving - r.dead - r.arriving);
  // The team getting him pays only salary (bonus stays behind).
  const inc = capRows(team, [], [p], [2028, 2029, 2030]);
  assert.deepEqual(inc.map((r) => r.arriving), [8 * M, 10 * M, 12 * M]);
});

test("amnesty: half the penalty, rounded to Madden's $10K steps (ties in the team's favor)", () => {
  assert.equal(amnestyTarget(20 * M), 10 * M);
  assert.equal(amnestyTarget(12_345_000), 6_170_000);
  assert.equal(amnestyTarget(10_010_000), 5_000_000); // exact $5K tie rounds down
  assert.ok(amnestyTarget(-5) === 0); // (-0 counts as 0)
});

test("amnesty: plan charges the target this season and clears next season", () => {
  // saves 7M of the 10M hit, so a normal cut charges 3M now (this season's bonus share)
  const plan = amnestyPlan({ capHit: 10 * M, saves: 7 * M, pen: 9 * M, bonus: [3 * M, 3 * M, 3 * M], hits: [10 * M, 12 * M, 14 * M], dead: [0, 0, 0], ps: false });
  assert.equal(plan.target, 4.5 * M);
  assert.equal(plan.savedVsCut, 4.5 * M);
  assert.deepEqual(plan.normal, [3 * M, 6 * M]);
  assert.equal(plan.amnestyDelta[0], 10 * M - 4.5 * M);
  assert.equal(plan.amnestyDelta[1], 12 * M); // nothing charged next season
  assert.equal(plan.cutDelta[1], 12 * M - 6 * M);
  // 2-year recipe: an odd number of $10K steps puts the extra $10K in one season, never loses it.
  const r = amnestyRecipe(4_510_000, 2);
  assert.equal(r.split[0] + r.split[1], 4_510_000);
  assert.ok(Math.abs(r.split[0] - r.split[1]) <= 10_000);
});

test("markets: prices stay between 1% and 99% while open, settle at 0/100", () => {
  assert.deepEqual(prices({ p: 0.5, state: "open" }), { yes: 50, no: 50 });
  assert.equal(prices({ p: 0.001, state: "open" }).yes, 1);
  assert.equal(prices({ p: 0.9999, state: "open" }).yes, 99);
  assert.deepEqual(prices({ p: 0.3, state: "won" }), { yes: 100, no: 0 });
  assert.deepEqual(prices({ p: 0.3, state: "lost" }), { yes: 0, no: 100 });
  for (const p of [0.01, 0.2, 0.37, 0.5, 0.81, 0.99]) { const x = prices({ p, state: "open" }); assert.equal(x.yes + x.no, 100); }
});

test("Option B: prize scale matches the agreed numbers and never pays over the cap", () => {
  const r = DEFAULT_PRIZE_RULES;
  // Nick, 2026-12-07: +80 → 500 · +1,500 → 5,000 · +4,500 → 10,000 · +9,000 → 15,000
  assert.equal(prizeFor(79, r), 0);
  assert.equal(prizeFor(80, r), 500);
  assert.equal(prizeFor(1_500, r), 5_000);
  assert.equal(prizeFor(4_500, r), 10_000);
  assert.equal(prizeFor(9_000, r), 15_000);
  assert.equal(prizeFor(10_000_000, r), 15_000);
  assert.equal(prizeFor(-500, r), 0);
  let last = 0;
  for (let k = 1; k <= r.cap / 500; k++) { const t = prizeThreshold(k, r); assert.ok(t > last, `step ${k} needs more than step ${k - 1}`); last = t; }
  assert.equal(nextPrize(9_000, r), null);
  assert.deepEqual(nextPrize(0, r), { tickets: 500, need: 80 });
});

test("Players table: packed rows come back exactly", () => {
  const rows = Array.from({ length: 50 }, (_, i) => ({ id: i, n: `Name "${i}" \\`, cap: 750_000 + i, ps: i % 2 === 0, r: Array.from({ length: 56 }, (_, j) => (i + j * 7) % 100) }));
  assert.deepEqual(unpackRows(JSON.parse(JSON.stringify(packRows(rows)))), rows);
});

test("prop calibration: no change without data, nudges toward real hit rates, capped", async () => {
  const { buildCalibration, calibrateP } = await import("../src/lib/league/propCal");
  assert.equal(calibrateP(0.2, null), 0.2);
  // 20% props that actually hit 35% of the time (200 lines): later 20% props open higher, but not all the way
  const rows = Array.from({ length: 200 }, (_, i) => ({ p: 0.2, hit: i < 70 }));
  const cal = buildCalibration(rows);
  const after = calibrateP(0.2, cal);
  assert.ok(after > 0.2 && after < 0.35, `20% → ${after}`);
  // too few lines in a range: untouched
  assert.equal(calibrateP(0.5, buildCalibration(Array.from({ length: 10 }, () => ({ p: 0.5, hit: true })))), 0.5);
  // the nudge is capped (±0.35 log-odds)
  const wild = calibrateP(0.2, buildCalibration(Array.from({ length: 5000 }, () => ({ p: 0.2, hit: true }))));
  assert.ok(wild < 0.27, `capped: ${wild}`);
});
