// The calculator's fastest path and the store's stat upgrades: what an OTA can't raise, or can't raise any further, is proposed in whole
// upgrades up to 99. Pure: the formulas and ids are made up.
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import { ArchetypeTool } from "../src/app/l/[slug]/archetypes/ArchetypeTool";
import { fastestPath, pathRules, type CalcAbility, type CalcArch, type CalcReq, type PathBoost, type PathLimit, type PathRules, type PathTarget } from "../src/lib/league/archetypeCalc";
import realArch from "../src/lib/league/archetypes.json";
import { RATING_KEYS, RATING_LABEL } from "../src/lib/league/ratings";
import { DEFAULT_CATALOG } from "../src/lib/store/catalogDoc/defaults";
import { parseCatalog } from "../src/lib/store/catalogDoc/parse";
import type { Catalog, CatalogItem } from "../src/lib/store/catalogDoc/types";
import { DEFAULT_SEASON_STARTS } from "../src/lib/store/items";
import { loadCalcStore, pathUpgrades, type CalcStoreDeps } from "../src/lib/store/site";
import { limitRows } from "../src/lib/store/limits";
import type { StoredPurchase, StoredUse } from "../src/lib/store/report";

(globalThis as { React?: unknown }).React = React;

const SPD = "speedRating", ACC = "accelRating", AWR = "awareRating", CAR = "carryRating", CTH = "catchRating";
const arch = (w: Record<string, number>): CalcArch => ({ positions: { WR: "wr" }, groups: { wr: { Made: { w, b: 0 } } } });
const at = (over: Record<string, number>) => RATING_KEYS.map((k) => over[k] ?? 50);
const ups = (...adds: Record<string, number>[]): PathBoost[] => adds.map((add, i) => ({ item: `u${i}`, add }));
function path(w: Record<string, number>, have: Record<string, number>, rules: Partial<PathRules>, target: PathTarget | number, abilities: CalcAbility[] = []) {
  return fastestPath(typeof target === "number" ? { kind: "arch", name: "Made", min: target } : target,
    { arch: arch(w), pos: "WR", dev: 2, ratings: at(have), offset: 0, slots: [], abilities, labels: RATING_LABEL }, { cap: 91, locked: [SPD, ACC], ...rules });
}
const steps = (r: ReturnType<typeof path>) => (r.ok ? Object.fromEntries(r.steps.map((s) => [s.key, s.to])) : r.reason);

const W = { [SPD]: 0.6, [AWR]: 0.4 };
const HAVE = { [SPD]: 80, [AWR]: 70 }; // the archetype is 76

test("a locked rating an upgrade raises is proposed, in whole upgrades", () => {
  assert.deepEqual(steps(path(W, HAVE, {}, 80)), { [AWR]: 79 });
  const r = path(W, HAVE, { boosts: ups({ [SPD]: 2 }) }, 80);
  assert.deepEqual(steps(r), { [SPD]: 86 });
  assert.equal(r.ok && r.points, 6);
  // one point of something else finishes sooner than a whole upgrade
  assert.deepEqual(steps(path(W, HAVE, { boosts: ups({ [SPD]: 2 }) }, 79)), { [SPD]: 84, [AWR]: 71 });
  // nothing else to finish with: the upgrade stays whole, never half taken back
  assert.deepEqual(steps(path(W, HAVE, { locked: [SPD, ACC, AWR], boosts: ups({ [SPD]: 2 }) }, 79)), { [SPD]: 86 });
});

test("the upgrades come with the store's ticks, and \"In-game upgrades\" doesn't hold them back", () => {
  const o = { upgrades: true, upLocked: [SPD], store: false, christmas: false, cap: 91, locked: [ACC], boosts: ups({ [SPD]: 2 }) };
  assert.equal(pathRules(o).boosts, undefined);
  for (const on of [{ store: true }, { christmas: true }]) {
    const rules = pathRules({ ...o, ...on });
    assert.deepEqual([rules.boosts, rules.locked.sort()], [ups({ [SPD]: 2 }), [ACC, SPD]]);
    assert.deepEqual(pathRules({ ...o, ...on, limits: [{ items: ["u0"], most: 1 }] }).limits, [{ items: ["u0"], most: 1 }]);
    assert.deepEqual(steps(path(W, HAVE, rules, 80)), { [SPD]: 86 });
  }
});

