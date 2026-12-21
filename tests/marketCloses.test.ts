// When a game's markets lock (Nick, 2026-12-21): only when a sync shows it final, its kickoff on record has passed,
// EA flags this game played, or EA's live position is past this game's week. New-week games stay open in the gap
// between an EA advance and the sync (the old rule closed every game then, Week 15 included while still in Week 14).
// Also: a prop line whose strike moved takes over the saved message of the line it replaces (pickSpare).
import { test } from "node:test";
import assert from "node:assert/strict";
import { eaPastGame, eaSaysOver, type LiveWeek } from "@/lib/eaLive";
import { applyCloses, closesInForce, gameRefs, kickoffPermission, kickoffRemoveProblem, verifiedRemoveProblem, type CloseRow } from "@/lib/marketStore";
import { mergeEntrySigs, pickSpare, staleLines, type GameChannel } from "@/lib/discord/marketChannels";
import type { Market, MarketBook } from "@/lib/league/marketTypes";

const live = (type: number, week: number, played: number[] = []): LiveWeek => ({ at: 0, played: new Set(played), week: { type, week }, newPlayed: 0 });

test("eaPastGame: true only for weeks EA has moved beyond", () => {
  const l = live(1, 14); // EA is in Week 15 (0-based 14)
  assert.equal(eaPastGame(l, { stage: 1, week: 13 }), true);
  assert.equal(eaPastGame(l, { stage: 1, week: 14 }), false);
  assert.equal(eaPastGame(l, { stage: 1, week: 15 }), false);
  assert.equal(eaPastGame(l, { stage: 0, week: 3 }), true); // preseason is behind the regular season
});

test("eaPastGame: EA in the offseason is past every season game; no EA week is never past", () => {
  assert.equal(eaPastGame(live(8, 0), { stage: 1, week: 21 }), true);
  assert.equal(eaPastGame(live(8, 0), { stage: 1, week: 0 }), true);
  assert.equal(eaPastGame({ at: 0, played: new Set(), week: null, newPlayed: 0 }, { stage: 1, week: 0 }), false);
});

test("eaSaysOver: played flag or past week; null live says nothing", () => {
  assert.equal(eaSaysOver(null, { id: 1, stage: 1, week: 0 }), false);
  assert.equal(eaSaysOver(live(1, 14, [7]), { id: 7, stage: 1, week: 14 }), true);
  assert.equal(eaSaysOver(live(1, 14, [7]), { id: 8, stage: 1, week: 14 }), false);
  assert.equal(eaSaysOver(live(1, 14), { id: 9, stage: 1, week: 13 }), true);
});

const mk = (key: string, gameId: number, extra: Partial<Market> = {}): Market => ({
  key, cat: "game", title: key, subtitle: "", kind: "exclusive", settled: false, status: "Open", rules: "", outcomes: [], gameId, ...extra,
} as Market);
const bookOf = (markets: Market[]): MarketBook => ({ markets, checkpoints: [], sinceLabel: null, season: 2028, asOfTitle: "" });
const games = gameRefs([
  { id: 1, stage: 1, week: 13 }, // Week 14: the old week
  { id: 2, stage: 1, week: 14 }, // Week 15: EA's current week
  { id: 3, stage: 1, week: 15 }, // Week 16: next week
]);
const byKey = (b: MarketBook, key: string) => b.markets.find((m) => m.key === key)!;
const NOW = Date.parse("2026-12-21T12:00:00Z");
const close = (gameId: number, closeAt: string): CloseRow => ({ id: gameId, gameId, closeAt, by: "x", kind: "site", at: closeAt });

test("applyCloses: with EA a week ahead of the data, only the old week's games close", () => {
  const book = bookOf([mk("game-1", 1), mk("game-2", 2), mk("game-3", 3), mk("props-1-a", 1), mk("props-2-a", 2)]);
  const out = applyCloses(book, new Map(), live(1, 14), games, NOW);
  assert.equal(byKey(out, "game-1").closed, true);
  assert.match(byKey(out, "game-1").status, /^Closed: game played/);
  assert.equal(byKey(out, "props-1-a").closed, true);
  for (const k of ["game-2", "game-3", "props-2-a"]) { assert.ok(!byKey(out, k).closed, k); assert.equal(byKey(out, k).status, "Open until played (no kickoff set)"); }
});

