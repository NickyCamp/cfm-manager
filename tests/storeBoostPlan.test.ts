// The archetype calculator and a league's own stat-upgrade items (custom fixed boosts, "+2 SPD"): held ones first, bought when that is
// cheapest, never past the season's cap or a store limit, and run with the choice the plan picked. Pure: all ids are made up.
import { test } from "node:test";
import assert from "node:assert/strict";
import { addItem, effectLine, KIND_NAMES, ratingRowsError } from "../src/components/league/store/catalogEdit";
import { calcPanel, type PanelInput } from "../src/lib/redemptions/calcPanel";
import type { CalcGrant, Redeemed } from "../src/lib/redemptions/calcPlan";
import { DEFAULT_REDEMPTION_CATALOG } from "../src/lib/redemptions/inventory";
import { RATING_KEYS } from "../src/lib/league/ratings";
import { checkUseRequest } from "../src/lib/store/actions";
import type { HeldRow } from "../src/lib/store/catalog";
import { DEFAULT_CATALOG } from "../src/lib/store/catalogDoc/defaults";
import { parseCatalog } from "../src/lib/store/catalogDoc/parse";
import type { Catalog, CatalogItem, CatalogLimit, FixedChoice } from "../src/lib/store/catalogDoc/types";
import { RATING_KEY, type PlayerInfo } from "../src/lib/store/eligibility";
import { DEFAULT_SEASON_STARTS } from "../src/lib/store/items";
import { limitRows } from "../src/lib/store/limits";
import { boostOptions, increasesFromRatings, planOtas, runSignature, runSteps, type OtaPlan, type OtaPlanInput } from "../src/lib/store/plan";
import { sendRun, type Reply } from "../src/lib/store/post";
import { loadCalcMine, type CalcMine, type CalcMineDeps } from "../src/lib/store/site";

const STARTS = DEFAULT_SEASON_STARTS; // season 3, cap 91
const NOW = new Date("2026-12-01T12:00:00.000Z");
const RATINGS = { AWR: 70, SPD: 80, ACC: 80, STR: 70, PBK: 70 };

const choice = (key: string, add: Record<string, number>, over: Partial<FixedChoice> = {}): FixedChoice => ({ key, label: key, add, ...over });
const boost = (key: string, price: number, choices: FixedChoice[], over: Partial<CatalogItem> = {}): CatalogItem =>
  ({ key, label: key.slice(2).toUpperCase(), group: "training", price, enabled: true, archived: false, order: 100, holding: "site", refundable: true, effect: { kind: "fixed", choices }, ...over });
/** The built-in store with these items added, as the parser serves it. */
function store(items: CatalogItem[], limits: CatalogLimit[] = []): Catalog {
  const c = structuredClone(DEFAULT_CATALOG);
  c.items.push(...structuredClone(items));
  c.limits.push(...limits);
  const parsed = parseCatalog(c);
  assert.ok(parsed.ok, parsed.ok ? "" : parsed.errors.join(" "));
  return parsed.catalog;
}
const limit = (keys: string[], n: number, counts: CatalogLimit["counts"] = "uses"): CatalogLimit => ({ id: "mine", label: "Upgrades", keys, scope: "season", counts, limit: n });
const rows = (catalog: Catalog, used: string[] = [], bought: string[] = []) => limitRows(STARTS, NOW,
  used.map((itemKey) => ({ discordUserId: "u", itemKey, rawName: itemKey, qty: 1, carried: false, usedAt: NOW.toISOString() })), catalog,
  bought.map((itemKey) => ({ discordUserId: "u", itemKey, rawName: itemKey, qty: 1, amount: 0, priceMismatch: false, boughtAt: NOW.toISOString() }))).rows;
const plan = (catalog: Catalog, increases: Record<string, number>, o: Partial<OtaPlanInput> = {}): OtaPlan =>
  planOtas({ position: "WR", ratings: RATINGS, increases, season: 3, catalog, ...o });
