// A changed pick owner put on the synced trade it came from (lib/draft/tradeAttach.ts, Nick 2026-12-31): the saved order,
// the trade's picks, the tracker and the 1st-round limit all follow, or nothing is saved.
import { test } from "node:test";
import assert from "node:assert/strict";
import { draftChannelsCmd, draftView, saveDraftOrder, savePickOnTrade, setDraftDate } from "../src/lib/discord/draft";
import { runDraft } from "../src/lib/discord/draftRun";
import { attachPicks, syncedTrades } from "../src/lib/draft/tradeAttach";
import { tradeKey, type TradePicks, type TxEvent } from "../src/lib/league/history";
import { logFindings } from "../src/lib/league/auditLog";
import { buildPickLedger, pickId, type PickMove } from "../src/lib/league/picks";
import { draftWorld, type World } from "./fixtures/draftWorld";

console.error = () => {};

const wk = { year: 2028, stage: 2, week: 1, title: "Offseason" };
/** A synced trade: one player from `from` to `to`. */
const traded = (at: string, from: number, to: number, p = 900): TxEvent =>
  ({ id: `${at}:${p}`, kind: "trade", at, wk, p, name: `Player ${p}`, pos: "WR", age: 25, ovr: 80, dev: 0, from, to });
/** Teams 9 and 1 traded in March, teams 10 and 1 in April. */
const A = traded("2029-03-01T00:00:00Z", 9, 1), B = traded("2029-03-20T00:00:00Z", 10, 1, 901);
const KA = tradeKey(A), KB = tradeKey(B);

const picksOf = (w: World) => (w.lg.settings.tradePicks ?? {}) as TradePicks;
const movesOf = (w: World) => (w.lg.settings.pickMoves ?? []) as PickMove[];
const ledgerOf = (w: World) => buildPickLedger({ d: w.data, events: w.log ?? [], tradePicks: picksOf(w), moves: movesOf(w) });
const holds = (w: World, orig: number, round = 1) => ledgerOf(w).picks.get(pickId(2029, round, orig))!.owner;

async function world(settings: Record<string, unknown> = {}) {
  const w = draftWorld(settings);
  w.log = [A, B];
  w.deps.ledger = async () => (w.trackerDown ? null : ledgerOf(w));
  await draftChannelsCmd("test", false, w.deps);
  await setDraftDate("test", "4/20", "8pm", w.deps);
  return w;
}
/** The tab's Save: `changes` new owners by pick key, `attach` the trades chosen for them. */
async function save(w: World, changes: Record<string, number>, attach: Record<string, string> = {}, seenAt?: string) {
  const view = (await draftView("test", w.deps))!;
  const owners = Object.fromEntries(view.rounds.flatMap((r) => r.picks).map((p) => [p.key, changes[p.key] ?? p.owner]));
  return saveDraftOrder("test", { year: 2029, seenAt: seenAt ?? view.verified?.at ?? "", owners, skips: {}, attach }, { id: "a", name: "Admin" }, w.deps);
}
const row = async (w: World, key: string) => (await draftView("test", w.deps))!.rounds.flatMap((r) => r.picks).find((p) => p.key === key)!;
const nothingSaved = (w: World) => { assert.equal(w.lg.settings.tradePicks, undefined); assert.equal(w.state().verified, undefined); };

test("the tab is given the synced trades, newest first, in words", async () => {
  const w = await world();
  const trades = (await draftView("test", w.deps))!.trades;
  assert.deepEqual(trades.map((t) => t.key), [KB, KA]);
  assert.match(trades[1].when, /2028 Offseason, Feb 28|2028 Offseason, Mar 1/);
  assert.match(trades[1].what, /BUF got WR Player 900/);
  assert.deepEqual([...trades[1].teams].sort((a, b) => a - b), [1, 9]);
});

test("a changed owner put on its trade: the trade, the tracker, the order and the board all have it, and stay after a sync", async () => {
  const w = await world();
  const r = await save(w, { "1-9": 1 }, { "1-9": KA });
  assert.equal(r.ok, true);
  assert.match(r.message, /Picks added to 1 trade\./);
  assert.deepEqual(picksOf(w)[KA], { "1": ["2029 1st round pick"] });
  assert.equal(holds(w, 9), 1);
  assert.deepEqual([(await row(w, "1-9")).auto, (await row(w, "1-9")).owner], [1, 1]);
  assert.equal((await draftView("test", w.deps))!.changes, 0);
  assert.match((await draftView("test", w.deps))!.trades[1].what, /2029 1st round pick/);
  w.log!.push(traded("2029-04-02T00:00:00Z", 11, 12, 902));
  await runDraft("test", { from: "sync" }, w.deps);
  assert.equal(holds(w, 9), 1);
  assert.equal(w.drawn.at(-1)!.rounds[0].find((x) => x.orig.id === 9)!.owner.id, 1);
  assert.equal((await draftView("test", w.deps))!.changes, 0);
});