test("applyCloses: a played id in EA's current week closes only that game", () => {
  const book = bookOf([mk("game-1", 1), mk("game-2", 2), mk("game-3", 3)]);
  const out = applyCloses(book, new Map(), live(1, 13, [1]), games, NOW); // EA still in Week 14, game 1 played
  assert.equal(byKey(out, "game-1").closed, true);
  assert.ok(!byKey(out, "game-2").closed);
  assert.ok(!byKey(out, "game-3").closed);
});

test("applyCloses: a game missing from the lookup (or no lookup) is judged by the played flags alone", () => {
  const book = bookOf([mk("game-1", 1), mk("game-9", 9)]);
  const out = applyCloses(book, new Map(), live(1, 14, [9]), null, NOW);
  assert.ok(!byKey(out, "game-1").closed);
  assert.equal(byKey(out, "game-9").closed, true);
});

test("applyCloses: a kickoff in the past closes with the kickoff status; a future one stays open", () => {
  const book = bookOf([mk("game-2", 2), mk("game-3", 3)]);
  const closes = new Map([[2, close(2, "2026-12-21T10:00:00Z")], [3, close(3, "2026-12-22T10:00:00Z")]]);
  const out = applyCloses(book, closes, live(1, 14), games, NOW);
  assert.equal(byKey(out, "game-2").closed, true);
  assert.match(byKey(out, "game-2").status, /^Closed at kickoff/);
  assert.ok(!byKey(out, "game-3").closed);
  assert.match(byKey(out, "game-3").status, /^Closes /);
});

test("applyCloses: a forced market is left as it is", () => {
  const forced = mk("game-1", 1, { forced: true, closed: true, status: "Forced" });
  const out = applyCloses(bookOf([forced]), new Map(), live(1, 14, [1]), games, NOW);
  assert.deepEqual(byKey(out, "game-1"), forced);
});

test("pickSpare: same player and stat first, then the same player", () => {
  const spares = ["props-5-x|11:py:225", "props-5-x|22:py:250", "props-5-x|22:ry:60"];
  assert.equal(pickSpare(spares, "props-5-x|22:py:275"), "props-5-x|22:py:250");
  assert.equal(pickSpare(spares, "props-5-x|22:td:2"), "props-5-x|22:py:250"); // same player, other stat
  assert.equal(pickSpare(["props-5-x|22:ry:60", "props-5-x|22:py:250"], "props-5-x|22:py:275"), "props-5-x|22:py:250");
});

test("pickSpare: never another market or another player", () => {
  assert.equal(pickSpare(["props-5-y|22:py:250"], "props-5-x|22:py:275"), undefined);
  assert.equal(pickSpare(["props-5-x|11:py:250"], "props-5-x|22:py:275"), undefined);
  assert.equal(pickSpare([], "props-5-x|22:py:275"), undefined);
});

test("staleLines: a line whose edit failed this round doesn't keep the refresh going", () => {
  const fresh = [{ key: "a", sig: "2" }, { key: "b", sig: "2" }, { key: "c", sig: "2" }];
  const saved = { a: { sig: "1" }, b: { sig: "2" } }; // c has no message (edit-only never posts it)
  assert.deepEqual(staleLines(fresh, saved, new Set()), ["a"]);
  assert.deepEqual(staleLines(fresh, saved, new Set(["a"])), []);
  assert.deepEqual(staleLines(fresh, undefined, new Set()), []);
});

test("mergeEntrySigs: takes a new sig only for the same message, keeps the row's other entries, name and kickoff", () => {
  const row: GameChannel = { channelId: "c", messageId: "m0", name: "week-1-a-at-b", kickoff: "2026-12-21T10:00:00Z",
    entries: { x: { messageId: "m1", sig: "old" }, y: { messageId: "m2", sig: "old" }, z: { messageId: "m9", sig: "new-from-sync" } } };
  const gc: GameChannel = { channelId: "c", messageId: null, name: "renamed", kickoff: "other",
    entries: { x: { messageId: "m1", sig: "fresh" }, y: { messageId: "mOther", sig: "fresh" }, gone: { messageId: "m5", sig: "fresh" } } };
  const out = mergeEntrySigs(row, gc);
  assert.equal(out.entries!.x.sig, "fresh");
  assert.equal(out.entries!.y.sig, "old"); // different message under that key
  assert.equal(out.entries!.z.sig, "new-from-sync"); // saved by a sync in the meantime, kept
  assert.equal(out.entries!.gone, undefined); // never added back
  assert.equal(out.name, "week-1-a-at-b");
  assert.equal(out.kickoff, "2026-12-21T10:00:00Z");
  assert.equal(out.messageId, "m0");
});

