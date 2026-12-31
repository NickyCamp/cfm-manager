// EA's team-id renumbering: the pick tracker's settings follow the teams onto their new ids (worker/renumber.ts).
import { test } from "node:test";
import assert from "node:assert/strict";
import { settingsOnNewTeamIds } from "../worker/renumber";
import { remapTradePicks } from "../src/lib/league/teamIds";
import { buildPickLedger, pickId, type PickMove } from "../src/lib/league/picks";
import { smallLeague } from "./fixtures/discordWorld";

const m = new Map([[1, 1001], [2, 1002]]);

test("tradePicks: trade keys and receiving teams move onto the new ids", () => {
  const out = remapTradePicks({ "2027-01-01T00:00:00.000Z:2-1": { "1": ["2028 1st round pick"] }, "2027-01-02T00:00:00.000Z:3-4": { "3": ["x"] } }, m);
  assert.deepEqual(out, { "2027-01-01T00:00:00.000Z:1001-1002": { "1001": ["2028 1st round pick"] }, "2027-01-02T00:00:00.000Z:3-4": { "3": ["x"] } });
});

test("settings: pickMoves move too; running it again changes nothing; nothing to move gives null", () => {
  const move: PickMove = { id: "a", at: "2027-01-01T00:00:00.000Z", y: 2028, r: 1, o: 2, from: 2, to: 1, src: "manual" };
  const s = { other: true, tradePicks: { "t:1-2": { "2": ["p"] } }, pickMoves: [move] };
  const once = settingsOnNewTeamIds(s, m)!;
  assert.deepEqual(once.pickMoves, [{ ...move, o: 1002, from: 1002, to: 1001 }]);
  assert.deepEqual(once.tradePicks, { "t:1001-1002": { "1002": ["p"] } });
  assert.equal(once.other, true);
  assert.equal(settingsOnNewTeamIds(once, m), null, "already on the new ids");
  assert.equal(settingsOnNewTeamIds({ other: 1 }, m), null);
  assert.equal(settingsOnNewTeamIds(s, new Map()), null);
});

test("settings: the trades approved proposals were recorded as follow the teams", () => {
  const once = settingsOnNewTeamIds({ proposalPicks: { a: "2027-01-01T00:00:00.000Z:1-2", b: "moves", c: "unmatched" } }, m)!;
  assert.deepEqual(once.proposalPicks, { a: "2027-01-01T00:00:00.000Z:1001-1002", b: "moves", c: "unmatched" });
  assert.equal(settingsOnNewTeamIds(once, m), null, "already on the new ids");
});

test("pick ledger: a recorded pick move still moves the pick after the renumbering", () => {
  const d = smallLeague();
  const [a, b] = d.teams;
  const oldA = a.id + 5000, oldB = b.id + 5000;
  const year = d.season.year + 1;
  const move: PickMove = { id: "a", at: "2027-01-01T00:00:00.000Z", y: year, r: 1, from: oldB, to: oldA, src: "manual" };
  const renum = new Map([[oldA, a.id], [oldB, b.id]]);
  const moved = settingsOnNewTeamIds({ pickMoves: [move] }, renum)!;
  const ledger = buildPickLedger({ d, events: [], moves: moved.pickMoves as PickMove[] });
  assert.equal(ledger.picks.get(pickId(year, 1, b.id))?.owner, a.id);
  const stale = buildPickLedger({ d, events: [], moves: [move] });
  assert.equal(stale.picks.get(pickId(year, 1, b.id))?.owner, b.id, "without the move the pick looks unmoved");
});

test("settings: forced results and activity counts move onto the new ids", () => {
  const forced = { "2027": { "55": { kind: "win", team: 1, activity: [1, 2], by: "admin", at: "t" }, "56": { kind: "sim", activity: 2, by: "admin", at: "t" }, "57": { kind: "dc", by: "admin", at: "t" } } };
  const activity = { season: 2027, games: { "55": { wk: "1:0", how: "forced", by: { "1": { u: "a", s: "P" }, "3": { u: "c", s: "M" } } } }, owners: { "2": "b", "3": "c" } };
  const s = { forcedGames: forced, activity };
  const out = settingsOnNewTeamIds(s, m)!;
  assert.deepEqual(out.forcedGames, { "2027": { "55": { kind: "win", team: 1001, activity: [1001, 1002], by: "admin", at: "t" }, "56": { kind: "sim", activity: 1002, by: "admin", at: "t" }, "57": { kind: "dc", by: "admin", at: "t" } } });
  assert.deepEqual(out.activity, { season: 2027, games: { "55": { wk: "1:0", how: "forced", by: { "1001": { u: "a", s: "P" }, "3": { u: "c", s: "M" } } } }, owners: { "1002": "b", "3": "c" } });
  assert.equal(settingsOnNewTeamIds(out, m), null, "already on the new ids");
  assert.deepEqual(s.activity, activity, "the given settings aren't changed");
});
