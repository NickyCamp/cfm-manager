// The store's catalog document: the built-in one gives today's behaviour (the expected values here are written out, not read back from
// it), the parser refuses bad documents in plain words, and a changed document changes what the rules say. Pure; all ids are made up.
import { test } from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_CATALOG } from "../src/lib/store/catalogDoc/defaults";
import { CHOICE_KEY_MAX, ITEM_KEY_MAX, parseCatalog } from "../src/lib/store/catalogDoc/parse";
import { RATING_NAMES } from "../src/lib/store/catalogDoc/codes";
import { RATING_KEYS } from "../src/lib/league/ratings";
import { devCapText } from "../src/lib/store/info";
import { parsePurchase, type LogMessage } from "../src/lib/store/parse";
import { byKey, cycleKeys, devCapKeys, limitValue, onePerSeasonKeys } from "../src/lib/store/catalogDoc/lookup";
import type { Catalog, CatalogItem, CatalogLimit, DevEffect, FixedEffect, PointsEffect } from "../src/lib/store/catalogDoc/types";
import { DEFAULT_SEASON_STARTS, ITEMS } from "../src/lib/store/items";
import { checkOtaUse, otaSeasonCap, seasonGroups, OTA_RULES, type OtaAllocation } from "../src/lib/store/rules";
import { parseUse } from "../src/lib/store/uses";
import { buyBlock, buyNeedsUses, limitErrorForUse, limitRows } from "../src/lib/store/limits";
import { applyPending, checkUse, effectSnapshot, eligiblePlayers, kindOfUse, BULKING_EFFECT, RATING_KEY, DEV_RULES, STEROID_CHOICES, STEROID_SHORT, type PlayerInfo } from "../src/lib/store/eligibility";
import { increasesFromRatings, planDev, planOtas, runSignature, runSteps, splitLeftover, usableLeftover } from "../src/lib/store/plan";
import { isCheckable, verifyUse, type PlayerSnap } from "../src/lib/store/verify";
import { buildReport, placePurchases, placeUses, type StoredPurchase, type StoredUse } from "../src/lib/store/report";

const ME = "100000000000000001";
const STARTS = DEFAULT_SEASON_STARTS; // season 3 began 2026-11-15
const NOW = new Date("2026-12-01T12:00:00.000Z"); // season 3
const player = (id: number, pos: string, dev: number, ratings: Record<string, number> = {}): PlayerInfo => ({ id, name: `Player ${id}`, pos, dev, ratings });
const roster = (...ps: PlayerInfo[]) => new Map(ps.map((p) => [p.id, p] as const));
const use = (key: string, at = "2026-11-20T12:00:00.000Z", qty = 1): StoredUse => ({ discordUserId: ME, itemKey: key, rawName: key, qty, carried: false, usedAt: at });
const bought = (key: string, at = "2026-11-20T12:00:00.000Z"): StoredPurchase => ({ discordUserId: ME, itemKey: key, rawName: key, qty: 1, amount: 1, priceMismatch: false, boughtAt: at });
const alloc = (position: string, add: Record<string, number>, ratings: Record<string, number> = { AWR: 70, PBK: 70, MCV: 70, SPD: 70, KPW: 70 }, id = "1"): OtaAllocation => ({ playerId: id, playerName: `P${id}`, position, ratings, add });

/** A copy of the built-in catalog with a change. */
function changed(edit: (c: Catalog) => void): Catalog {
  const c = structuredClone(DEFAULT_CATALOG);
  edit(c);
  return c;
}
const item = (c: Catalog, key: string): CatalogItem => byKey(c, key)!;
const effect = <E extends CatalogItem["effect"]>(c: Catalog, key: string) => item(c, key).effect as E;
/** A new, site-held item. */
const custom = (key: string, eff: CatalogItem["effect"]): CatalogItem => ({ key, label: `Custom ${key}`, group: "training", price: 1_000, enabled: true, archived: false, order: 100, holding: "site", refundable: true, effect: eff });

// ---------- the built-in document ----------

test("the built-in catalog parses clean, also after the database has reordered its keys", () => {
  const first = parseCatalog(DEFAULT_CATALOG);
  assert.ok(first.ok, first.ok ? "" : first.errors.join("\n"));
  assert.deepEqual(first.catalog, DEFAULT_CATALOG);
  assert.notEqual(first.catalog.items[0], DEFAULT_CATALOG.items[0], "a copy, not the input");
  const reorder = (x: unknown): unknown => Array.isArray(x) ? x.map(reorder)
    : x && typeof x === "object" ? Object.fromEntries(Object.keys(x).sort().reverse().map((k) => [k, reorder((x as Record<string, unknown>)[k])])) : x;
  const saved = parseCatalog(reorder(JSON.parse(JSON.stringify(DEFAULT_CATALOG))));
  assert.ok(saved.ok);
  assert.deepEqual(saved.catalog, DEFAULT_CATALOG);
  // the physical ratings keep their order in text whatever order the database hands the keys back in
  const steroidBack = checkUse("steroid", 3, { players: [{ id: 1 }] }, roster(player(1, "WR", 0)), {}, saved.catalog);
  assert.deepEqual(steroidBack, { ok: false, errors: ["Pick what the Steroid does: +1 Throw Power, or +1 to Speed, Acceleration, Agility, Change of Direction and Jumping."] });
});

test("the built-in catalog holds every original item, UnbelievaBoat-held, at today's price and group", () => {
  assert.deepEqual(DEFAULT_CATALOG.items.map((i) => [i.key, i.label, i.group, i.price]), ITEMS.map((i) => [i.key, i.label, i.group, i.price]));
  assert.ok(DEFAULT_CATALOG.items.every((i) => i.builtin && i.holding === "ub" && i.refundable && i.enabled));
  assert.deepEqual(DEFAULT_CATALOG.seasonCaps, [85, 88, 91, 95, 99]);
  assert.equal(DEFAULT_CATALOG.earlyBuyDays, 3);
  assert.equal(DEFAULT_CATALOG.otaAttributes.length, 40);
  assert.deepEqual(devCapKeys(DEFAULT_CATALOG), ["sss", "sss_ol", "ssxf", "ssxf_ol", "ssxf_qb"]);
  assert.deepEqual(onePerSeasonKeys(DEFAULT_CATALOG), ["bulking", "steroid"]);
  assert.deepEqual(cycleKeys(DEFAULT_CATALOG), ["amnesty"]);
  assert.deepEqual(ITEMS.map((i) => i.key).filter((k) => buyNeedsUses(k)), ["amnesty"]);
});

test("the constants derived from it are unchanged", () => {
  assert.deepEqual(OTA_RULES, {
    ota: { points: 7, perAttribute: 4, olOnly: false }, ota_xl: { points: 7, perAttribute: null, olOnly: false },
    ol_ota: { points: 12, perAttribute: 6, olOnly: true }, ol_ota_xl: { points: 12, perAttribute: null, olOnly: true },
  });
  assert.deepEqual(DEV_RULES, {
    ns: { from: 0, to: 1, ol: false }, ns_ol: { from: 0, to: 1, ol: true }, sss: { from: 1, to: 2, ol: false }, sss_ol: { from: 1, to: 2, ol: true },
    ssxf: { from: 2, to: 3, ol: false, qb: false }, ssxf_ol: { from: 2, to: 3, ol: true }, ssxf_qb: { from: 2, to: 3, ol: false, qb: true },
  });
  assert.deepEqual(STEROID_CHOICES, { thp: "+1 Throw Power", athletic: "+1 Speed, Acceleration, Agility, Change of Direction and Jumping" });
  assert.deepEqual(STEROID_SHORT, { thp: "+1 THP", athletic: "+1 SPD, ACC, AGI, COD, JMP" });
  assert.equal(BULKING_EFFECT, "+10 lbs, -1 SPD, +2 STR");
});

test("kinds of use and what the Madden check can see, for every item", () => {
  const kinds: Record<string, string> = {
    bulking: "physical", steroid: "physical", ns: "dev", ns_ol: "dev", sss: "dev", sss_ol: "dev", ssxf: "dev", ssxf_ol: "dev", ssxf_qb: "dev",
    ota: "ota", ota_xl: "ota", ol_ota: "ota", ol_ota_xl: "ota", rookie_name: "custom", throwing_motion: "custom", long_snapper: "custom", amnesty: "amnesty",
  };
  assert.deepEqual(Object.fromEntries(ITEMS.map((i) => [i.key, kindOfUse(i.key)])), kinds);
  for (const i of ITEMS) assert.equal(isCheckable(i.key), !["custom", "amnesty"].includes(kinds[i.key]), i.key);
  for (const k of ["other", "nope", "constructor"]) assert.equal(kindOfUse(k), null, k);
});

