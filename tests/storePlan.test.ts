// Plan -> store items: the cheapest OTAs for a set of rating increases, dev upgrades for a dev trait change, and the steps to run.
// Pure checks: no network, no database; all ids are made up.
import { test } from "node:test";
import assert from "node:assert/strict";
import { ITEM_BY_KEY } from "../src/lib/store/items";
import { checkOtaUse, otaSeasonCap, type OtaKey } from "../src/lib/store/rules";
import { heldRows, type UbHeld, type UbItem } from "../src/lib/store/catalog";
import type { PlayerInfo } from "../src/lib/store/eligibility";
import { heldCounts, increasesFromRatings, openRun, planDev, runFinished, runSignature, planOtas, runSteps, type OtaPlan } from "../src/lib/store/plan";

const P = (k: string) => ITEM_BY_KEY.get(k)!.price;
const ratings = (n = 70): Record<string, number> => Object.fromEntries(["AWR", "TAK", "PUR", "REC", "MCV", "ZCV", "PBK", "RBK", "RBP", "PBP"].map((a) => [a, n]));
const player = (pos: string, dev: number): PlayerInfo => ({ id: 1, name: "Test Player", pos, dev, ratings: ratings() });
const keys = (p: OtaPlan) => p.items.map((i) => i.key).sort();
const sumAdd = (p: OtaPlan) => { const t: Record<string, number> = {}; for (const i of p.items) for (const [a, n] of Object.entries(i.add)) t[a] = (t[a] || 0) + n; return t; };
const plan = (position: string, increases: Record<string, number>, extra: Partial<Parameters<typeof planOtas>[0]> = {}) =>
  planOtas({ position, ratings: ratings(), increases, season: 3, ...extra });

test("one rating up +4 is one OTA; more than +4 needs an XL or two OTAs, whichever costs less", () => {
  const four = plan("WR", { AWR: 4 });
  assert.deepEqual(keys(four), ["ota"]);
  assert.equal(four.cost, P("ota"));
  assert.equal(four.leftover, 3);

  const five = plan("WR", { AWR: 5 }); // OTA-XL 18,000 beats two OTAs at 30,000
  assert.deepEqual(keys(five), ["ota_xl"]);
  assert.equal(five.cost, P("ota_xl"));
  assert.ok(P("ota_xl") < 2 * P("ota"));

  const seven = plan("WR", { AWR: 7 });
  assert.deepEqual(keys(seven), ["ota_xl"]);
  assert.equal(seven.leftover, 0);

  // +8 on one rating: two OTAs (4 + 4, 30,000) beat two XLs (36,000)
  const eight = plan("WR", { AWR: 8 });
  assert.deepEqual(keys(eight), ["ota", "ota"]);
  assert.equal(eight.cost, 2 * P("ota"));
  assert.deepEqual(sumAdd(eight), { AWR: 8 });

  // +11 on one rating: an XL (7) and an OTA (4) at 33,000 beat two XLs at 36,000
  const eleven = plan("WR", { AWR: 11 });
  assert.deepEqual(keys(eleven), ["ota", "ota_xl"]);
  assert.equal(eleven.cost, P("ota") + P("ota_xl"));
  assert.deepEqual(sumAdd(eleven), { AWR: 11 });
});

test("a rating's +4 limit is per OTA: points on several ratings need only one", () => {
  const p = plan("CB", { MCV: 4, ZCV: 3 });
  assert.deepEqual(keys(p), ["ota"]);
  assert.deepEqual(sumAdd(p), { MCV: 4, ZCV: 3 });
  assert.equal(p.leftover, 0);
  const wide = plan("CB", { MCV: 4, ZCV: 4 }); // 8 points: two OTAs (30,000) or an XL can't (7)
  assert.equal(wide.items.reduce((a, i) => a + i.points, 0), 8);
  assert.equal(wide.cost, 2 * P("ota"));
});

