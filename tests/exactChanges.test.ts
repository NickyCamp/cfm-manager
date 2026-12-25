// The exact edits a fixed boost's posts give the admin (store/boostText.ts): before → after, stacked on the member's earlier uses, and the
// plain effect whenever that can't be told. Every name and id is made up.
import { test } from "node:test";
import assert from "node:assert/strict";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { UsePlayers } from "../src/components/league/store/UsePlayers";
import { redrawStoreOthers } from "../src/lib/store/queueSite";
import { othersFor } from "../src/lib/store/boostText";
import { DEFAULT_CATALOG } from "../src/lib/store/catalogDoc/defaults";
import type { Catalog, ItemEffect } from "../src/lib/store/catalogDoc/types";
import { effectSnapshot, type UseDetails } from "../src/lib/store/eligibility";
import { viewOf, type QueueRow } from "../src/lib/store/queueText";
import { completedMessage, queueMessage, redrawQueuePost, type QueueMsgDeps } from "../src/lib/discord/storeQueue";
import { DEFAULT_REDEMPTION_CATALOG } from "../src/lib/redemptions/inventory";
import { grantViewOf } from "../src/lib/redemptions/queue";
import { MINI_OR_BULK_KEY } from "../src/lib/redemptions/specials";

(globalThis as { React?: unknown }).React = React;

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

const applied = (r: QueueRow, at: string, state: QueueRow["verifyState"] = "waiting", syncAt: string | null = null): QueueRow =>
  ({ ...r, status: "applied", appliedAt: at, verifyState: state, verifySyncAt: syncAt, verifyChecks: syncAt ? 1 : 0, verifiedAt: state === "confirmed" ? syncAt : null });
/** `s` seconds after a use was made. */
const after = (r: QueueRow, s = 0.5) => new Date(Date.parse(r.usedAt) + s * 1000).toISOString();
const speed = (v: number) => snap({ ...RATINGS, SPD: v, ACC: v + 1, AGI: v - 8, COD: v - 5, JMP: v - 3 });
const FROM_95 = /^SPD \+1 \(95 → 96\), ACC \+1 \(96 → 97\)/;

test("two Steroids on one player stack: the second starts where the first ends, store and redeemed alike", () => {
  const first = athletic(), second = athletic();
  const uses = [second, first];
  assert.equal(todo(first, uses), ATHLETIC);
  assert.match(todo(second, uses), FROM_95);
  assert.match(todo(second, [{ ...first, messageId: "grant:x" }, second]), FROM_95);
  // the player changed hands: the other member's waiting use still goes first
  assert.match(todo(second, [{ ...first, discordUserId: "100000000000000002" }, second]), FROM_95);
  // a cancelled one and another player's don't count
  for (const other of [{ ...first, status: "cancelled" as const }, { ...first, details: { ...first.details, players: [{ ...who, id: "78" }] } }]) assert.equal(todo(second, [other, second]), ATHLETIC);
});

test("a first use applied and not yet looked for by a sync: added on top of the same values, plain over any others", () => {
  const first = athletic(), second = athletic();
  // applied after the second was made: the second's value can't hold it
  const late = applied(first, after(second));
  assert.match(todo(second, [late, second]), FROM_95);
  assert.match(todo(applied(second, after(second, 1)), [late]), FROM_95);
  // the value reads as if the first is in it, but no sync has said so
  const early = applied(first, after(first));
  const synced = { ...second, before: speed(95) };
  assert.equal(todo(synced, [early, synced]), PLAIN_ATHLETIC);
  // confirmed by a sync after the second was made, on the same values: it isn't in them yet, so the second stays exact
  const confirmed = applied(first, after(first), "confirmed", after(second, 86_400));
  assert.match(todo(second, [confirmed, second]), FROM_95);
  assert.match(todo(applied(second, after(second, 90_000)), [confirmed]), FROM_95);
  // on other values than the first's: nothing certain
  assert.equal(todo(synced, [confirmed, synced]), PLAIN_ATHLETIC);
});

