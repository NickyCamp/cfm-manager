import { test } from "node:test";
import assert from "node:assert/strict";
import { ORPHAN_DAYS, orphanStep } from "../src/lib/league/orphan";

const DAY = 86_400_000;
const NOW = Date.parse("2026-12-15T12:00:00.000Z");
const at = (daysAgo: number) => new Date(NOW - daysAgo * DAY).toISOString();

test("ORPHAN_DAYS is 30", () => {
  assert.equal(ORPHAN_DAYS, 30);
});

test("unknown member count never stamps or deletes", () => {
  assert.deepEqual(orphanStep(undefined, null, NOW), { kind: "none" });
  assert.equal(orphanStep(undefined, null, NOW).kind, "none");
  // Even long past 30 days, an unknown count only waits.
  const old = at(400);
  const step = orphanStep(old, null, NOW);
  assert.equal(step.kind, "wait");
  assert.notEqual(step.kind, "delete");
  assert.equal(step.kind === "wait" ? step.due : "", new Date(Date.parse(old) + 30 * DAY).toISOString().slice(0, 10));
});

test("members present: clears an orphan stamp, does nothing otherwise", () => {
  assert.deepEqual(orphanStep(at(5), 1, NOW), { kind: "clear" });
  assert.deepEqual(orphanStep(at(40), 3, NOW), { kind: "clear" });
  assert.deepEqual(orphanStep(undefined, 2, NOW), { kind: "none" });
});

test("no members and no stamp: stamps", () => {
  assert.deepEqual(orphanStep(undefined, 0, NOW), { kind: "stamp" });
});

test("no members, stamped just now: waits with the due date", () => {
  const step = orphanStep(at(0), 0, NOW);
  assert.equal(step.kind, "wait");
  assert.equal(step.kind === "wait" ? step.due : "", "2027-01-14");
});

test("29 days after the stamp: waits, due date is the 30th day", () => {
  const stamped = at(29);
  const step = orphanStep(stamped, 0, NOW);
  assert.equal(step.kind, "wait");
  assert.equal(step.kind === "wait" ? step.due : "", new Date(Date.parse(stamped) + 30 * DAY).toISOString().slice(0, 10));
  assert.equal(step.kind === "wait" ? step.due : "", "2026-12-16");
});

test("exactly 30 days after the stamp: deletes", () => {
  assert.deepEqual(orphanStep(at(30), 0, NOW), { kind: "delete" });
});

test("well past 30 days with no members: deletes", () => {
  assert.deepEqual(orphanStep(at(90), 0, NOW), { kind: "delete" });
});

test("an unreadable stamp never deletes", () => {
  assert.deepEqual(orphanStep("not a date", 0, NOW), { kind: "none" });
  assert.notEqual(orphanStep("not a date", 0, NOW).kind, "delete");
});