test("an attached pick counts towards the 1st-round pick limit", async () => {
  const w = await world();
  const rules = { cuts: { on: false }, signings: { on: false, preseason: { on: false } }, skillPoints: { on: false, limits: [] }, names: { on: false },
    trades: { on: true, window: { on: false }, seasonLimit: { on: false }, firstRounders: { on: true, max: 1 }, noFlip: { on: false }, reacquire: { on: false } } } as never;
  const firsts = () => logFindings(w.data, { version: 1, trackedSince: "", events: w.log! }, rules, undefined, { tradePicks: picksOf(w) } as never).findings.filter((f) => f.rule === "1st-round pick limit" && f.team === 1);
  assert.equal(firsts().length, 0);
  await save(w, { "1-9": 1 }, { "1-9": KA });
  assert.equal(firsts().length, 1);
});

test("the pick taken back off the trade: the tracker returns it, and the saved order waits to be saved again", async () => {
  const w = await world();
  await save(w, { "1-9": 1 }, { "1-9": KA });
  delete w.lg.settings.tradePicks; // what the Transactions tab's editor does when the pick is removed
  assert.equal(holds(w, 9), 9);
  assert.deepEqual([(await row(w, "1-9")).auto, (await row(w, "1-9")).owner], [9, 1]);
  assert.equal((await draftView("test", w.deps))!.changes, 1);
});

test("No trade: only this draft's order changes, as before", async () => {
  const w = await world();
  for (const attach of [{}, { "1-9": "" }] as Record<string, string>[]) assert.equal((await save(w, { "1-9": 1 }, attach)).ok, true);
  assert.equal(w.lg.settings.tradePicks, undefined);
  assert.equal(holds(w, 9), 9);
  assert.equal((await row(w, "1-9")).owner, 1);
});

test("two picks onto one trade in one Save", async () => {
  const w = await world({ txChannels: { channels: { trades: "555" } } });
  w.channels.push({ id: "555", name: "trades", type: 0, messages: [] });
  const token = process.env.DISCORD_BOT_TOKEN;
  process.env.DISCORD_BOT_TOKEN = "test";
  try {
    const r = await save(w, { "1-9": 1, "3-1": 9 }, { "1-9": KA, "3-1": KA });
    assert.equal(r.ok, true, r.message);
    assert.match(r.message, /Picks added to 1 trade\./);
  } finally { if (token === undefined) delete process.env.DISCORD_BOT_TOKEN; else process.env.DISCORD_BOT_TOKEN = token; }
  assert.deepEqual(picksOf(w)[KA], { "1": ["2029 1st round pick"], "9": ["2029 3rd round pick"] });
  assert.equal(holds(w, 9), 1);
  assert.equal(holds(w, 1, 3), 9);
  assert.equal(w.messages("trades").length, 1);
});

test("a pick that was the sender's from a third team is named via that team", async () => {
  const w = await world({ pickMoves: [{ id: "m1", at: "2029-02-01T00:00:00Z", y: 2029, r: 2, o: 20, from: 20, to: 9, src: "manual" }] });
  assert.equal((await save(w, { "2-20": 1 }, { "2-20": KA })).ok, true);
  assert.match(picksOf(w)[KA]["1"][0], /^2029 2nd round pick \(via \w+\)$/);
  assert.equal(holds(w, 20, 2), 1);
});

test("a pick listed the wrong way round on the trade is moved to the right side", async () => {
  const w = await world({ tradePicks: { [KA]: { "9": ["2029 1st round pick"], "1": ["2029 5th round pick"] } } });
  assert.equal(holds(w, 1), 9); // recorded as BUF's pick going to team 9
  // really it was team 9's pick coming to BUF: put BUF's back, and team 9's on the trade
  assert.equal((await save(w, { "1-1": 1, "1-9": 1 }, { "1-1": KA, "1-9": KA })).ok, true);
  assert.equal(holds(w, 1), 1);
  assert.equal(holds(w, 9), 1);
  assert.deepEqual(picksOf(w)[KA], { "1": ["2029 5th round pick", "2029 1st round pick"] });
});