// ---- kickoff removal (a postponed game): the newest row in the log wins, and "cleared" means no kickoff
const row = (id: number, gameId: number, kind: CloseRow["kind"], closeAt = "2026-12-21T20:00:00Z"): CloseRow => ({ id, gameId, closeAt, by: "x", kind, at: closeAt });

test("closesInForce: newest row wins; a cleared newest row leaves the game with no kickoff", () => {
  const rows = [row(3, 1, "cleared"), row(2, 1, "site", "2026-12-22T20:00:00Z"), row(1, 2, "discord", "2026-12-23T20:00:00Z")];
  const m = closesInForce(rows);
  assert.equal(m.has(1), false);
  assert.equal(m.get(2)!.id, 1);
});

test("closesInForce: a kickoff set after a removal is the one in force", () => {
  const m = closesInForce([row(5, 1, "discord", "2026-12-24T20:00:00Z"), row(4, 1, "cleared"), row(3, 1, "site", "2026-12-22T20:00:00Z")]);
  assert.equal(m.get(1)!.id, 5);
});

test("closesInForce: cleared then verified: verified is in force; verified then cleared: none; row order doesn't matter", () => {
  assert.equal(closesInForce([row(2, 1, "verified"), row(1, 1, "cleared")]).get(1)!.kind, "verified");
  assert.equal(closesInForce([row(1, 1, "cleared"), row(2, 1, "verified")]).get(1)!.kind, "verified");
  assert.equal(closesInForce([row(2, 1, "cleared"), row(1, 1, "verified")]).has(1), false);
});

test("applyCloses: a game whose kickoff was removed is open until played again", () => {
  const book = bookOf([mk("game-2", 2), mk("props-2-a", 2)]);
  const out = applyCloses(book, closesInForce([row(2, 2, "cleared"), row(1, 2, "site", "2026-12-21T10:00:00Z")]), live(1, 14), games, NOW);
  for (const k of ["game-2", "props-2-a"]) { assert.ok(!byKey(out, k).closed, k); assert.equal(byKey(out, k).status, "Open until played (no kickoff set)"); }
});

test("kickoffRemoveProblem: needs a set, unverified kickoff on a game that isn't final", () => {
  assert.equal(kickoffRemoveProblem(row(1, 1, "site"), false), "");
  assert.equal(kickoffRemoveProblem(row(1, 1, "discord"), false), "");
  assert.equal(kickoffRemoveProblem(undefined, false), "No kickoff is set for that game.");
  assert.equal(kickoffRemoveProblem(row(1, 1, "verified"), false), "That kickoff was verified, so it can't be removed.");
  assert.equal(kickoffRemoveProblem(row(1, 1, "site"), true), "That game is already final.");
});

test("verifiedRemoveProblem: a final game is refused even with a kickoff set", () => {
  assert.equal(verifiedRemoveProblem(row(1, 1, "verified"), true), "That game is final, so its kickoff stays: the bets placed after it were already voided.");
  assert.equal(verifiedRemoveProblem(row(1, 1, "site"), true), "That game is final, so its kickoff stays: the bets placed after it were already voided.");
});

test("verifiedRemoveProblem: no kickoff gives a clear message", () => {
  assert.equal(verifiedRemoveProblem(undefined, false), "No kickoff is set for that game.");
});

test("verifiedRemoveProblem: a verified or normal kickoff on a game that isn't final can come off", () => {
  assert.equal(verifiedRemoveProblem(row(1, 1, "verified"), false), "");
  assert.equal(verifiedRemoveProblem(row(1, 1, "site"), false), "");
});

test("kickoffPermission for a removal: a team's manager before kickoff, admins after", () => {
  const cur = row(1, 1, "site", "2026-12-21T20:00:00Z");
  const base = { homeAbbr: "BUF", awayAbbr: "NE", current: cur };
  assert.equal(kickoffPermission({ ...base, admin: false, userTeam: ["ne"], now: Date.parse("2026-12-21T12:00:00Z") }), "");
  assert.notEqual(kickoffPermission({ ...base, admin: false, userTeam: ["ne"], now: Date.parse("2026-12-21T21:00:00Z") }), "");
  assert.notEqual(kickoffPermission({ ...base, admin: false, userTeam: ["mia"], now: Date.parse("2026-12-21T12:00:00Z") }), "");
  assert.equal(kickoffPermission({ ...base, admin: true, userTeam: null, now: Date.parse("2026-12-21T21:00:00Z") }), "");
});
