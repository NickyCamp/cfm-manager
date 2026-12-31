// Admin → Draft checked against Madden: picks moved team by team (lib/draft/adminEdits.ts, what both views share) and the
// overall numbers typed from the game (lib/draft/numbers.ts), through the save to the board and the public pages.
import { test } from "node:test";
import assert from "node:assert/strict";
import { draftChannelsCmd, draftView, saveDraftOrder, setDraftDate } from "../src/lib/discord/draft";
import { draftBoardNode } from "../src/lib/discord/draftImage";
import {
  badNumbers, chooseTrade, movePick, NO_EDITS, numberLabels, orderPayload, ownerOf, picksElsewhere, setNumber, teamPicks, trackerDiffers, typedNumbers, type Edits,
} from "../src/lib/draft/adminEdits";
import { boardText, buildBoard } from "../src/lib/draft/board";
import { holdings, numbersLabel } from "../src/lib/draft/holdings";
import { flagLines, flagsOf, numberFlags, shownNumbers } from "../src/lib/draft/numbers";
import { tradeKey, type TradePicks, type TxEvent } from "../src/lib/league/history";
import { buildPickLedger, pickId } from "../src/lib/league/picks";
import { settingsOnNewTeamIds } from "../worker/renumber";
import { draftWorld, type World } from "./fixtures/draftWorld";

console.error = () => {};

async function ready(settings: Record<string, unknown> = {}) {
  const w = draftWorld(settings);
  await draftChannelsCmd("test", false, w.deps);
  await setDraftDate("test", "4/20", "8pm", w.deps);
  return w;
}
const view = async (w: World) => (await draftView("test", w.deps))!;
const rowsOf = async (w: World) => (await view(w)).rounds.flatMap((r) => r.picks);
type Row = Awaited<ReturnType<typeof rowsOf>>[number];
const row = (rows: Row[], key: string) => rows.find((r) => r.key === key)!;
/** The tab's "Save and verify order", with what is on the page. */
async function save(w: World, edits: (rows: Row[]) => Edits = () => NO_EDITS) {
  const v = await view(w);
  const rows = v.rounds.flatMap((r) => r.picks);
  const r = await saveDraftOrder("test", { year: 2029, seenAt: v.verified?.at ?? "", ...orderPayload(rows, edits(rows)) }, { id: "a", name: "Admin" }, w.deps);
  w.now += 60_000;
  return r;
}
/** Types `numbers` (pick key → number, null: cleared) on top of `e`. */
const type = (rows: Row[], numbers: Record<string, number | null>, e: Edits = NO_EDITS) =>
  Object.entries(numbers).reduce((out, [key, n]) => setNumber(out, row(rows, key), n), e);
/** The public pages' picks, by pick key. */
function publicPicks(w: World) {
  const held = holdings(w.data, { year: 2029, ledger: { picks: w.trades } as never, state: w.state(), numbered: true })!;
  return new Map<string, { team: number; pick: number | null }>([...held].flatMap(([team, list]) => list.map((p) => [`${p.round}-${p.orig.id}`, { team, pick: p.pick }] as const)));
}
const drawnPick = (w: World, key: string) => w.drawn.at(-1)!.rounds.flat().find((r) => r.key === key)!.pick;
/** The keys of the first round in the site's order: [0] is the estimated first pick. */
const firsts = async (w: World) => (await view(w)).rounds[0].picks.map((p) => p.key);

// ---------- moving picks ----------

