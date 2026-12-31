import { test } from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_PRIZE_RULES, prizeBook, prizeFor, prizeThreshold, rulesForBook, rulesForWeek } from "../src/lib/marketMode";

const last = DEFAULT_PRIZE_RULES.cap / 500;

test("playoff rounds: the top prize needs 9k, 6k, 3k, 1.5k and the caps grow with fewer games", () => {
  const want: [number, number, number, number][] = [[18, 9000, 1000, 2500], [19, 6000, 1500, 3750], [20, 3000, 3000, 7500], [22, 1500, 6000, 10000]];
  for (const [week, top, perProp, perGame] of want) {
    const r = rulesForWeek(DEFAULT_PRIZE_RULES, week);
    assert.equal(prizeThreshold(last, r), top, `week ${week} top`);
    assert.equal(r.perProp, perProp, `week ${week} per prop`);
    assert.equal(r.perGame, perGame, `week ${week} per game`);
    assert.equal(prizeFor(top, r), 15000);
    assert.equal(prizeFor(top - 10, r) < 15000, true);
  }
});

test("regular season weeks and the Pro Bowl week keep the league's rules", () => {
  for (const week of [0, 10, 17, 21]) assert.deepEqual(rulesForWeek(DEFAULT_PRIZE_RULES, week), DEFAULT_PRIZE_RULES);
});

test("a book maps to its round; a 0 (no limit) cap stays unlimited", () => {
  assert.equal(rulesForBook(DEFAULT_PRIZE_RULES, prizeBook(2028, 22)).perGame, 10000);
  assert.equal(rulesForBook(DEFAULT_PRIZE_RULES, prizeBook(2028, 5)).perGame, 2500);
  const open = rulesForWeek({ ...DEFAULT_PRIZE_RULES, perProp: 0, perGame: 0 }, 20);
  assert.equal(open.perProp, 0);
  assert.equal(open.perGame, 0);
});

test("a bigger weekly balance lets the Super Bowl cap grow further", () => {
  assert.equal(rulesForWeek({ ...DEFAULT_PRIZE_RULES, start: 20000 }, 22).perGame, 15000);
});
