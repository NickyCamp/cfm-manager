// Tests for the pick tracker's ledger (picks.ts): who holds which pick after trades. Covers an untraded pick, one traded
// once and twice, other years and rounds, each place a pick trade is recorded (MyMadden's log, picks on a synced trade,
// recorded and approved pick-only moves), legacy year inference, and unambiguous versus ambiguous unnamed picks,
// the same trade written down twice moving a pick once, and roundHolders / ownersKey (what /draftorder and the Draft page read).
// Made-up teams only.
import { test } from "node:test";
import assert from "node:assert/strict";
import { buildPickLedger, ownersKey, pickId, proposalPickMoves, proposalTradePicks, roundHolders, type PickMove } from "../src/lib/league/picks";
import { tradeKey, type TradePicks, type TxEvent } from "../src/lib/league/history";
import { parsePickParam, pickParam, type Pick } from "../src/lib/league/tradeMath";
import { standingsLeague } from "./fixtures/standingsLeague";

const d = standingsLeague(5); // season 2028: the next draft is 2029
const Y = 2029;
const [A, B, C, D] = d.teams.slice(0, 4);
const wk = { year: 2028, stage: 1, week: 5, title: "Week 6" };

let n = 0;
/** A recorded pick move (settings.pickMoves). `o`: whose pick, when named. */
const move = (from: number, to: number, at: string, o?: number, y = Y, r = 1): PickMove => ({ id: `m${++n}`, at, y, r, o, from, to, src: "manual" });
const syncedTrade = (at: string, from: number, to: number): TxEvent =>
  ({ id: `${at}:trade:${to}`, kind: "trade", at, wk, p: 99, name: "A Player", pos: "WR", age: 25, ovr: 80, dev: 0, from, to });
const dealEvent = (got: Record<string, { pick?: string; name?: string }[]>): TxEvent =>
  ({ id: "deal", kind: "trade", at: null, wk, p: 0, name: "", pos: "", age: 0, ovr: 0, dev: 0, deal: { teams: [A.id, B.id], got } });

type In = { events?: TxEvent[]; tradePicks?: TradePicks; moves?: PickMove[] };
const ledger = (i: In = {}) => buildPickLedger({ d, events: i.events || [], tradePicks: i.tradePicks, moves: i.moves });
/** Round `r` of the 2029 draft as "original>holder" for the picks that moved. */
const moved = (i: In, r = 1, y = Y) => {
  const l = ledger(i);
  return [...l.picks.values()].filter((p) => p.y === y && p.r === r && p.owner !== p.o).map((p) => `${p.o}>${p.owner}`).sort();
};
const m = (o: number, h: number) => `${o}>${h}`;

test("pick params round-trip and reject malformed or unknown via teams", () => {
  const teams = d.teams;
  const cases: Pick[] = [
    { y: Y, r: 1 },
    { y: Y, r: 2, s: 12 },
    { y: Y, r: 3, u: true },
    { y: Y, r: 4, o: B.id },
    { y: Y, r: 5, s: 7, o: C.id },
    { y: Y, r: 6, u: true, o: D.id },
  ];
  for (const k of cases) assert.deepEqual(parsePickParam(pickParam(k, teams, A.id), teams), k);
  for (const bad of [`${Y}-1-a-NOPE`, `${Y}-1-12-NOPE`, `${Y}-1-a`, `${Y}-1-nope`, `${Y}-8`, `nope-1`, `${Y}-1-12-${B.abbr}-extra`]) {
    assert.equal(parsePickParam(bad, teams), null, bad);
  }
});

test("untraded: every team holds its own pick", () => {
  const l = ledger();
  assert.equal(l.firstDraft, Y);
  for (const t of d.teams) assert.equal(l.picks.get(pickId(Y, 1, t.id))!.owner, t.id);
  assert.deepEqual(l.notes, []);
  assert.deepEqual(moved({ events: [syncedTrade("2028-10-01T00:00:00Z", A.id, B.id)] }), [], "a trade with no picks moves none");
});

test("traded once, then twice: the last holder wins whatever order the moves are listed in", () => {
  const first = move(A.id, B.id, "2028-10-01T00:00:00Z");
  assert.deepEqual(moved({ moves: [first] }), [m(A.id, B.id)]);
  const onward = move(B.id, C.id, "2028-11-01T00:00:00Z", A.id); // names A's pick, so it isn't B's own
  assert.deepEqual(moved({ moves: [first, onward] }), [m(A.id, C.id)]);
  assert.deepEqual(moved({ moves: [onward, first] }), [m(A.id, C.id)], "replayed by time, not list order");
});

test("another year or round is its own pick", () => {
  const mv = [move(A.id, B.id, "2028-10-01T00:00:00Z", undefined, Y, 2), move(C.id, D.id, "2028-10-02T00:00:00Z", undefined, Y + 1, 1)];
  assert.deepEqual(moved({ moves: mv }, 1), [], "round 1 of 2029 untouched");
  assert.deepEqual(moved({ moves: mv }, 2), [m(A.id, B.id)]);
  assert.deepEqual(moved({ moves: mv }, 1, Y + 1), [m(C.id, D.id)]);
  assert.equal(roundHolders(ledger({ moves: mv }), Y, 1, d.teams).get(A.id), A.id);
});