const shape = (p: OtaPlan) => p.items.map((i) => [i.key, i.fromHeld, i.add]);

const AWR2 = (price: number) => boost("c_film", price, [choice("a", { AWR: 2 })]);
const SPD2 = (over: Partial<CatalogItem> = {}) => boost("c_speed", 5_000, [choice("a", { SPD: 2 })], over);

test("a boost cheaper than an OTA is suggested, and it alone raises a rating OTAs can't", () => {
  const p = plan(store([AWR2(5_000)]), { AWR: 2 });
  assert.deepEqual(shape(p), [["c_film", false, { AWR: 2 }]]);
  assert.deepEqual([p.cost, p.leftover, p.blockers, p.notFromStore], [5_000, 0, [], []]);
  assert.deepEqual(p.buy, [{ key: "c_film", label: "FILM", qty: 1, price: 5_000 }]);
  const spd = plan(store([SPD2()]), { SPD: 2 });
  assert.deepEqual([shape(spd), spd.cost, spd.notFromStore], [[["c_speed", false, { SPD: 2 }]], 5_000, []]);
  // two units, and what nobody asked for counts as wasted
  const three = plan(store([SPD2()]), { SPD: 3 });
  assert.deepEqual([three.items.map((i) => [i.points, i.leftover]), three.cost, three.leftover], [[[2, 0], [1, 1]], 10_000, 1]);
});

test("an OTA that is cheaper is used and the boost isn't suggested", () => {
  const p = plan(store([AWR2(20_000)]), { AWR: 2 });
  assert.deepEqual(shape(p), [["ota", false, { AWR: 2 }]]);
  assert.equal(p.cost, 15_000);
});

test("boosts and OTAs share a plan: each covers what it is cheapest at, OTAs first", () => {
  const catalog = store([AWR2(100), SPD2()], [limit(["c_film"], 1)]);
  const p = plan(catalog, { AWR: 6, SPD: 2 }, { limits: rows(catalog) });
  assert.deepEqual(shape(p), [["ota", false, { AWR: 4 }], ["c_speed", false, { SPD: 2 }], ["c_film", false, { AWR: 2 }]]);
  assert.equal(p.cost, 20_100);
  assert.deepEqual(p.blockers, []);
});

test("a boost the member holds is used first and nothing is bought, however dear it is in the store", () => {
  const p = plan(store([AWR2(90_000)]), { AWR: 2 }, { held: { c_film: 1 } });
  assert.deepEqual(shape(p), [["c_film", true, { AWR: 2 }]]);
  assert.deepEqual([p.cost, p.buy], [0, []]);
});

const FREE = (points: number, price: number): CatalogItem => ({ ...boost("c_free", price, []), effect: { kind: "points", points, perAttribute: null, maxPlayers: 1, attributes: "ota", positions: null, seasonCap: false } });

test("only OTAs have the season's cap: a boost goes past it, held or for sale", () => {
  // AWR 90, cap 91: an OTA could add 1; the other 2 need the boost, which covers it all
  const p = plan(store([AWR2(5_000)]), { AWR: 3 }, { ratings: { AWR: 90 } });
  assert.deepEqual([shape(p), p.cost, p.leftover, p.blockers, p.planned], [[["c_film", false, { AWR: 2 }], ["c_film", false, { AWR: 2 }]], 10_000, 1, [], { AWR: 3 }]);
  const spd = plan(store([SPD2()]), { SPD: 2 }, { ratings: { SPD: 95 } });
  assert.deepEqual([spd.items.map((i) => i.key), spd.blockers], [["c_speed"], []]);
  const kept = plan(store([AWR2(90_000)]), { AWR: 2 }, { ratings: { AWR: 95 }, held: { c_film: 1 } });
  assert.deepEqual([shape(kept), kept.cost, kept.blockers], [[["c_film", true, { AWR: 2 }]], 0, []]);
  // a rating it raises on the side may pass the cap too
  const side = store([boost("c_both", 5_000, [choice("a", { SPD: 2, ACC: 1 })])]);
  assert.equal(plan(side, { SPD: 2 }, { ratings: { SPD: 80, ACC: 95 } }).items.length, 1);
});

