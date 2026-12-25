// The exact edits a fixed boost's posts give the admin (store/boostText.ts): before → after, stacked on the member's earlier uses, and the
// plain effect whenever that can't be told. Every name and id is made up.
import { test } from "node:test";
import assert from "node:assert/strict";
import { othersFor } from "../src/lib/store/boostText";
import { DEFAULT_CATALOG } from "../src/lib/store/catalogDoc/defaults";
import type { Catalog, ItemEffect } from "../src/lib/store/catalogDoc/types";
import { effectSnapshot, type UseDetails } from "../src/lib/store/eligibility";
import { viewOf, type QueueRow } from "../src/lib/store/queueText";
import { completedMessage, queueMessage } from "../src/lib/discord/storeQueue";
import { DEFAULT_REDEMPTION_CATALOG } from "../src/lib/redemptions/inventory";
import { grantViewOf } from "../src/lib/redemptions/queue";
import { MINI_OR_BULK_KEY } from "../src/lib/redemptions/specials";

const RATINGS = { SPD: 94, ACC: 95, AGI: 86, COD: 89, JMP: 91, THP: 93, STR: 80, AWR: 78 };
const snap = (r: Record<string, number> = RATINGS, wt: number | undefined = 223): QueueRow["before"] => ({ at: "use", players: { "77": { dev: 1, r, ...(wt ? { wt } : {}) } } });
const who = { id: "77", name: "Alex Example", position: "HB" };

let n = 0;
/** A waiting use on Alex, a little after the one made before it. */
function row(itemKey: string, details: Partial<UseDetails> = {}, over: Partial<QueueRow> = {}): QueueRow {
  n++;
  return {
    messageId: `site:${String(n).padStart(20, "0")}`, requestId: String(n).padStart(20, "0"), discordUserId: "100000000000000001", itemKey, rawName: itemKey,
    carried: false, usedAt: new Date(Date.UTC(2026, 11, 24, 12, 0, n)).toISOString(),
    details: { players: [who], effect: effectSnapshot(itemKey, DEFAULT_REDEMPTION_CATALOG), ...details }, status: "pending", needsReview: false,
    reviewNote: null, appliedBy: null, appliedAt: null, queueMessageId: null, completedMessageId: null, before: snap(), verifyState: null, verifyChecks: 0,
    verifySyncAt: null, verifiedAt: null, verifyNote: null, ...over,
  };
}
const todo = (r: QueueRow, others: QueueRow[] | undefined = [r], catalog: Catalog = DEFAULT_CATALOG) => viewOf(r, { others, catalog }).players[0].todo;
const athletic = () => row("steroid", { choice: "athletic" });
const ATHLETIC = "SPD +1 (94 → 95), ACC +1 (95 → 96), AGI +1 (86 → 87), COD +1 (89 → 90), JMP +1 (91 → 92)";
const PLAIN_ATHLETIC = "Steroid: +1 SPD, ACC, AGI, COD, JMP";

test("a Steroid says each rating before and after, in both posts", () => {
  const a = athletic();
  assert.equal(todo(a), ATHLETIC);
  assert.equal(todo(row("steroid", { choice: "thp" })), "THP +1 (93 → 94)");
  const view = viewOf(a, { others: [a] });
  assert.ok(queueMessage(view, { cancelReady: true }).content.includes(`• **Alex Example** (HB): ${ATHLETIC}`));
  assert.ok(completedMessage({ ...view, status: "applied" }).content.includes(`**Alex Example** (HB): ${ATHLETIC}`));
});

test("a Bulking Diet shows the weight, the speed loss and the strength", () => {
  assert.equal(todo(row("bulking")), "Weight +10 lbs (223 → 233), SPD -1 (94 → 93), STR +2 (80 → 82)");
});

test("Mini Steroid / Special Bulk units: the combined result, after how many of each", () => {
  const r = row(MINI_OR_BULK_KEY, { units: { mini: 2, bulk: 1 } }, { messageId: "grant:units", rawName: "Mini Steroid / Special Bulk" });
  const text = "2× Mini Steroid, 1× Special Bulk: Weight +10 lbs (223 → 233), ACC +2 (95 → 97), AGI +2 (86 → 88), COD +2 (89 → 91), STR +2 (80 → 82), JMP +2 (91 → 93)";
  assert.equal(grantViewOf(r, { others: [r] }).players[0].todo, text);
  // a use saved before effects were kept goes by the built-in figures
  const old = { ...r, details: { players: [who], units: { mini: 2, bulk: 1 } } };
  assert.equal(grantViewOf(old, { others: [old] }).players[0].todo, text);
});

test("a custom fixed item is worded the same way, with the choice the member made", () => {
  const effect: ItemEffect = { kind: "fixed", choices: [{ key: "a", label: "A", add: { AWR: 3 } }, { key: "b", label: "B", add: { STR: 1 }, weight: 5 }] };
  assert.equal(todo(row("c_boost", { effect, choice: "b" })), "Weight +5 lbs (223 → 228), STR +1 (80 → 81)");
  assert.equal(todo(row("c_boost", { effect, choice: "a" })), "AWR +3 (78 → 81)");
});

