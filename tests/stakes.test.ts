// /stakes checks (2026-12-10): how one game's trades turn into bets, and the totals the command shows.
import { test } from "node:test";
import assert from "node:assert/strict";
import { backedTeam, stakeBets, summarizeStakes } from "../src/lib/league/gameStakes";
import type { TradeIn } from "../src/lib/league/betBoard";

const AWAY = 7, HOME = 9;
let id = 0;
const t = (o: Partial<TradeIn>): TradeIn => ({ id: ++id, book: 2028082, user: "u1", market: "game-5", outcome: String(HOME), side: "yes", kind: "buy", qty: 5, amount: 500, at: "2028-11-01T00:00:00Z", ...o });
const year = () => 2028;

test("stakes: a No on one team counts for the other team", () => {
  assert.equal(backedTeam({ outcome: String(HOME), side: "yes" }, { away: AWAY, home: HOME }), HOME);
  assert.equal(backedTeam({ outcome: String(HOME), side: "no" }, { away: AWAY, home: HOME }), AWAY);
  assert.equal(backedTeam({ outcome: String(AWAY), side: "no" }, { away: AWAY, home: HOME }), HOME);
});

test("stakes: open, won, lost, void and cancelled bets get the right status", () => {
  const trades: TradeIn[] = [
    t({ user: "open" }),                                                                                       // still riding
    t({ user: "won" }), t({ user: "won", kind: "settle", qty: 5, amount: 1000 }),                              // paid 1,000 on 500
    t({ user: "lost", outcome: String(AWAY) }), t({ user: "lost", outcome: String(AWAY), kind: "settle", qty: 5, amount: 0 }),
    t({ user: "push" }), t({ user: "push", kind: "settle", qty: 5, amount: 500 }),                             // settled for the stake
    t({ user: "cancel" }), t({ user: "cancel", kind: "sell", qty: 5, amount: 495 }),                           // cancelled before kickoff
    t({ user: "void" }), t({ user: "void", kind: "settle", qty: 5, amount: 0 }),
  ];
  const buyVoid = trades.find((x) => x.user === "void" && x.kind === "buy")!;
  const by = new Map(stakeBets(trades, new Map([[buyVoid.id, 500]]), 100, year).map((b) => [b.user, b]));
  assert.equal(by.get("open")!.status, "open");
  assert.equal(by.get("open")!.staked, 500);
  assert.equal(by.get("won")!.status, "won");
  assert.equal(by.get("won")!.net, 500);
  assert.equal(by.get("lost")!.status, "lost");
  assert.equal(by.get("lost")!.net, -500);
  assert.equal(by.get("push")!.status, "void");
  assert.equal(by.get("cancel")!.status, "cancelled");
  assert.equal(by.get("void")!.status, "void");   // a lost bet that was voided gets its stake back
  assert.equal(by.get("won")!.price, 100);         // 500 for 5 contracts of 100 = 100% (price is the % of one contract)
});

test("stakes: open bet partly sold back only counts what is still riding", () => {
  const b = stakeBets([t({ qty: 10, amount: 1000 }), t({ kind: "sell", qty: 4, amount: 390 })], new Map(), 100, year)[0];
  assert.equal(b.status, "open");
  assert.equal(b.staked, 610);
});

test("stakes: the summary splits the game line by team, leaves cancelled bets out and finds the winner and loser", () => {
  const trades: TradeIn[] = [
    t({ user: "a", outcome: String(HOME), amount: 600 }), t({ user: "a", outcome: String(HOME), kind: "settle", qty: 5, amount: 1200 }),
    t({ user: "b", outcome: String(HOME), side: "no", amount: 400 }), t({ user: "b", outcome: String(HOME), side: "no", kind: "settle", qty: 5, amount: 0 }),   // No on home = for away
    t({ user: "c", market: "props-5", outcome: "12:passYds:250", amount: 250 }), t({ user: "c", market: "props-5", outcome: "12:passYds:250", kind: "settle", qty: 5, amount: 0 }),
    t({ user: "d", amount: 300 }), t({ user: "d", kind: "sell", qty: 5, amount: 295 }),
  ];
  const s = summarizeStakes(stakeBets(trades, new Map(), 100, year), { away: AWAY, home: HOME });
  assert.deepEqual([s.bets, s.members, s.staked, s.cancelled], [3, 3, 1250, 1]);
  assert.deepEqual([s.line.home.staked, s.line.home.bets, s.line.away.staked, s.line.away.bets], [600, 1, 400, 1]);
  assert.deepEqual([s.props.bets, s.props.staked], [1, 250]);
  assert.deepEqual([s.won, s.lost, s.open, s.void], [1, 2, 0, 0]);
  assert.deepEqual(s.winner, { user: "a", net: 600 });
  assert.deepEqual(s.loser, { user: "b", net: -400 });
});