test("a boost stops at 99, asked for or not", () => {
  const only = plan(store([SPD2()]), { SPD: 1 }, { ratings: { SPD: 98 } });
  assert.deepEqual(only.items, []);
  assert.match(only.blockers.join(" "), /SPD \(Speed\): no stat upgrade can add \+1 here\. Another would take a rating past 99\./);
  assert.equal(plan(store([SPD2()]), { SPD: 2 }, { ratings: { SPD: 97 } }).items.length, 1);
  const side = store([boost("c_both", 5_000, [choice("a", { SPD: 2, ACC: 1 })])]);
  assert.deepEqual(plan(side, { SPD: 2 }, { ratings: { SPD: 80, ACC: 99 } }).items, []);
  assert.equal(plan(side, { SPD: 2 }, { ratings: { SPD: 80, ACC: 98 } }).items.length, 1);
  // two items on one rating: together they stop at 99 too
  const two = store([SPD2(), boost("c_dash", 5_000, [choice("a", { SPD: 2 })])]);
  const t = plan(two, { SPD: 3 }, { ratings: { SPD: 96 } });
  assert.equal(t.items.length, 1);
  assert.match(t.blockers.join(" "), /only give \+2 of \+3/);
});

test("the OTA goes on first, on the room under the cap, and the boost then takes it past", () => {
  const catalog = store([AWR2(100)], [limit(["c_film"], 1)]);
  // AWR 88, cap 91, +5 with one +2 upgrade: an OTA to 91, then the upgrade to 93
  const p = plan(catalog, { AWR: 5 }, { ratings: { AWR: 88 }, limits: rows(catalog) });
  assert.deepEqual([shape(p), p.cost, p.blockers], [[["ota", false, { AWR: 3 }], ["c_film", false, { AWR: 2 }]], 15_100, []]);
  const { steps } = runSteps(p.items, [], [], { ota: "u1", c_film: "site:c_film" });
  assert.deepEqual(steps.map((s) => s.kind), ["ota", "boost"]);
  // the server takes them in that order, and would refuse the OTA once the upgrade is waiting
  const awr88 = new Map([[1, { ...me, ratings: { AWR: 88 } }]]);
  const ota = { players: [{ id: 1, add: { AWR: 3 } }] };
  const first = checkUseRequest(STARTS, NOW, "ota", 3, [], [], awr88, ota, catalog);
  assert.ok(first.ok, first.ok ? "" : first.error);
  const then = checkUseRequest(STARTS, NOW, "c_film", 3, [], [{ itemKey: "ota", details: first.details }], awr88, { players: [{ id: 1 }] }, catalog);
  assert.ok(then.ok, then.ok ? "" : then.error);
  assert.equal(checkUseRequest(STARTS, NOW, "ota", 3, [], [{ itemKey: "c_film", details: then.details }], awr88, ota, catalog).ok, false);
});

test("an OTA stays under the cap with a boost in the plan, and the boost takes none of its room", () => {
  const catalog = store([AWR2(100), FREE(3, 1_000)], [limit(["c_film"], 1), { ...limit(["c_free"], 1), id: "free" }]);
  // AWR 88, +8: the capped OTA to 91, the uncapped one to 94, the upgrade to 96
  const p = plan(catalog, { AWR: 8 }, { ratings: { AWR: 88 }, limits: rows(catalog) });
  assert.deepEqual(shape(p), [["ota", false, { AWR: 3 }], ["c_free", false, { AWR: 3 }], ["c_film", false, { AWR: 2 }]]);
  assert.deepEqual(p.blockers, []);
  // no uncapped OTA: what neither can add is left out and said, and the rest of the plan stands
  const capped = store([AWR2(100)], [limit(["c_film"], 1)]);
  const q = plan(capped, { AWR: 5, PBK: 2 }, { ratings: { AWR: 90, PBK: 70 }, limits: rows(capped) });
  assert.deepEqual(shape(q), [["ota", false, { AWR: 1, PBK: 2 }], ["c_film", false, { AWR: 2 }]]);
  assert.deepEqual(q.blockers, ["AWR (Awareness): only +3 of +5 can be added here: OTAs stop at season 3's cap of 91. Only 1 Upgrade is left this season, and this needs 2."]);
  // Christmas Bonus display: no season cap for OTAs either
  assert.deepEqual(plan(capped, { AWR: 5 }, { ratings: { AWR: 88 }, limits: rows(capped), noSeasonCap: true }).blockers, []);
});