test("only single points stop at the season's cap: an upgrade goes on past it, to 99", () => {
  const have = { [SPD]: 80, [AWR]: 91 }; // 84.4
  assert.equal(path(W, have, {}, 88).ok, false);
  assert.deepEqual(steps(path(W, have, { boosts: ups({ [AWR]: 2 }) }, 88)), { [AWR]: 99 });
  assert.equal(path(W, have, { boosts: ups({ [AWR]: 2 }) }, 89).ok, false, "99 is as far as it goes");
  assert.deepEqual(steps(path(W, { [SPD]: 98, [AWR]: 91 }, { boosts: ups({ [SPD]: 2 }) }, 96)), "can't get there: the ratings that feed it are maxed out");
});

test("single points go on first, under the cap, and the upgrade goes on top of them", () => {
  const awr = (from: number, to: number, add = 2) => steps(path({ [AWR]: 1 }, { [AWR]: from }, { boosts: ups({ [AWR]: add }) }, to));
  // AWR 88, cap 91, +5 and a +2 upgrade: points to 91, the upgrade to 93
  assert.deepEqual(awr(88, 93), { [AWR]: 93 });
  assert.deepEqual([awr(89, 92, 3), awr(89, 94, 3), awr(89, 95, 3)], [{ [AWR]: 92 }, { [AWR]: 94 }, { [AWR]: 95 }]);
});

test("a single point still has its room after an upgrade has raised the rating, never past 99", () => {
  const w = { [SPD]: 0.5, [AWR]: 0.5 }, both = ups({ [SPD]: 2, [AWR]: 1 });
  const need = (...reqs: CalcReq[]): CalcAbility[] => [{ key: "a", title: "A", kind: "Superstar", tiers: [{ tier: "Bronze", pos: ["WR"], slots: [1], reqs }] }];
  const go = (abilities: CalcAbility[], have: Record<string, number>, cap: number) =>
    fastestPath({ kind: "ability", key: "a", tier: "Bronze" }, { arch: arch(w), pos: "WR", dev: 2, ratings: at(have), offset: 0, slots: [50], abilities, labels: RATING_LABEL }, { cap, locked: [SPD], boosts: both });
  // the upgrade takes AWR to 91; the archetype still needs a little, and AWR's one point under the cap is still there
  assert.deepEqual(steps(go(need(["rating", SPD, 83], ["arch", "Made", 88]), { [SPD]: 81, [AWR]: 90 }, 91)), { [SPD]: 83, [AWR]: 92 });
  // a requirement on the rating an upgrade already raised takes a point, not another upgrade
  assert.deepEqual(steps(go(need(["rating", SPD, 82], ["rating", AWR, 92]), { [SPD]: 80, [AWR]: 90 }, 91)), { [SPD]: 82, [AWR]: 92 });
  // Christmas Bonus: the cap is 99, and points on top of an upgrade stop there too (only a 100th point would reach 93)
  const xmas = fastestPath({ kind: "ability", key: "a", tier: "Bronze" }, { arch: arch({ [SPD]: 0.4, [AWR]: 0.6 }), pos: "WR", dev: 2, ratings: at({ [SPD]: 80, [AWR]: 98 }), offset: 0, slots: [50], abilities: need(["rating", SPD, 82], ["arch", "Made", 93]), labels: RATING_LABEL }, { cap: 99, locked: [SPD], boosts: both });
  assert.equal(xmas.ok, false);
});

