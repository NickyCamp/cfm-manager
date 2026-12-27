// EML incentives in the archetype calculator: the table's guard, and the planner that reaches a goal with incentive
// purchases alone. Made-up players and formulas; the last test runs the planner over the real formulas.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { score, type CalcAbility, type CalcArch, type CalcReq, type PathInput, type PathTarget } from "../src/lib/league/archetypeCalc";
import arch from "../src/lib/league/archetypes.json";
import { EML_INCENTIVES, incentiveCap, isEmlSlug } from "../src/lib/league/emlIncentives";
import { incentivePath, type IncentivePlan } from "../src/lib/league/incentivePath";
import { RATING_KEYS, RATING_LABEL } from "../src/lib/league/ratings";

const at = (r: number[], key: string) => r[RATING_KEYS.indexOf(key as never)];
const ratings = (over: Record<string, number> = {}, base = 70) => RATING_KEYS.map((k) => over[k] ?? base);

/** Two archetypes: one on hands and head, one on strength alone. */
const ARCH: CalcArch = { positions: { WR: "WR" }, groups: { WR: {
  Hands: { w: { catchRating: 0.5, awareRating: 0.5 }, b: 0 },
  Power: { w: { strengthRating: 1 }, b: 0 },
} } };

const ability = (key: string, ...reqs: CalcReq[]): CalcAbility => ({ key, title: key, kind: "Superstar", tiers: [{ tier: "Bronze", pos: ["WR"], slots: [1], reqs }] });
const needs = (...reqs: [string, number][]) => [ability("x", ...reqs.map(([k, n]): CalcReq => ["rating", k, n]))];
const TARGET: PathTarget = { kind: "ability", key: "x", tier: "Bronze" };

/** A Superstar receiver whose first slot is open long before any goal here. */
const input = (over: Partial<PathInput> = {}): PathInput => ({
  arch: ARCH, pos: "WR", dev: 2, ratings: ratings(), offset: 0, slots: [60, 80, 85], abilities: [], labels: RATING_LABEL, ...over,
});

function good(plan: IncentivePlan) {
  assert.ok(plan.ok, plan.ok ? "" : plan.reason);
  return plan;
}
function bad(plan: IncentivePlan) {
  assert.equal(plan.ok, false);
  return (plan as { reason: string }).reason;
}
const bought = (plan: IncentivePlan) => Object.fromEntries(good(plan).purchases.map((p) => [p.row, p.count]));