test("held goes by when the check read the data, not by the sync's stamp, which can be older than it", () => {
  const day = (hhmm: string) => `2026-12-24T${hhmm}:00.000Z`;
  const a = { ...athletic(), usedAt: day("09:00") }, b = { ...athletic(), usedAt: day("14:00") };
  const confirmed = { ...applied(a, day("09:30"), "confirmed", day("09:58")), verifiedAt: day("18:00") };
  assert.equal(todo(b, [confirmed, b]), PLAIN_ATHLETIC);
  // read well before the second use: it is in its value
  assert.equal(todo(b, [{ ...confirmed, verifiedAt: day("10:00") }, b]), ATHLETIC);
  // no record of when it was read
  assert.equal(todo(b, [{ ...confirmed, verifiedAt: null }, b]), PLAIN_ATHLETIC);
});

test("a use never seen in Madden shows the plain effect: its numbers may be stale", () => {
  const a = athletic();
  assert.equal(todo(applied(a, after(a), "not_matched", after(a, 86_400))), PLAIN_ATHLETIC);
  assert.equal(todo(applied(a, after(a))), ATHLETIC);
});

test("a waiting use whose numbers count on an earlier one says which, under the player", () => {
  const first = { ...athletic(), requestId: "aaaaaaaa11112222" }, shot = { ...row("bulking"), requestId: "bbbbbbbb11112222" }, second = athletic();
  const post = (r: QueueRow, others: QueueRow[]) => queueMessage(viewOf(r, { others }), { cancelReady: true }).content;
  assert.ok(post(second, [first, second]).includes("\n-# Includes Steroid (request id aaaaaaaa…) waiting before it: apply that one first.\n"));
  assert.ok(post(second, [first, shot, second]).includes("-# Includes Steroid (request id aaaaaaaa…) and Bulking Diet (request id bbbbbbbb…) waiting before it: apply those first."));
  // one already applied is never asked for again
  const mixed = post(second, [applied(first, after(first)), shot, second]);
  assert.ok(mixed.includes("-# Includes Bulking Diet (request id bbbbbbbb…) waiting before it: apply that one first.\n-# Includes Steroid (request id aaaaaaaa…) applied before it, not in a sync yet."));
  // redeemed posts too
  const units = row(MINI_OR_BULK_KEY, { units: { mini: 1, bulk: 0 } }, { messageId: "grant:u", rawName: "Mini Steroid / Special Bulk" });
  assert.match(grantViewOf(units, { others: [first, units] }).players[0].note!, /^Includes Steroid \(request id aaaaaaaa…\)/);
  // nothing earlier, nothing counted on, or nothing left to apply: no line
  assert.ok(!post(first, [first, second]).includes("Includes"));
  assert.ok(!post(second, [applied(first, after(first), "confirmed", after(second, 86_400)), second]).includes("Includes"));
  assert.ok(!post(applied(second, after(second, 1)), [applied(first, after(first))]).includes("Includes"));
  assert.ok(!post({ ...second, before: speed(92) }, [first, second]).includes("Includes"));
});

test("another use's rise is never taken for an earlier use's: two waiting on 94, one synced, then a third", () => {
  const a = athletic(), b = athletic();
  const c = { ...daysLater(athletic(), 1), before: speed(95) };
  const bDone = applied(b, after(b, 2));
  const aSynced = [applied(a, after(a)), applied(a, after(a), "confirmed", after(b, 60)), applied(a, after(a), "confirmed", after(c, 3600))];
  // tapped Applied and not looked for yet, or looked for and not seen
  for (const bNow of [bDone, { ...bDone, verifyChecks: 1, verifySyncAt: after(b, 60) }]) {
    for (const aNow of aSynced) assert.equal(todo(c, [aNow, bNow, c]), PLAIN_ATHLETIC);
  }
});

/** The same use, made `days` later. */
const daysLater = (r: QueueRow, days: number): QueueRow => ({ ...r, usedAt: new Date(Date.parse(r.usedAt) + days * 86_400_000).toISOString() });