test("an OTA with no season cap and a boost both pass the cap", () => {
  const p = plan(store([FREE(5, 1_000), AWR2(600)]), { AWR: 7 }, { ratings: { AWR: 89 } });
  assert.deepEqual(shape(p), [["c_free", false, { AWR: 5 }], ["c_film", false, { AWR: 2 }]]);
  assert.deepEqual(p.blockers, []);
});

test("a store limit stops a boost being bought, and the rest of the plan stands", () => {
  const catalog = store([AWR2(5_000), SPD2()], [limit(["c_speed"], 1)]);
  const spent = plan(catalog, { SPD: 2, AWR: 4 }, { limits: rows(catalog, ["c_speed"]), held: { c_speed: 1 } });
  assert.deepEqual(spent.items.map((i) => i.key), ["c_film", "c_film"], "a use limit that is reached refuses a held one too");
  assert.match(spent.blockers.join(" "), /SPD \(Speed\): no stat upgrade can add \+2 here\. No Upgrades are left this season\./);
  const partly = plan(catalog, { SPD: 4 }, { limits: rows(catalog) });
  assert.deepEqual(shape(partly), [["c_speed", false, { SPD: 2 }]]);
  assert.match(partly.blockers.join(" "), /only give \+2 of \+4 here\. Only 1 Upgrade is left this season, and this needs 2\./);
  // a limit on purchases: the held one is still used, none is bought
  const sold = store([SPD2()], [limit(["c_speed"], 1, "purchases")]);
  const h = plan(sold, { SPD: 4 }, { limits: rows(sold, [], ["c_speed"]), held: { c_speed: 1 } });
  assert.deepEqual([shape(h), h.cost], [[["c_speed", true, { SPD: 2 }]], 0]);
  assert.match(h.blockers.join(" "), /only give \+2 of \+4/);
  // one limit over a boost and the OTAs counts them together
  const shared = store([AWR2(100)], [limit(["c_film", "ota", "ota_xl"], 1)]);
  assert.deepEqual(plan(shared, { AWR: 6 }, { limits: rows(shared) }).items.map((i) => i.key), ["ota_xl"]);
});

test("an item with two choices: the plan picks the one that helps, unit by unit", () => {
  const catalog = store([boost("c_drill", 5_000, [choice("spd", { SPD: 2 }), choice("acc", { ACC: 2 })])]);
  const acc = plan(catalog, { ACC: 2 });
  assert.deepEqual(acc.items.map((i) => [i.key, i.boost?.choice, i.add]), [["c_drill", "acc", { ACC: 2 }]]);
  const both = plan(catalog, { ACC: 2, SPD: 2 });
  assert.deepEqual(both.items.map((i) => i.boost?.choice).sort(), ["acc", "spd"]);
  assert.deepEqual([both.cost, both.buy], [10_000, [{ key: "c_drill", label: "DRILL", qty: 2, price: 5_000 }]]);
  // one held covers one of them, whichever choice
  const one = plan(catalog, { ACC: 2, SPD: 2 }, { held: { c_drill: 1 } });
  assert.deepEqual([one.items.map((i) => i.fromHeld), one.cost], [[true, false], 5_000]);
});

