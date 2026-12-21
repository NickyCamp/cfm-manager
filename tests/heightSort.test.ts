// /players can sort by height (Nick, 2026-12-21): "height" sits in the rating box's list, sorts by inches,
// and a player with no height (0) goes last either way.
import { test } from "node:test";
import assert from "node:assert/strict";
import { findSortRating, sortRatingChoices, sortValue } from "../src/lib/discord/posGroups";
import { parsePlayersKey, playersKey } from "../src/lib/discord/playersView";

test("height is a /players sort choice, found by name, short or key", () => {
  assert.equal(findSortRating("height")?.key, "height");
  assert.equal(findSortRating("HT")?.key, "height");
  assert.equal(findSortRating("Heig")?.key, "height");
  assert.ok(sortRatingChoices("").some((c) => c.value === "height"));
  assert.deepEqual(sortRatingChoices("hei")[0], { name: "Height (HT)", value: "height" });
});

test("sortValue reads height in inches; 0 means missing", () => {
  assert.equal(sortValue({ ovr: 80, height: 77 }, "height"), 77);
  assert.equal(sortValue({ ovr: 80, height: 0 }, "height"), null);
  assert.equal(sortValue({ ovr: 80 }, "height"), null);
  assert.equal(sortValue({ ovr: 80, height: 77 }, "ovr"), 80);
});

test("the picture link key round-trips a height sort", () => {
  const q = { teamId: 3, group: "wr", sort: { key: "height", dir: "asc" as const } };
  assert.deepEqual(parsePlayersKey(playersKey(q)), { ...q, dev: undefined });
});
