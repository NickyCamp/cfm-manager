import { test } from "node:test";
import assert from "node:assert/strict";
import { prizeProfit, type ProfitTrade } from "../src/lib/prizeProfit";

let id = 0;
const t = (market_key: string, kind: ProfitTrade["kind"], amount: number, qty = 10): ProfitTrade => ({ id: ++id, market_key, outcome_id: "o", side: "yes", kind, qty, amount });
const run = (list: ProfitTrade[], voids = new Map<number, number>()) => prizeProfit(list, voids, 10_000);

test("a loss inside the first 10,000 bet costs nothing", () => {
  assert.equal(run([t("a", "buy", 1000), t("a", "settle", 3000), t("b", "buy", 1000), t("b", "settle", 0)]), 2000);
});

test("losses count only on chips bet past 10,000", () => {
  const first = ["a", "b", "c", "d"].flatMap((m) => [t(m, "buy", 2500), t(m, "settle", m < "c" ? 5000 : 0)]);
  assert.equal(run(first), 5000);
  assert.equal(run([...first, t("e", "buy", 2000), t("e", "settle", 0)]), 3000);
});

test("a bet straddling the line counts only the part past it", () => {
  const list = ["a", "b", "c"].flatMap((m) => [t(m, "buy", 3000), t(m, "settle", 6000)]);
  assert.equal(run([...list, t("d", "buy", 2000), t("d", "settle", 0)]), 8000);
});

test("a cancel gives the room back", () => {
  assert.equal(run([t("a", "buy", 10_000), t("a", "sell", 10_000), t("b", "buy", 2000), t("b", "settle", 0)]), 0);
});

test("a push gives the room back", () => {
  assert.equal(run([t("a", "buy", 10_000), t("a", "settle", 10_000), t("b", "buy", 2000), t("b", "settle", 0)]), 0);
});

test("a voided win counts for nothing", () => {
  const list = [t("a", "buy", 1000), t("a", "settle", 3000)];
  assert.equal(run(list, new Map([[list[1].id, -2000]])), 0);
});

test("open bets count at cost", () => {
  assert.equal(prizeProfit([t("a", "buy", 1000)], new Map(), 10_000, [{ market_key: "a", outcome_id: "o", side: "yes", qty: 10, cost: 1000 }]), 0);
});
