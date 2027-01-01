// The public Draft tab's draft night and board (lib/draft/sheet.ts): the same order #draftskips draws, who was drafted
// once the class is in, and what shows when things can't be read. Made-up league (fixtures/draftWorld.ts).
import { test } from "node:test";
import assert from "node:assert/strict";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { DraftNight } from "../src/components/league/DraftSheet";
import { draftChannelsCmd, saveDraftOrder, saveDraftSettings, setDraftDate } from "../src/lib/discord/draft";
import { runDraft } from "../src/lib/discord/draftRun";
import { buildBoard } from "../src/lib/draft/board";
import { holdings } from "../src/lib/draft/holdings";
import { loadDraftPicks } from "../src/lib/draft/holdingsLoad";
import { draftNight, draftSheet, movedSince, savedClocks, sheetHoldings, type Sheet } from "../src/lib/draft/sheet";
import { pickId, type PickLedger } from "../src/lib/league/picks";
import { settingsOnNewTeamIds } from "../worker/renumber";
import { arrive, drafted, DRAFT_AT, draftWorld, START_NOW, type World } from "./fixtures/draftWorld";

(globalThis as { React?: unknown }).React = React;
// quiet: the code logs each failure it rides over
console.error = () => {};

const ledger = (w: World) => ({ years: [2029, 2030], firstDraft: 2029, picks: w.trades, notes: [] }) as unknown as PickLedger;
const trade = (w: World, round: number, orig: number, owner: number) => w.trades.set(pickId(2029, round, orig), { owner });
const nightOf = (w: World, now = w.now) => draftNight(w.data, w.state(), w.state().year ?? 2029, now);
const sheetOf = (w: World) => draftSheet(w.data, { year: 2029, ledger: ledger(w), state: w.state(), cls: nightOf(w).cls })!;
const shape = (rounds: { orig: { id: number }; owner: { id: number }; pick: number | null }[][]) => rounds.map((r) => r.map((p) => [p.orig.id, p.owner.id, p.pick]));
const row = (s: Sheet, round: number, orig: number) => s.rounds[round - 1].find((p) => p.orig.id === orig)!;
const players = (s: Sheet) => s.rounds.flat().filter((p) => p.player).length;

async function ready() {
  const w = draftWorld();
  await draftChannelsCmd("test", false, w.deps);
  return w;
}
const draftsync = (w: World) => runDraft("test", { from: "draftsync" }, w.deps);
/** Saves the order the admin tab would: the board's owners with `owners`, and typed numbers. */
async function save(w: World, owners: Record<string, number> = {}, numbers?: Record<string, number>, fixed?: string[]) {
  const b = buildBoard(w.data, { year: 2029, ledger: ledger(w), state: w.state(), activity: null });
  const all = { ...Object.fromEntries(b.rounds.flat().map((r) => [r.key, r.owner.id])), ...owners };
  const r = await saveDraftOrder("test", { year: 2029, seenAt: w.state().verified?.at ?? "", owners: all, skips: {}, ...(numbers ? { numbers } : {}), ...(fixed ? { fixed } : {}) }, { id: "a", name: "A" }, w.deps);
  assert.equal(r.ok, true, r.message);
}
/** The estimated order of round 1, as team ids. */
const firstRound = (w: World) => buildBoard(w.data, { year: 2029, ledger: ledger(w), state: {}, activity: null }).rounds[0].map((r) => r.orig.id);
/** A 2029 class in which team `teamAt(round, place)` took each pick. */
function classBy(w: World, teamAt: (round: number, place: number) => number) {
  for (let r = 1; r <= 7; r++) for (let n = 1; n <= 32; n++) w.data.players.push(drafted(5000 + r * 100 + n, teamAt(r, n), r, n, 2029));
}
/** The class as the site's own order would draft it, with `change` swapping some round 1 places. */
function classInOrder(w: World, change: Record<number, number> = {}) {
  const b = buildBoard(w.data, { year: 2029, ledger: ledger(w), state: w.state(), activity: null });
  classBy(w, (r, n) => (r === 1 && change[n]) || b.rounds[r - 1][n - 1].owner.id);
}

