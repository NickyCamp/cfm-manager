import { test } from "node:test";
import assert from "node:assert/strict";
import { propLabelFromId } from "@/lib/league/props";
import type { LeagueData } from "@/lib/league/types";

const d = { players: [{ id: 555223499, first: "Test", last: "Receiver" }] } as unknown as LeagueData;

test("a bet's line is named from its outcome id when the line is no longer in the book", () => {
  assert.equal(propLabelFromId(d, "555223499:rc:5"), "Test Receiver 5+ catches");
  assert.equal(propLabelFromId(d, "555223499:sk:1"), "Test Receiver gets a sack");
  assert.equal(propLabelFromId(d, "555223499:td:2"), "Test Receiver 2+ TD (rush/rec)");
});

test("an unknown player still reads as words, and a non-prop id gives nothing", () => {
  assert.equal(propLabelFromId(d, "1:ry:100"), "Player #1 100+ rush yds");
  assert.equal(propLabelFromId(d, "17"), null);
});