test("every rating the incentive rows name is one EA exports, and the module refuses to load otherwise", async () => {
  const known = new Set<string>(RATING_KEYS);
  for (const row of EML_INCENTIVES) for (const k of Object.keys(row.add)) assert.ok(known.has(k), `${row.label}: ${k}`);

  const dir = mkdtempSync(join(tmpdir(), "eml-incentives-"));
  try {
    const src = (f: string) => readFileSync(new URL(`../src/lib/league/${f}`, import.meta.url), "utf8");
    writeFileSync(join(dir, "package.json"), '{"type":"module"}');
    writeFileSync(join(dir, "ratings.ts"), src("ratings.ts"));
    const typo = src("emlIncentives.ts").replace("awareRating: 1", "awarenesRating: 1");
    assert.notEqual(typo, src("emlIncentives.ts"));
    writeFileSync(join(dir, "emlIncentives.ts"), typo);
    await assert.rejects(import(pathToFileURL(join(dir, "emlIncentives.ts")).href), /Mind names an unknown rating "awarenesRating"/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("only EML leagues have incentives", () => {
  assert.equal(isEmlSlug("eml27"), true);
  assert.equal(isEmlSlug("eml28"), true);
  assert.equal(isEmlSlug("ncl"), false);
  assert.equal(isEmlSlug("ncl27"), false);
});

test("an overall goal buys the cheapest rows, through the cheapest archetype", () => {
  // Hands to 71.5 is three Awareness (1.5 points); Power would take Bulk (3)
  const plan = good(incentivePath({ kind: "ovr", min: 72 }, input()));
  assert.deepEqual(bought(plan), { mind: 3 });
  assert.equal(plan.cost, 1.5);
  assert.equal(plan.via, "Hands");
  assert.deepEqual(plan.purchases[0].changes, [{ key: "awareRating", from: 70, to: 73 }, { key: "playRecRating", from: 70, to: 73 }]);
  assert.equal(at(plan.ratings, "awareRating"), 73);
  assert.deepEqual(plan.notes, ["Mind: the team may take 10 a season; this isn't tracked."]);
});

test("an archetype goal fills the cheaper row, then the next", () => {
  // Hands 70 → 75.5: Awareness gives its six (3 points), Catching the other five (5 points)
  const plan = good(incentivePath({ kind: "arch", name: "Hands", min: 76 }, input()));
  assert.deepEqual(bought(plan), { mind: 6, receiving: 5 });
  assert.equal(plan.cost, 8);
  assert.equal(plan.via, null);
});

test("an ability tier on one rating buys its row enough times, and the row's other ratings come with it", () => {
  const plan = good(incentivePath(TARGET, input({ abilities: needs(["cITRating", 75]) })));
  assert.deepEqual(bought(plan), { receiving: 5 });
  assert.equal(plan.cost, 5);
  for (const k of ["cITRating", "catchRating", "releaseRating", "routeRunDeepRating"]) assert.equal(at(plan.ratings, k), 75, k);
  assert.equal(at(plan.ratings, "awareRating"), 70);
});

test("Speed and Throw Power stop at 95", () => {
  const fast = (speed: number, min: number) => incentivePath(TARGET, input({ ratings: ratings({ speedRating: speed }), abilities: needs(["speedRating", min]) }));
  assert.equal(bad(fast(94, 96)), "needs Speed 96, above its 95 ceiling");
  const plan = good(fast(94, 95));
  assert.deepEqual(bought(plan), { speed: 1 });
  assert.equal(plan.cost, 5);
  assert.equal(at(plan.ratings, "speedRating"), 95);
  assert.deepEqual(plan.capped, ["speedRating"]);
  assert.ok(plan.notes.includes("Speed at the 95 ceiling."));

  const arm = input({ ratings: ratings({ throwPowerRating: 95 }), abilities: needs(["throwPowerRating", 96]) });
  assert.equal(bad(incentivePath(TARGET, arm)), "needs Throw Power 96, above its 95 ceiling");
});

test("a row raises its other ratings while the capped one stays at 95", () => {
  const plan = good(incentivePath(TARGET, input({ ratings: ratings({ speedRating: 95 }), abilities: needs(["jumpRating", 71]) })));
  assert.equal(at(plan.ratings, "speedRating"), 95);
  assert.equal(at(plan.ratings, "jumpRating"), 71);
  assert.ok(!plan.purchases[0].changes.some((c) => c.key === "speedRating"));
});

test("a rating already above a ceiling is never pulled down to it", () => {
  const plan = good(incentivePath(TARGET, input({ ratings: ratings({ speedRating: 97 }), abilities: needs(["jumpRating", 71]) })));
  assert.equal(at(plan.ratings, "speedRating"), 97);
});

test("the store's season cap doesn't apply", () => {
  const plan = good(incentivePath(TARGET, input({ ratings: ratings({ catchRating: 90 }, 90), abilities: needs(["catchRating", 94]) })));
  assert.equal(at(plan.ratings, "catchRating"), 94);
  const top = good(incentivePath(TARGET, input({ ratings: ratings({ catchRating: 95 }), abilities: needs(["catchRating", 99]) })));
  assert.equal(at(top.ratings, "catchRating"), 99);
});

test("what no purchase can reach is named", () => {
  const short = (over: Record<string, number>, req: [string, number]) => bad(incentivePath(TARGET, input({ ratings: ratings(over), abilities: needs(req) })));
  assert.equal(short({}, ["cITRating", 79]), "even Receiving at its player max of 6 leaves Catch In Traffic 3 short");
  assert.equal(short({}, ["catchRating", 100]), "needs Catching 100, above its 99 ceiling");
  assert.equal(short({}, ["kickRetRating", 71]), "needs Kick Return 71, which no incentive raises");
  assert.equal(short({}, ["strengthRating", 75]), "even Speed at its player max of 1 and Bulk at its player max of 1 leaves Strength 2 short");
  // six of each: Awareness +6 and Catching +6 are only 6 on Hands
  assert.equal(bad(incentivePath({ kind: "arch", name: "Hands", min: 80 }, input())), "even every incentive at its player max leaves Hands 4 short of 80");
  assert.equal(bad(incentivePath({ kind: "arch", name: "Hands", min: 99 }, input({ ratings: ratings({ catchRating: 99 }) }))),
    "even every incentive at its player max leaves Hands 11 short of 99; Catching is at its 99 ceiling");
});

test("Bulk is bought when its +2 Strength is the cheapest way there", () => {
  const plan = good(incentivePath({ kind: "arch", name: "Power", min: 72 }, input()));
  assert.deepEqual(bought(plan), { bulk: 1 });
  assert.equal(plan.cost, 3);
  assert.equal(at(plan.ratings, "strengthRating"), 72);
  assert.equal(at(plan.ratings, "speedRating"), 69);
  assert.ok(plan.notes.includes("Bulk: +10 lbs (weight isn't in the calculator's data)."));
});

test("Bulk never takes Speed under what the goal needs", () => {
  // one Strength short: Bulk (3) would drop Speed below 70, so it's the Speed row (5)
  const one = good(incentivePath(TARGET, input({ abilities: needs(["speedRating", 70], ["strengthRating", 71]) })));
  assert.deepEqual(bought(one), { speed: 1 });
  assert.equal(at(one.ratings, "speedRating"), 71);
  // three short takes both, and the Speed row makes good what Bulk takes
  const three = good(incentivePath(TARGET, input({ abilities: needs(["speedRating", 70], ["strengthRating", 73]) })));
  assert.deepEqual(bought(three), { bulk: 1, speed: 1 });
  assert.equal(three.cost, 8);
  assert.equal(at(three.ratings, "speedRating"), 70);
  assert.deepEqual(three.purchases.map((p) => p.row), ["bulk", "speed"], "Bulk first: its from → to leads the chain");
  assert.deepEqual(three.purchases[1].changes.find((c) => c.key === "strengthRating"), { key: "strengthRating", from: 72, to: 73 });
});

test("Impact Blocking counts from both Blocking and Contact", () => {
  const eight = good(incentivePath(TARGET, input({ abilities: needs(["impactBlockRating", 78]) })));
  assert.deepEqual(bought(eight), { blocking: 6, contact: 2 });
  assert.equal(eight.cost, 5);
  assert.equal(at(eight.ratings, "impactBlockRating"), 78);
  // with Tackle wanted too, Contact covers both and no Blocking is bought
  const both = good(incentivePath(TARGET, input({ abilities: needs(["impactBlockRating", 74], ["tackleRating", 74]) })));
  assert.deepEqual(bought(both), { contact: 4 });
  assert.equal(bad(incentivePath(TARGET, input({ abilities: needs(["impactBlockRating", 83]) }))),
    "even Blocking at its player max of 6 and Contact at its player max of 6 leaves Impact Blocking 1 short");
});

test("halves add up exactly", () => {
  const plan = good(incentivePath(TARGET, input({ abilities: needs(["awareRating", 71], ["staminaRating", 71], ["kickPowerRating", 71], ["tackleRating", 71]) })));
  assert.equal(plan.cost, 2.5);
  assert.equal(String(plan.cost), "2.5");
});

test("a goal he already meets costs nothing", () => {
  const met = good(incentivePath({ kind: "ovr", min: 70 }, input()));
  assert.deepEqual([met.cost, met.purchases, met.already], [0, [], "met"]);
  const held = good(incentivePath(TARGET, input({ abilities: needs(["catchRating", 99]), has: "Bronze" })));
  assert.deepEqual([held.cost, held.purchases, held.already], [0, [], "held"]);
});

test("the goal's own refusals come through, and estimated tiers are marked", () => {
  assert.equal(bad(incentivePath(TARGET, input({ dev: 0, abilities: needs(["catchRating", 75]) }))), "only Superstar and X-Factor players get ability slots");
  const a = needs(["catchRating", 72]);
  a[0].tiers[0].estimated = true;
  assert.equal(good(incentivePath(TARGET, input({ abilities: a }))).estimated, true);
});

test("no plan holds a purchase the goal can do without", () => {
  const A = arch as unknown as CalcArch;
  let seed = 7;
  const rand = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
  const scores = (pos: string, r: number[]) => Object.entries(A.groups[A.positions[pos]]).map(([name, f]) => [name, score(f, r)] as const);
  // the same purchases applied from scratch: what's lowered first, then raises up to the ceiling
  const apply = (start: number[], counts: Record<string, number>) => start.map((v, i) => {
    let up = 0, down = 0;
    for (const row of EML_INCENTIVES) {
      const d = (row.add[RATING_KEYS[i]] ?? 0) * (counts[row.key] ?? 0);
      if (d > 0) up += d; else down -= d;
    }
    v -= down;
    return Math.min(Math.max(v, incentiveCap(RATING_KEYS[i])), v + up);
  });

  let plans = 0;
  for (let n = 0; n < 300; n++) {
    const pos = Object.keys(A.positions)[rand(Object.keys(A.positions).length)];
    const start = RATING_KEYS.map(() => 55 + rand(45));
    const names = Object.keys(A.groups[A.positions[pos]]);
    const name = names[rand(names.length)];
    const best = Math.round(Math.max(...scores(pos, start).map((s) => s[1])));
    const need: [string, number][] = Array.from({ length: 1 + rand(3) }, () => {
      const k = Object.keys(EML_INCENTIVES[rand(EML_INCENTIVES.length)].add)[0];
      return [k, Math.min(incentiveCap(k), at(start, k) + rand(5))];
    });
    const target: PathTarget = n % 3 === 0 ? { kind: "ovr", min: best + 1 + rand(3) }
      : n % 3 === 1 ? { kind: "arch", name, min: Math.round(score(A.groups[A.positions[pos]][name], start)) + 1 + rand(3) }
      : TARGET;
    const abilities = needs(...need).map((a) => ({ ...a, tiers: [{ ...a.tiers[0], pos: [pos] }] }));
    const plan = incentivePath(target, input({ arch: A, pos, ratings: start, abilities, slots: [1] }));
    if (!plan.ok || !plan.purchases.length) continue;
    plans++;

    const met = (r: number[]) => target.kind === "ovr" ? scores(pos, r).some(([, s]) => Math.round(s) >= target.min)
      : target.kind === "arch" ? Math.round(score(A.groups[A.positions[pos]][target.name], r)) >= target.min
      // (the open slot also wants an overall of 1, which anyone has)
      : need.every(([k, min]) => at(r, k) >= min);
    const counts = bought(plan);
    assert.deepEqual(apply(start, counts), plan.ratings, `case ${n}: the ratings are what the purchases give`);
    assert.ok(met(plan.ratings), `case ${n}: the goal is met`);
    assert.equal(plan.cost, plan.purchases.reduce((a, p) => a + p.cost, 0), `case ${n}: cost`);
    for (const p of plan.purchases) {
      assert.ok(p.count <= EML_INCENTIVES.find((r) => r.key === p.row)!.playerMax, `case ${n}: ${p.row} over its player max`);
      assert.ok(!met(apply(start, { ...counts, [p.row]: p.count - 1 })), `case ${n}: a ${p.label} purchase isn't needed`);
    }
  }
  assert.ok(plans > 100, `only ${plans} plans to check`);
});
