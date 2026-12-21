// /players can sort by height, weight and age (Nick, 2026-12-21): all sit in the rating box's list, sort by
// inches, pounds or years, and a player with none (0) is left out.
import { test } from "node:test";
import assert from "node:assert/strict";
import { findSortRating, sortMissingWord, sortOrderWords, sortRankWord, sortRatingChoices, sortValue } from "../src/lib/discord/posGroups";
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

test("weight is a /players sort choice and reads pounds", () => {
  assert.equal(findSortRating("weight")?.key, "weight");
  assert.equal(findSortRating("WT")?.key, "weight");
  assert.deepEqual(sortRatingChoices("wei")[0], { name: "Weight (WT)", value: "weight" });
  assert.equal(sortValue({ ovr: 80, weight: 245 }, "weight"), 245);
  assert.equal(sortValue({ ovr: 80, weight: 0 }, "weight"), null);
});

test("order words: ratings best/worst, height tallest/shortest, weight heaviest/lightest", () => {
  assert.equal(sortRankWord({ key: "speedRating", dir: "desc" }), "Top");
  assert.equal(sortRankWord({ key: "speedRating", dir: "asc" }), "Bottom");
  assert.equal(sortRankWord({ key: "height", dir: "asc" }), "Shortest");
  assert.equal(sortRankWord({ key: "weight", dir: "desc" }), "Heaviest");
  assert.equal(sortOrderWords({ key: "weight", dir: "asc" }), "lightest first");
  assert.equal(sortOrderWords({ key: "ovr", dir: "desc" }), "best to worst");
  assert.equal(sortMissingWord("weight"), "a weight");
  assert.equal(sortMissingWord("speedRating"), "ratings");
});

test("age is a /players sort choice: oldest or youngest first", () => {
  assert.equal(findSortRating("age")?.key, "age");
  assert.deepEqual(sortRatingChoices("age")[0], { name: "Age (AGE)", value: "age" });
  assert.equal(findSortRating("accel")?.key, "accelRating", "typing a rating's start still finds the rating");
  assert.equal(sortValue({ ovr: 80, age: 27 }, "age"), 27);
  assert.equal(sortValue({ ovr: 80, age: 0 }, "age"), null);
  assert.equal(sortRankWord({ key: "age", dir: "asc" }), "Youngest");
  assert.equal(sortOrderWords({ key: "age", dir: "desc" }), "oldest first");
  assert.equal(sortMissingWord("age"), "an age");
});