test("two Steroids on one player stack: the second starts where the first ends, store and redeemed alike", () => {
  const first = athletic(), second = athletic();
  const uses = [second, first];
  assert.equal(todo(first, uses), ATHLETIC);
  assert.match(todo(second, uses), /^SPD \+1 \(95 → 96\), ACC \+1 \(96 → 97\)/);
  assert.match(todo(second, [{ ...first, messageId: "grant:x" }, second]), /^SPD \+1 \(95 → 96\)/);
  // applied but not yet seen in Madden still counts; the data holding it already isn't counted twice
  const applied = { ...first, status: "applied" as const, verifyState: "waiting" as const };
  assert.match(todo(second, [applied, second]), /^SPD \+1 \(95 → 96\)/);
  assert.match(todo({ ...second, before: snap({ ...RATINGS, SPD: 95 }) }, [applied, second]), /^SPD \+1 \(95 → 96\)/);
  // a cancelled one, another player's and another member's don't count
  for (const other of [{ ...first, status: "cancelled" as const }, { ...first, discordUserId: "100000000000000002" },
    { ...first, details: { ...first.details, players: [{ ...who, id: "78" }] } }]) assert.equal(todo(second, [other, second]), ATHLETIC);
});

test("a Bulking Diet and a Steroid on one player: the loss counts, in the order they were used", () => {
  const bulk = row("bulking"), shot = athletic();
  assert.match(todo(shot, [bulk, shot]), /^SPD \+1 \(93 → 94\)/);
  const shot2 = athletic(), bulk2 = row("bulking");
  assert.equal(todo(bulk2, [shot2, bulk2]), "Weight +10 lbs (223 → 233), SPD -1 (95 → 94), STR +2 (80 → 82)");
  const a = row("bulking"), b = row("bulking");
  assert.equal(todo(b, [a, b]), "Weight +10 lbs (233 → 243), SPD -1 (93 → 92), STR +2 (82 → 84)");
  // the synced speed has moved since the loss was used: what it holds can't be told, so no numbers
  const later = athletic();
  assert.equal(todo({ ...later, before: snap({ ...RATINGS, SPD: 93 }) }, [a, later]), PLAIN_ATHLETIC);
});

test("ratings stop at 99 and say so", () => {
  const near = snap({ ...RATINGS, SPD: 99, ACC: 98 });
  assert.match(todo(row("steroid", { choice: "athletic" }, { before: near })), /^SPD \+0 \(99 → 99\) \(capped at 99\), ACC \+1 \(98 → 99\), AGI/);
  const r = row(MINI_OR_BULK_KEY, { units: { mini: 3, bulk: 0 } }, { before: near });
  assert.match(todo(r, [r], DEFAULT_REDEMPTION_CATALOG), /^3× Mini Steroid: ACC \+1 \(98 → 99\) \(capped at 99\), AGI \+3 \(86 → 89\)/);
});

test("without a use-time snapshot, a needed number or the earlier uses, the plain effect is shown as before", async () => {
  assert.equal(todo(row("steroid", { choice: "athletic" }, { before: null })), PLAIN_ATHLETIC);
  assert.equal(todo(row("steroid", { choice: "athletic" }, { before: { at: "applied", players: snap()!.players } })), PLAIN_ATHLETIC);
  assert.equal(todo(row("steroid", { choice: "athletic" }, { before: snap({ SPD: 94 }) })), PLAIN_ATHLETIC);
  assert.equal(todo(row("bulking", {}, { before: snap(RATINGS, 0) })), "Bulking Diet: +10 lbs, -1 SPD, +2 STR");
  assert.equal(viewOf(athletic()).players[0].todo, PLAIN_ATHLETIC);
  const unchosen = row("steroid"), after = athletic();
  assert.equal(todo(after, [unchosen, after]), PLAIN_ATHLETIC);
  const units = row(MINI_OR_BULK_KEY, { units: { mini: 1, bulk: 0 } }, { before: null });
  assert.match(grantViewOf(units, { others: [units] }).players[0].todo, /^1 × Mini Steroid: \+1 ACC/);

  const said: string[] = [], real = console.error;
  console.error = (m: string) => { said.push(m); };
  try {
    const r = athletic();
    assert.equal(await othersFor([r], DEFAULT_CATALOG, async () => { throw new Error("database down"); }), undefined);
    assert.match(said[0], /database down/);
    // nothing but a fixed boost needs them, so nothing is read
    assert.equal(await othersFor([row("ota", { add: { "77": { AWR: 4 } } })], DEFAULT_CATALOG, async () => { throw new Error("read"); }), undefined);
    assert.equal(said.length, 1);
  } finally { console.error = real; }
});

test("an OTA reads as it did", () => {
  const r = row("ota", { add: { "77": { AWR: 4 } }, from: { "77": { AWR: 78 } } });
  assert.equal(todo(r), "AWR +4 (78 → 82)");
  assert.equal(viewOf(r).players[0].todo, "AWR +4 (78 → 82)");
});
