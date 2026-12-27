// The EML incentive planner (Nick, 2026-12-27): the fastest path's goal reached with incentive purchases alone, as cheaply
// in incentive points as the search finds. Pure and client-safe, like archetypeCalc.ts, and the goal is read by the
// same pathNeeds. Store rules don't apply: no season cap and nothing locked, only the incentive ceilings.
//
// One purchase moves several ratings at once, so this isn't fastestPath's one-rating-at-a-time climb:
//  - the rows one player takes once (Speed, Throw Power, Bulk) are tried every way, on and off;
//  - for each of those, the other rows are bought greedily, best gain per point first;
//  - then every purchase the goal turns out not to need is taken back.
// Costs are counted in tenths of a point, so halves add up exactly.
import { RATING_KEYS, RATING_LABEL } from "./ratings";
import { bestOf, pathNeeds, score, type CalcFormula, type PathInput, type PathTarget } from "./archetypeCalc";
import { EML_INCENTIVES, INCENTIVE_RATINGS, incentiveCap, rowsRaising } from "./emlIncentives";

export type IncentiveChange = { key: string; from: number; to: number };
/** cost: incentive points for all `count` purchases of the row. changes: only the ratings it moved. */
export type IncentivePurchase = { row: string; label: string; count: number; cost: number; changes: IncentiveChange[] };
/**
 * purchases are in the order to make them (Bulk first: at a ceiling, its −1 Speed makes room for the Speed row's +1),
 * and each one's from → to carries on from the one before. ratings: all of his ratings after, in RATING_KEYS order.
 * via: the archetype an overall goal is reached through. capped: ratings the plan raises that sit at their ceiling.
 * already: "held" he has the ability at that tier, "met" his ratings are there with nothing bought.
 */
export type IncentivePlan = { estimated?: boolean } & (
  | { ok: true; purchases: IncentivePurchase[]; cost: number; ratings: number[]; via: string | null; capped: string[]; notes: string[]; already?: "held" | "met" }
  | { ok: false; reason: string });

const EPS = 1e-9;
const ROWS = EML_INCENTIVES;
const ALL = ROWS.map((_, i) => i);
const ONCE = ALL.filter((i) => ROWS[i].playerMax === 1);
const MANY = ALL.filter((i) => ROWS[i].playerMax > 1);
const PRICE = ROWS.map((r) => Math.round(r.cost * 10));
/** The order purchases are applied and listed in: the rows that lower a rating first. */
const ORDER = [...ALL].sort((a, b) => Number(lowers(b)) - Number(lowers(a)));
function lowers(i: number) { return Object.values(ROWS[i].add).some((n) => n < 0); }

const idx = (k: string) => RATING_KEYS.indexOf(k as never);

/** His ratings after buying `counts` (one per row). What's lowered comes off first; a raise stops at the ceiling and
 *  never pulls down a rating already above it. */
function apply(start: number[], counts: number[]): number[] {
  const up = new Map<number, number>(), down = new Map<number, number>();
  counts.forEach((n, ri) => {
    if (!n) return;
    for (const [k, d] of Object.entries(ROWS[ri].add)) {
      const m = d > 0 ? up : down, i = idx(k);
      m.set(i, (m.get(i) || 0) + n * Math.abs(d));
    }
  });
  const r = [...start];
  for (const [i, n] of down) r[i] -= n;
  for (const [i, n] of up) r[i] = Math.min(Math.max(r[i], incentiveCap(RATING_KEYS[i])), r[i] + n);
  return r;
}

/** An archetype score he has to reach (t), for an archetype goal (of) or as the route to an overall. */
type Con = { name: string; f: CalcFormula; t: number; min: number; overall: boolean };
type Attempt = { ok: boolean; counts: number[]; r: number[] };

