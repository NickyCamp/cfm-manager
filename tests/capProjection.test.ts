import { test } from "node:test";
import assert from "node:assert/strict";
import { projectContract } from "../src/lib/league/cap";

// Tyler Smith's deal before his 2028 restructure: the straight line put $133M
// of cap hits into 2029-30 on a contract with $39.7M of total salary.
test("later salary never exceeds what the contract has left", () => {
  const c = { length: 6, yearsLeft: 3, salary: 39_700_000, bonus: 53_200_000, capHit: 29_800_000 };
  const hits = projectContract(c, 2028);
  const bonus = c.bonus / 5;
  const salary = hits[2028] - bonus + (hits[2029] - bonus) + hits[2030];
  assert.ok(salary <= c.salary + 1, `${salary}`);
  assert.ok(Math.abs(hits[2029] - 20_910_000) < 10_000);
  assert.ok(Math.abs(hits[2030] - 10_270_000) < 10_000);
});