test("moving picks between teams keeps 224 picks, each on exactly one team", async () => {
  const w = await ready();
  const rows = await rowsOf(w);
  const teams = w.data.teams.map((t) => t.id);
  const everyPick = (e: Edits) => {
    const keys = teams.flatMap((t) => teamPicks(rows, e, t).held.map((r) => r.key));
    assert.deepEqual([keys.length, new Set(keys).size, Object.keys(orderPayload(rows, e).owners).length], [224, 224, 224]);
  };
  // added to 1, moved on to 2, another added to 1, and one of 1's given away
  let e = movePick(NO_EDITS, row(rows, "1-9"), 1);
  e = movePick(e, row(rows, "1-9"), 2);
  e = movePick(e, row(rows, "3-10"), 1);
  e = movePick(e, row(rows, "7-1"), 12);
  everyPick(e);
  assert.deepEqual(teamPicks(rows, e, 1).held.map((r) => r.key), ["1-1", "2-1", "3-1", "3-10", "4-1", "5-1", "6-1"]);
  assert.deepEqual(teamPicks(rows, e, 1).gone.map((r) => r.key), ["7-1"]);
  assert.deepEqual(teamPicks(rows, e, 9).gone.map((r) => r.key), ["1-9"]);
  assert.equal(ownerOf(e, row(rows, "1-9")), 2);
  // given back: no change is left
  e = movePick(movePick(movePick(e, row(rows, "1-9"), 9), row(rows, "3-10"), 10), row(rows, "7-1"), 1);
  assert.deepEqual(e.owners, {});
  everyPick(e);
});

test("Add a pick offers every pick the other teams hold, by holder, and none of the team's own", async () => {
  const w = await ready();
  w.trades.set(pickId(2029, 2, 9), { owner: 1 });
  const rows = await rowsOf(w);
  const teams = (await view(w)).teams.map((t) => t.id);
  const groups = picksElsewhere(rows, movePick(NO_EDITS, row(rows, "4-9"), 2), 1, teams);
  assert.equal(groups.some((g) => g.holder === 1), false);
  assert.equal(groups.flatMap((g) => g.picks).length, 224 - 8, "team 1 holds its seven and 9's second");
  assert.ok(groups.find((g) => g.holder === 2)!.picks.some((p) => p.key === "4-9"), "a pick moved on this page is offered from its new holder");
  assert.equal(groups.some((g) => g.picks.some((p) => p.key === "2-9")), false);
});

test("from the by-team view: Which trade? adds the pick to that trade, No trade fixes this draft only", async () => {
  const w = await ready();
  const wk = { year: 2028, stage: 2, week: 1, title: "Offseason" };
  const A: TxEvent = { id: "a:1", kind: "trade", at: "2029-03-01T00:00:00Z", wk, p: 900, name: "Player 900", pos: "WR", age: 25, ovr: 80, dev: 0, from: 9, to: 1 };
  w.log = [A];
  const ledger = () => buildPickLedger({ d: w.data, events: w.log!, tradePicks: (w.lg.settings.tradePicks ?? {}) as TradePicks, moves: [] });
  w.deps.ledger = async () => ledger();
  // team 1 adds 9's first with the trade, and 10's first with none
  const r = await save(w, (rows) => chooseTrade(movePick(movePick(NO_EDITS, row(rows, "1-9"), 1), row(rows, "1-10"), 1), "1-9", tradeKey(A)));
  assert.equal(r.ok, true, r.message);
  assert.deepEqual((w.lg.settings.tradePicks as TradePicks)[tradeKey(A)], { "1": ["2029 1st round pick"] });
  assert.equal(ledger().picks.get(pickId(2029, 1, 9))!.owner, 1);
  assert.equal(ledger().picks.get(pickId(2029, 1, 10))!.owner, 10);
  assert.deepEqual(w.state().verified!.fixed, { "1-10": 1 });
});

test("moving a pick again drops the trade chosen for the earlier move", async () => {
  const w = await ready();
  const rows = await rowsOf(w);
  const e = chooseTrade(movePick(NO_EDITS, row(rows, "1-9"), 1), "1-9", "some trade");
  assert.deepEqual(orderPayload(rows, e).attach, { "1-9": "some trade" });
  const moved = movePick(e, row(rows, "1-9"), 2);
  assert.deepEqual([moved.attach, orderPayload(rows, moved).fixed], [{}, ["1-9"]]);
});

// ---------- the flags ----------

const rounds = [["a", "b", "c", "d"], ["e", "f", "g", "h"]].map((r) => r.map((key) => ({ key })));