test("what an upgrade also raises comes with it, and stops it at 99", () => {
  const both = ups({ [SPD]: 2, [ACC]: 1 }), w = { [SPD]: 0.7, [AWR]: 0.3 }; // 77
  assert.deepEqual(steps(path(w, HAVE, { boosts: both }, 80)), { [SPD]: 84, [ACC]: 52 });
  assert.deepEqual(steps(path(w, { ...HAVE, [ACC]: 99 }, { boosts: both }, 80)), { [AWR]: 79 });
});

test("an ability's rating requirement is met by upgrades, or refused at 99", () => {
  const need = (...reqs: [string, number][]): CalcAbility[] => [{ key: "a", title: "A", kind: "Superstar", tiers: [{ tier: "Bronze", pos: ["WR"], slots: [1], reqs: reqs.map(([k, n]) => ["rating", k, n] as ["rating", string, number]) }] }];
  const go = (abilities: CalcAbility[], have: Record<string, number>, boosts: PathBoost[]) =>
    fastestPath({ kind: "ability", key: "a", tier: "Bronze" }, { arch: arch(W), pos: "WR", dev: 2, ratings: at(have), offset: 0, slots: [50], abilities, labels: RATING_LABEL }, { cap: 91, locked: [SPD, ACC], boosts });
  assert.deepEqual(steps(go(need([SPD, 83]), HAVE, ups({ [SPD]: 2 }))), { [SPD]: 84 });
  // a requirement past the cap: single points fill up to it (91), then the upgrade goes on top (93, not 94)
  assert.deepEqual(steps(go(need([AWR, 93]), { ...HAVE, [AWR]: 88 }, ups({ [AWR]: 2 }))), { [AWR]: 93 });
  // the upgrade that moves the fewest points
  assert.deepEqual(steps(go(need([SPD, 81]), HAVE, ups({ [SPD]: 5 }, { [SPD]: 2 }))), { [SPD]: 82 });
  assert.equal(steps(go(need([SPD, 99]), { ...HAVE, [SPD]: 98 }, ups({ [SPD]: 2 }))), "needs Speed 99, which no store upgrade reaches without passing 99");
  assert.equal(steps(go(need([SPD, 100]), HAVE, ups({ [SPD]: 2 }))), "needs Speed 100, above the 99 cap");
  // an upgrade a later requirement makes needless is taken out again
  assert.deepEqual(steps(go(need([SPD, 81], [ACC, 81]), { ...HAVE, [ACC]: 80 }, ups({ [SPD]: 2 }, { [ACC]: 2, [SPD]: 1 }))), { [ACC]: 82, [SPD]: 81 });
});

test("upgrades don't take the place of the spill into Awareness", () => {
  // CAR is stuck at the cap and weighs most: points go to Awareness, not to the CTH upgrade
  const r = path({ [CAR]: 0.5, [AWR]: 0.3, [CTH]: 0.4 }, { [CAR]: 91, [AWR]: 70, [CTH]: 70 }, { boosts: ups({ [CTH]: 2 }) }, 96);
  assert.ok(r.ok);
  assert.equal(r.ratings[RATING_KEYS.indexOf(CTH)], 70);
  assert.ok(r.ratings[RATING_KEYS.indexOf(AWR)] > 70);
});

test("with no upgrades the path is what it was", () => {
  assert.deepEqual(path(W, HAVE, { boosts: [] }, 80), path(W, HAVE, {}, 80));
});

// ---------- what the calculator is told ----------

const boost = (key: string, add: Record<string, number>, over: Partial<CatalogItem> = {}): CatalogItem =>
  ({ key, label: key, group: "training", price: 5_000, enabled: true, archived: false, order: 100, holding: "site", refundable: true, effect: { kind: "fixed", choices: [{ key: "a", label: "a", add }] }, ...over });