test("a choice that lowers a rating is left to the member", () => {
  const catalog = store([boost("c_mass", 100, [choice("a", { STR: 2, SPD: -1 })])]);
  const p = plan(catalog, { STR: 2 });
  assert.deepEqual([p.items, p.notFromStore.map((n) => n.attr)], [[], ["STR"]]);
  assert.deepEqual(p.notes, ["MASS: -1 SPD, +2 STR lowers a rating, so the plan leaves it to you (use it on the Store page)."]);
  // said only when that rating is asked for
  assert.equal(plan(catalog, { AWR: 2 }).notes, undefined);
});

test("a turned-off or deleted boost: a held one is still used, none is bought", () => {
  for (const over of [{ enabled: false }, { archived: true }]) {
    const catalog = store([SPD2(over)]);
    const h = plan(catalog, { SPD: 2 }, { held: { c_speed: 1 } });
    assert.deepEqual([shape(h), h.cost], [[["c_speed", true, { SPD: 2 }]], 0]);
    assert.match(plan(catalog, { SPD: 4 }, { held: { c_speed: 1 } }).blockers.join(" "), /only give \+2 of \+4/);
    const none = plan(catalog, { SPD: 2 });
    assert.deepEqual([none.items, none.notFromStore.map((n) => n.reason)], [[], ["the store can't raise it"]]);
  }
  // two choices of one turned-off item share what is held
  const two = store([boost("c_drill", 5_000, [choice("spd", { SPD: 2 }), choice("acc", { ACC: 2 })], { enabled: false })]);
  assert.equal(plan(two, { ACC: 2, SPD: 2 }, { held: { c_drill: 1 } }).items.length, 1);
});

test("with only built-in items the plan is what it was before stat upgrades", () => {
  // SPD is not an OTA's: reported as before, and the built-in Steroid and Bulking Diet are never planned, held or not
  const p = plan(DEFAULT_CATALOG, { AWR: 5, SPD: 1 }, { held: { steroid: 1, bulking: 1 } });
  assert.deepEqual(p, {
    items: [{ key: "ota_xl", label: "OTA-XL", price: 18_000, fromHeld: false, add: { AWR: 5 }, points: 5, leftover: 2 }],
    buy: [{ key: "ota_xl", label: "OTA-XL", qty: 1, price: 18_000 }], cost: 18_000, value: 18_000, leftover: 2, planned: { AWR: 5 },
    notFromStore: [{ attr: "SPD", points: 1, reason: "the store can't raise it" }], blockers: [],
  });
  // added items that do nothing for this plan leave it the same
  assert.deepEqual(plan(store([boost("c_tak", 100, [choice("a", { TAK: 2 })])]), { AWR: 5, SPD: 1 }), p);
  assert.deepEqual(boostOptions(DEFAULT_CATALOG, { steroid: 1 }), { options: [], lowering: [], notes: [] });
  const steps = runSteps(p.items, [], [], { ota_xl: "x" }).steps;
  assert.deepEqual(steps.map((s) => [s.kind, "choice" in s]), [["ota", false]]);
});

test("a boost that can't be read is left out with a note, and the rest of the plan is made", (t) => {
  t.mock.method(console, "error", () => {});
  const good = store([AWR2(100), SPD2()], [limit(["c_film"], 1)]);
  for (const effect of [{ kind: "fixed", choices: [{ key: "a", label: "a", add: { XYZ: 2, SPD: 2 } }] }, { kind: "fixed", choices: null }]) {
    const bad: Catalog = { ...good, items: good.items.map((i) => (i.key === "c_speed" ? { ...i, effect: effect as unknown as CatalogItem["effect"] } : i)) };
    const p = plan(bad, { AWR: 6, SPD: 2 }, { limits: rows(bad) });
    assert.deepEqual(p.items.map((i) => i.key), ["ota", "c_film"]);
    assert.deepEqual(p.notes, ["SPEED: its rating boost couldn't be read, so this plan leaves it out."]);
    assert.deepEqual(p.notFromStore.map((n) => n.attr), ["SPD"]);
  }
});