test("flags: nothing typed, or every number in its place, flags nothing", () => {
  for (const typed of [{}, { a: 1, b: 2, c: 3, d: 4, e: 5, f: 6, g: 7, h: 8 }] as Record<string, number>[]) {
    assert.deepEqual(numberFlags(rounds, typed), { overlap: [], order: [], missing: [] });
  }
});

test("flags: the same number on two picks, also in different rounds", () => {
  const f = numberFlags(rounds, { a: 1, b: 2, c: 2, d: 4, e: 4 });
  assert.deepEqual(f.overlap, [{ n: 2, keys: ["b", "c"] }, { n: 4, keys: ["d", "e"] }]);
  assert.deepEqual(flagsOf(f, "b"), ["Overlapping"]);
});

test("flags: a swapped pair typed as Madden has it is not flagged", () => {
  // the site lists a then b as #1 and #2; Madden has b #1 and a #2
  const f = numberFlags(rounds, { a: 2, b: 1, c: 3, d: 4, e: 5, f: 6, g: 7, h: 8 });
  assert.deepEqual(f, { overlap: [], order: [], missing: [] });
});

test("flags: a number that isn't one of its round's", () => {
  assert.deepEqual(numberFlags(rounds, { a: 5 }).order, ["a"]);
  assert.deepEqual(numberFlags(rounds, { e: 4 }).order, ["e"]);
  assert.deepEqual(numberFlags(rounds, { e: 5, h: 8 }).order, []);
});

test("flags: once any are typed, every pick with none", () => {
  const f = numberFlags(rounds, { f: 6 });
  assert.deepEqual(f.missing, ["a", "b", "c", "d", "e", "g", "h"]);
  assert.deepEqual(flagLines(f, (k) => k.toUpperCase()), ["No number: 7 picks (A, B, C, D, E, G and 1 more)."]);
  // listed above the picks only: no row, team marker or count goes by them
  assert.deepEqual(f.missing.flatMap((k) => flagsOf(f, k)), []);
});

test("a number that isn't 1 to 224 can't be saved, on the page or by the site", async () => {
  const w = await ready();
  const rows = await rowsOf(w);
  assert.deepEqual(badNumbers(rows, type(rows, { "1-9": 0, "1-10": 225, "1-11": 224 })), ["1-9", "1-10"]);
  for (const bad of [{ "1-9": 0 }, { "1-9": 225 }, { "1-9": 1.5 }, { "1-9": "1" }, { "9-9": 1 }, "no"]) {
    const r = await saveDraftOrder("test", { year: 2029, seenAt: "", ...orderPayload(rows, NO_EDITS), numbers: bad }, { id: "a", name: "A" }, w.deps);
    assert.equal(r.ok, false, JSON.stringify(bad));
  }
  assert.equal(w.state().verified, undefined);
});

// ---------- where the numbers show ----------

test("typed numbers reach the board, the admin tab and the public pages after the save and not before", async () => {
  const w = await ready();
  const [a, b] = await firsts(w);
  const drawn = w.drawn.length;
  const rows = await rowsOf(w);
  // on the page: the two swapped, nothing saved
  const e = type(rows, { [a]: 2, [b]: 1 });
  assert.deepEqual(typedNumbers(rows, e), { [a]: 2, [b]: 1 });
  assert.equal(w.drawn.length, drawn);
  assert.deepEqual([publicPicks(w).get(a)!.pick, publicPicks(w).get(b)!.pick], [1, 2]);
  assert.equal(row(await rowsOf(w), a).num, null);

  assert.equal((await save(w, () => e)).ok, true);
  assert.equal(w.drawn.length, drawn + 1, "drawn again though no owner changed");
  assert.deepEqual(w.drawn.at(-1)!.rounds[0].slice(0, 2).map((r) => [r.key, r.pick]), [[b, 1], [a, 2]]);
  assert.deepEqual([publicPicks(w).get(a)!.pick, publicPicks(w).get(b)!.pick], [2, 1]);
  const after = await view(w);
  assert.deepEqual(after.rounds[0].picks.slice(0, 2).map((p) => [p.key, p.pick, p.num]), [[b, 2, 1], [a, 1, 2]]);
});