test("a use confirmed by a sync before this one's snapshot is already in it, whatever the value is now", () => {
  const first = athletic();
  const confirmed = applied(first, after(first), "confirmed", after(first, 60));
  const second = daysLater(athletic(), 7);
  const from = (value: number) => todo({ ...second, before: speed(value) }, [confirmed, second]);
  assert.match(from(95), FROM_95);
  // regressed since: not plain for good
  assert.match(from(92), /^SPD \+1 \(92 → 93\), ACC \+1 \(93 → 94\)/);
  // back to exactly what it was before the first: still not added again
  assert.equal(from(94), ATHLETIC);
  // a sync only moments before the use may not be in its snapshot, whatever the value reads
  const soon = athletic();
  const justSeen = applied(first, after(first), "confirmed", new Date(Date.parse(soon.usedAt) - 1000).toISOString());
  for (const value of [94, 95, 92]) assert.equal(todo({ ...soon, before: speed(value) }, [justSeen, soon]), PLAIN_ATHLETIC);
});

test("an OTA seen in Madden between two waiting Steroids: the later one is never worded from the old value", () => {
  const speedOta: ItemEffect = { kind: "points", points: 7, perAttribute: null, maxPlayers: 2, attributes: ["SPD"], positions: null, seasonCap: true };
  const ota = row("ota", { effect: speedOta, add: { "77": { SPD: 1 } }, from: { "77": { SPD: 94 } } });
  const a = athletic();
  const b = athletic();
  const seen = applied(ota, after(a), "confirmed", after(a, 0.7));
  const later = daysLater({ ...b, before: speed(95) }, 1);
  // the waiting Steroid was made on 94, this one on 95: Madden will show 96 before it, which can't be told from either
  assert.equal(todo(later, [seen, a, later]), PLAIN_ATHLETIC);
});

test("an applied one a sync looked for and didn't show: whether it was done can't be told", () => {
  const first = athletic(), second = athletic();
  const missed = { ...applied(first, after(first), "waiting", after(second, 3600)), verifyChecks: 1 };
  assert.equal(todo(second, [missed, second]), PLAIN_ATHLETIC);
  const later = daysLater(second, 7);
  assert.equal(todo(later, [missed, later]), PLAIN_ATHLETIC);
});

test("any rating of an unconfirmed earlier use on another value gives no numbers", () => {
  const first = athletic(), second = athletic();
  const early = applied(first, after(first));
  // speed has moved, acceleration hasn't
  const mixed = { ...second, before: snap({ ...RATINGS, SPD: 95 }) };
  assert.equal(todo(mixed, [early, mixed]), PLAIN_ATHLETIC);
  // the same when this use only raises the speed
  const speedOnly: ItemEffect = { kind: "fixed", choices: [{ key: "s", label: "S", add: { SPD: 1 } }] };
  const one = row("c_speed", { effect: speedOnly }, { before: snap({ ...RATINGS, SPD: 95 }) });
  assert.equal(todo(one, [early, one]), "c_speed: +1 SPD");
  // a waiting one whose other rating has moved since
  const moved = { ...row("c_speed", { effect: speedOnly }), before: snap({ ...RATINGS, ACC: 97 }) };
  assert.equal(todo(moved, [first, moved]), "c_speed: +1 SPD");
});

test("anything that can't be told gives the plain effect for the whole line", () => {
  const first = athletic(), second = athletic();
  const plainWith = (other: QueueRow, mine: QueueRow = second) => assert.equal(todo(mine, [other, mine]), PLAIN_ATHLETIC);
  // weekly progression between two waiting uses
  plainWith(first, { ...second, before: speed(95) });
  // applied, but the check couldn't or didn't see it, or there's no check on record
  for (const state of ["cant_check", "not_matched", null] as const) plainWith(applied(first, after(first), state));
  plainWith({ ...first, needsReview: true });
  plainWith({ ...first, status: "cancelling" });
  plainWith({ ...first, before: null });
  plainWith({ ...first, before: { at: "applied", players: snap()!.players } });
  // done out of order: the later use applied first, or this one applied while an earlier one still waited
  plainWith(applied(second, after(second)), first);
  plainWith(first, applied(second, after(second)));
  plainWith(applied(first, after(second, 2)), applied(second, after(second, 1)));
  plainWith(applied(second, after(second)), applied(first, after(second, 1)));
});