test("the board is the one #draftskips draws: the estimate with trades, a saved order with a later trade, typed numbers", async () => {
  const w = await ready();
  const same = () => {
    const drawn = w.drawn.at(-1)!;
    assert.deepEqual(shape(sheetOf(w).rounds), shape(drawn.rounds));
  };
  trade(w, 2, 9, 1);
  await runDraft("test", { from: "admin" }, w.deps);
  same();
  assert.equal(row(sheetOf(w), 2, 9).owner.id, 1);
  assert.equal(sheetOf(w).saved, false);

  await save(w, { "1-9": 3 });
  trade(w, 1, 9, 4); // after the save: the board keeps the saved owner, like #draftskips
  same();
  assert.deepEqual([row(sheetOf(w), 1, 9).owner.id, sheetOf(w).saved], [3, true]);

  const order = firstRound(w);
  await save(w, {}, { [`1-${order[0]}`]: 2, [`1-${order[1]}`]: 1 });
  same();
  assert.deepEqual(sheetOf(w).rounds[0].slice(0, 2).map((p) => [p.orig.id, p.pick]), [[order[1], 1], [order[0], 2]]);
});

test("trades made since a saved order are counted against the list under the board", async () => {
  const w = await ready();
  await save(w);
  const held = () => holdings(w.data, { year: 2029, ledger: ledger(w), state: w.state(), numbered: true })!;
  assert.equal(movedSince(sheetOf(w), held()), 0);
  trade(w, 3, 9, 1);
  assert.equal(movedSince(sheetOf(w), held()), 1);
});

test("players show only once the whole class is in, each with the pick and team that took him", async () => {
  const w = await ready();
  assert.equal(players(sheetOf(w)), 0);
  arrive(w.data, 3);
  assert.equal(nightOf(w).phase, "upcoming");
  assert.deepEqual([players(sheetOf(w)), sheetOf(w).drafted], [0, false]);
  w.data.players = w.data.players.filter((p) => p.draft.year !== 2029);
  trade(w, 2, 9, 1); // BUF holds its own second and another's
  classInOrder(w);
  const s = sheetOf(w);
  assert.equal(nightOf(w).phase, "finished");
  assert.equal(players(s), 224);
  s.rounds.forEach((picks, i) => picks.forEach((p, n) => {
    assert.deepEqual([p.player!.draft.round, p.player!.draft.pick, p.player!.team, p.pick], [i + 1, n + 1, p.owner.id, i * 32 + n + 1]);
  }));
  assert.equal(row(s, 2, 9).owner.id, 1);
  assert.equal(s.rounds[1].filter((p) => p.owner.id === 1).length, 2);
});

test("where Madden's order isn't the estimate, a player stays with the team that took him and gets Madden's number", async () => {
  const w = await ready();
  const order = firstRound(w);
  classInOrder(w, { 1: order[1], 2: order[0] });
  const s = sheetOf(w);
  assert.deepEqual(s.rounds[0].slice(0, 2).map((p) => [p.orig.id, p.pick, p.player!.draft.pick, p.player!.team]), [[order[1], 1, 1, order[1]], [order[0], 2, 2, order[0]]]);
});

test("a number read off Madden decides the pick, whoever has the player now", async () => {
  const w = await ready();
  const order = firstRound(w);
  await save(w, {}, { [`1-${order[0]}`]: 2, [`1-${order[1]}`]: 1 });
  // traded for each other since: by team they would swap back
  classBy(w, (r, n) => (r === 1 && n <= 2 ? order[n - 1] : buildBoard(w.data, { year: 2029, ledger: ledger(w), state: w.state(), activity: null }).rounds[r - 1][n - 1].owner.id));
  const s = sheetOf(w);
  assert.deepEqual([row(s, 1, order[0]).player!.draft.pick, row(s, 1, order[1]).player!.draft.pick], [2, 1]);
});

