// A game that is already over gets a channel that doesn't ask anyone to schedule it, and /gamechannels doesn't say it tagged.
import { test } from "node:test";
import assert from "node:assert/strict";
import { gameTopic, tagNote } from "../src/lib/discord/gameChannels";

const a = { abbr: "AAA", user: "" }, h = { abbr: "BBB", user: "coach" };

test("the topic of a final game's channel says final, not to schedule it", () => {
  assert.equal(gameTopic("Week 3", a, h, false), "Week 3: AAA (CPU) at BBB (coach) · schedule your game here");
  assert.equal(gameTopic("Week 3", a, h, true), "Week 3: AAA (CPU) at BBB (coach) · final");
});

test("the reply says which new channels tagged nobody", () => {
  assert.equal(tagNote(16, 0, 32, 32, []), "New channels tag both teams' roles (found 32 of 32 team roles).");
  assert.equal(tagNote(0, 0, 32, 32, []), "New channels tag both teams' roles (found 32 of 32 team roles).");
  assert.equal(tagNote(16, 1, 32, 32, []), "New channels tag both teams' roles, except the one whose game is already final (found 32 of 32 team roles).");
  assert.equal(tagNote(16, 3, 31, 32, ["Owls"]), "New channels tag both teams' roles, except the 3 whose games are already final (found 31 of 32 team roles; missing: Owls).");
  assert.equal(tagNote(1, 1, 32, 32, []), "No roles were tagged: the new channel's game is already final (found 32 of 32 team roles).");
  assert.equal(tagNote(2, 2, 32, 32, []), "No roles were tagged: the new channels' games are already final (found 32 of 32 team roles).");
});