test("a Bulking Diet and a Steroid on one player: the loss counts, in the order they were used", () => {
  const bulk = row("bulking"), shot = athletic();
  assert.match(todo(shot, [bulk, shot]), /^SPD \+1 \(93 → 94\)/);
  const shot2 = athletic(), bulk2 = row("bulking");
  assert.equal(todo(bulk2, [shot2, bulk2]), "Weight +10 lbs (223 → 233), SPD -1 (95 → 94), STR +2 (80 → 82)");
  const a = row("bulking"), b = row("bulking");
  assert.equal(todo(b, [a, b]), "Weight +10 lbs (233 → 243), SPD -1 (93 → 92), STR +2 (82 → 84)");
  // the synced speed has moved since the loss was used
  const later = athletic();
  assert.equal(todo({ ...later, before: speed(93) }, [a, later]), PLAIN_ATHLETIC);
});

test("a cancelled use has nothing to type in, and a use that can't be worded is logged with its id", () => {
  const a = athletic();
  assert.equal(todo({ ...a, status: "cancelled" }), PLAIN_ATHLETIC);
  const said: string[] = [], real = console.error;
  console.error = (m: string) => { said.push(m); };
  try {
    assert.equal(todo(a, [a, { ...athletic(), details: { ...a.details, players: [who] }, get usedAt(): string { throw new Error("bad row"); } }]), PLAIN_ATHLETIC);
    assert.match(said[0], new RegExp(`${a.requestId}.*bad row`));
  } finally { console.error = real; }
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
    // a dev upgrade changes no numbers, so nothing is read for it
    assert.equal(await othersFor([row("ns")], DEFAULT_CATALOG, async () => { throw new Error("read"); }), undefined);
    assert.equal(said.length, 1);
  } finally { console.error = real; }
});

/** A waiting OTA on Alex: the points, and the ratings saved with it (which count the uses waiting when it was made). */
const ota = (add: Record<string, number>, from: Record<string, number> = {}, over: Partial<QueueRow> = {}) => row("ota", { add: { "77": add }, from: { "77": from } }, over);
const content = (r: QueueRow, others: QueueRow[]) => queueMessage(viewOf(r, { others }), { cancelReady: true }).content;