/** Cheapest incentive purchases found that reach the target from `p.ratings`, or why it can't be done. */
export function incentivePath(target: PathTarget, p: PathInput): IncentivePlan {
  const need = pathNeeds(target, p);
  if (!need.ok) return need;
  const flag = need.estimated ? { estimated: true } : {};
  const nothing = { ok: true as const, purchases: [], cost: 0, ratings: p.ratings, via: null, capped: [], notes: [] };
  if (need.already) return { ...nothing, already: "held" };
  const { formulas, mins, archMins, ovrMin } = need;
  const ovrAt = ovrMin - p.offset - 0.5;

  const base: Con[] = [...archMins].map(([name, min]) => ({ name, f: formulas[name], t: min - 0.5, min, overall: false }));
  const routes: (Con | null)[] = ovrMin > 0 ? Object.entries(formulas).map(([name, f]) => ({ name, f, t: ovrAt, min: ovrMin, overall: true })) : [null];

  const minsMet = (r: number[]) => [...mins].every(([i, m]) => r[i] >= m);
  // the whole goal: the overall counts through any archetype, not only the one the plan was built for
  const goalMet = (r: number[]) => minsMet(r) && base.every((c) => score(c.f, r) >= c.t - EPS)
    && (ovrMin <= 0 || Object.values(formulas).some((f) => score(f, r) >= ovrAt - EPS));

  function greedy(preset: number[], cons: Con[]): Attempt {
    const counts = [...preset];
    let r = apply(p.ratings, counts);
    for (;;) {
      const short = [...mins].filter(([i, m]) => r[i] < m);
      const unmet = cons.filter((c) => score(c.f, r) < c.t - EPS);
      if (!short.length && !unmet.length) return { ok: true, counts, r };
      // gain per point, hard minimums first: they have to be bought anyway, and what they spill over counts afterwards
      let best: { ri: number; m: number; s: number; r: number[] } | null = null;
      for (const ri of MANY) {
        if (counts[ri] >= ROWS[ri].playerMax) continue;
        counts[ri]++;
        const next = apply(p.ratings, counts);
        counts[ri]--;
        const m = short.reduce((a, [i, min]) => a + Math.min(next[i], min) - r[i], 0) / PRICE[ri];
        const s = unmet.reduce((a, c) => a + Math.min(score(c.f, next), c.t) - score(c.f, r), 0) / PRICE[ri];
        if (m <= EPS && s <= EPS) continue;
        const better = !best || m > best.m + EPS
          || (m > best.m - EPS && (s > best.s + EPS || (s > best.s - EPS && PRICE[ri] < PRICE[best.ri])));
        if (better) best = { ri, m, s, r: next };
      }
      if (!best) return { ok: false, counts, r };
      counts[best.ri]++;
      r = best.r;
    }
  }

  /** Takes back purchases the goal doesn't need, the dearest per unit of help first. */
  function trim(counts: number[], cons: Con[]) {
    const help = (ri: number) => Object.entries(ROWS[ri].add).reduce(
      (a, [k, d]) => a + d * (cons.reduce((w, c) => w + (c.f.w[k] || 0), 0) + (mins.has(idx(k)) ? 1 : 0)), 0) / PRICE[ri];
    const order = ALL.filter((ri) => counts[ri]).sort((a, b) => help(a) - help(b) || PRICE[b] - PRICE[a]);
    // again until nothing moves: taking Bulk back gives Speed back, which can free another purchase
    for (let changed = true; changed;) {
      changed = false;
      for (const ri of order) {
        while (counts[ri] > 0) {
          counts[ri]--;
          if (!goalMet(apply(p.ratings, counts))) { counts[ri]++; break; }
          changed = true;
        }
      }
    }
  }

  let best: { counts: number[]; cost: number; n: number } | null = null;
  // the nearest miss, to say what's short
  let miss: { short: number; off: number; at: Attempt; cons: Con[] } | null = null;
  for (const route of routes) {
    const cons = route ? [...base, route] : base;
    for (let mask = 0; mask < 1 << ONCE.length; mask++) {
      const preset = ROWS.map(() => 0);
      ONCE.forEach((ri, b) => { if (mask & (1 << b)) preset[ri] = 1; });
      const at = greedy(preset, cons);
      if (!at.ok) {
        const short = [...mins].reduce((a, [i, m]) => a + Math.max(0, m - at.r[i]), 0);
        const off = cons.reduce((a, c) => Math.max(a, c.t - score(c.f, at.r)), 0);
        if (!miss || short < miss.short || (short === miss.short && off < miss.off - EPS)) miss = { short, off, at, cons };
        continue;
      }
      trim(at.counts, cons);
      const cost = at.counts.reduce((a, n, ri) => a + n * PRICE[ri], 0);
      const n = at.counts.reduce((a, c) => a + c, 0);
      if (!best || cost < best.cost || (cost === best.cost && n < best.n)) best = { counts: at.counts, cost, n };
    }
  }
  if (!best) return { ok: false, reason: miss ? why(miss.at, miss.cons, mins, p) : "can't get there", ...flag };
  if (!best.n) return { ...nothing, already: "met", ...flag };

  // each purchase's from → to, on from the one before
  const soFar = ROWS.map(() => 0);
  let r = p.ratings;
  const purchases: IncentivePurchase[] = [];
  for (const ri of ORDER) {
    const count = best.counts[ri];
    if (!count) continue;
    soFar[ri] = count;
    const next = apply(p.ratings, soFar);
    const changes = Object.keys(ROWS[ri].add).map((key) => ({ key, from: r[idx(key)], to: next[idx(key)] })).filter((c) => c.from !== c.to);
    purchases.push({ row: ROWS[ri].key, label: ROWS[ri].label, count, cost: (count * PRICE[ri]) / 10, changes });
    r = next;
  }

  const capped = [...new Set(purchases.flatMap((x) => Object.entries(ROWS.find((row) => row.key === x.row)!.add).filter(([, d]) => d > 0).map(([k]) => k)))]
    .filter((k) => r[idx(k)] >= incentiveCap(k));
  const notes: string[] = [];
  for (const cap of [...new Set(capped.map(incentiveCap))].sort((a, b) => a - b)) {
    const names = capped.filter((k) => incentiveCap(k) === cap).map((k) => label(p, k));
    notes.push(`${names.join(", ")} at the ${cap} ceiling.`);
  }
  for (const x of purchases) {
    const row = ROWS.find((row) => row.key === x.row)!;
    if (row.key === "bulk" && row.note) notes.push(`${row.label}: ${row.note} (weight isn't in the calculator's data).`);
  }
  for (const x of purchases) notes.push(`${x.label}: the team may take ${ROWS.find((row) => row.key === x.row)!.teamMax} a season; this isn't tracked.`);

  const startBest = Math.round(bestOf(Object.fromEntries(Object.entries(formulas).map(([n, f]) => [n, score(f, p.ratings)])))[1]) + p.offset;
  const via = ovrMin > startBest ? bestOf(Object.fromEntries(Object.entries(formulas).map(([n, f]) => [n, score(f, r)])))[0] : null;
  return { ok: true, purchases, cost: best.cost / 10, ratings: r, via, capped, notes, ...flag };
}

