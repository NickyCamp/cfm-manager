import { test } from "node:test";
import assert from "node:assert/strict";
import { dropCopiedLines } from "../src/lib/league/lineTeams";

const games = [
  { id: 1, stage: 1, week: 1 }, // old team's Week 1
  { id: 2, stage: 1, week: 1 }, // new team's Week 1
  { id: 3, stage: 1, week: 2 },
];

test("a traded player's re-sent week counts once, keeping the original", () => {
  const out = dropCopiedLines([{ g: 1, p: 9, t: 100, rc: 7, rcy: 125 }, { g: 2, p: 9, t: 200, rcy: 125, rc: 7 }], games);
  assert.deepEqual(out.map((l) => l.g), [1]);
});

test("same numbers in another week, by another player, or different numbers all stay", () => {
  const lines = [
    { g: 1, p: 9, t: 100, tk: 2 }, { g: 3, p: 9, t: 200, tk: 2 }, { g: 2, p: 8, t: 200, tk: 2 }, { g: 2, p: 9, t: 200, tk: 3 },
  ];
  assert.equal(dropCopiedLines(lines, games).length, 4);
});
