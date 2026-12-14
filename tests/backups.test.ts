import { test } from "node:test";
import assert from "node:assert/strict";
import { pickBackups } from "../src/lib/ea/backups";

const row = (id: string, user_id: string, console = "ps5") => ({ id, user_id, console });

test("skips accounts already tried and their members", () => {
  assert.deepEqual(pickBackups([row("a", "1"), row("b", "1"), row("c", "2")], ["a"], "ps5"), ["c"]);
});

test("one per member, league console first, at most two", () => {
  const rows = [row("pc", "1", "pc"), row("x", "2"), row("x2", "2"), row("y", "3")];
  assert.deepEqual(pickBackups(rows, [], "ps5"), ["x", "y"]);
});
