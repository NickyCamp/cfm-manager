import { test } from "node:test";
import assert from "node:assert/strict";
import { CAP_GROWTH_PER_YEAR, MIN_SALARY_SHARE, plainLine, projectContract, salaryLevels, signingMinimum, type ContractLike } from "../src/lib/league/cap";

const M = 1_000_000;
const CAP = 350 * M;

/** A plain deal built straight from the rule: year i pays m + u * levels[i], m = the minimum for his experience at signing. */
function plainDeal(L: number, el: number, yearsPro: number, u: number, bonus: number, cap = CAP): { c: ContractLike; salaries: number[]; m: number } {
  const m = MIN_SALARY_SHARE[Math.min(10, yearsPro - el)] * (cap - CAP_GROWTH_PER_YEAR * el);
  const salaries = salaryLevels(L).map((l) => m + u * l);
  const P = Math.min(L, 5), B = bonus / P;
  const c: ContractLike = {
    length: L, yearsLeft: L - el, salary: salaries.reduce((a, b) => a + b, 0), bonus,
    capHit: salaries[el] + (el < P ? B : 0), releasePenalty: B * Math.max(0, P - el), yearsPro, cap,
  };
  return { c, salaries, m };
}

test("salaryLevels: every deal of 3+ years ends at level 8, never falls, and has one level per year", () => {
  for (let n = 1; n <= 12; n++) {
    const lv = salaryLevels(n);
    assert.equal(lv.length, n);
    if (n >= 3) assert.equal(lv[n - 1], 8, `N=${n}`);
    for (let i = 1; i < n; i++) assert.ok(lv[i] >= lv[i - 1], `N=${n} year ${i}`);
    assert.ok(lv.every((v) => v >= 1 && v <= 8));
  }
  assert.deepEqual(salaryLevels(5), [1, 3, 5, 7, 8]);
  assert.deepEqual(salaryLevels(3), [2, 5, 8]);
  assert.deepEqual(salaryLevels(2), [1, 2]);
});

test("plainLine: a synthetic 5-year deal round-trips (the line and the projected cap hits)", () => {
  const { c, salaries } = plainDeal(5, 1, 5, 1.0 * M, 10 * M);
  const line = plainLine(c);
  assert.ok(line, "accepted as plain");
  line!.forEach((v, i) => assert.ok(Math.abs(v - salaries[i]) < 2_000, `year ${i}: ${v} vs ${salaries[i]}`));
  const hits = projectContract(c, 2028);
  const B = 10 * M / 5;
  for (let k = 1; k < c.yearsLeft; k++) assert.ok(Math.abs(hits[2028 + k] - (salaries[1 + k] + B)) < 2_000, `season +${k}`);
});

test("plainLine: works for the other lengths and a veteran's higher minimum", () => {
  for (const [L, el, yp] of [[3, 0, 6], [4, 1, 7], [6, 1, 8], [7, 4, 9], [9, 1, 12]] as const) {
    const { c, salaries } = plainDeal(L, el, yp, 0.8 * M, 6 * M);
    const line = plainLine(c);
    assert.ok(line, `L=${L} el=${el}`);
    line!.forEach((v, i) => assert.ok(Math.abs(v - salaries[i]) < 2_000, `L=${L} year ${i}`));
  }
});

test("plainLine: an unknown league cap or experience says null, not a guess", () => {
  const { c } = plainDeal(5, 1, 5, 1.0 * M, 10 * M);
  assert.equal(plainLine({ ...c, cap: undefined }), null);
  assert.equal(plainLine({ ...c, cap: 0 }), null);
  assert.equal(signingMinimum({ ...c, cap: undefined }), null);
  assert.equal(plainLine({ ...c, yearsPro: undefined }), null);
  // and the projection then takes the older path rather than failing
  const hits = projectContract({ ...c, cap: undefined }, 2028);
  assert.equal(hits[2028], c.capHit);
  assert.ok(hits[2029] > 0);
});

test("plainLine: a draft-slot rookie deal is skipped, the same numbers on a veteran are not", () => {
  const veteran = plainDeal(4, 0, 2, 0.8 * M, 4 * M).c; // built as if he had 2 years' experience when he signed
  assert.ok(plainLine(veteran), "a veteran's 4-year deal");
  assert.equal(plainLine({ ...veteran, yearsPro: 0 }), null, "yearsPro == seasons into the deal and L <= 4: a rookie scale deal");
});

test("plainLine: a deal that does not start from the league minimum is not plain", () => {
  const { c } = plainDeal(5, 1, 5, 1.0 * M, 10 * M);
  assert.equal(plainLine({ ...c, capHit: c.capHit * 1.6 }), null, "this season's hit is far above the layout (old years inside)");
  // guaranteed salary beyond what is left to pay
  assert.equal(plainLine({ ...c, releasePenalty: (c.releasePenalty ?? 0) + 40 * M }), null);
});

test("signingMinimum: his experience when he signed, on the cap of that season", () => {
  const { c } = plainDeal(5, 2, 6, 1.0 * M, 10 * M); // signed 2 seasons ago with 4 years' experience
  assert.equal(signingMinimum(c), MIN_SALARY_SHARE[4] * (CAP - 2 * CAP_GROWTH_PER_YEAR));
  assert.equal(signingMinimum({ ...c, yearsPro: 40 }), MIN_SALARY_SHARE[10] * (CAP - 2 * CAP_GROWTH_PER_YEAR));
});
