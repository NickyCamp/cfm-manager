// Stray bet-line copies in a Markets game channel (an old race posted two refreshes' lines and saved one id):
// strayBetLines picks out only the bot's own untracked messages whose buttons are all bet-line buttons.
import { test } from "node:test";
import assert from "node:assert/strict";
import { savedIdsIntact, strayBetLines } from "@/lib/discord/marketChannels";

const BOT = "900";
const row = (...ids: string[]) => ({ type: 1, components: ids.map((custom_id) => ({ type: 2, custom_id })) });
const msg = (id: string, author: string, components?: unknown[]) => ({ id, author: { id: author }, components });

test("an untracked bot message with mk| buttons is a stray", () => {
  const m = msg("1", BOT, [row("mk|props-1-x|p1|yes", "mk|props-1-x|p1|no")]);
  assert.deepEqual(strayBetLines([m], BOT, new Set()), ["1"]);
});

test("closed and result lines (mkx|) are strays too when untracked", () => {
  assert.deepEqual(strayBetLines([msg("1", BOT, [row("mkx|game-1|closed")])], BOT, new Set()), ["1"]);
});

test("a tracked line is kept", () => {
  const m = msg("1", BOT, [row("mk|game-1|a|yes|Eagles")]);
  assert.deepEqual(strayBetLines([m], BOT, new Set(["1"])), []);
});

test("the tracked header is kept; an untracked header copy (only mkmy) is a stray", () => {
  const header = msg("10", BOT, [row("mkmy")]);
  const copy = msg("11", BOT, [row("mkmy")]);
  assert.deepEqual(strayBetLines([header, copy], BOT, new Set(["10"])), ["11"]);
});

test("a bot message without components (bet announcement, kickoff note) is kept", () => {
  assert.deepEqual(strayBetLines([msg("1", BOT), msg("2", BOT, [])], BOT, new Set()), []);
});

test("a message from another author with mk| buttons is kept", () => {
  assert.deepEqual(strayBetLines([msg("1", "123", [row("mk|game-1|a|yes")])], BOT, new Set()), []);
});

test("a message mixing an mk| button with any other custom_id is kept", () => {
  assert.deepEqual(strayBetLines([msg("1", BOT, [row("mk|game-1|a|yes", "other|thing")])], BOT, new Set()), []);
  assert.deepEqual(strayBetLines([msg("2", BOT, [row("mk|game-1|a|yes"), row("pay|1")])], BOT, new Set()), []);
});

test("a button without a custom_id (a link) keeps the message; mkmyx is not mkmy", () => {
  const link = { type: 1, components: [{ type: 2, custom_id: "mk|game-1|a|yes" }, { type: 2, url: "https://example.com" }] };
  assert.deepEqual(strayBetLines([msg("1", BOT, [link])], BOT, new Set()), []);
  assert.deepEqual(strayBetLines([msg("2", BOT, [row("mkmyx")])], BOT, new Set()), []);
});

test("no bot id: nothing is a stray", () => {
  assert.deepEqual(strayBetLines([msg("1", "", [row("mkmy")])], "", new Set()), []);
});

test("savedIdsIntact: every saved id found in a fully read channel", () => {
  const tracked = new Set(["a", "b"]);
  assert.equal(savedIdsIntact(tracked, new Set(["a", "b", "x", "y", "z"]), true), true);
});

test("savedIdsIntact: a saved id missing from the channel means the ids may be lost", () => {
  assert.equal(savedIdsIntact(new Set(["a", "b"]), new Set(["a", "x", "y"]), true), false);
});

test("savedIdsIntact: a channel not read to the end can't be trusted", () => {
  assert.equal(savedIdsIntact(new Set(["a"]), new Set(["a", "x"]), false), false);
});

test("savedIdsIntact: nothing saved is never intact", () => {
  assert.equal(savedIdsIntact(new Set(), new Set(["x"]), true), false);
});