test("a rookie cut since keeps his pick, and one not in the export leaves it empty", async () => {
  const w = await ready();
  classInOrder(w);
  const order = firstRound(w);
  w.data.players.find((p) => p.id === 5103)!.team = 0;
  w.data.players.find((p) => p.id === 5105)!.gone = true;
  const s = sheetOf(w);
  assert.deepEqual([s.rounds[0][2].orig.id, s.rounds[0][2].player!.id, s.rounds[0][2].pick], [order[2], 5103, 3]);
  assert.deepEqual([s.rounds[0][4].orig.id, s.rounds[0][4].player, s.rounds[0][4].pick], [order[4], null, 5]);
  assert.equal(s.rounds[0].length, 32);
  assert.equal(players(s), 223);
});

test("the list under a drafted board has the board's holders and numbers", async () => {
  const w = await ready();
  const order = firstRound(w);
  classInOrder(w, { 1: order[1], 2: order[0] });
  const held = sheetHoldings(w.data, sheetOf(w));
  assert.equal(held.get(order[1])!.find((p) => p.round === 1)!.pick, 1);
  assert.equal([...held.values()].flat().length, 224);
});

test("after /draftsync the finished draft stays, until the next one has a date or channels, or the season moves on", async () => {
  const w = await ready();
  await setDraftDate("test", "4/20", "8pm", w.deps);
  w.now = Date.parse(DRAFT_AT) + 3_600_000;
  assert.equal(nightOf(w).phase, "started");
  classInOrder(w);
  await draftsync(w);
  assert.deepEqual([w.state().lastYear, w.state().at, w.state().year], [2029, undefined, 2030]);
  assert.deepEqual([nightOf(w).year, nightOf(w).phase, nightOf(w).cls.length], [2029, "finished", 224]);
  assert.equal(players(sheetOf(w)), 224);

  const nextSeason = { ...w.data, season: { ...w.data.season, year: 2029 } };
  assert.deepEqual([draftNight(nextSeason, w.state(), 2030, w.now).year, draftNight(nextSeason, w.state(), 2030, w.now).phase], [2030, "upcoming"]);

  await draftChannelsCmd("test", false, w.deps);
  assert.deepEqual([nightOf(w).year, nightOf(w).phase, nightOf(w).cls.length], [2030, "upcoming", 0]);

  delete w.state().open;
  await setDraftDate("test", "3/1", "8pm", w.deps);
  delete w.state().open; // /draftchannels Remove keeps the date
  assert.deepEqual([nightOf(w).year, nightOf(w).phase], [2030, "upcoming"]);
});

test("a date for the next draft set before the class was posted moves the page on to it", async () => {
  const w = await ready();
  await setDraftDate("test", "4/20", "8pm", w.deps);
  w.now = Date.parse(DRAFT_AT) + 3_600_000;
  classInOrder(w);
  await runDraft("test", { from: "sync" }, w.deps);
  assert.equal(nightOf(w).phase, "finished");
  await setDraftDate("test", "3/1", "8pm", w.deps);
  assert.equal(w.state().held?.apart, true);
  assert.deepEqual([nightOf(w).year, nightOf(w).phase], [2030, "upcoming"]);
});

test("a class held into the next season isn't shown against that season's standings", async () => {
  const w = await ready();
  classInOrder(w);
  await runDraft("test", { from: "sync" }, w.deps);
  assert.equal(w.state().held?.year, 2029);
  w.data.season = { ...w.data.season, year: 2029 };
  assert.deepEqual([nightOf(w).phase, nightOf(w).cls.length], ["upcoming", 0]);
});

test("the date: not set, set, and started", async () => {
  const w = await ready();
  assert.deepEqual([w.state().at, nightOf(w).phase], [undefined, "upcoming"]);
  await setDraftDate("test", "4/20", "8pm", w.deps);
  assert.deepEqual([w.state().at, nightOf(w, START_NOW).phase], [DRAFT_AT, "upcoming"]);
  assert.equal(nightOf(w, Date.parse(DRAFT_AT)).phase, "started");
});