test("offensive linemen use the OL OTAs when they are cheaper, and the regular ones when they fit better", () => {
  // 12 points over three ratings: one OL-OTA (15,000); a lineman who isn't one would need two OTAs
  const spread = { PBK: 4, RBK: 4, PBP: 4 };
  const ol = plan("LT", spread);
  assert.deepEqual(keys(ol), ["ol_ota"]);
  assert.equal(ol.cost, P("ol_ota"));
  assert.equal(ol.leftover, 0);
  const wr = plan("WR", spread);
  assert.deepEqual(keys(wr), ["ota", "ota"]);
  assert.equal(wr.cost, 2 * P("ota"));
  assert.ok(wr.items.every((i) => !i.key.startsWith("ol_")), "the OL items are never offered to anyone else");

  // +6 on one rating: the OL-OTA's limit; +7: an OTA-XL does it with nothing wasted (the OL-OTA-XL costs the same and wastes 5)
  assert.deepEqual(keys(plan("RG", { PBK: 6 })), ["ol_ota"]);
  const seven = plan("RG", { PBK: 7 });
  assert.deepEqual(keys(seven), ["ota_xl"]);
  assert.equal(seven.leftover, 0);
  // +12 on one rating: the OL-OTA-XL (18,000) is the only cheap way
  const twelve = plan("C", { PBK: 12 });
  assert.deepEqual(keys(twelve), ["ol_ota_xl"]);
  assert.equal(twelve.cost, P("ol_ota_xl"));
  // a short lineman plan: 3 points is a plain OTA
  assert.deepEqual(keys(plan("RT", { PBK: 3 })), ["ota"]);
});

test("items the member holds cost nothing and are used first", () => {
  // holding an OTA-XL: +4 is free with it, though a bought OTA would be cheaper than its price
  const xl = plan("WR", { AWR: 4 }, { held: { ota_xl: 1 } });
  assert.deepEqual(keys(xl), ["ota_xl"]);
  assert.equal(xl.cost, 0);
  assert.equal(xl.items[0].fromHeld, true);
  assert.deepEqual(xl.buy, []);
  // holding both: use the cheaper one, keep the XL
  const both = plan("WR", { AWR: 4 }, { held: { ota: 1, ota_xl: 1 } });
  assert.deepEqual(keys(both), ["ota"]);
  assert.equal(both.cost, 0);
  // holding one OTA for a +8: the held one is used, one more is bought
  const half = plan("WR", { AWR: 8 }, { held: { ota: 1 } });
  assert.deepEqual(keys(half), ["ota", "ota"]);
  assert.equal(half.cost, P("ota"));
  assert.deepEqual(half.items.map((i) => i.fromHeld), [true, false], "held first");
  assert.deepEqual(half.buy, [{ key: "ota", label: "OTA", qty: 1, price: P("ota") }]);
  // a held OTA-XL can make a bigger plan cheaper than the all-bought one
  const mixed = plan("WR", { AWR: 11 }, { held: { ota_xl: 1 } });
  assert.deepEqual(keys(mixed), ["ota", "ota_xl"]);
  assert.equal(mixed.cost, P("ota"));
  // holding nothing useful for a lineman's plan is no help
  assert.equal(plan("LT", { PBK: 4 }, { held: { ol_ota: 1 } }).cost, 0);
  assert.equal(plan("WR", { AWR: 4 }, { held: { ol_ota: 1 } }).cost, P("ota"), "OL-OTAs can't go on anyone else");
});

test("carried Extra OTA items count as held OTAs and OTA-XLs", () => {
  const store: UbItem[] = [{ id: "a", name: "OTA", price: 15000 }, { id: "b", name: "Extra OTA (3 Max Per Season)", price: null }, { id: "c", name: "Extra OTA-XL", price: null }];
  const inv: UbHeld[] = [{ itemId: "b", name: "x", quantity: 2 }, { itemId: "c", name: "x", quantity: 1 }];
  const held = heldRows(inv, store);
  const counts = heldCounts(held);
  assert.deepEqual([counts.ota, counts.ota_xl], [2, 1]);
  const p = plan("WR", { AWR: 8 }, { held: counts });
  assert.equal(p.cost, 0);
  assert.deepEqual(keys(p), ["ota", "ota"]);
  const steps = runSteps(p.items, [], held, { ota: "a" });
  assert.deepEqual(steps.steps.map((s) => [s.buy, s.ubItemId]), [[false, "b"], [false, "b"]]);
});