test("an OTA says each rating before and after, and two waiting ones chain, store and redeemed alike", () => {
  const first = ota({ AWR: 4, STR: 2 }, { AWR: 78, STR: 80 }), second = ota({ AWR: 3 }, { AWR: 82 });
  const uses = [second, first];
  assert.equal(todo(first, uses), "STR +2 (80 → 82), AWR +4 (78 → 82)");
  assert.equal(todo(second, uses), "AWR +3 (82 → 85)");
  assert.equal(todo(second, [{ ...first, messageId: "grant:x" }, second]), "AWR +3 (82 → 85)");
  assert.match(content(second, uses), /\n-# Includes OTA \(request id 00000000…\) waiting before it: apply that one first\./);
  const done = applied(first, after(second));
  assert.match(content(second, [done, second]), /AWR \+3 \(82 → 85\)\n-# Includes OTA .* applied before it, not in a sync yet\./);
  assert.ok(completedMessage(viewOf(done, { others: [done, second] })).content.includes("AWR +4 (78 → 82)"));
});

test("an earlier OTA cancelled since is not counted, whatever was saved with the later one", () => {
  const first = ota({ AWR: 4 }, { AWR: 78 }), second = ota({ AWR: 3 }, { AWR: 82 });
  assert.equal(todo(second, [{ ...first, status: "cancelled" }, second]), "AWR +3 (78 → 81)");
  // nor when the other uses no longer list it at all
  assert.equal(todo(second), "AWR +3 (78 → 81)");
});

test("an OTA over progression or any other uncertain base says the points alone", () => {
  const first = ota({ AWR: 4 }, { AWR: 78 }), second = ota({ AWR: 3 }, { AWR: 82 });
  const moved = { ...second, before: snap({ ...RATINGS, AWR: 79 }) };
  assert.equal(todo(moved, [first, moved]), "AWR +3");
  assert.equal(todo(second, [applied(first, after(first), "not_matched", after(first, 60)), second]), "AWR +3");
  assert.equal(todo(second, [{ ...first, needsReview: true }, second]), "AWR +3");
  assert.equal(todo(second, [{ ...first, status: "cancelling" }, second]), "AWR +3");
  assert.equal(todo({ ...second, before: null }), "AWR +3");
  assert.equal(todo({ ...second, before: { at: "applied", players: snap()!.players } }), "AWR +3");
  // the other uses couldn't be read: the rating saved with the use is not shown
  assert.equal(viewOf(second).players[0].todo, "AWR +3");
  // a code with no rating behind it can't be left out of the line
  assert.equal(todo(ota({ AWR: 1, XYZ: 2 })), "AWR +1, XYZ +2");
});

test("an OTA and a Steroid on the same rating stack in the order they were used", () => {
  const speedUp = ota({ SPD: 2 }, { SPD: 94 }), shot = athletic();
  assert.match(todo(shot, [speedUp, shot]), /^SPD \+1 \(96 → 97\)/);
  const shot2 = athletic(), after2 = ota({ SPD: 2 }, { SPD: 95 });
  assert.equal(todo(after2, [shot2, after2]), "SPD +2 (95 → 97)");
});

test("an OTA split over two players is worked out for each", () => {
  const two = [who, { id: "78", name: "Sam Sample", position: "WR" }];
  const r = row("ota", { players: two, add: { "77": { AWR: 4 }, "78": { AWR: 2 } } }, { before: { at: "use", players: { "77": { dev: 1, r: RATINGS }, "78": { dev: 0, r: { AWR: 60 } } } } });
  assert.deepEqual(viewOf(r, { others: [r] }).players.map((p) => p.todo), ["AWR +4 (78 → 82)", "AWR +2 (60 → 62)"]);
});

test("cancelling an OTA draws the later OTA's post again, without it", async () => {
  const first = ota({ AWR: 4 }, { AWR: 78 }, { queueMessageId: "p1" }), second = ota({ AWR: 3 }, { AWR: 82 }, { queueMessageId: "p2" });
  const rows = [first, second], drawn = new Map<string, string>();
  const deps: QueueMsgDeps = {
    channelId: async () => "queue", row: async (_l, id) => rows.find((r) => r.messageId === id) ?? null, view: async (_l, r) => viewOf(r, { others: rows }),
    cancelReady: async () => true, post: async () => ({ ok: false, status: 0 }), remove: async () => {}, saveId: async () => "saved", log: () => {},
    edit: async (_c, id, body) => { drawn.set(id, body.content); return { ok: true, status: 200 }; },
  };
  await redrawQueuePost("L1", second.messageId, deps);
  assert.ok(drawn.get("p2")!.includes("AWR +3 (82 → 85)"));
  first.status = "cancelled";
  await redrawStoreOthers("L1", first, { uses: async () => rows, store: (id) => redrawQueuePost("L1", id, deps), grant: async () => assert.fail("no redeemed use"), log: () => {} });
  assert.ok(drawn.get("p2")!.includes("AWR +3 (78 → 81)"));
  assert.ok(!drawn.get("p2")!.includes("Includes"));
});

test("the site's admin queues say which earlier uses the numbers count on, under the player", () => {
  const first = athletic(), shot = row("bulking"), second = athletic();
  const html = (r: QueueRow, others: QueueRow[]) => renderToStaticMarkup(React.createElement(UsePlayers, { players: viewOf(r, { others }).players }));
  const out = html(second, [applied(first, after(first)), shot, second]);
  assert.match(out, /<strong>Alex Example<\/strong> \(HB\): SPD \+1 \(94 → 95\)/);
  assert.match(out, />Includes Bulking Diet \(request id 00000000…\) waiting before it: apply that one first\.<\/div>/);
  assert.match(out, />Includes Steroid \(request id 00000000…\) applied before it, not in a sync yet\.<\/div>/);
  assert.ok(!html(first, [first]).includes("Includes"));
});