test("a number stays with its pick when the pick is traded after the save", async () => {
  const w = await ready();
  const [a, b] = await firsts(w);
  await save(w, (rows) => type(rows, { [a]: 2, [b]: 1 }));
  w.trades.set(pickId(2029, 1, Number(a.split("-")[1])), { owner: 20 });
  assert.deepEqual(publicPicks(w).get(a), { team: 20, pick: 2 });
});

test("with only some typed, the rest keep their estimate unless that number was typed on another pick", async () => {
  const w = await ready();
  const keys = await firsts(w);
  await save(w, (rows) => type(rows, { [keys[4]]: 1 }));
  assert.deepEqual([drawnPick(w, keys[4]), drawnPick(w, keys[0]), drawnPick(w, keys[1])], [1, null, 2]);
  assert.deepEqual([publicPicks(w).get(keys[4])!.pick, publicPicks(w).get(keys[0])!.pick, publicPicks(w).get(keys[1])!.pick], [1, null, 2]);
  assert.deepEqual([...shownNumbers([{ key: "x", est: 3 }, { key: "y", est: 4 }], { z: 3 })], [["x", null], ["y", 4]]);
});

test("overlapping numbers the admin confirmed are saved and shown as typed", async () => {
  const w = await ready();
  const [a, b] = await firsts(w);
  assert.equal((await save(w, (rows) => type(rows, { [a]: 1, [b]: 1 }))).ok, true);
  assert.deepEqual([drawnPick(w, a), drawnPick(w, b)], [1, 1]);
});

test("a later save keeps the numbers, a cleared one is dropped, and a page from before this change keeps them", async () => {
  const w = await ready();
  const [a, b] = await firsts(w);
  await save(w, (rows) => type(rows, { [a]: 2, [b]: 1 }));
  await save(w);
  assert.deepEqual(w.state().verified!.numbers, { [a]: 2, [b]: 1 });
  const v = await view(w);
  const { numbers: _, ...old } = orderPayload(v.rounds.flatMap((r) => r.picks), NO_EDITS);
  assert.equal((await saveDraftOrder("test", { year: 2029, seenAt: v.verified!.at, ...old }, { id: "a", name: "A" }, w.deps)).ok, true);
  assert.deepEqual(w.state().verified!.numbers, { [a]: 2, [b]: 1 });
  w.now += 60_000;
  await save(w, (rows) => type(rows, { [a]: null }));
  assert.deepEqual(w.state().verified!.numbers, { [b]: 1 });
  await save(w, (rows) => type(rows, { [b]: null }));
  assert.equal(w.state().verified!.numbers, undefined);
});