test("the calculator's ratings keep their codes when a boost can raise them", () => {
  const ask = (catalog: Catalog, held = {}) => increasesFromRatings({ keys: ["speedRating"], target: [82], original: [80], current: { SPD: 80 }, labels: { speedRating: "Speed" }, catalog, held }).increases;
  assert.deepEqual(ask(store([SPD2()])), { SPD: 2 });
  assert.deepEqual(ask(store([SPD2({ enabled: false })])), { Speed: 2 });
  assert.deepEqual(ask(store([SPD2({ enabled: false })]), { c_speed: 1 }), { SPD: 2 });
});

// ---------- carrying the plan out ----------

const held = (key: string, qty = 1): HeldRow => ({ key, itemId: `site:${key}`, name: key, qty, carried: false });
const DRILL = () => store([boost("c_drill", 5_000, [choice("spd", { SPD: 2 }), choice("acc", { ACC: 2 })])], [limit(["c_drill"], 2)]);
const me: PlayerInfo = { id: 1, name: "Player One", pos: "WR", dev: 0, ratings: { ...RATINGS } };

test("Run sends each boost with the plan's choice and no points, and the server's own check takes it", async () => {
  const catalog = DRILL();
  const p = plan(catalog, { ACC: 2, SPD: 2 }, { held: { c_drill: 1 }, limits: rows(catalog) });
  const { steps, missing } = runSteps(p.items, [], [held("c_drill")], { c_drill: "site:c_drill" });
  assert.deepEqual(missing, []);
  assert.deepEqual(steps.map((s) => [s.kind, s.buy, s.ubItemId, s.choice]), [["boost", false, "site:c_drill", "spd"], ["boost", true, "site:c_drill", "acc"]]);
  const sent: { path: string; body: Record<string, unknown> }[] = [];
  const send = async (_slug: string, path: string, body: unknown): Promise<Reply> => {
    sent.push({ path, body: body as Record<string, unknown> });
    return { ok: true, status: 200, code: "", error: "", errors: [], needsAdmin: false, lost: false, body: {} };
  };
  let n = 0;
  const run = { sig: "", n: 1, ids: steps.map(() => ({ buy: `b${++n}`, use: `u${++n}` })), bought: new Set<number>(), done: new Set<number>(), busy: false };
  assert.equal(await sendRun("boost", 1, steps, run, () => {}, "viewer", send as never), null);
  assert.deepEqual(sent.map((s) => s.path), ["use", "buy", "use"]);
  const uses = sent.filter((s) => s.path === "use").map((s) => s.body);
  assert.deepEqual(uses.map((b) => [b.ubItemId, b.players, b.choice]), [["site:c_drill", [{ id: 1 }], "spd"], ["site:c_drill", [{ id: 1 }], "acc"]]);
  for (const b of uses) {
    const check = checkUseRequest(STARTS, NOW, "c_drill", 3, [], [], new Map([[1, me]]), { players: b.players as { id: number }[], choice: b.choice as string }, catalog);
    assert.ok(check.ok, check.ok ? "" : check.error);
    assert.equal(check.details.choice, b.choice);
  }
  // another choice is another run
  assert.notEqual(runSignature(1, steps), runSignature(1, steps.map((s) => ({ ...s, choice: "spd" }))));
});

// ---------- the panel ----------

const mine = (catalog: Catalog, o: Partial<CalcMine> = {}): CalcMine => ({
  balance: 100_000, held: [], ubIds: { ota: "ub-ota", ota_xl: "ub-ota_xl", c_drill: "site:c_drill" }, player: me, catalog, teammates: [], limits: rows(catalog), startDay: false,
  buyReady: true, siteBuyReady: true, useReady: true, pendingRead: true, grantReady: true, blocked: false, needsAccess: false, problems: [], ...o,
});
function panelInput(m: CalcMine, add: Record<string, number>, o: Partial<PanelInput> = {}): PanelInput {
  const original = RATING_KEYS.map(() => 50), target = [...original];
  for (const [code, key] of Object.entries(RATING_KEY)) {
    const i = RATING_KEYS.indexOf(key as (typeof RATING_KEYS)[number]);
    if (typeof m.player.ratings[code] === "number") original[i] = target[i] = m.player.ratings[code];
    if (add[code]) target[i] += add[code];
  }
  return { mine: m, p: { pos: m.player.pos, ratings: original, dev: m.player.dev }, ratings: target, dev: m.player.dev, labels: {}, season: 3, cap: 91, ...o };
}