const bad: [string, (w: World) => void, Record<string, number>, Record<string, string>, RegExp][] = [
  ["a trade between other teams", () => {}, { "1-9": 1, "1-11": 1 }, { "1-9": KA, "1-11": KA }, /isn't between/],
  ["a trade that isn't in the log", () => {}, { "1-9": 1 }, { "1-9": "nope" }, /isn't in the transaction log/],
  ["a later recorded move", (w) => { w.lg.settings.pickMoves = [{ id: "m1", at: "2029-03-25T00:00:00Z", y: 2029, r: 1, o: 9, from: 9, to: 12, src: "manual" }]; }, { "1-9": 1 }, { "1-9": KA }, /isn't between|takes it elsewhere/],
  ["the transaction log unreadable", (w) => { w.log = null; }, { "1-9": 1 }, { "1-9": KA }, /transaction log/],
  ["the save refused", (w) => { w.writeFails = () => true; }, { "1-9": 1, "3-1": 9 }, { "1-9": KA, "3-1": KA }, /Couldn't save/],
];
for (const [name, spoil, changes, attach, says] of bad) {
  test(`with ${name}, the Save says nothing was saved and saves nothing`, async () => {
    const w = await world();
    const owners = Object.fromEntries((await draftView("test", w.deps))!.rounds.flatMap((r) => r.picks).map((p) => [p.key, changes[p.key] ?? p.owner]));
    spoil(w);
    const r = await saveDraftOrder("test", { year: 2029, seenAt: "", owners, skips: {}, attach }, { id: "a", name: "Admin" }, w.deps);
    assert.equal(r.ok, false);
    assert.match(r.message, says);
    assert.match(r.message, /Nothing was saved/i);
    nothingSaved(w);
  });
}

test("another admin saved first: neither the order nor the trade is written", async () => {
  const w = await world();
  await save(w, {});
  const r = await save(w, { "1-9": 1 }, { "1-9": KA }, "stale");
  assert.equal(r.ok, false);
  assert.equal(w.lg.settings.tradePicks, undefined);
});

test("a later trade that takes the pick on stops the attach, naming it", () => {
  const w = draftWorld();
  const later = traded("2029-03-25T00:00:00Z", 9, 12, 903);
  const r = attachPicks({ d: w.data, events: [A, later], tradePicks: { [tradeKey(later)]: { "12": ["2029 1st round pick"] } }, moves: [], list: [{ y: 2029, r: 1, o: 9, to: 1, trade: KA }] });
  assert.equal(r.ok, false);
  assert.match(r.ok ? "" : r.error, /isn't between|takes it elsewhere/);
  assert.deepEqual(syncedTrades(w.data, [A, B], {}, 1).map((t) => t.key), [KB]);
});

test("the Pick trades fix form: the pick goes on the trade, not into the recorded moves", async () => {
  const w = await world();
  const input = { y: 2030, r: 4, o: 9, to: 1, trade: KA };
  assert.deepEqual(await savePickOnTrade("test", input, w.deps), { ok: true, message: "Added to the trade's picks." });
  assert.deepEqual(picksOf(w)[KA], { "1": ["2030 4th round pick"] });
  assert.equal(ledgerOf(w).picks.get(pickId(2030, 4, 9))!.owner, 1);
  assert.equal(movesOf(w).length, 0);
  assert.match((await savePickOnTrade("test", input, w.deps)).message, /already has this pick/);
  assert.equal((await savePickOnTrade("test", { ...input, y: 2040 }, w.deps)).ok, false);
  w.writeFails = () => true;
  assert.equal((await savePickOnTrade("test", { ...input, r: 5 }, w.deps)).ok, false);
  assert.equal(picksOf(w)[KA]["1"].length, 1);
  w.log = null;
  assert.match((await savePickOnTrade("test", input, w.deps)).message, /nothing was saved/);
});

test("a trade side holds ten picks at most", () => {
  const w = draftWorld();
  const full = { [KA]: { "1": Array.from({ length: 10 }, (_, i) => `2031 ${i % 2 ? "6th" : "7th"} round pick #${i + 1}`) } };
  const r = attachPicks({ d: w.data, events: [A], tradePicks: full, moves: [], list: [{ y: 2029, r: 1, o: 9, to: 1, trade: KA }] });
  assert.match(r.ok ? "" : r.error, /already lists 10 picks/);
});

test("a recorded move after the trade that hands the pick back stops the attach", () => {
  const w = draftWorld();
  const back: PickMove = { id: "m1", at: "2029-03-25T00:00:00Z", y: 2029, r: 1, o: 9, from: 1, to: 9, src: "manual" };
  const r = attachPicks({ d: w.data, events: [A], tradePicks: {}, moves: [back], list: [{ y: 2029, r: 1, o: 9, to: 1, trade: KA }] });
  assert.match(r.ok ? "" : r.error, /takes it elsewhere/);
});

test("two choices that would undo one another are refused", () => {
  const w = draftWorld();
  // BUF's own 1st is gone and it holds team 10's; a later pick-only line names no team
  const early = (id: string, o: number, from: number, to: number): PickMove => ({ id, at: "2029-02-01T00:00:00Z", y: 2029, r: 1, o, from, to, src: "manual" });
  const later = traded("2029-03-25T00:00:00Z", 1, 12, 903);
  const r = attachPicks({
    d: w.data, events: [A, B, later], tradePicks: { [tradeKey(later)]: { "12": ["2029 1st round pick"] } }, moves: [early("m1", 1, 1, 20), early("m2", 10, 10, 1)],
    list: [{ y: 2029, r: 1, o: 9, to: 1, trade: KA }, { y: 2029, r: 1, o: 10, to: 10, trade: KB }],
  });
  assert.match(r.ok ? "" : r.error, /get in each other's way/);
});