test("source: picks added to a synced trade (settings.tradePicks), named and unnamed", () => {
  const e = syncedTrade("2028-10-01T00:00:00Z", A.id, B.id); // a player moved from A to B
  const tp: TradePicks = { [tradeKey(e)]: { [B.id]: ["2029 1st round pick (#7)", "2029 2nd round pick"], [A.id]: [`2029 3rd round pick (via ${C.abbr})`] } };
  assert.deepEqual(moved({ events: [e], tradePicks: tp }, 1), [m(A.id, B.id)], "B received A's pick");
  assert.deepEqual(moved({ events: [e], tradePicks: tp }, 2), [m(A.id, B.id)]);
  assert.deepEqual(moved({ events: [e], tradePicks: tp }, 3), [m(C.id, A.id)], "A received C's pick, named");
  assert.deepEqual(moved({ events: [e, syncedTrade("2028-10-01T00:00:00Z", A.id, B.id)], tradePicks: tp }, 1), [m(A.id, B.id)], "two players, one trade");
});

test("source: trades imported from MyMadden's log", () => {
  const e = dealEvent({ [B.id]: [{ pick: "2029 1st round pick" }, { name: "A Player" }], [A.id]: [{ pick: `2029 2nd round pick (via ${C.abbr})` }] });
  assert.deepEqual(moved({ events: [e] }, 1), [m(A.id, B.id)]);
  assert.deepEqual(moved({ events: [e] }, 2), [m(C.id, A.id)]);
  assert.deepEqual(moved({ events: [e, { ...e, id: "second player", p: 7 }] }, 1), [m(A.id, B.id)], "one event per player, one deal");
  // imported trades have no time: they come first, so a recorded move after them applies on top
  assert.deepEqual(moved({ events: [e], moves: [move(B.id, C.id, "2028-11-01T00:00:00Z", A.id)] }, 1), [m(A.id, C.id)]);
});

test("source: approved proposals (pick-only moves at approval; picks recorded for a synced trade)", () => {
  const teams = d.teams;
  const prop = { id: "p1", a: A.abbr, b: B.abbr, query: { ka: `${Y}-1-12`, kb: `${Y}-2,${Y}-1-u-${C.abbr}` }, decidedAt: "2028-10-01T00:00:00Z" };
  const moves = proposalPickMoves(prop, teams);
  assert.equal(moves.length, 3);
  assert.deepEqual(moved({ moves }, 1), [m(A.id, B.id), m(C.id, A.id)].sort(), "A sends its 1st, B sends C's 1st (named)");
  assert.deepEqual(moved({ moves }, 2), [m(B.id, A.id)]);
  // the worker's copy for a synced trade (player moved from A to B)
  const e = syncedTrade("2028-10-02T00:00:00Z", A.id, B.id);
  const tp: TradePicks = { [tradeKey(e)]: proposalTradePicks(prop, teams) };
  assert.deepEqual(moved({ events: [e], tradePicks: tp }, 1), [m(A.id, B.id), m(C.id, A.id)].sort());
  assert.deepEqual(moved({ events: [e], tradePicks: tp }, 2), [m(B.id, A.id)]);
});

test("point 1: the same trade written down twice moves a pick once; a sender's other picks are never moved by the repeat", () => {
  // A holds C's pick, then trades its own to B (an approved pick-only trade, named). The synced trade for the same
  // deal then comes in with the pick added without a team: A's own is gone, so a naive repeat would move C's pick.
  const hold = move(C.id, A.id, "2028-08-01T00:00:00Z");
  const give = move(A.id, B.id, "2028-10-01T00:00:00Z", A.id);
  const e = syncedTrade("2028-10-02T00:00:00Z", A.id, B.id);
  const tp: TradePicks = { [tradeKey(e)]: { [B.id]: ["2029 1st round pick"] } };
  const l = ledger({ events: [e], tradePicks: tp, moves: [hold, give] });
  assert.equal(l.picks.get(pickId(Y, 1, A.id))!.owner, B.id, "A's own pick went to B once");
  assert.equal(l.picks.get(pickId(Y, 1, C.id))!.owner, A.id, "C's pick stays with A");
  assert.deepEqual(l.notes, [], "a repeat of a trade already recorded is not a problem to flag");
  assert.equal(l.picks.get(pickId(Y, 1, A.id))!.trail.length, 1);

  // a named repeat after the pick has moved on is not pulled back
  const onward = move(B.id, D.id, "2028-10-03T00:00:00Z", A.id);
  const named: TradePicks = { [tradeKey(e)]: { [B.id]: [`2029 1st round pick (via ${A.abbr})`] } };
  const l2 = ledger({ events: [e], tradePicks: named, moves: [hold, give, onward] });
  assert.equal(l2.picks.get(pickId(Y, 1, A.id))!.owner, D.id);
  assert.equal(l2.picks.get(pickId(Y, 1, C.id))!.owner, A.id);
  // and the order of the repeat doesn't matter: the synced trade first, the recorded move after
  const l3 = ledger({ events: [syncedTrade("2028-09-01T00:00:00Z", A.id, B.id)], tradePicks: { [tradeKey(syncedTrade("2028-09-01T00:00:00Z", A.id, B.id))]: { [B.id]: ["2029 1st round pick"] } }, moves: [hold, give] });
  assert.equal(l3.picks.get(pickId(Y, 1, A.id))!.owner, B.id);
  assert.equal(l3.picks.get(pickId(Y, 1, C.id))!.owner, A.id);
  // a real back-and-forth is not a repeat
  const back = ledger({ moves: [move(A.id, B.id, "2028-09-01T00:00:00Z", A.id), move(B.id, A.id, "2028-10-01T00:00:00Z", A.id), move(A.id, B.id, "2028-11-01T00:00:00Z", A.id)] });
  assert.equal(back.picks.get(pickId(Y, 1, A.id))!.owner, B.id);
  assert.equal(back.picks.get(pickId(Y, 1, A.id))!.trail.length, 3);
});