test("unused points are reported as leftover", () => {
  const p = plan("WR", { AWR: 2 });
  assert.equal(p.leftover, 5);
  assert.equal(p.items[0].leftover, 5);
  const q = plan("WR", { AWR: 4, TAK: 4, PUR: 4 }); // 12 points: 14 bought, 2 wasted
  assert.equal(q.items.reduce((a, i) => a + i.points, 0), 12);
  assert.equal(q.leftover, q.items.length * 7 - 12);
  assert.equal(plan("WR", {}).items.length, 0);
});

test("ratings the store can't raise are reported, not planned", () => {
  const p = plan("WR", { AWR: 4, THP: 3, Speed: 2, SPD: 1 });
  assert.deepEqual(p.notFromStore.map((n) => n.attr).sort(), ["SPD", "Speed", "THP"]);
  assert.deepEqual(sumAdd(p), { AWR: 4 });
  assert.equal(p.blockers.length, 0);
  assert.equal(plan("WR", { SPD: 2 }).items.length, 0);
});

test("the season's cap is respected", () => {
  const r = { ...ratings(), AWR: 88 };
  const s2 = planOtas({ position: "WR", ratings: r, increases: { AWR: 1 }, season: 2 }); // S2 cap 88
  assert.equal(s2.items.length, 0);
  assert.match(s2.blockers[0], /AWR.*cap of 88/);
  const s3 = planOtas({ position: "WR", ratings: r, increases: { AWR: 3 }, season: 3 }); // S3 cap 91: exactly 3
  assert.equal(s3.blockers.length, 0);
  assert.deepEqual(sumAdd(s3), { AWR: 3 });
  const over = planOtas({ position: "WR", ratings: r, increases: { AWR: 5 }, season: 3 });
  assert.match(over.blockers[0], /89|88 \+ 5 = 93/);
  assert.match(over.blockers[0], /most \+3/);
  assert.deepEqual(sumAdd(over), { AWR: 3 }, "what can be done is still planned");
  for (const [season, cap] of [[1, 85], [2, 88], [3, 91], [4, 95], [5, 99], [8, 99]]) assert.equal(otaSeasonCap(season), cap);
  const s4 = planOtas({ position: "WR", ratings: r, increases: { AWR: 7 }, season: 4 }); // S4 cap 95: 88 + 7 = 95
  assert.equal(s4.blockers.length, 0);
  assert.deepEqual(keys(s4), ["ota_xl"]);
});

test("a rating missing from the league data is a blocker", () => {
  const p = planOtas({ position: "WR", ratings: {}, increases: { AWR: 3 }, season: 3 });
  assert.equal(p.items.length, 0);
  assert.match(p.blockers[0], /AWR.*isn't in the league data/);
});

test("every OTA in a plan passes the OTA rules, and the points add up exactly (random plans)", () => {
  let seed = 12345;
  const rnd = (n: number) => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed % n; };
  const codes = ["AWR", "TAK", "PUR", "REC", "MCV", "ZCV", "PBK", "RBK"];
  for (let t = 0; t < 120; t++) {
    const pos = rnd(2) ? "LT" : "CB";
    const inc: Record<string, number> = {};
    for (let i = 0, n = 1 + rnd(4); i < n; i++) inc[codes[rnd(codes.length)]] = 1 + rnd(14);
    const held: Partial<Record<OtaKey, number>> = { ota: rnd(2), ota_xl: rnd(2), ol_ota: rnd(2) };
    const r = ratings(60);
    const p = planOtas({ position: pos, ratings: r, increases: inc, season: 5, held });
    assert.deepEqual(p.blockers, [], JSON.stringify({ pos, inc, held }));
    assert.deepEqual(sumAdd(p), inc, "delivers exactly the increases");
    for (const it of p.items) assert.deepEqual(checkOtaUse(it.key, 5, [{ playerId: "1", position: pos, ratings: r, add: it.add }]), []);
    // never worse than the all-XL plan
    const total = Object.values(inc).reduce((a, b) => a + b, 0);
    assert.ok(p.cost <= Math.ceil(total / 7) * P("ota_xl") || Math.max(...Object.values(inc)) > 7);
  }
});