test("an order that isn't known has no board: no tracker and no save, or a later draft", async () => {
  const w = await ready();
  const at = (year: number, l: PickLedger | null) => draftSheet(w.data, { year, ledger: l, state: w.state(), cls: [] });
  assert.equal(at(2029, null), null);
  assert.equal(at(2030, ledger(w)), null);
  await save(w, { "1-9": 3 });
  assert.equal(row(at(2029, null)!, 1, 9).owner.id, 3);
});

test("with the draft settings unread the board and list come from the tracker, and nothing is said about the draft", async () => {
  const w = await ready();
  trade(w, 1, 9, 1);
  let passed: unknown = "not called";
  const picks = await loadDraftPicks("test", w.data, {
    settings: async () => { throw new Error("read failed"); },
    ledger: async (_slug, _d, settings) => { passed = settings; return ledger(w); },
  });
  // no settings handed on: the tracker reads them itself, never "no trades"
  assert.equal(passed, undefined);
  assert.equal(picks.state, null);
  assert.equal(picks.next, 2029);
  assert.deepEqual([draftNight(w.data, picks.state, picks.next, w.now).phase, draftNight(w.data, picks.state, picks.next, w.now).cls.length], ["upcoming", 0]);
  assert.ok(picks.held(2029)!.get(1)!.some((p) => p.round === 1 && p.orig.id === 9));
  assert.equal(row(draftSheet(w.data, { year: 2029, ledger: picks.ledger, state: picks.state, cls: [] })!, 1, 9).owner.id, 1);
});

test("settings that were read are handed to the tracker and kept", async () => {
  const w = await ready();
  let passed: unknown;
  const picks = await loadDraftPicks("test", w.data, { settings: async () => w.lg.settings, ledger: async (_slug, _d, settings) => { passed = settings; return ledger(w); } });
  assert.equal(passed, w.lg.settings);
  assert.equal(picks.state?.open, true);
});

test("an empty pick takes the number Madden gave to nobody, never one it gave to another", async () => {
  const w = await ready();
  const order = firstRound(w);
  classInOrder(w, { 1: order[1], 2: order[0] });
  w.data.players.find((p) => p.id === 5101)!.gone = true; // the second team's man, taken first
  const first = sheetOf(w).rounds[0];
  assert.deepEqual(first.filter((p) => p.orig.id === order[0] || p.orig.id === order[1]).map((p) => [p.orig.id, p.pick, p.player?.id ?? null]),
    [[order[1], 1, null], [order[0], 2, 5102]]);
});

const playerAt = (s: Sheet, orig: number) => [row(s, 1, orig).pick, row(s, 1, orig).player?.id];

test("a rookie now on another team (traded, or cut and re-signed) stays with the pick that took him", async () => {
  const w = await ready();
  classInOrder(w);
  const order = firstRound(w);
  w.data.players.find((p) => p.id === 5103)!.team = order[9]; // its team took the tenth pick
  const s = sheetOf(w);
  assert.deepEqual([playerAt(s, order[2]), playerAt(s, order[9])], [[3, 5103], [10, 5110]]);
  assert.equal(row(s, 1, order[2]).owner.id, order[2]);
  assert.equal(sheetHoldings(w.data, s).get(order[9])!.find((p) => p.round === 1)!.pick, 10);
});

test("a pick trade nobody logged doesn't move the other team's own pick", async () => {
  const w = await ready();
  const order = firstRound(w);
  classInOrder(w, { 3: order[9] }); // the tenth pick's team made the third as well
  const s = sheetOf(w);
  assert.deepEqual([playerAt(s, order[2]), playerAt(s, order[9])], [[3, 5103], [10, 5110]]);
});

test("rookies with no team's pick to go to keep their own place before another is put there", async () => {
  const w = await ready();
  const order = firstRound(w);
  // the first two teams the other way round from the estimate, then two free agents at 3 and 4
  classInOrder(w, { 1: order[1], 2: order[2] });
  for (const id of [5103, 5104]) w.data.players.find((p) => p.id === id)!.team = 0;
  const s = sheetOf(w);
  assert.deepEqual([playerAt(s, order[3]), playerAt(s, order[0])], [[4, 5104], [3, 5103]]);
});