test("numbers are called checked against Madden, on the pages and the board, only once typed", async () => {
  const w = await ready();
  const label = () => numbersLabel(w.data, { year: 2029, state: w.state() });
  const picture = () => JSON.stringify(draftBoardNode(w.drawn.at(-1)!, 1, "Test League", new Map(), "").node);
  await save(w);
  assert.match(label(), /^Projected/);
  assert.match(picture(), /Order checked by the admins"/);
  const [a] = await firsts(w);
  await save(w, (rows) => type(rows, { [a]: 1 }));
  assert.match(label(), /^Some pick numbers are checked against Madden/);
  assert.match(picture(), /some numbers from Madden/);
  await save(w, (rows) => type(rows, Object.fromEntries(rows.map((r) => [r.key, r.pick]))));
  assert.equal(label(), "Pick numbers checked against Madden.");
  assert.match(picture(), /Order checked against Madden/);
  assert.equal(numbersLabel(w.data, { year: 2030, state: w.state() }), "", "a later draft has none");
});

test("a draft the standings don't number still shows the numbers typed for it", async () => {
  const w = await ready();
  const [a, b] = await firsts(w);
  await save(w, (rows) => type(rows, { [a]: 2 }));
  const held = holdings(w.data, { year: 2029, ledger: { picks: w.trades } as never, state: w.state(), numbered: false })!;
  const at = (key: string) => [...held.values()].flat().find((p) => `${p.round}-${p.orig.id}` === key)!.pick;
  assert.deepEqual([at(a), at(b)], [2, null]);
});

test("with none typed, the board is compared as before, so a saved board isn't redrawn for nothing", async () => {
  const w = await ready();
  await save(w);
  const board = buildBoard(w.data, { year: 2029, ledger: { picks: w.trades } as never, state: w.state(), activity: null });
  assert.deepEqual(JSON.parse(boardText(board))[6][0][0].length, 5);
  assert.deepEqual(board.rounds.flat().map((r) => r.pick), Array.from({ length: 224 }, (_, i) => i + 1));
});

test("EA renumbering the teams moves the typed numbers onto the new ids", () => {
  const moved = settingsOnNewTeamIds({ draft: { verified: { owners: {}, skips: {}, numbers: { "1-1": 7, "3-2": 70 } } } }, new Map([[1, 101], [2, 102]]))!;
  assert.deepEqual((moved.draft as { verified: { numbers: object } }).verified.numbers, { "1-101": 7, "3-102": 70 });
});

test("a team's picks of one round are listed in the order of their numbers", async () => {
  const w = await ready();
  const [a, b] = await firsts(w);
  w.trades.set(pickId(2029, 1, Number(b.split("-")[1])), { owner: Number(a.split("-")[1]) });
  await save(w, (rows) => type(rows, { [a]: 2, [b]: 1 }));
  const held = holdings(w.data, { year: 2029, ledger: { picks: w.trades } as never, state: w.state(), numbered: true })!;
  assert.deepEqual(held.get(Number(a.split("-")[1]))!.filter((p) => p.round === 1).map((p) => p.pick), [1, 2]);
});

test("a number retyped draws the board again even when no row moves", async () => {
  const w = await ready();
  const [a] = await firsts(w);
  await save(w, (rows) => type(rows, { [a]: 1 }));
  const drawn = w.drawn.length;
  await save(w, (rows) => type(rows, { [a]: 2 }));
  assert.equal(w.drawn.length, drawn + 1);
  assert.equal(drawnPick(w, a), 2);
});

test("a pick moved back to the tracker's owner is sent with no trade and isn't held over the tracker", async () => {
  const w = await ready();
  await save(w);
  w.trades.set(pickId(2029, 1, 9), { owner: 1 }); // traded since the save: the tab differs from the tracker
  const rows = await rowsOf(w);
  const e = chooseTrade(movePick(NO_EDITS, row(rows, "1-9"), 1), "1-9", "some trade");
  const body = orderPayload(rows, e);
  assert.deepEqual([body.owners["1-9"], body.attach, body.fixed], [1, {}, []]);
});

test("the admin's own unsaved moves aren't listed as tracker differences, or undone by the tracker's owners", async () => {
  const w = await ready();
  await save(w);
  w.trades.set(pickId(2029, 1, 9), { owner: 2 }); // traded since the save
  w.trades.set(pickId(2029, 1, 11), { owner: 4 });
  const rows = await rowsOf(w);
  const differ = (e: Edits) => trackerDiffers(rows, e).map((r) => r.key).sort();
  assert.deepEqual(differ(NO_EDITS), ["1-11", "1-9"]);
  // a move of the admin's own, and one of a pick the tracker also moved
  const e = movePick(movePick(NO_EDITS, row(rows, "3-10"), 1), row(rows, "1-9"), 5);
  assert.deepEqual(differ(e), ["1-11"]);
  const accepted = trackerDiffers(rows, e).reduce((out, r) => movePick(out, r, r.auto), e);
  assert.deepEqual([ownerOf(accepted, row(rows, "3-10")), ownerOf(accepted, row(rows, "1-9")), ownerOf(accepted, row(rows, "1-11"))], [1, 5, 4]);
});

test("Add a pick and Moved off call an untyped number an estimate, and drop one typed on another pick", async () => {
  const w = await ready();
  const [a, b, c] = await firsts(w);
  const rows = await rowsOf(w);
  const label = numberLabels(rows, type(rows, { [a]: 2 }));
  assert.deepEqual([a, b, c].map((k) => label(row(rows, k))), ["#2", "", "est. #3"]);
});
