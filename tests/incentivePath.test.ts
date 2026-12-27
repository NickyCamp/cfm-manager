// EML incentives in the archetype calculator: the table's check, and the planner that reaches a goal with incentive
// purchases alone. Made-up players and formulas; the last test checks it against a brute force over the real formulas.
import { test } from "node:test";
import assert from "node:assert/strict";
import abilityData from "../src/lib/league/abilities-data.json";
import { abilityEligibility, archetypeScores, bestOf, pathNeeds, score, tierRank, type CalcAbility, type CalcArch, type CalcReq, type PathInput, type PathTarget } from "../src/lib/league/archetypeCalc";
import arch from "../src/lib/league/archetypes.json";
import { EML_INCENTIVES, incentiveCap, incentiveTableProblems, isEmlSlug } from "../src/lib/league/emlIncentives";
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

test("the shipped incentive table has nothing wrong with it", () => {
  assert.deepEqual(incentiveTableProblems(), []);
});

test("a broken incentive table is reported, not thrown", () => {
  const mind = EML_INCENTIVES.find((r) => r.key === "mind")!;
  const problems = (over: object) => incentiveTableProblems([{ ...mind, ...over }]).join("; ");
  assert.match(problems({ add: { awarenesRating: 1 } }), /Mind names an unknown rating "awarenesRating"/);
  assert.match(problems({ cost: 0.3 }), /Mind costs 0\.3, which isn't a multiple of 0\.5/);
  assert.match(problems({ playerMax: 0 }), /Mind's player max is 0/);
  assert.match(incentiveTableProblems([mind, mind]).join("; "), /two rows share the key "mind"/);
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

test("only Speed and Throw Power stop at 95: Jumping and Strength go on up", () => {
  const jump = good(incentivePath(TARGET, input({ ratings: ratings({ jumpRating: 95, speedRating: 95 }), abilities: needs(["jumpRating", 96]) })));
  assert.equal(at(jump.ratings, "jumpRating"), 96);
  const str = good(incentivePath(TARGET, input({ ratings: ratings({ strengthRating: 94 }), abilities: needs(["strengthRating", 96]) })));
  assert.deepEqual(bought(str), { bulk: 1 });
  assert.equal(at(str.ratings, "strengthRating"), 96);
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

// The planner promises the fewest incentive points, so it is checked against a search that shares none of its code: every
// count of every row the goal reads, with its own rating arithmetic, pruned only by what has been spent. Ranked as the
// planner ranks: tenths of a point, then purchases.
const rankOf = (tenths: number, purchases: number) => tenths * 1000 + purchases;
const ratingAt = (k: string) => RATING_KEYS.indexOf(k as never);

/** The best rank under `limit` that reaches the goal, or null. */
function bruteForce(A: CalcArch, target: PathTarget, p: PathInput, limit: number): number | null {
  const need = pathNeeds(target, p);
  assert.ok(need.ok);
  const { formulas, mins, archMins, ovrMin } = need;
  const read = [...(ovrMin > 0 ? Object.values(formulas) : []), ...[...archMins.keys()].map((n) => formulas[n])];
  const rel = new Set([...mins.keys(), ...read.flatMap((f) => Object.keys(f.w).map(ratingAt))]);
  const rows = EML_INCENTIVES.filter((r) => r.playerMax > 1 && Object.keys(r.add).some((k) => rel.has(ratingAt(k))));
  const once = EML_INCENTIVES.filter((r) => r.playerMax === 1);
  const price = (r: (typeof rows)[number]) => rankOf(Math.round(r.cost * 10), 1);
  const full = [...p.ratings];
  // the goal as flat lists, worked out once: this is asked at every node
  const fast = (f: CalcArch["groups"][string][string], need: number) => ({ b: f.b, need: need - 0.5 - 1e-9, w: Object.entries(f.w).map(([k, w]) => [ratingAt(k), w] as const) });
  const hard = [...mins], all = [...archMins].map(([n, m]) => fast(formulas[n], m));
  const any = ovrMin > 0 ? Object.values(formulas).map((f) => fast(f, ovrMin - p.offset)) : [];
  const reaches = (f: (typeof all)[number]) => { let s = f.b; for (const [i, w] of f.w) s += w * full[i]; return s >= f.need; };
  const met = () => {
    for (const [i, m] of hard) if (full[i] < m) return false;
    for (const f of all) if (!reaches(f)) return false;
    return !any.length || any.some(reaches);
  };
  let found: number | null = null, bound = limit;
  for (let mask = 0; mask < 1 << once.length; mask++) {
    const taken = once.filter((_, b) => mask & (1 << b));
    for (const i of rel) {
      const k = RATING_KEYS[i];
      const up = taken.reduce((a, r) => a + Math.max(0, r.add[k] ?? 0), 0), down = taken.reduce((a, r) => a - Math.min(0, r.add[k] ?? 0), 0);
      const v = p.ratings[i] - down;
      full[i] = Math.min(Math.max(v, incentiveCap(k)), v + up);
    }
    const walk = (d: number, rank: number) => {
      if (rank >= bound) return;
      if (met()) { bound = found = rank; return; }
      if (d === rows.length) return;
      const moved = Object.entries(rows[d].add).map(([k, step]) => [ratingAt(k), step] as const).filter(([i]) => rel.has(i));
      const was = moved.map(([i]) => full[i]);
      for (let n = 0; n <= rows[d].playerMax && rank + n * price(rows[d]) < bound; n++) {
        moved.forEach(([i, step], x) => { full[i] = Math.min(Math.max(was[x], incentiveCap(RATING_KEYS[i])), was[x] + n * step); });
        walk(d + 1, rank + n * price(rows[d]));
      }
      moved.forEach(([i], x) => { full[i] = was[x]; });
    };
    walk(0, taken.reduce((a, r) => a + price(r), 0));
  }
  return found;
}

test("no cheaper plan than the planner's exists, over seeded goals of every kind at every position", () => {
  const A = arch as unknown as CalcArch;
  const abilities = Object.entries((abilityData as unknown as { abilities: Record<string, Omit<CalcAbility, "key">> }).abilities).map(([key, a]) => ({ key, ...a }));
  let seed = 3;
  const rand = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
  const PER = 6;
  let checked = 0, refused = 0;
  for (const pos of Object.keys(A.positions)) {
    const formulas = A.groups[A.positions[pos]], names = Object.keys(formulas);
    const mine = abilities.filter((a) => a.tiers.some((t) => t.pos.includes(pos)));
    for (const kind of ["ovr", "arch", "ability"] as const) {
      let have = 0;
      for (let n = 0; n < 400 && have < PER; n++) {
        const floor = 45 + rand(45), spread = 8 + rand(30), offset = rand(5) - 2;
        const start = RATING_KEYS.map(() => Math.min(99, floor + rand(spread)));
        let target: PathTarget;
        if (kind === "ovr") target = { kind, min: Math.round(Math.max(...names.map((x) => score(formulas[x], start)))) + offset + 1 + rand(8) };
        else if (kind === "arch") { const name = names[rand(names.length)]; target = { kind, name, min: Math.round(score(formulas[name], start)) + 1 + rand(10) }; }
        else {
          const a = mine[rand(mine.length)], tiers = a.tiers.filter((t) => t.pos.includes(pos));
          for (const t of tiers) for (const [type, k, min] of t.reqs) if (type === "rating") start[ratingAt(k)] = Math.min(99, min - rand(8));
          target = { kind, key: a.key, tier: tiers[rand(tiers.length)].tier };
        }
        const p = input({ arch: A, pos, dev: 3, ratings: start, offset, slots: [0, 70, 75, 80, 85, 90], abilities });
        if (!pathNeeds(target, p).ok) continue;
        const plan = incentivePath(target, p);
        const where = `${pos} ${JSON.stringify(target)}`;
        if (!plan.ok) { assert.equal(bruteForce(A, target, p, Infinity), null, `${where}: refused, but it can be bought`); refused++; continue; }
        if (!plan.purchases.length) continue;
        have++; checked++;
        const counts = bought(plan);
        const rank = rankOf(Math.round(plan.cost * 10), plan.purchases.reduce((a, x) => a + x.count, 0));
        assert.equal(bruteForce(A, target, p, rank), null, `${where}: a cheaper plan than ${JSON.stringify(counts)} exists`);

        // and the plan is what it says: the purchases give these ratings, inside the player maxes, at this price
        const rebuilt = start.map((v, i) => {
          let up = 0, down = 0;
          for (const row of EML_INCENTIVES) {
            const d = (row.add[RATING_KEYS[i]] ?? 0) * (counts[row.key] ?? 0);
            if (d > 0) up += d; else down -= d;
          }
          v -= down;
          return Math.min(Math.max(v, incentiveCap(RATING_KEYS[i])), v + up);
        });
        assert.deepEqual(plan.ratings, rebuilt, where);
        assert.equal(plan.cost, plan.purchases.reduce((a, x) => a + x.cost, 0), where);
        for (const x of plan.purchases) assert.ok(x.count <= EML_INCENTIVES.find((r) => r.key === x.row)!.playerMax, where);
        // the calculator's own ability list shows the tier once the plan is applied
        if (target.kind === "ability") {
          const scores = archetypeScores(A, pos, plan.ratings)!;
          const ovr = Math.min(99, Math.round(bestOf(scores)[1]) + offset);
          const shown = abilityEligibility(abilities, { pos, ovr, dev: 3, ratings: plan.ratings, scores, slots: p.slots, labels: RATING_LABEL }).eligible;
          assert.ok(tierRank(shown.find((e) => e.ability.key === target.key)?.tier) >= tierRank(target.tier), `${where}: the tier isn't shown`);
        }
      }
      assert.equal(have, PER, `${pos} ${kind}: too few goals to check`);
    }
  }
  assert.equal(checked, Object.keys(A.positions).length * 3 * PER);
  assert.ok(refused > 20, "refusals are checked too");
});