function store(items: CatalogItem[]): Catalog {
  const c = structuredClone(DEFAULT_CATALOG);
  c.items.push(...structuredClone(items));
  const parsed = parseCatalog(c);
  assert.ok(parsed.ok, parsed.ok ? "" : parsed.errors.join(" "));
  return parsed.catalog;
}
const CATALOG = store([boost("c_spd", { SPD: 2 }), boost("c_acc", { ACC: 1 }, { enabled: false })]);
const player = { team: 1 } as never;
type Records = Awaited<ReturnType<CalcStoreDeps["records"]>>;
const none: Records = { held: {}, uses: [], purchases: [] };
const deps = (gate: object, records: () => Promise<Records>, catalog = CATALOG) => ({
  setup: async () => ({ lg: { id: "L", slug: "as" }, cfg: {}, starts: DEFAULT_SEASON_STARTS }), catalog: async () => catalog, gate: async () => gate, records,
}) as unknown as CalcStoreDeps;
const mine = { ok: true, season: 3, cap: 91, who: { discordId: "d", userId: "u" } };
const items = async (gate: object, records: () => Promise<Records>, catalog = CATALOG) => (await loadCalcStore("as", player, deps(gate, records, catalog)))?.boosts?.map((b) => b.item);

test("the calculator is told of the upgrades on sale, and the member's own held ones", async (t) => {
  const has = async () => ({ ...none, held: { c_acc: 1 } });
  const got = await loadCalcStore("as", player, deps(mine, has));
  assert.deepEqual(got?.boosts, [{ item: "c_spd", add: { SPD: 2 } }, { item: "c_acc", add: { ACC: 1 } }]);
  assert.deepEqual(got?.limits, [{ items: ["c_acc"], most: 1 }], "of one off sale, what is held");
  assert.deepEqual(await items(mine, async () => none), ["c_spd"]);
  // someone who can't act gets the ones on sale
  assert.deepEqual(await items({ ok: false, season: 3, cap: 91, note: "no" }, has), ["c_spd"]);
  // records that can't be read leave the panel as it was
  t.mock.method(console, "error", () => {});
  const failing = { ...deps(mine, has), gate: async () => { throw new Error("down"); } } as CalcStoreDeps;
  assert.deepEqual((await loadCalcStore("as", player, failing))?.boosts?.map((b) => b.item), ["c_spd"]);
  const broken = await loadCalcStore("as", player, deps(mine, async () => { throw new Error("down"); }));
  assert.deepEqual([broken?.boosts?.map((b) => b.item), broken?.canAct], [["c_spd"], true]);
  // with nothing off sale or limited, the records aren't asked for; with no upgrades at all, nothing is added
  let asked = 0;
  const count = async () => { asked++; return none; };
  await loadCalcStore("as", player, deps(mine, count, store([boost("c_spd", { SPD: 2 })])));
  assert.equal(asked, 0);
  assert.equal("boosts" in (await loadCalcStore("as", player, deps(mine, count, DEFAULT_CATALOG)))!, false);
});

// ---------- no more upgrades than can be had ----------

const limited = (catalogItems: CatalogItem[], keys: string[], limit: number, counts: "uses" | "purchases" | "both" = "uses"): Catalog => {
  const c = store(catalogItems);
  c.limits.push({ id: "up", label: "Upgrades", keys, scope: "season", counts, limit });
  return c;
};
const NOW = "2027-01-15T00:00:00Z";
const used = (itemKey: string, qty = 1) => ({ itemKey, qty, usedAt: new Date().toISOString(), status: "applied" }) as unknown as StoredUse;
const boughtRow = (itemKey: string, qty = 1) => ({ itemKey, qty, boughtAt: new Date().toISOString() }) as unknown as StoredPurchase;
/** The rating a member at SPD 80 is asked for, with what the calculator is told of the upgrades. */
async function speedPath(catalog: Catalog, records: Records, to: number) {
  const got = await loadCalcStore("as", player, deps(mine, async () => records, catalog));
  const abilities: CalcAbility[] = [{ key: "a", title: "A", kind: "Superstar", tiers: [{ tier: "Bronze", pos: ["WR"], slots: [1], reqs: [["rating", SPD, to]] }] }];
  const byName: Record<string, string> = { SPD, ACC };
  const boosts = (got?.boosts ?? []).map((b) => ({ item: b.item, add: Object.fromEntries(Object.entries(b.add).map(([c, n]) => [byName[c], n])) }));
  return steps(fastestPath({ kind: "ability", key: "a", tier: "Bronze" }, { arch: arch(W), pos: "WR", dev: 2, ratings: at(HAVE), offset: 0, slots: [50], abilities, labels: RATING_LABEL }, { cap: 91, locked: [SPD, ACC], boosts, limits: got?.limits }));
}
const SHORT_OF = "needs Speed 88, which takes more store upgrades than you can get";