// ---------- today's rules ----------

test("season limits and OTA caps, seasons 1 to 6", () => {
  for (let s = 1; s <= 6; s++) {
    assert.deepEqual(seasonGroups(s), [
      { keys: ["bulking"], limit: 1, label: "Bulking Diet" },
      { keys: ["steroid"], limit: 1, label: "Steroid" },
      { keys: ["sss", "sss_ol", "ssxf", "ssxf_ol", "ssxf_qb"], limit: s, label: "SS/XF dev upgrades" },
    ]);
  }
  assert.deepEqual([1, 2, 3, 4, 5, 6].map((s) => otaSeasonCap(s)), [85, 88, 91, 95, 99, 99]);
  assert.deepEqual([0, 1, 6].map(otaSeasonCap), [85, 85, 99], "map's index is not taken for a catalog");
});

test("limit rows and limit errors", () => {
  assert.deepEqual(limitRows(STARTS, NOW, [use("steroid"), use("amnesty", "2026-09-01T00:00:00.000Z")]).rows.map((r) => [r.label, r.used, r.limit, r.scope]), [
    ["Bulking Diet", 0, 1, "season"], ["Steroid", 1, 1, "season"], ["SS/XF dev upgrades", 0, 3, "season"], ["Amnesty (per Madden cycle)", 1, 1, "cycle"],
  ]);
  assert.equal(limitErrorForUse(STARTS, NOW, [use("steroid")], "steroid"), "You've already used 1 of 1 Steroid this season (season 3).");
  assert.equal(limitErrorForUse(STARTS, NOW, [use("amnesty")], "amnesty"), "You've already used an amnesty this Madden cycle (the limit is 1).");
  assert.equal(limitErrorForUse(STARTS, NOW, [use("sss"), use("ssxf"), use("ssxf_qb")], "sss_ol"), "You've already used 3 of 3 SS/XF dev upgrades in season 3.");
  assert.equal(limitErrorForUse(STARTS, NOW, [], "steroid", 2), "Only 1 of 1 Steroid left this season (season 3), and this would use 2.");
  for (const k of ["ota", "ns", "rookie_name"]) assert.equal(limitErrorForUse(STARTS, NOW, [use(k), use(k)], k), null, k);
});

test("buying: only the amnesty is blocked, by a purchase, a use or a held one", () => {
  const no = "Only one amnesty per Madden cycle, and you've already";
  assert.equal(buyBlock("amnesty", [], [], 0), null);
  assert.equal(buyBlock("amnesty", [bought("amnesty")], [], 0), `${no} bought one.`);
  assert.equal(buyBlock("amnesty", [], [use("amnesty")], 0), `${no} used one.`);
  assert.equal(buyBlock("amnesty", [], [], 1), `${no} got one (it's in your inventory).`);
  assert.equal(buyBlock("amnesty", [bought("amnesty")], [], 1), `${no} bought one (it's in your inventory).`);
  assert.equal(buyBlock("steroid", [bought("steroid")], [use("steroid")], 3), null);
});

