// The public Draft tab's list of who holds which pick (lib/draft/holdings.ts) and the admin tab's Pick trades section.
import { test } from "node:test";
import assert from "node:assert/strict";
import { draftView } from "../src/lib/discord/draft";
import { holdings } from "../src/lib/draft/holdings";
import { buildBoard } from "../src/lib/draft/board";
import { buildPickLedger, pickId, type PickLedger } from "../src/lib/league/picks";
import { drafted, draftLeague, draftWorld } from "./fixtures/draftWorld";

const d = draftLeague();
const next = d.season.year + 1;
/** A tracker over `next` and the year after, with team `from`'s pick of `year` and `round` held by `to`. */
function ledger(trades: [year: number, round: number, from: number, to: number][] = []): PickLedger {
  const picks = new Map();
  for (const y of [next, next + 1]) for (let r = 1; r <= 7; r++) for (const t of d.teams) picks.set(pickId(y, r, t.id), { y, r, o: t.id, owner: t.id, trail: [] });
  for (const [y, r, from, to] of trades) picks.get(pickId(y, r, from)).owner = to;
  return { years: [next, next + 1], firstDraft: next, picks, notes: [] };
}
const brief = (list: { round: number; orig: { id: number }; pick: number | null }[]) => list.map((p) => `${p.round}:${p.orig.id}`);

test("this draft: every pick has the board's number, and a traded one sits with its new holder", () => {
  const l = ledger([[next, 2, 9, 1]]);
  const held = holdings(d, { year: next, ledger: l, state: {}, numbered: true })!;
  const board = buildBoard(d, { year: next, ledger: l, state: {}, activity: null }).rounds.flat();
  assert.equal([...held.values()].flat().length, 224);
  for (const [team, list] of held) for (const p of list) {
    const row = board.find((r) => r.round === p.round && r.orig.id === p.orig.id)!;
    assert.deepEqual([row.owner.id, row.pick], [team, p.pick]);
  }
  assert.ok(brief(held.get(1)!).includes("2:9"));
  assert.equal(brief(held.get(9)!).includes("2:9"), false);
});

test("a saved order wins over the tracker, and stands without it", () => {
  const verified = { year: next, by: "a", name: "A", at: "2029-04-01T00:00:00Z", owners: { "1-9": 3 }, skips: {} };
  for (const l of [ledger([[next, 1, 9, 1]]), null]) {
    const held = holdings(d, { year: next, ledger: l, state: { verified }, numbered: true })!;
    assert.ok(brief(held.get(3)!).includes("1:9"));
    assert.equal(brief(held.get(1)!).includes("1:9"), false);
  }
});

test("a later draft comes from the tracker with no numbers, even with this draft's order saved", () => {
  const verified = { year: next, by: "a", name: "A", at: "2029-04-01T00:00:00Z", owners: {}, skips: {} };
  const held = holdings(d, { year: next + 1, ledger: ledger([[next + 1, 3, 9, 1]]), state: { verified }, numbered: false })!;
  assert.ok(brief(held.get(1)!).includes("3:9"));
  assert.equal([...held.values()].flat().some((p) => p.pick !== null), false);
});

test("with no tracker and no saved order there is nothing to show", () => {
  assert.equal(holdings(d, { year: next, ledger: null, state: {}, numbered: true }), null);
  assert.equal(holdings(d, { year: next, ledger: null, state: { verified: { year: next - 1, by: "a", name: "A", at: "", owners: {}, skips: {} } }, numbered: true }), null);
});

test("the admin tab gets the tracker's notes, owners and recorded moves, and says when it couldn't", async () => {
  const w = draftWorld({ pickMoves: [
    { id: "m1", y: 2029, r: 2, o: 9, from: 9, to: 1, src: "manual", note: "swap", by: "Commish", at: "2029-03-01T00:00:00Z" },
    { id: "m2", y: 2030, r: 1, from: 1, to: 2, src: "proposal", at: "2029-03-02T00:00:00Z" },
  ] });
  w.notes.push("A team traded a pick it didn't have.");
  w.trades.set(pickId(2029, 2, 9), { y: 2029, r: 2, o: 9, owner: 1 });
  const t = (await draftView("test", w.deps))!.tracker!;
  assert.deepEqual(t.years, [2029, 2030]);
  assert.deepEqual(t.notes, ["A team traded a pick it didn't have."]);
  assert.equal(t.owners["2029-2-9"], 1);
  assert.deepEqual(t.moves.map((m) => [m.id, m.by, m.note]), [["m2", "", ""], ["m1", "Commish", "swap"]]);
  assert.match(t.moves[1].text, /^2029 2nd \(\w+'s\): \w+ → BUF$/);
  w.trackerDown = true;
  assert.equal((await draftView("test", w.deps))!.tracker, null);
});

// Nick, 2026-12-31: rosters aren't compared with the picks a team was thought to hold in the last draft.
test("more rookies from a round than picks raises nothing to check", () => {
  const data = draftLeague();
  for (const id of [1, 2, 3]) data.players.push(drafted(7000 + id, 1, 1, id, data.season.year));
  const l = buildPickLedger({ d: data, events: [] });
  assert.equal(l.firstDraft, data.season.year + 1);
  assert.deepEqual(l.notes, []);
});