test("dev trait changes become one upgrade per step, for the player's position", () => {
  const wr = planDev({ player: player("WR", 0), to: 2 });
  assert.deepEqual(wr.steps.map((s) => s.key), ["ns", "sss"]);
  assert.equal(wr.cost, P("ns") + P("sss"));
  assert.equal(wr.limited, 1, "N->S doesn't count toward the SS/XF limit");
  assert.deepEqual(planDev({ player: player("LT", 1), to: 3 }).steps.map((s) => s.key), ["sss_ol", "ssxf_ol"]);
  assert.deepEqual(planDev({ player: player("QB", 2), to: 3 }).steps.map((s) => s.key), ["ssxf_qb"]);
  assert.deepEqual(planDev({ player: player("HB", 2), to: 3 }).steps.map((s) => s.key), ["ssxf"]);
  assert.equal(planDev({ player: player("HB", 2), to: 2 }).steps.length, 0);
  const down = planDev({ player: player("HB", 2), to: 1 });
  assert.match(down.blockers[0], /can't lower/);
});

test("dev upgrades: held ones are free, and the season's SS/XF limit blocks", () => {
  const held = planDev({ player: player("WR", 0), to: 1, held: { ns: 1 } });
  assert.equal(held.cost, 0);
  assert.equal(held.steps[0].fromHeld, true);
  const two = planDev({ player: player("WR", 1), to: 3, capLeft: 1 });
  assert.equal(two.limited, 2);
  assert.match(two.blockers[0], /Only 1 SS\/XF dev upgrade is left/);
  assert.equal(planDev({ player: player("WR", 1), to: 3, capLeft: 2 }).blockers.length, 0);
  assert.match(planDev({ player: player("WR", 2), to: 3, capLeft: 0 }).blockers[0], /No SS\/XF dev upgrades are left/);
  assert.equal(planDev({ player: player("WR", 0), to: 1, capLeft: 0 }).blockers.length, 0, "N->S has no limit");
});

test("steps: held items are used where they are, the rest are bought at the store's item id; a store without an item is reported", () => {
  const p = plan("WR", { AWR: 8 }, { held: { ota: 1 } });
  const held = heldRows([{ itemId: "h1", name: "OTA", quantity: 1 }], [{ id: "h1", name: "OTA", price: 15000 }]);
  const d = planDev({ player: player("WR", 0), to: 1 });
  const r = runSteps(p.items, d.steps, held, { ota: "s1", ns: "s2" });
  assert.deepEqual(r.steps.map((s) => [s.kind, s.key, s.buy, s.ubItemId]), [["ota", "ota", false, "h1"], ["ota", "ota", true, "s1"], ["dev", "ns", true, "s2"]]);
  assert.deepEqual(r.missing, []);
  assert.deepEqual(r.steps[0].add && Object.keys(r.steps[0].add), ["AWR"]);
  assert.deepEqual(runSteps(p.items, d.steps, held, { ota: "s1" }).missing, ["N->S"]);
});

test("calculator ratings become increases: waiting uses are counted once, other ratings and lowered ones are reported", () => {
  const keys = ["awareRating", "tackleRating", "speedRating", "throwPowerRating", "pursuitRating"];
  const labels = { awareRating: "Awareness", speedRating: "Speed", throwPowerRating: "Throw Power", pursuitRating: "Pursuit", tackleRating: "Tackle" };
  // league data: AWR 70, TAK 70, SPD 80, THP 60, PUR 70. A waiting use already put AWR at 73 and TAK at 71.
  const r = increasesFromRatings({
    keys, labels, original: [70, 70, 80, 60, 70], target: [76, 70, 82, 58, 68], current: { AWR: 73, TAK: 71, PUR: 70 },
  });
  assert.deepEqual(r.increases, { AWR: 3, Speed: 2 }, "AWR 76 is 3 above the 73 it will be; Speed has no OTA code, so it goes by name");
  assert.deepEqual(r.lowered, ["Throw Power", "Pursuit"]);
  assert.equal(r.covered, 3, "3 of the 6 AWR points are already waiting; Tackle wasn't asked for");
  const plan = planOtas({ position: "LB", ratings: { AWR: 73 }, increases: r.increases, season: 3 });
  assert.deepEqual(plan.notFromStore.map((n) => n.attr), ["Speed"]);
  assert.deepEqual(sumAdd(plan), { AWR: 3 });
  // a rating the league data doesn't have is named by its code so the plan can say it is missing
  const missing = increasesFromRatings({ keys: ["awareRating"], original: [70], target: [72], current: {} });
  assert.deepEqual(missing.increases, { AWR: 2 });
});

test("start day: only one SS/XF upgrade is planned and the member is told the server decides", () => {
  const two = planDev({ player: player("WR", 1), to: 3, startDay: true, capLeft: null });
  assert.deepEqual(two.steps.map((s) => s.key), ["sss"]);
  assert.equal(two.limited, 1);
  assert.equal(two.cost, P("sss"));
  assert.match(two.warnings[0], /server decides/);
  // N->S doesn't count, so it comes with the first SS/XF one
  assert.deepEqual(planDev({ player: player("WR", 0), to: 3, startDay: true }).steps.map((s) => s.key), ["ns", "sss"]);
  // one limited step, or not a start day: nothing changes
  assert.equal(planDev({ player: player("WR", 2), to: 3, startDay: true }).warnings.length, 0);
  assert.equal(planDev({ player: player("WR", 1), to: 3 }).steps.length, 2);
});

test("a finished run is never reused; an unfinished one for the same plan keeps its request ids", () => {
  const p = plan("WR", { AWR: 8 });
  const st = runSteps(p.items, [], [], { ota: "s1" }).steps;
  const sig = runSignature(1, st);
  let n = 0;
  const mk = () => `id-${++n}`;
  const first = openRun(null, sig, st.length, mk, 1);
  assert.equal(first.ids.length, 2);
  assert.equal(new Set(first.ids.flatMap((i) => [i.buy, i.use])).size, 4, "a request id for each buy and each use");
  // a retry (nothing or only some done) is the same run: same ids, what's done is kept
  first.bought.add(0); first.done.add(0);
  assert.equal(openRun(first, sig, st.length, mk, 2), first);
  assert.equal(runFinished(first, st.length), false);
  // all done: the same plan later is a new run with new ids
  first.bought.add(1); first.done.add(1);
  assert.equal(runFinished(first, st.length), true);
  const again = openRun(first, sig, st.length, mk, 2);
  assert.notEqual(again, first);
  assert.equal(again.n, 2);
  assert.equal(again.done.size, 0);
  assert.ok(again.ids.every((i, k) => i.buy !== first.ids[k].buy && i.use !== first.ids[k].use));
  // another plan or player is a new run too
  const other = runSignature(2, st);
  assert.notEqual(openRun(again, other, st.length, mk, 3), again);
  assert.notEqual(runSignature(1, st), runSignature(1, st.slice(1)));
  assert.equal(runFinished(openRun(null, "x", 0, mk, 1), 0), false, "an empty run is never 'finished'");
});