test("after /draftsync the finished board still goes by the saved order, its No trade fix and its numbers", async () => {
  const w = await ready();
  await setDraftDate("test", "4/20", "8pm", w.deps);
  trade(w, 1, 9, 1);
  const order = firstRound(w).filter((t) => t !== 9);
  // "No trade": 9 keeps its own pick, whatever the tracker says; 10's goes to 3; two numbers read off Madden
  await save(w, { "1-9": 9, "1-10": 3 }, { [`1-${order[0]}`]: 2, [`1-${order[1]}`]: 1 }, ["1-9"]);
  classInOrder(w);
  w.now = Date.parse(DRAFT_AT) + 3_600_000;
  const before = shape(sheetOf(w).rounds);
  await draftsync(w);
  assert.equal(w.state().verified, undefined);
  const s = sheetOf(w);
  assert.deepEqual([row(s, 1, 9).owner.id, row(s, 1, 10).owner.id], [9, 3]);
  assert.deepEqual(shape(s.rounds), before);
  // traded for each other since: the numbers still say who was taken where
  const [a, b] = [row(s, 1, order[0]).player!, row(s, 1, order[1]).player!];
  [a.team, b.team] = [b.team, a.team];
  assert.deepEqual([row(sheetOf(w), 1, order[0]).player!.id, row(sheetOf(w), 1, order[1]).player!.id], [a.id, b.id]);
  // and it draws with the tracker unread
  assert.equal(row(draftSheet(w.data, { year: 2029, ledger: null, state: w.state(), cls: nightOf(w).cls })!, 1, 10).owner.id, 3);

  // EA renumbers the teams: the kept order moves with them
  const moved = settingsOnNewTeamIds(w.lg.settings, new Map([[3, 103], [10, 110]]))!.draft as ReturnType<World["state"]>;
  assert.equal(moved.last!.order!.owners["1-110"], 103);
  assert.deepEqual(Object.keys(moved.last!.order!.numbers!).length, 2);
});

test("a draft with no saved order keeps none, and another year's isn't used", async () => {
  const w = await ready();
  await save(w, { "1-9": 3 });
  w.state().verified!.year = 2028; // an order left from an earlier draft
  classInOrder(w);
  await draftsync(w);
  assert.equal(w.state().last?.year, 2029);
  assert.equal(w.state().last?.order, undefined);
  const old = { last: { year: 2028, teams: 0, at: "", order: { owners: { "1-9": 3 } } } };
  assert.equal(row(draftSheet(w.data, { year: 2029, ledger: ledger(w), state: old, cls: [] })!, 1, 9).owner.id, 9);
});

const nightText = (state: ReturnType<World["state"]> | null) => renderToStaticMarkup(React.createElement(DraftNight, { phase: "upcoming", at: null, times: savedClocks(state), unread: !state }));

test("pick clocks show only once an admin has saved them", async () => {
  const w = await ready();
  assert.equal(savedClocks(w.state()), null);
  assert.equal(savedClocks({ opts: { attend: false } }), null);
  assert.match(nightText(w.state()), /Pick clocks not set yet/);
  assert.doesNotMatch(nightText(w.state()), /2:00|Round 1/);
  await saveDraftSettings("test", { times: [120, 90, 90, 60, 60, 0, 0] }, w.deps);
  assert.deepEqual(savedClocks(w.state()), [120, 90, 90, 60, 60, 0, 0]);
  assert.match(nightText(w.state()), /Round 1<\/dt><dd>2:00.*Simmed/);
  assert.doesNotMatch(nightText(w.state()), /Pick clocks not set/);
  assert.match(nightText(null), /read the draft date right now/);
  assert.doesNotMatch(nightText(null), /Pick clocks|Date not set/);
});

test("a finished draft with no saved clocks doesn't say they aren't set", () => {
  const html = renderToStaticMarkup(React.createElement(DraftNight, { phase: "finished", at: null, times: null, unread: false }));
  assert.match(html, /The draft is finished/);
  assert.doesNotMatch(html, /Pick clocks not set/);
});
