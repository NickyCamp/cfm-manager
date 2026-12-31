// The public Draft tab's list of who holds which pick (lib/draft/holdings.ts) and the admin tab's Pick trades section.
import { test } from "node:test";
import assert from "node:assert/strict";
import { draftChannelsCmd, draftView, saveDraftOrder, setDraftDate } from "../src/lib/discord/draft";
import { holdings, pickNumbersNote } from "../src/lib/draft/holdings";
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

const saved = (owners: Record<string, number>, fixed?: Record<string, number>) => ({ year: next, by: "a", name: "A", at: "2029-04-01T00:00:00Z", owners, skips: {}, ...(fixed ? { fixed } : {}) });

test("after a save the pick tracker's owners still show, with every trade, fix and undo made since", () => {
  // the order was saved with 9's first at 3 and 11's at 4; since then 9's went to 1, 10's to 2, and 11's trade was undone
  const l = ledger([[next, 1, 9, 1], [next, 1, 10, 2]]);
  const held = holdings(d, { year: next, ledger: l, state: { verified: saved({ "1-9": 3, "1-11": 4 }) }, numbered: true })!;
  assert.ok(brief(held.get(1)!).includes("1:9"));
  assert.ok(brief(held.get(2)!).includes("1:10"));
  assert.ok(brief(held.get(11)!).includes("1:11"), "an undone trade is back with its team");
  assert.equal(brief(held.get(3)!).includes("1:9"), false);
});

test("a pick fixed with no trade stays over the tracker, also when the fix gave it back to its own team", () => {
  const l = ledger([[next, 1, 9, 1], [next, 1, 10, 2]]);
  const held = holdings(d, { year: next, ledger: l, state: { verified: saved({ "1-9": 3 }, { "1-9": 3, "1-10": 10 }) }, numbered: true })!;
  assert.ok(brief(held.get(3)!).includes("1:9"));
  assert.ok(brief(held.get(10)!).includes("1:10"));
  assert.equal(brief(held.get(1)!).includes("1:9") || brief(held.get(2)!).includes("1:10"), false);
});

test("without the tracker the saved order is shown", () => {
  const held = holdings(d, { year: next, ledger: null, state: { verified: saved({ "1-9": 3 }) }, numbered: true })!;
  assert.ok(brief(held.get(3)!).includes("1:9"));
  assert.equal(brief(held.get(9)!).includes("1:9"), false);
});

test("a save records the no-trade fixes, keeps them on a later save and drops one changed back to the tracker", async () => {
  const w = draftWorld();
  await draftChannelsCmd("test", false, w.deps);
  await setDraftDate("test", "4/20", "8pm", w.deps);
  const fixed = () => w.state().verified!.fixed;
  /** The admin tab's Save: what it shows, with `changes`, and `noTrade` the changed picks left without a trade. */
  const save = async (changes: Record<string, number> = {}, noTrade: string[] = []) => {
    const view = (await draftView("test", w.deps))!;
    const owners = Object.fromEntries(view.rounds.flatMap((r) => r.picks).map((p) => [p.key, changes[p.key] ?? p.owner]));
    assert.equal((await saveDraftOrder("test", { year: 2029, seenAt: view.verified?.at ?? "", owners, skips: {}, fixed: noTrade }, { id: "a", name: "A" }, w.deps)).ok, true);
    w.now += 60_000;
  };
  const shownAt = (orig: number) => {
    const held = holdings(w.data, { year: 2029, ledger: { picks: w.trades } as never, state: w.state(), numbered: true })!;
    return [...held].find(([, list]) => list.some((p) => p.round === 1 && p.orig.id === orig))![0];
  };
  await save({ "1-10": 2 }, ["1-10"]);
  assert.deepEqual(fixed(), { "1-10": 2 });
  // traded after the save: the pages show it, the saved order (the #draftskips board) doesn't
  w.trades.set(pickId(2029, 1, 11), { owner: 4 });
  w.trades.set(pickId(2029, 1, 10), { owner: 5 });
  assert.deepEqual([shownAt(11), shownAt(10)], [4, 2]);
  assert.equal(w.state().verified!.owners["1-11"], undefined);
  await save();
  assert.deepEqual(fixed(), { "1-10": 2 }, "kept: the pick was left where the fix put it");
  assert.equal(shownAt(11), 4);
  await save({ "1-10": 5 });
  assert.deepEqual(fixed(), {});
});

test("the pick numbers are called projected until the Super Bowl is final", () => {
  const data = draftLeague();
  const midway = { ...draftLeague(), games: data.games.map((g) => ({ ...g, final: g.week < 10 })) };
  assert.equal(pickNumbersNote(midway), "Projected: if the season ended today, through Week 10.");
  const unplayed = { ...draftLeague(), games: data.games.map((g) => ({ ...g, final: false })) };
  assert.equal(pickNumbersNote(unplayed), "Projected: no games played yet, so these numbers will change.");
  const regular = { ...draftLeague(), games: data.games.map((g) => ({ ...g, final: true })) };
  assert.equal(pickNumbersNote(regular), "Projected: the playoffs can still change the order.");
  const over = { ...draftLeague(), games: [...regular.games, { ...data.games[0], id: 99999, stage: 1, week: 22, final: true }] };
  assert.equal(pickNumbersNote(over), "Final order.");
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