test("an unnamed pick uses the sole held pick after the sender's own is gone", () => {
  const mv = [
    move(C.id, A.id, "2028-08-01T00:00:00Z"),
    move(A.id, D.id, "2028-09-01T00:00:00Z"),
    move(A.id, B.id, "2028-10-01T00:00:00Z"),
  ];
  const l = ledger({ moves: mv });
  assert.equal(l.picks.get(pickId(Y, 1, A.id))!.owner, D.id);
  assert.equal(l.picks.get(pickId(Y, 1, C.id))!.owner, B.id, "the sole held pick is unambiguous");
  assert.deepEqual(l.notes, []);
});

test("an unnamed pick is skipped when multiple acquired picks could match", () => {
  const mv = [
    move(C.id, A.id, "2028-07-01T00:00:00Z"),
    move(D.id, A.id, "2028-08-01T00:00:00Z"),
    move(A.id, D.id, "2028-09-01T00:00:00Z"),
    move(A.id, B.id, "2028-10-01T00:00:00Z"),
  ];
  const l = ledger({ moves: mv });
  assert.equal(l.picks.get(pickId(Y, 1, A.id))!.owner, D.id, "the first unnamed move uses A's own pick");
  assert.equal(l.picks.get(pickId(Y, 1, C.id))!.owner, A.id);
  assert.equal(l.picks.get(pickId(Y, 1, D.id))!.owner, A.id);
  assert.equal(l.notes.length, 1);
  assert.match(l.notes[0], /Not moved/);
});

test("legacy imported picks infer the next draft year; synced yearless picks remain flagged", () => {
  const e = dealEvent({ [B.id]: [{ pick: "Round 1 pick" }], [A.id]: [{ pick: "Round 2 pick" }] });
  assert.deepEqual(moved({ events: [e] }, 1), [m(A.id, B.id)]);
  assert.deepEqual(moved({ events: [e] }, 2), [m(B.id, A.id)]);
  assert.deepEqual(ledger({ events: [e] }).notes, []);
  const s = syncedTrade("2028-10-01T00:00:00Z", A.id, B.id);
  const input = { events: [s], tradePicks: { [tradeKey(s)]: { [B.id]: ["1st round pick"] } } };
  assert.deepEqual(moved(input), []);
  assert.equal(ledger(input).notes.length, 1);
  assert.match(ledger(input).notes[0], /no draft year/);
});

test("roundHolders and ownersKey: the one source for /draftorder and the Draft page", () => {
  const l = ledger({ moves: [move(A.id, B.id, "2028-10-01T00:00:00Z")] });
  const h = roundHolders(l, Y, 1, d.teams);
  assert.equal(h.size, d.teams.length);
  assert.equal(h.get(A.id), B.id);
  assert.equal(h.get(B.id), B.id);
  assert.equal(h.get(C.id), C.id);
  // a year the ledger doesn't start at, no ledger: everyone holds their own
  for (const x of [roundHolders(l, Y + 1, 1, d.teams), roundHolders(null, Y, 1, d.teams)]) for (const t of d.teams) assert.equal(x.get(t.id), t.id);
  // the link version: same holders, same key; a moved pick, another
  const none = roundHolders(ledger(), Y, 1, d.teams);
  assert.equal(ownersKey(none), ownersKey(roundHolders(ledger(), Y, 1, d.teams)));
  assert.notEqual(ownersKey(none), ownersKey(h));
  assert.notEqual(ownersKey(h), ownersKey(roundHolders(ledger({ moves: [move(A.id, B.id, "2028-10-01T00:00:00Z"), move(C.id, D.id, "2028-10-02T00:00:00Z")] }), Y, 1, d.teams)));
  assert.equal(ownersKey(h), ownersKey(roundHolders(ledger({ moves: [move(A.id, B.id, "2028-12-01T00:00:00Z")] }), Y, 1, d.teams)), "when it happened doesn't change the key");
});