test("of an upgrade off sale, the path proposes no more than is held", async () => {
  const off = store([boost("c_spd", { SPD: 2 }, { enabled: false })]);
  const one = { ...none, held: { c_spd: 1 } };
  assert.deepEqual(await speedPath(off, one, 82), { [SPD]: 82 });
  assert.equal(await speedPath(off, one, 88), SHORT_OF);
  assert.deepEqual(await speedPath(off, { ...none, held: { c_spd: 4 } }, 88), { [SPD]: 88 });
});

test("a season limit used up: nothing beyond what is held, and held ones count to a limit on uses", async () => {
  const catalog = limited([boost("c_spd", { SPD: 2 })], ["c_spd"], 2);
  assert.deepEqual(await speedPath(catalog, none, 84), { [SPD]: 84 });
  assert.equal(await speedPath(catalog, none, 88), SHORT_OF);
  assert.equal(await speedPath(catalog, { ...none, held: { c_spd: 5 } }, 88), SHORT_OF, "held ones can't be used past the limit");
  assert.equal(await speedPath(catalog, { ...none, uses: [used("c_spd")] }, 84), "needs Speed 84, which takes more store upgrades than you can get");
  // used up: it isn't offered at all
  assert.equal((await loadCalcStore("as", player, deps(mine, async () => ({ ...none, uses: [used("c_spd", 2)] }), catalog)))?.boosts, undefined);
});

test("a limit on purchases alone leaves what is held free to use", async () => {
  const catalog = limited([boost("c_spd", { SPD: 2 })], ["c_spd"], 1, "purchases");
  const spent = { ...none, purchases: [boughtRow("c_spd")] };
  assert.deepEqual(await speedPath(catalog, { ...spent, held: { c_spd: 1 } }, 82), { [SPD]: 82 });
  assert.equal(await speedPath(catalog, { ...spent, held: { c_spd: 1 } }, 88), SHORT_OF);
  assert.deepEqual(await speedPath(catalog, { ...none, held: { c_spd: 3 } }, 88), { [SPD]: 88 }, "three held and one still to buy");
  assert.equal((await loadCalcStore("as", player, deps(mine, async () => spent, catalog)))?.boosts, undefined);
});

test("choices of one item, and items under one limit, share what can be had", () => {
  const two = store([boost("c_two", {}, { effect: { kind: "fixed", choices: [{ key: "s", label: "s", add: { SPD: 2 } }, { key: "a", label: "a", add: { ACC: 2 } }] } })]);
  const rows = (c: Catalog) => limitRows(DEFAULT_SEASON_STARTS, NOW, [], c, []).rows;
  const off = structuredClone(two);
  off.items.find((i) => i.key === "c_two")!.enabled = false;
  const held = pathUpgrades(off, { c_two: 1 }, []);
  assert.deepEqual([held.boosts?.map((b) => b.item), held.limits], [["c_two", "c_two"], [{ items: ["c_two"], most: 1 }]]);
  const go = (up: ReturnType<typeof pathUpgrades>) => {
    const byName: Record<string, string> = { SPD, ACC };
    const boosts = (up.boosts ?? []).map((b) => ({ item: b.item, add: Object.fromEntries(Object.entries(b.add).map(([c, n]) => [byName[c], n])) }));
    return steps(path({ [SPD]: 0.5, [ACC]: 0.5 }, { [SPD]: 80, [ACC]: 80 }, { boosts, limits: up.limits }, 82));
  };
  assert.equal(go(held), "can't get there: it takes more store upgrades than you can get");
  assert.deepEqual(go(pathUpgrades(off, { c_two: 2 }, [])), { [SPD]: 84 });
  const pair = limited([boost("c_spd", { SPD: 2 }), boost("c_acc", { ACC: 2 })], ["c_spd", "c_acc"], 1);
  assert.deepEqual(pathUpgrades(pair, {}, rows(pair)).limits, [{ items: ["c_spd", "c_acc"], most: 1 }]);
  assert.equal(go(pathUpgrades(pair, {}, rows(pair))), "can't get there: it takes more store upgrades than you can get");
});