const label = (p: PathInput, key: string) => p.labels[key] || RATING_LABEL[key] || key;

/** Why the nearest miss falls short: a hard minimum first, else the archetype score it couldn't reach. */
function why(at: Attempt, cons: Con[], mins: Map<number, number>, p: PathInput): string {
  const short = [...mins].find(([i, m]) => at.r[i] < m);
  if (short) {
    const [i, min] = short;
    const key = RATING_KEYS[i], name = label(p, key), cap = incentiveCap(key);
    if (min > cap) return `needs ${name} ${min}, above its ${cap} ceiling`;
    if (!INCENTIVE_RATINGS.has(key)) return `needs ${name} ${min}, which no incentive raises`;
    if (p.ratings[i] >= min) return `Bulk's −1 would drop ${name} below the ${min} he needs`;
    const rows = rowsRaising(key).map((x) => `${x.label} at its player max of ${x.playerMax}`).join(" and ");
    return `even ${rows} leaves ${name} ${min - at.r[i]} short`;
  }
  const worst = [...cons].sort((a, b) => b.t - score(b.f, at.r) - (a.t - score(a.f, at.r)))[0];
  const n = Math.max(1, Math.ceil(worst.t - score(worst.f, at.r) - EPS));
  const stuck = Object.keys(worst.f.w).filter((k) => worst.f.w[k] > 0 && INCENTIVE_RATINGS.has(k) && at.r[idx(k)] >= incentiveCap(k));
  const ceilings = stuck.length ? `; ${stuck.map((k) => `${label(p, k)} is at its ${incentiveCap(k)} ceiling`).join(", ")}` : "";
  return `even every incentive at its player max leaves ${worst.name} ${n} short of ${worst.min}${worst.overall ? " overall" : ""}${ceilings}`;
}