test("the panel can run a plan with a boost in it, at the boost's price", () => {
  const got = calcPanel(panelInput(mine(DRILL()), { ACC: 2, AWR: 4 }));
  assert.deepEqual(got.run.steps.map((s) => [s.kind, s.key, s.choice]), [["ota", "ota", undefined], ["boost", "c_drill", "acc"]]);
  assert.deepEqual([got.cost, got.blockers, got.canRun], [20_000, [], true]);
});

test("with redeemed items in the plan a boost step is picked like any other, from the store only", () => {
  const grant: CalcGrant = { eventId: "e", optionItemId: "o", grantKey: "ota_xl", label: "OTA-XL", event: "Holiday", useBy: null, superBowl: true, left: 1 };
  const redeemed: Redeemed = { ok: true, items: [grant], catalog: DEFAULT_REDEMPTION_CATALOG, uses: [], starts: STARTS, now: NOW.toISOString(), devWaiting: false };
  const input = panelInput(mine(DRILL(), { redeemed, held: [held("c_drill")] }), { ACC: 2, AWR: 4 });
  const none = calcPanel(input);
  assert.ok(none.mixed);
  const at = none.mixed.steps.findIndex((s) => s.shape.kind === "boost");
  assert.deepEqual(none.mixed.steps[at].options.map((o) => o.id), ["held:c_drill", "buy:c_drill"]);
  assert.match(none.mixed.steps[at].options[0].rules, /^Store rules: no season cap, counts toward the store's Upgrades limit/);
  const picks = { [none.sigs[at]]: "held:c_drill", [none.sigs[1 - at]]: "redeemed:o" };
  const picked = calcPanel({ ...input, picks });
  assert.deepEqual(picked.run.steps.map((s) => [s.kind, s.key, s.buy, s.choice, Boolean(s.grant)]), [["ota", "ota_xl", false, undefined, true], ["boost", "c_drill", false, "acc", false]]);
  assert.deepEqual([picked.cost, picked.blockers, picked.canRun, picked.mixed!.wasted], [0, [], true, 3]);
  const bought = calcPanel({ ...input, picks: { ...picks, [none.sigs[at]]: "buy:c_drill" } });
  assert.deepEqual([bought.run.steps[1].buy, bought.run.steps[1].choice, bought.cost], [true, "acc", 5_000]);
});

test("a boost step offers its own item only, never another upgrade or a redeemed item", () => {
  const catalog = store([boost("c_drill", 5_000, [choice("acc", { ACC: 2 })]), boost("c_other", 9_000, [choice("acc", { ACC: 2 })])]);
  const grant = (grantKey: string, optionItemId: string): CalcGrant => ({ eventId: "e", optionItemId, grantKey, label: grantKey, event: "Holiday", useBy: null, superBowl: true, left: 1 });
  const redeemed: Redeemed = { ok: true, items: [grant("ota_xl", "o"), grant("dev_step", "d")], catalog: DEFAULT_REDEMPTION_CATALOG, uses: [], starts: STARTS, now: NOW.toISOString(), devWaiting: false };
  const input = panelInput(mine(catalog, { redeemed, held: [held("c_other")], ubIds: { c_drill: "site:c_drill", ota: "ub-ota", ota_xl: "ub-ota_xl" } }), { ACC: 1, AWR: 4 });
  // the held one is what the plan takes; ask it again without, so it takes the cheaper one to buy
  const got = calcPanel({ ...input, mine: { ...input.mine, held: [] } });
  const step = got.mixed!.steps.find((s) => s.shape.kind === "boost")!;
  assert.deepEqual(step.options.map((o) => o.id), ["buy:c_drill"]);
  // what it raises that nobody asked for is wasted, and isn't offered to another player
  const at = got.mixed!.steps.indexOf(step);
  const picked = calcPanel({ ...input, mine: { ...input.mine, held: [] }, picks: { [got.sigs[at]]: "buy:c_drill", [got.sigs[1 - at]]: "redeemed:o" } });
  assert.equal(picked.mixed!.wasted, 4);
  const plain = calcPanel(panelInput(mine(catalog, { ubIds: input.mine.ubIds }), { ACC: 1, AWR: 4 }));
  assert.deepEqual([plain.ota.leftover, plain.otaLeft], [4, 3]);
});

test("the panel plans a held boost the store has turned off", () => {
  const got = calcPanel(panelInput(mine(store([SPD2({ enabled: false })]), { held: [held("c_speed")] }), { SPD: 2 }));
  assert.deepEqual([got.run.steps.map((s) => [s.key, s.buy]), got.blockers], [[["c_speed", false]], []]);
});

test("the calculator is told of held and buyable stat upgrades, not of the Steroid", async () => {
  const catalog = DRILL();
  const state = {
    held: [held("c_drill"), { ...held("steroid"), itemId: "ub-steroid" }], items: [], invOk: true, pending: [], purchases: [], usesList: [], refundsOn: false, refunds: [], balance: 1, season: 3, now: NOW,
    buyReady: true, useReady: true, pendingRead: true, grantReady: true, blocked: false, needsAccess: false, problems: [], starts: STARTS, catalog, catalogOk: true, siteReady: true,
  };
  const deps = {
    setup: async () => ({ lg: { id: "L", slug: "as" }, cfg: {}, starts: STARTS }),
    league: async () => ({ players: [{ id: 1, first: "Player", last: "One", pos: "WR", dev: 0, team: 1, ratings: [] }] }),
    catalog: async () => catalog,
    gate: async () => ({ ok: true, setup: {}, who: { discordId: "d" }, season: 3, cap: 91 }),
    member: async () => state,
    roster: async () => ({ team: null, players: [] }),
    redeemed: async () => undefined,
  } as unknown as CalcMineDeps;
  const r = await loadCalcMine("as", 1, deps);
  assert.ok(r.ok);
  assert.deepEqual(r.mine.held.map((h) => h.key), ["c_drill"]);
  assert.equal(r.mine.ubIds.c_drill, "site:c_drill");
});

// ---------- the builder ----------

test("a fixed boost added with its ratings is a catalog the parser takes; the pickers list it first", () => {
  assert.deepEqual(Object.keys(KIND_NAMES), ["fixed", "points", "dev", "manual"]);
  assert.match(KIND_NAMES.manual, /not checked/);
  const added = addItem(DEFAULT_CATALOG, { key: "c_speed", label: "Speed Upgrade", group: "training", price: 5_000, kind: "fixed", add: { SPD: 2, ACC: 1 } });
  const parsed = parseCatalog(added);
  assert.ok(parsed.ok, parsed.ok ? "" : parsed.errors.join(" "));
  const item = parsed.catalog.items.find((i) => i.key === "c_speed")!;
  assert.deepEqual(item.effect, { kind: "fixed", choices: [{ key: "boost", label: "Speed Upgrade", add: { SPD: 2, ACC: 1 } }] });
  assert.equal(effectLine(item.effect), "+2 SPD, +1 ACC");
  for (const bad of [[], [["", 1]], [["SPD", 0]], [["SPD", NaN]], [["SPD", 1.5]], [["SPD", 100]]] as [string, number][][]) assert.ok(ratingRowsError(bad), JSON.stringify(bad));
  assert.equal(ratingRowsError([["SPD", 2], ["ACC", -1]]), null);
});