test("two upgrades with one of each left are both used where neither alone gets there", () => {
  const limits: PathLimit[] = [{ items: ["u0"], most: 1 }, { items: ["u1"], most: 1 }];
  const need: CalcAbility[] = [{ key: "a", title: "A", kind: "Superstar", tiers: [{ tier: "Bronze", pos: ["WR"], slots: [1], reqs: [["rating", SPD, 85]] }] }];
  const r = fastestPath({ kind: "ability", key: "a", tier: "Bronze" }, { arch: arch(W), pos: "WR", dev: 2, ratings: at(HAVE), offset: 0, slots: [50], abilities: need, labels: RATING_LABEL }, { cap: 91, locked: [SPD], boosts: ups({ [SPD]: 2 }, { [SPD]: 3 }), limits });
  assert.deepEqual(steps(r), { [SPD]: 85 });
});

// ---------- the panel's ticks ----------

const router = { push() {}, replace() {}, refresh() {}, back() {}, forward() {}, prefetch() {} };
/** The calculator with every on/off state that starts off turned on: both store ticks among them. */
function render(t: TestContext, boosts?: PathBoost[], limits?: PathLimit[], formulas = realArch as unknown as CalcArch) {
  const real = React.useState;
  t.mock.method(React, "useState", ((initial?: unknown) => real(initial === false ? true : initial)) as typeof React.useState);
  const p = { id: 1, n: "Made Up", pos: "WR", t: "CHI", ovr: 80, age: 25, dev: 2, ratings: at({}), slots: [], held: [] };
  const tool = React.createElement(ArchetypeTool, {
    slug: "as", list: [], player: p, arch: formulas, abilities: [], positions: ["WR"], labels: RATING_LABEL,
    store: { season: 3, cap: 91, locked: ["SPD", "ACC", "STR"], ...(boosts ? { boosts } : {}), ...(limits ? { limits } : {}), canAct: true, viewer: "1" },
  });
  return renderToStaticMarkup(React.createElement(AppRouterContext.Provider, { value: router as never }, tool)).replace(/<!-- -->/g, "");
}

test("the ticks say what upgrades raise, past the OTA cap and past \"In-game upgrades\"", (t) => {
  const html = render(t, ups({ SPD: 2 }));
  assert.match(html, /Store rules: S3 OTA cap 91, no ACC, STR; stat upgrades raise SPD to 99/);
  assert.match(html, /In-game upgrades \(no ACC, AGI, COD[^)]*; store upgrades still raise SPD\)/);
});

test("the panel's path keeps to how many upgrades can be had", (t) => {
  const short = /takes more store upgrades than you can get/;
  assert.doesNotMatch(render(t, ups({ SPD: 2 }), [{ items: ["u0"], most: 1 }], arch({ [SPD]: 1 })), short);
  t.mock.restoreAll();
  assert.match(render(t, ups({ SPD: 2 }), [{ items: ["u0"], most: 0 }], arch({ [SPD]: 1 })), short);
});

test("without upgrades the ticks read as before", (t) => {
  const html = render(t);
  assert.match(html, /Store rules: S3 cap 91, no SPD, ACC, STR</);
  assert.match(html, /In-game upgrades \(no SPD, ACC, AGI, COD[^;)]*\)/);
});