test("OTA checks", () => {
  assert.deepEqual(checkOtaUse("ota", 3, [alloc("WR", { AWR: 4, MCV: 3 })]), []);
  assert.deepEqual(checkOtaUse("ota", 3, [alloc("WR", { AWR: 5 })]), ["AWR (P1): +5 is over the +4 limit per attribute for OTA."]);
  assert.deepEqual(checkOtaUse("ota_xl", 3, [alloc("WR", { AWR: 7 })]), []);
  assert.deepEqual(checkOtaUse("ota_xl", 3, [alloc("WR", { AWR: 8 })]), ["OTA-XL gives 7 points; 8 were added."]);
  assert.deepEqual(checkOtaUse("ol_ota", 3, [alloc("WR", { PBK: 4 })]), ["P1 plays WR: OL-OTA is only for offensive linemen."]);
  assert.deepEqual(checkOtaUse("ol_ota", 3, [alloc("", { PBK: 4 })]), ["P1 plays an unknown position: OL-OTA is only for offensive linemen."]);
  for (const pos of ["LT", "lg", "C", "RG", "RT", "OL"]) assert.deepEqual(checkOtaUse("ol_ota", 3, [alloc(pos, { PBK: 6, AWR: 6 })]), [], pos);
  assert.deepEqual(checkOtaUse("ota", 3, [alloc("WR", { SPD: 1 })]), ["SPD (P1) can't be raised with an OTA."]);
  assert.deepEqual(checkOtaUse("ota", 1, [alloc("WR", { AWR: 4 }, { AWR: 84 })]), ["AWR (P1): 84 + 4 = 88 is over season 1's cap of 85."]);
  assert.deepEqual(checkOtaUse("ota", 1, [alloc("WR", { AWR: 4 }, { AWR: 97 })], { capped: false }), ["AWR (P1): 97 + 4 = 101 is over the highest rating there is (99)."]);
  const three = ["1", "2", "3"].map((id) => alloc("WR", { AWR: 1 }, undefined, id));
  assert.deepEqual(checkOtaUse("ota", 3, three), ["One OTA can be split across at most 2 players (this one has 3)."]);
  for (const k of ["steroid", "ns", "nope"]) assert.match(checkOtaUse(k, 3, [alloc("WR", { AWR: 1 })])[0], /isn't an OTA/);
});

test("dev upgrades: which one takes N, S and SS players at QB, on the line and elsewhere", () => {
  const want: Record<string, string[]> = { QB: ["ns", "sss", "ssxf_qb"], LT: ["ns_ol", "sss_ol", "ssxf_ol"], WR: ["ns", "sss", "ssxf"] };
  for (const [pos, keys] of Object.entries(want)) {
    for (const [dev, key] of keys.entries()) {
      const p = player(1, pos, dev);
      assert.deepEqual(ITEMS.filter((i) => kindOfUse(i.key) === "dev" && eligiblePlayers(i.key, [p]).length).map((i) => i.key), [key], `${pos} ${dev}`);
      assert.equal(checkUse(key, 3, { players: [{ id: 1 }] }, roster(p)).ok, true, `${pos} ${dev}`);
    }
    assert.deepEqual(planDev({ player: player(1, pos, 0), to: 3 }).steps.map((s) => [s.key, s.from, s.to]), keys.map((k, dev) => [k, dev, dev + 1]), pos);
  }
});

test("dev upgrade refusals keep their words", () => {
  const errors = (key: string, p: PlayerInfo) => { const r = checkUse(key, 3, { players: [{ id: p.id }] }, roster(p)); return r.ok ? [] : r.errors; };
  assert.deepEqual(errors("ns", player(1, "WR", 1)), ["Player 1 (WR) is Star; N->S is for Normal players."]);
  assert.deepEqual(errors("ns", player(1, "LT", 0)), ["Player 1 (LT) is an offensive lineman; use the (OL) version."]);
  assert.deepEqual(errors("ns_ol", player(1, "WR", 0)), ["Player 1 (WR) isn't an offensive lineman; N->S (OL) is only for offensive linemen."]);
  assert.deepEqual(errors("ssxf", player(1, "QB", 2)), ["Player 1 (QB) is a quarterback; use the (QB) version."]);
  assert.deepEqual(errors("ssxf_qb", player(1, "LT", 2)), ["Player 1 (LT) is an offensive lineman; use the (OL) version.", "Player 1 (LT) isn't a quarterback; SS->XF (QB) is only for quarterbacks."]);
});

test("fixed boosts: the Steroid needs a choice, the Bulking Diet records none", () => {
  const p = player(1, "WR", 0);
  const steroid = checkUse("steroid", 3, { players: [{ id: 1 }], choice: "athletic" }, roster(p));
  assert.ok(steroid.ok);
  assert.equal(steroid.details.choice, "athletic");
  for (const choice of [undefined, "bulk", "constructor", "__proto__"]) assert.equal(checkUse("steroid", 3, { players: [{ id: 1 }], choice }, roster(p)).ok, false, String(choice));
  const bulk = checkUse("bulking", 3, { players: [{ id: 1 }], choice: "thp" }, roster(p));
  assert.ok(bulk.ok);
  assert.equal(bulk.details.choice, undefined);
  assert.equal(checkUse("amnesty", 3, { players: [{ id: 1 }] }, roster(p)).ok, true, "no note");
  assert.equal(checkUse("rookie_name", 3, { players: [{ id: 1 }] }, roster(p)).ok, false, "needs a note");
});

test("the Madden check of a Bulking Diet looks at Strength only, not Speed or weight", () => {
  const details = { players: [{ id: "1", name: "Player 1", position: "WR" }] };
  const before = { at: "use" as const, players: { "1": { dev: 0, r: { STR: 60, SPD: 90 }, wt: 200 } } };
  const now = (r: Record<string, number>): Record<string, PlayerSnap> => ({ "1": { dev: 0, r, wt: 200 } });
  assert.deepEqual(verifyUse("bulking", details, before, 99, now({ STR: 62, SPD: 90 })), { state: "confirmed" });
  assert.deepEqual(verifyUse("bulking", details, before, 99, now({ STR: 61, SPD: 89 })), { state: "not_matched", why: ["Player 1 (WR): STR is 61, expected at least 62 (was 60, +2)"] });
  // a use made while the catalog's boost checked the weight
  const weighed = changed((c) => { effect<FixedEffect>(c, "bulking").choices[0].checkWeight = true; });
  assert.deepEqual(verifyUse("bulking", { ...details, effect: effectSnapshot("bulking", weighed) }, before, 99, now({ STR: 62 }), [], weighed), { state: "not_matched", why: ["Player 1 (WR): weight is 200 lbs, expected at least 210 (was 200, +10)"] });
});

// ---------- a changed catalog changes the results ----------

test("changed OTA numbers, caps and ratings are used", () => {
  const nine = changed((c) => { effect<PointsEffect>(c, "ota").points = 9; effect<PointsEffect>(c, "ota").perAttribute = 9; });
  assert.deepEqual(checkOtaUse("ota", 3, [alloc("WR", { AWR: 9 })], {}, nine), []);
  assert.equal(checkOtaUse("ota", 3, [alloc("WR", { AWR: 9 })]).length, 2);
  assert.deepEqual(planOtas({ position: "WR", ratings: { AWR: 70 }, increases: { AWR: 9 }, season: 3, catalog: nine }).items.map((i) => [i.key, i.points]), [["ota", 9]]);

  const caps = changed((c) => { c.seasonCaps = [70, 75]; });
  assert.equal(otaSeasonCap(1, caps), 70);
  assert.equal(otaSeasonCap(9, caps), 75);
  assert.deepEqual(checkOtaUse("ota", 1, [alloc("WR", { AWR: 1 })], {}, caps), ["AWR (P1): 70 + 1 = 71 is over season 1's cap of 70."]);
  assert.match(planOtas({ position: "WR", ratings: { AWR: 74 }, increases: { AWR: 3 }, season: 3, catalog: caps }).blockers[0], /season 3's cap of 75/);
  const wr = player(1, "WR", 0, { AWR: 68 });
  assert.equal(checkUse("ota", 1, { players: [{ id: 1, add: { AWR: 4 } }] }, roster(wr), {}, caps).ok, false);
  assert.equal(checkUse("ota", 1, { players: [{ id: 1, add: { AWR: 4 } }] }, roster(wr)).ok, true);

  const speed = changed((c) => { c.otaAttributes = ["SPD"]; });
  assert.deepEqual(checkOtaUse("ota", 3, [alloc("WR", { SPD: 2 })], {}, speed), []);
  assert.deepEqual(checkOtaUse("ota", 3, [alloc("WR", { AWR: 2 })], {}, speed), ["AWR (P1) can't be raised with an OTA."]);
  assert.deepEqual(planOtas({ position: "WR", ratings: { SPD: 70, AWR: 70 }, increases: { SPD: 2, AWR: 2 }, season: 3, catalog: speed }).notFromStore.map((n) => n.attr), ["AWR"]);

  const uncapped = changed((c) => { effect<PointsEffect>(c, "ota").seasonCap = false; });
  assert.deepEqual(checkOtaUse("ota", 1, [alloc("WR", { AWR: 4 }, { AWR: 90 })], {}, uncapped), []);
});

test("an item with its own ratings only gets those in a plan", () => {
  const own = changed((c) => { effect<PointsEffect>(c, "ota").attributes = ["AWR"]; });
  const plan = planOtas({ position: "WR", ratings: { AWR: 70, MCV: 70 }, increases: { AWR: 3, MCV: 3 }, season: 3, catalog: own });
  assert.deepEqual(plan.blockers, []);
  for (const i of plan.items) if (i.key === "ota") assert.deepEqual(Object.keys(i.add).filter((a) => a !== "AWR"), []);
  assert.equal(plan.items.reduce((a, i) => a + (i.add.MCV ?? 0), 0), 3);
});

test("prices, turned-off items and single-player OTAs in plans", () => {
  const cheapXl = changed((c) => { item(c, "ota_xl").price = 100; });
  const p = planOtas({ position: "WR", ratings: { AWR: 70 }, increases: { AWR: 4 }, season: 3, catalog: cheapXl });
  assert.deepEqual([p.items.map((i) => i.key), p.cost], [["ota_xl"], 100]);

  const off = changed((c) => { item(c, "ota_xl").enabled = false; });
  const two = planOtas({ position: "WR", ratings: { AWR: 70 }, increases: { AWR: 7 }, season: 3, catalog: off });
  assert.deepEqual(two.items.map((i) => i.key), ["ota", "ota"], "not offered for buying");
  const held = planOtas({ position: "WR", ratings: { AWR: 70 }, increases: { AWR: 7 }, season: 3, held: { ota_xl: 1 }, catalog: off });
  assert.deepEqual([held.items.map((i) => i.key), held.cost], [["ota_xl"], 0], "a held one is still used");

  const solo = changed((c) => { for (const i of c.items) if (i.effect.kind === "points") i.effect.maxPlayers = 1; });
  const a = player(1, "WR", 0, { AWR: 70 }), b = player(2, "CB", 0, { AWR: 70 });
  const base = planOtas({ position: "WR", ratings: a.ratings, increases: { AWR: 4 }, season: 3, catalog: solo });
  assert.equal(usableLeftover(base, "CB", solo), 0);
  assert.equal(usableLeftover(base, "CB"), 3);
  assert.ok(splitLeftover(base, a, b, { AWR: 1 }, 3, solo).blockers.length);
  assert.deepEqual(checkOtaUse("ota", 3, [alloc("WR", { AWR: 1 }), alloc("WR", { AWR: 1 }, undefined, "2")], {}, solo), ["One OTA can be split across at most 1 player (this one has 2)."]);
});

test("changed limits are used, in the rows, the errors, the chart and the early-buy rule", () => {
  const two = changed((c) => { c.limits.find((l) => l.id === "steroid")!.limit = 2; });
  assert.equal(limitErrorForUse(STARTS, NOW, [use("steroid")], "steroid", 1, two), null);
  assert.equal(limitErrorForUse(STARTS, NOW, [use("steroid"), use("steroid")], "steroid", 1, two), "You've already used 2 of 2 Steroid this season (season 3).");
  assert.equal(limitRows(STARTS, NOW, [], two).rows.find((r) => r.label === "Steroid")!.limit, 2);
  const members = [{ discordId: ME, name: "Tester" }], twice = [use("steroid"), use("steroid")];
  assert.equal(buildReport(3, STARTS, [], members, twice).breaches.length, 1);
  assert.deepEqual(buildReport(3, STARTS, [], members, twice, two).breaches, []);

  const amnesties = changed((c) => { c.limits.find((l) => l.id === "amnesty")!.limit = 2; });
  const when = { starts: STARTS, now: NOW };
  assert.equal(buyBlock("amnesty", [bought("amnesty")], [use("amnesty")], 0, amnesties, when), null, "one bought and used is one, not two");
  assert.equal(buyBlock("amnesty", [bought("amnesty")], [], 1, amnesties, when), null);
  assert.equal(buyBlock("amnesty", [], [use("amnesty")], 1, amnesties, when), "The amnesty limit is 2 per Madden cycle, and you've already bought or used 2.", "one used and one held");
  assert.equal(limitErrorForUse(STARTS, NOW, [use("amnesty")], "amnesty", 1, amnesties), null);
  assert.match(limitErrorForUse(STARTS, NOW, [use("amnesty"), use("amnesty")], "amnesty", 1, amnesties)!, /2 of 2 amnesty this Madden cycle/);

  // bought two days before season 3, over season 2's limit of one: moved unless the early-buy window is closed
  const early = [bought("steroid", "2026-11-01T12:00:00.000Z"), bought("steroid", "2026-11-13T12:00:00.000Z")];
  assert.deepEqual(placePurchases(STARTS, early).map((p) => p.season), [2, 3]);
  assert.deepEqual(placePurchases(STARTS, early, changed((c) => { c.earlyBuyDays = 0; })).map((p) => p.season), [2, 2]);
});

test("changed dev rules, fixed choices and custom items are used", () => {
  const anyStep = changed((c) => { c.items.push({ ...custom("c_dev_any", { kind: "dev", from: ["N", "S", "SS"], positions: null, excludePositions: ["QB"] }), label: "Dev Increase" }); });
  assert.ok(parseCatalog(anyStep).ok);
  const star = player(1, "WR", 1);
  assert.equal(checkUse("c_dev_any", 3, { players: [{ id: 1 }] }, roster(star), {}, anyStep).ok, true);
  assert.deepEqual(checkUse("c_dev_any", 3, { players: [{ id: 1 }] }, roster(player(1, "QB", 1)), {}, anyStep), { ok: false, errors: ["Player 1 (QB) is a quarterback; Dev Increase isn't for quarterbacks."] });
  assert.equal(applyPending(star, [{ itemKey: "c_dev_any", details: { players: [{ id: "1", name: "x", position: "WR" }] } }], anyStep).dev, 2);
  assert.deepEqual(planDev({ player: player(1, "WR", 0), to: 1, catalog: anyStep }).steps.map((s) => s.key), ["ns"], "a site-held item isn't planned");

  const qbOnly = changed((c) => { effect<DevEffect>(c, "ns").positions = ["QB"]; });
  assert.equal(checkUse("ns", 3, { players: [{ id: 1 }] }, roster(player(1, "WR", 0)), {}, qbOnly).ok, false);
  assert.equal(planDev({ player: player(1, "WR", 0), to: 1, catalog: qbOnly }).steps.length, 0);

  const legs = changed((c) => {
    c.items.push(custom("c_legs", { kind: "fixed", choices: [{ key: "a", label: "Jump", add: { JMP: 3 } }, { key: "b", label: "Kick", add: { STR: 1 }, weight: 5 }] }));
    c.items.push(custom("c_shout", { kind: "manual", text: "A shout-out", note: true }));
  });
  assert.ok(parseCatalog(legs).ok);
  assert.equal(kindOfUse("c_legs", legs), "physical");
  assert.equal(kindOfUse("c_shout", legs), "custom");
  assert.equal(isCheckable("c_legs", legs), true);
  assert.equal(isCheckable("c_shout", legs), false);
  const picked = checkUse("c_legs", 3, { players: [{ id: 1 }], choice: "b" }, roster(star), {}, legs);
  assert.ok(picked.ok);
  assert.equal(picked.details.choice, "b");
  const before = { at: "use" as const, players: { "1": { dev: 1, r: { STR: 60, JMP: 80 } } } };
  assert.deepEqual(verifyUse("c_legs", picked.details, before, 99, { "1": { dev: 1, r: { STR: 61, JMP: 80 } } }, [], legs), { state: "confirmed" });
});

// ---------- the parser ----------

test("the parser refuses bad documents and says why", () => {
  // the document is edited as raw JSON, so it can be given what the types forbid
  type Raw = any; // eslint-disable-line @typescript-eslint/no-explicit-any
  const at = (c: Raw, key: string) => c.items.find((i: Raw) => i.key === key);
  const added = (eff: unknown, extra: object = {}) => (c: Raw) => { c.items.push({ ...custom("c_extra", { kind: "manual", text: "x", note: true }), effect: eff, ...extra }); };
  const cases: [string, (c: Raw) => void, RegExp][] = [
    ["duplicate item key", (c) => { c.items.push(structuredClone(c.items[0])); }, /the key "bulking" is used twice/],
    ["duplicate group", (c) => { c.groups.push({ key: "cap", label: "Cap again" }); }, /the key "cap" is used twice/],
    ["duplicate limit", (c) => { c.limits.push({ ...c.limits[0] }); }, /the key "bulking" is used twice/],
    ["key format", added({ kind: "manual", text: "x" }, { key: "Big Boost" }), /the key "Big Boost" isn't allowed/],
    ["prototype key", added({ kind: "manual", text: "x" }, { key: "constructor" }), /isn't allowed/],
    ["reserved key", added({ kind: "manual", text: "x" }, { key: "other" }), /taken by the store itself/],
    ["long key", added({ kind: "manual", text: "x" }, { key: "x".repeat(17) }), /at most 16/],
    ["long choice key", (c) => { at(c, "steroid").effect.choices[0].key = "x".repeat(13); }, /at most 12/],
    ["negative price", (c) => { at(c, "ota").price = -1; }, /Item "OTA": price must be a whole number from 0/],
    ["fractional price", (c) => { at(c, "ota").price = 1.5; }, /price must be a whole number/],
    ["price as text", (c) => { at(c, "ota").price = "100"; }, /price must be a whole number/],
    ["no name", (c) => { at(c, "ota").label = " "; }, /the name is missing/],
    ["unknown group", (c) => { at(c, "ota").group = "nope"; }, /there is no group "nope"/],
    ["unknown limit key", (c) => { c.limits[0].keys = ["nope"]; }, /Limit "Bulking Diet": there is no item "nope"/],
    ["empty limit keys", (c) => { c.limits[0].keys = []; }, /pick at least one item for it/],
    ["duplicate limit key", (c) => { c.limits[0].keys = ["bulking", "bulking"]; }, /item bulking is listed twice/],
    ["season list with zero", (c) => { c.limits[0].limit = [1, 0]; }, /season 2's limit must be a whole number from 1/],
    ["season list with a fraction", (c) => { c.limits[0].limit = [1.5]; }, /season 1's limit must be a whole number/],
    ["empty season list", (c) => { c.limits[0].limit = []; }, /list of seasons needs at least 1/],
    ["limit as text", (c) => { c.limits[0].limit = "lots"; }, /the limit must be a whole number/],
    ["limit counts", (c) => { c.limits[0].counts = "held"; }, /counts uses, purchases or both/],
    ["carryback not a flag", (c) => { c.startDayCarryback = "yes"; }, /startDayCarryback must be true or false/],
    ["cycle start not a date", (c) => { c.cycleStart = "soon"; }, /"soon" isn't a date/],
    ["archived not a flag", (c) => { at(c, "ota").archived = 1; }, /archived must be true or false/],
    ["limit of zero", (c) => { c.limits[0].limit = 0; }, /the limit must be a whole number from 1/],
    ["limit scope", (c) => { c.limits[0].scope = "week"; }, /per season, per cycle or ever/],
    ["unknown OTA rating", (c) => { c.otaAttributes.push("XYZ"); }, /"XYZ" isn't a (known )?rating code/],
    ["unknown boost rating", (c) => { at(c, "steroid").effect.choices[0].add = { XYZ: 1 }; }, /"XYZ" isn't a (known )?rating code/],
    ["boost of zero", (c) => { at(c, "steroid").effect.choices[0].add = { THP: 0 }; }, /not 0/],
    ["boost of nothing", (c) => { at(c, "steroid").effect.choices[0].add = {}; }, /changes nothing/],
    ["no choices", (c) => { at(c, "steroid").effect.choices = []; }, /choices needs at least 1/],
    ["duplicate choice", (c) => { at(c, "steroid").effect.choices[1].key = "thp"; }, /the key "thp" is used twice/],
    ["too many points", (c) => { at(c, "ota").effect.points = 500; }, /points must be a whole number from 1 to 99/],
    ["no points", (c) => { at(c, "ota").effect.points = 0; }, /points must be a whole number/],
    ["eleven players", (c) => { at(c, "ota").effect.maxPlayers = 11; }, /from 1 to 10/],
    ["no players", (c) => { at(c, "ota").effect.maxPlayers = 0; }, /from 1 to 10/],
    ["cap too high", (c) => { c.seasonCaps = [85, 120]; }, /season 2's cap must be a whole number from 1 to 99/],
    ["caps going down", (c) => { c.seasonCaps = [90, 85]; }, /season 2's cap \(85\) is lower than season 1's \(90\)/],
    ["no caps", (c) => { c.seasonCaps = []; }, /needs at least 1/],
    ["unknown position", (c) => { at(c, "ns").effect.positions = ["XX"]; }, /"XX" isn't a known position/],
    ["empty positions", (c) => { at(c, "ns").effect.positions = []; }, /positions needs at least 1/],
    ["positions all excluded", (c) => { at(c, "ssxf_qb").effect.excludePositions = ["QB"]; }, /also excluded/],
    ["unknown dev step", (c) => { at(c, "ns").effect.from = ["XF"]; }, /"XF" isn't a known dev step/],
    ["unknown effect", added({ kind: "magic" }), /"magic" isn't a kind of effect/],
    ["no effect", added(undefined), /say what the item does/],
    ["manual without text", added({ kind: "manual", text: "" }), /what the admin does is missing/],
    ["unknown setting", (c) => { at(c, "ota").pirce = 5; }, /"pirce" isn't a setting/],
    ["early buys", (c) => { c.earlyBuyDays = -1; }, /Early buys: the number of days/],
    ["not a flag", (c) => { at(c, "ota").enabled = "yes"; }, /enabled must be true or false/],
    ["limit on a deleted item", (c) => { c.items = c.items.filter((i: Raw) => i.key !== "steroid"); }, /there is no item "steroid"/],
    ["original moved to the site", (c) => { at(c, "ota").holding = "site"; }, /stays built-in and held in UnbelievaBoat/],
    ["new item in UnbelievaBoat", added({ kind: "manual", text: "x" }, { holding: "ub" }), /held on the site/],
    ["new item as built-in", added({ kind: "manual", text: "x" }, { builtin: true }), /held on the site/],
  ];
  for (const [name, edit, message] of cases) {
    const doc = structuredClone(DEFAULT_CATALOG);
    edit(doc);
    const r = parseCatalog(doc);
    assert.equal(r.ok, false, name);
    if (!r.ok) assert.ok(r.errors.some((e) => message.test(e)), `${name}: ${r.errors.join(" | ")}`);
  }
  for (const junk of [null, undefined, 3, "x", [], {}]) {
    const r = parseCatalog(junk);
    assert.ok(!r.ok && r.errors.length, JSON.stringify(junk));
  }
});

// ---------- what a changed catalog must not get wrong ----------

/** A limit, by default on uses and per season. */
const limit = (keys: string[], n: CatalogLimit["limit"], extra: Partial<CatalogLimit> = {}): CatalogLimit => ({ id: keys.join("_"), label: "Test limit", keys, scope: "season", counts: "uses", limit: n, ...extra });
const withLimits = (...limits: CatalogLimit[]) => changed((c) => { c.limits = limits; });
const START3 = "2026-11-15T12:00:00.000Z"; // season 3's first day
const snap = (r: Record<string, number>, wt?: number): PlayerSnap => ({ dev: 0, r, ...(wt ? { wt } : {}) });
const one = { id: "1", name: "Player 1", position: "WR" };

test("a dev limit with a number, not the season's, still caps the plan and the start day", () => {
  const two = changed((c) => { c.limits.find((l) => l.id === "dev_ssxf")!.limit = 2; });
  const p = player(1, "WR", 1);
  assert.match(planDev({ player: p, to: 3, capLeft: 0, catalog: two }).blockers[0], /No SS\/XF dev upgrades are left this season/);
  const { rows } = limitRows(STARTS, NOW, [use("sss"), use("ssxf")], two);
  assert.deepEqual(planDev({ player: p, to: 3, limits: rows, catalog: two }).blockers, ["No SS/XF dev upgrades are left this season."]);
  assert.deepEqual(planDev({ player: p, to: 3, limits: limitRows(STARTS, NOW, [use("sss")], two).rows, catalog: two }).blockers, ["Only 1 SS/XF dev upgrade is left this season, and this needs 2."]);
  assert.equal(planDev({ player: p, to: 3, startDay: true, limits: rows, catalog: two }).steps.length, 1);
  // the built-in rows give the built-in words
  assert.deepEqual(planDev({ player: p, to: 3, limits: limitRows(STARTS, NOW, [use("sss"), use("ssxf")]).rows }).blockers, ["Only 1 SS/XF dev upgrade is left this season, and this needs 2."]);
  // a limit that isn't per season is judged on a start day too
  const ever = withLimits(limit(["sss", "ssxf"], 1, { scope: "ever", label: "Big upgrades" }));
  assert.deepEqual(planDev({ player: p, to: 3, startDay: true, limits: limitRows(STARTS, NOW, [], ever).rows, catalog: ever }).blockers, ["Only 1 Big upgrade is left ever, and this needs 2."]);
});

test("the SS/XF limit is found by what it holds, whatever its number", () => {
  const two = changed((c) => { const l = c.limits.find((x) => x.id === "dev_ssxf")!; l.keys = [...l.keys]; l.limit = 2; l.id = "devs"; });
  assert.equal(devCapText(3, two), "S3: 2 per season");
  assert.equal(devCapText(0, two), "2 per season");
  assert.equal(devCapText(3, withLimits()), "No limit");
});

test("overlapping limits: a unit moves back a season only when every limit on it has room", () => {
  const both = withLimits(limit(["steroid"], 1), limit(["bulking", "steroid"], 2));
  const uses = [use("steroid", "2026-10-10T12:00:00.000Z"), use("steroid", START3)];
  assert.deepEqual(placeUses(STARTS, uses, both).map((u) => u.season), [2, 3], "Steroid is full in season 2, whatever the pair has left");
  const buys = [bought("steroid", "2026-10-10T12:00:00.000Z"), bought("steroid", START3)];
  assert.deepEqual(placePurchases(STARTS, buys, both).map((p) => p.season), [2, 3]);
  assert.deepEqual(placeUses(STARTS, [use("steroid", "2026-10-10T12:00:00.000Z"), use("bulking", START3)], both).map((u) => u.season), [2, 2], "room in both");
  // the pair is full: the diet stays in the new season although it has room of its own
  const pair = withLimits(limit(["bulking"], 3), limit(["bulking", "steroid"], 1));
  assert.deepEqual(placeUses(STARTS, [use("steroid", "2026-10-10T12:00:00.000Z"), use("bulking", START3)], pair).map((u) => u.season), [2, 3]);
});

test("every rating code a catalog may name has its synced rating", () => {
  assert.deepEqual(Object.keys(RATING_KEY).sort(), Object.keys(RATING_NAMES).sort());
  for (const [code, key] of Object.entries(RATING_KEY)) assert.ok((RATING_KEYS as readonly string[]).includes(key), code);
  const speed = changed((c) => { c.otaAttributes = ["SPD"]; });
  const plan = increasesFromRatings({ keys: ["speedRating"], target: [72], original: [70], current: { speedRating: 70 }, labels: { speedRating: "Speed" }, catalog: speed });
  assert.deepEqual(plan.increases, { SPD: 2 });
  const usual = increasesFromRatings({ keys: ["speedRating"], target: [72], original: [70], current: { speedRating: 70 }, labels: { speedRating: "Speed" } });
  assert.deepEqual(usual.increases, { Speed: 2 }, "no built-in OTA raises it");
});

test("an OTA without a season cap isn't held by one that has it", () => {
  const xl = changed((c) => { effect<PointsEffect>(c, "ota_xl").seasonCap = false; });
  const plan = (now: number, pts: number) => planOtas({ position: "WR", ratings: { AWR: now }, increases: { AWR: pts }, season: 1, catalog: xl });
  const mixed = plan(80, 11);
  assert.deepEqual(mixed.blockers, []);
  assert.deepEqual(mixed.items.map((i) => [i.key, i.add.AWR]), [["ota", 4], ["ota_xl", 7]], "the capped one first");
  assert.deepEqual(plan(84, 11).items.map((i) => i.key), ["ota_xl", "ota_xl"], "the capped one has room for 1 only");
  assert.match(plan(97, 4).blockers[0], /highest rating|99/);
  // the leftover goes past the cap on the uncapped one only
  const a = player(1, "WR", 0, { AWR: 70 }), b = player(2, "WR", 0, { AWR: 90 });
  const base = planOtas({ position: "WR", ratings: a.ratings, increases: { AWR: 5 }, season: 1, catalog: xl, held: { ota_xl: 1 } });
  assert.equal(base.items[0].key, "ota_xl");
  const split = splitLeftover(base, a, b, { AWR: 2 }, 1, xl);
  assert.deepEqual(split.blockers, []);
  assert.deepEqual(split.items[0].second!.add, { AWR: 2 });
  const capped = splitLeftover(planOtas({ position: "WR", ratings: a.ratings, increases: { AWR: 4 }, season: 1, catalog: xl }), a, b, { AWR: 1 }, 1, xl);
  assert.match(capped.blockers[0], /season 1's cap of 85/);
});

test("a boost of weight alone is checked", () => {
  const bulk = changed((c) => { c.items.push(custom("c_mass", { kind: "fixed", choices: [{ key: "a", label: "+10 lbs", add: {}, weight: 10, checkWeight: true }] })); });
  assert.ok(parseCatalog(bulk).ok);
  const details = { players: [one] }, before = { at: "use" as const, players: { "1": snap({}, 200) } };
  assert.deepEqual(verifyUse("c_mass", details, before, 99, { "1": snap({}, 210) }, [], bulk), { state: "confirmed" });
  assert.deepEqual(verifyUse("c_mass", details, before, 99, { "1": snap({}, 201) }, [], bulk), { state: "not_matched", why: ["Player 1 (WR): weight is 201 lbs, expected at least 210 (was 200, +10)"] });
  assert.deepEqual(verifyUse("c_mass", details, before, 99, { "1": snap({}) }, [], bulk), { state: "cant_check", why: "Player 1 (WR): no weight to compare" });
});

test("the longest keys still fit a Discord button id", () => {
  const id = "9".repeat(20), rid = "a".repeat(32), key = "k".repeat(ITEM_KEY_MAX), pid = "9".repeat(10), choice = "c".repeat(CHOICE_KEY_MAX);
  for (const button of [`su|${id}|${rid}|${key}|${pid}|${choice}`, `su|${id}|${rid}|${key}|${pid}|-|${pid}`, `sr|${id}|${rid}|${key}|${"9".repeat(11)}`]) assert.ok(button.length <= 100, `${button.length}`);
  for (const i of ITEMS) assert.ok(i.key.length <= ITEM_KEY_MAX, i.key);
});

test("waiting fixed boosts count against the caps", () => {
  const p = player(1, "WR", 0, { AWR: 80, STR: 60, SPD: 90, JMP: 99 });
  const aware = changed((c) => { c.items.push(custom("c_aware", { kind: "fixed", choices: [{ key: "a", label: "+3 Awareness", add: { AWR: 3 } }] })); });
  const after = applyPending(p, [{ itemKey: "c_aware", details: { players: [one] } }], aware);
  assert.equal(after.ratings.AWR, 83);
  assert.equal(checkUse("ota", 1, { players: [{ id: 1, add: { AWR: 4 } }] }, roster(after), {}, aware).ok, false, "83 + 4 is over 85");
  const built = applyPending(p, [{ itemKey: "bulking", details: { players: [one] } }, { itemKey: "steroid", details: { players: [one], choice: "athletic" } }]);
  assert.deepEqual([built.ratings.STR, built.ratings.SPD, built.ratings.JMP], [62, 90, 99]);
  const special = applyPending(p, [{ itemKey: "special:mini_or_bulk", details: { players: [one], units: { mini: 0, bulk: 2 } }, grant: true }]);
  assert.equal(special.ratings.STR, 64);
});

test("a use keeps the effect it was made with", () => {
  const snapshot = effectSnapshot("steroid")!;
  assert.deepEqual(snapshot, byKey(DEFAULT_CATALOG, "steroid")!.effect);
  assert.notEqual(snapshot, byKey(DEFAULT_CATALOG, "steroid")!.effect, "a copy");
  assert.equal(effectSnapshot("nope"), undefined);
  const aware: CatalogItem["effect"] = { kind: "fixed", choices: [{ key: "a", label: "+3 Awareness", add: { AWR: 3 } }] };
  const details = { players: [one], effect: aware };
  const later = changed((c) => { c.items.push(custom("c_aware", { kind: "manual", text: "gone", note: false })); });
  const before = { at: "use" as const, players: { "1": snap({ AWR: 70 }) } };
  for (const catalog of [later, DEFAULT_CATALOG]) {
    assert.equal(isCheckable("c_aware", catalog, details), true);
    assert.deepEqual(verifyUse("c_aware", details, before, 99, { "1": snap({ AWR: 73 }) }, [], catalog), { state: "confirmed" });
    assert.equal(applyPending(player(1, "WR", 0, { AWR: 70 }), [{ itemKey: "c_aware", details }], catalog).ratings.AWR, 73);
  }
  // without one, the catalog now; an original deleted since is read as built in
  const gone = changed((c) => { c.items = c.items.filter((i) => i.key !== "ns"); });
  assert.equal(applyPending(player(1, "WR", 0), [{ itemKey: "ns", details: { players: [one] } }], gone).dev, 1);
});

test("a document without one of the items falls over nowhere; originals are archived, not removed", () => {
  const without = changed((c) => {
    c.items = c.items.filter((i) => i.key !== "steroid");
    c.limits = c.limits.filter((l) => l.id !== "steroid");
    byKey(c, "rookie_name")!.effect = { kind: "fixed", choices: [{ key: "a", label: "Name", add: { AWR: 1 } }] };
  });
  assert.ok(!parseCatalog(without).ok);
  assert.ok(!parseCatalog(changed((c) => { c.items = []; c.limits = []; })).ok);
  assert.ok(parseCatalog(changed((c) => { c.items.forEach((i) => { i.archived = true; }); })).ok);
  assert.equal(kindOfUse("steroid", without), null);
  assert.equal(buyBlock("steroid", [], [], 0, without, { starts: STARTS, now: NOW }), "steroid is no longer sold.");
  assert.equal(limitErrorForUse(STARTS, NOW, [use("steroid")], "steroid", 1, without), null);
  assert.equal(checkUse("steroid", 3, { players: [{ id: 1 }] }, roster(player(1, "WR", 0)), {}, without).ok, false);
  assert.deepEqual(eligiblePlayers("steroid", [player(1, "WR", 0)], without), []);
  assert.equal(checkOtaUse("steroid", 3, [alloc("WR", { AWR: 1 })], {}, without).length, 1);
  const raw = (k: string, rawName: string) => ({ ...bought(k), rawName });
  const report = buildReport(3, STARTS, [raw("steroid", "Steroid (max 1 per season)")], [{ discordId: ME, name: "Tester" }], [use("bulking")], without);
  assert.deepEqual(report.rows[0].held, { steroid: 1 });
  assert.equal(buildReport(3, STARTS, [raw("steroid", "Old Steroid")], [{ discordId: ME, name: "Tester" }], [], changed((c) => { c.items = c.items.filter((i) => i.key !== "steroid"); c.limits = []; c.earlyBuyDays = 30; })).rows.length, 1);
  const moved = buildReport(3, STARTS, [raw("gone_item", "Gone Item")].map((p) => ({ ...p, boughtAt: START3 })), [{ discordId: ME, name: "Tester" }], [], withLimits(limit(["ota"], 1)));
  assert.equal(moved.rows[0].held!.gone_item, 1);

  const put = changed((c) => { byKey(c, "ota_xl")!.archived = true; byKey(c, "ssxf")!.archived = true; });
  assert.ok(parseCatalog(put).ok);
  assert.equal(buyBlock("ota_xl", [], [], 0, put, { starts: STARTS, now: NOW }), "OTA-XL is no longer sold.");
  const plan = planOtas({ position: "WR", ratings: { AWR: 70 }, increases: { AWR: 7 }, season: 3, held: { ota_xl: 1 }, catalog: put });
  assert.deepEqual(plan.items.map((i) => i.key), ["ota", "ota"]);
  assert.equal(planDev({ player: player(1, "WR", 2), to: 3, held: { ssxf: 1 }, catalog: put }).steps.length, 0);
  assert.equal(checkUse("ota_xl", 3, { players: [{ id: 1, add: { AWR: 7 } }] }, roster(player(1, "WR", 0, { AWR: 70 })), {}, put).ok, true, "a held one is still used");
  assert.equal(kindOfUse("ssxf", put), "dev");
});

test("an OTA can be shared by as many players as the catalog says", () => {
  const three = changed((c) => { effect<PointsEffect>(c, "ota_xl").maxPlayers = 3; effect<PointsEffect>(c, "ota").maxPlayers = 10; });
  assert.ok(parseCatalog(three).ok);
  const ps = [1, 2, 3, 4].map((id) => player(id, "WR", 0, { AWR: 70, MCV: 70 }));
  assert.deepEqual(checkOtaUse("ota_xl", 3, ["1", "2", "3"].map((id) => alloc("WR", { AWR: 1 }, undefined, id)), {}, three), []);
  const base = planOtas({ position: "WR", ratings: ps[0].ratings, increases: { AWR: 2 }, season: 3, held: { ota_xl: 1 }, catalog: three });
  const second = splitLeftover(base, ps[0], ps[1], { AWR: 2 }, 3, three);
  assert.equal(usableLeftover(second, "WR", three), 3);
  const third = splitLeftover(second, ps[0], ps[2], { MCV: 2 }, 3, three);
  assert.deepEqual(third.blockers, []);
  assert.deepEqual([third.items[0].second!.id, third.items[0].more!.map((m) => [m.id, m.add])], [2, [[3, { MCV: 2 }]]]);
  assert.equal(third.leftover, 1);
  assert.equal(usableLeftover(third, "WR", three), 0, "three is the most");
  assert.ok(splitLeftover(third, ps[0], ps[3], { AWR: 1 }, 3, three).blockers.length);
  assert.ok(splitLeftover(third, ps[0], ps[2], { AWR: 1 }, 3, three).blockers.length, "already in");
  const { steps } = runSteps(third.items, [], [], { ota_xl: "77" });
  assert.deepEqual([steps[0].second!.id, steps[0].more!.map((m) => m.id)], [2, [3]]);
  assert.notEqual(runSignature(1, steps), runSignature(1, steps.map((x) => ({ ...x, more: undefined }))), "the third player is part of what is confirmed");
});

test("the log is read at the catalog's prices and names", () => {
  const buy = (item: string, amount: string): LogMessage => ({ id: "1", timestamp: "2026-12-01T12:00:00.000Z", author: { bot: true }, embeds: [{ author: { name: "Balance updated" }, description: `**User:** <@${ME}>\n**Amount:** Cash: \`${amount}\`\n**Reason:** buy item (${item})` }] });
  const dearer = changed((c) => { byKey(c, "ota")!.price = 20_000; byKey(c, "steroid")!.label = "Power Pack"; });
  assert.equal(parsePurchase(buy("OTA", "-60,000"), dearer)!.qty, 3);
  assert.equal(parsePurchase(buy("OTA", "-60,000"))!.qty, 4);
  assert.deepEqual([parsePurchase(buy("Power Pack", "-40,000"), dearer)!.itemKey, parsePurchase(buy("Power Pack", "-40,000"))!.itemKey], ["steroid", "other"]);
  assert.equal(parsePurchase(buy("Steroid (max 1 per season)", "-40,000"), dearer)!.itemKey, "steroid", "the old name still counts");
  assert.equal(parsePurchase(buy("Amnesty 50%", "-42,500"), dearer)!.priceMismatch, false, "an old name keeps its price rule");
  assert.equal([buy("OTA", "-60,000")].map(parsePurchase)[0]!.qty, 4, "still usable in map");
  const used = { id: "2", timestamp: "2026-12-01T12:00:00.000Z", author: { bot: true }, interaction: { user: { id: ME } }, content: "You have used 1 Power Pack" };
  assert.equal(parseUse(used, dearer)!.itemKey, "steroid");
});

// ---------- the limits themselves ----------

test("a limit's number per season", () => {
  assert.deepEqual([1, 2, 3, 4, 5, 9].map((s) => limitValue([1, 1, 2, 3], s)), [1, 1, 2, 3, 3, 3]);
  assert.equal(limitValue([2, 3], 0), 2);
  const listed = withLimits(limit(["steroid"], [1, 1, 2]));
  assert.ok(parseCatalog(listed).ok);
  assert.equal(seasonGroups(3, listed)[0].limit, 2);
  assert.equal(limitErrorForUse(STARTS, NOW, [use("steroid")], "steroid", 1, listed), null);
  assert.ok(limitErrorForUse(STARTS, NOW, [use("steroid"), use("steroid")], "steroid", 1, listed));
  assert.equal(limitRows(STARTS, NOW, [], listed).rows[0].limit, 2);
});

test("a limit that never resets, and one per Madden cycle", () => {
  const ever = withLimits(limit(["steroid"], 1, { scope: "ever", label: "Steroid" }));
  assert.ok(parseCatalog(ever).ok);
  const old = [use("steroid", "2026-09-01T12:00:00.000Z")];
  assert.equal(limitErrorForUse(STARTS, NOW, old, "steroid", 1, ever), "You've already used a steroid (the limit is 1, ever).");
  assert.deepEqual(limitRows(STARTS, NOW, old, ever).rows.map((r) => [r.label, r.used, r.scope]), [["Steroid (ever)", 1, "ever"]]);
  assert.match(buildReport(3, STARTS, [], [{ discordId: ME, name: "Tester" }], [...old, use("steroid")], ever).breaches[0], /2 x Steroid used in all \(S1: 1, S3: 1; max 1 ever\)/);
  // a new cycle starts a cycle limit over, not an "ever" one
  const next = changed((c) => { c.cycleStart = "2026-10-01T00:00:00.000Z"; c.limits = [limit(["steroid"], 1, { scope: "cycle" })]; });
  assert.ok(parseCatalog(next).ok);
  assert.equal(limitErrorForUse(STARTS, NOW, old, "steroid", 1, next), null);
  assert.ok(limitErrorForUse(STARTS, NOW, [use("steroid")], "steroid", 1, next));
  assert.equal(limitErrorForUse(STARTS, NOW, old, "steroid", 1, changed((c) => { c.cycleStart = next.cycleStart; c.limits = ever.limits; }))!.length > 0, true);
});

test("a limit on purchases", () => {
  const buys = withLimits(limit(["steroid"], 1, { counts: "purchases", label: "Steroid" }));
  const when = { starts: STARTS, now: NOW };
  assert.equal(buyBlock("steroid", [bought("steroid")], [], 0, buys, when), "Only one steroid per season, and you've already bought one.");
  assert.equal(buyBlock("steroid", [], [use("steroid")], 3, buys, when), null, "only what was bought counts");
  assert.equal(buyBlock("steroid", [bought("steroid", "2026-10-10T12:00:00.000Z")], [], 1, buys, when), null, "last season's doesn't count");
  assert.equal(limitErrorForUse(STARTS, NOW, [use("steroid")], "steroid", 1, buys), null, "uses aren't limited");
  assert.equal(buyNeedsUses("steroid", buys), false);
  assert.deepEqual(limitRows(STARTS, NOW, [], buys).rows, []);
  assert.deepEqual(limitRows(STARTS, NOW, [], buys, [bought("steroid")]).rows.map((r) => [r.used, r.limit, r.counts]), [[1, 1, "purchases"]]);
  assert.match(buildReport(3, STARTS, [bought("steroid"), bought("steroid")], [{ discordId: ME, name: "Tester" }], [use("steroid")], buys).breaches[0], /2 x Steroid bought in season 3/);
});

test("a limit on both: bought, used or held", () => {
  const both = withLimits(limit(["sss", "ssxf"], 2, { counts: "both", label: "Big upgrades" }));
  const when = { starts: STARTS, now: NOW };
  assert.equal(buyNeedsUses("ssxf", both), true);
  assert.equal(buyNeedsUses("amnesty", both), false, "the amnesty's block comes from its limit, not from its name");
  assert.equal(buyBlock("amnesty", [bought("amnesty")], [], 0, both, when), null);
  assert.equal(buyBlock("sss", [bought("sss")], [], { sss: 1 }, both, when), null);
  assert.equal(buyBlock("sss", [], [], { sss: 1, ssxf: 1 }, both, when), "The big upgrades limit is 2 per season, and you've already bought or used 2.");
  assert.ok(buyBlock("sss", [], [use("ssxf"), use("sss")], 0, both, when));
  assert.ok(limitErrorForUse(STARTS, NOW, [use("sss"), use("ssxf")], "sss", 1, both));
  const perUse = changed((c) => { c.limits.find((l) => l.id === "amnesty")!.counts = "uses"; });
  assert.equal(buyBlock("amnesty", [bought("amnesty")], [use("amnesty")], 1, perUse, when), null);
});

test("start-day carry-back can be turned off", () => {
  const off = changed((c) => { c.startDayCarryback = false; });
  assert.ok(parseCatalog(off).ok);
  const uses = [use("steroid", START3)];
  assert.equal(placeUses(STARTS, uses)[0].season, 2);
  assert.equal(placeUses(STARTS, uses, off)[0].season, 3);
  assert.equal(placePurchases(STARTS, [bought("steroid", START3)], off)[0].season, 3);
  assert.equal(planDev({ player: player(1, "WR", 1), to: 3, startDay: true, catalog: off }).steps.length, 2);
  assert.equal(planDev({ player: player(1, "WR", 1), to: 3, startDay: true }).steps.length, 1);
});

// ---------- the planners, the effect of older uses, and how a limit reads ----------

test("the OTA plan stays under every limit holding an OTA", () => {
  const plain = (limits: CatalogLimit[], now = NOW, uses: StoredUse[] = [], extra: { held?: Record<string, number>; increases?: Record<string, number> } = {}, bought_?: StoredPurchase[]) => {
    const catalog = withLimits(...limits);
    return planOtas({ position: "WR", ratings: { AWR: 70, MCV: 70 }, increases: extra.increases ?? { AWR: 8 }, season: 3, held: extra.held, limits: limitRows(STARTS, now, uses, catalog, bought_).rows, catalog });
  };
  const keys = (p: ReturnType<typeof plain>) => p.items.map((i) => i.key);
  assert.deepEqual(keys(plain([])), ["ota", "ota"]);
  const one_ = plain([limit(["ota"], 1)]);
  assert.deepEqual([keys(one_), one_.blockers], [["ota", "ota_xl"], []]);
  // "season" (3 in season 3, two used), a list, and a limit that never resets
  assert.deepEqual(keys(plain([limit(["ota"], "season")], NOW, [use("ota"), use("ota")])), ["ota", "ota_xl"]);
  assert.deepEqual(keys(plain([limit(["ota"], [2, 2, 1])])), ["ota", "ota_xl"]);
  assert.deepEqual(keys(plain([limit(["ota"], 1, { scope: "ever" })], NOW, [use("ota", "2026-09-01T12:00:00.000Z")])), ["ota_xl", "ota_xl"]);
  // shared by both kinds: nothing fits, and the reason is said
  const none = plain([limit(["ota", "ota_xl"], 1)]);
  assert.deepEqual([none.items, none.buy, none.blockers], [[], [], ["Only 1 Test limit is left this season, and this needs 2."]]);
  assert.deepEqual(plain([limit(["ota", "ota_xl"], 1, { scope: "cycle" })], NOW, [use("ota")]).blockers, ["No Test limit is left this Madden cycle."]);
  // on purchases: held ones don't count
  const buys = [limit(["ota", "ota_xl"], 1, { counts: "purchases" })];
  assert.deepEqual(keys(plain(buys, NOW, [], { held: { ota: 1 } }, [])), ["ota", "ota"], "one held, one bought");
  assert.match(plain(buys, NOW, [], {}, [bought("ota")]).blockers[0], /No Test limit is left this season/);
  // on both: what is held fills it for buying, not for using
  const both = [limit(["ota", "ota_xl"], 2, { counts: "both" })];
  assert.deepEqual(keys(plain(both, NOW, [], { held: { ota: 2 } })), ["ota", "ota"]);
  assert.deepEqual(plain(both, NOW, [], { held: { ota: 1 }, increases: { AWR: 8 } }).items.map((i) => i.fromHeld), [true, false]);
  assert.match(plain(both, NOW, [use("ota")], { held: { ota: 1 } }).blockers[0], /Only 1 Test limit is left this season, and this needs 2/);
});

test("a use saved before effects were stored goes by the built-in rules", () => {
  const stronger = changed((c) => { effect<FixedEffect>(c, "bulking").choices[0].add = { SPD: -1, STR: 3 }; });
  const details = { players: [one] }, before = { at: "use" as const, players: { "1": snap({ STR: 60 }) } };
  assert.deepEqual(verifyUse("bulking", details, before, 99, { "1": snap({ STR: 62 }) }, [], stronger), { state: "confirmed" });
  assert.equal(applyPending(player(1, "WR", 0, { STR: 60 }), [{ itemKey: "bulking", details }], stronger).ratings.STR, 62);
  // one saved since carries its own
  assert.equal(verifyUse("bulking", { ...details, effect: effectSnapshot("bulking", stronger) }, before, 99, { "1": snap({ STR: 62 }) }, [], stronger).state, "not_matched");
});

test("a checked use is saved with what the item does", () => {
  const stronger = changed((c) => { effect<FixedEffect>(c, "bulking").choices[0].add = { STR: 3 }; });
  const r = checkUse("bulking", 3, { players: [{ id: 1 }] }, roster(player(1, "WR", 0)), {}, stronger);
  assert.ok(r.ok);
  assert.deepEqual(r.details.effect, byKey(stronger, "bulking")!.effect);
  assert.notEqual(r.details.effect, byKey(stronger, "bulking")!.effect, "a copy");
});

test("how a dev limit reads, whatever its period and number", () => {
  const dev = (n: CatalogLimit["limit"], extra: Partial<CatalogLimit> = {}) => withLimits(limit(["sss", "ssxf"], n, extra));
  assert.equal(devCapText(3, dev(2, { scope: "cycle" })), "2 per Madden cycle");
  assert.equal(devCapText(0, dev(2, { scope: "cycle" })), "2 per Madden cycle");
  assert.equal(devCapText(3, dev(4, { scope: "ever" })), "4 ever");
  assert.equal(devCapText(3, dev("season", { scope: "cycle" })), "S3: 3 per Madden cycle");
  assert.equal(devCapText(0, dev("season", { scope: "ever" })), "Season number ever");
  assert.equal(devCapText(2, dev([1, 4], { scope: "ever" })), "S2: 4 ever");
  assert.equal(devCapText(0, dev([1, 4])), "Set by season, per season");
  assert.equal(devCapText(3, dev(2, { counts: "purchases" })), "S3: 2 bought per season");
  // a season limit is the one described when there are others too
  assert.equal(devCapText(3, withLimits(limit(["sss"], 9, { scope: "ever", id: "a" }), limit(["ssxf"], 2, { id: "b" }))), "S3: 2 per season");
});

test("buying something that isn't sold is refused, whoever asks", () => {
  assert.equal(buyBlock("nope", [], [], 0), "nope is no longer sold.");
  const off = changed((c) => { byKey(c, "ota")!.enabled = false; });
  assert.equal(buyBlock("ota", [], [], 0, off, { starts: STARTS, now: NOW }), "OTA is no longer sold.");
});

test("two store OTAs of +4 on AWR 81 with a cap of 85: a synced 85 confirms the first only, in the order they were made", () => {
  const details = (from: number) => ({ players: [{ id: "1", name: "Player 1", position: "WR" }], add: { "1": { AWR: 4 } }, from: { "1": { AWR: from } } });
  const before = { at: "use" as const, players: { "1": { dev: 0, r: { AWR: 81 } } } };
  const now: Record<string, PlayerSnap> = { "1": { dev: 0, r: { AWR: 85 } } };
  // the first, on its own
  assert.deepEqual(verifyUse("ota", details(81), before, 85, now), { state: "confirmed" });
  // the second, made on top of the first (the data still said 81), stacks on it: the cap already holds the first's rise, so 85 doesn't show it
  const earlier = [{ itemKey: "ota", details: details(81), before, cap: 85 }];
  const second = verifyUse("ota", details(81), before, 85, now, earlier);
  assert.equal(second.state, "not_matched");
  assert.match(String((second as { why: string[] }).why), /earlier uses already account for AWR to 85/);
  // without the stacking it would have been confirmed by the same rise
  assert.deepEqual(verifyUse("ota", details(81), before, 85, now, []), { state: "confirmed" });
});
