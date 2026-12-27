// The EML incentive planner (Nick, 2026-12-27): the fastest path's goal reached with incentive purchases alone, for
// the fewest incentive points there are (then the fewest purchases). Pure and client-safe, like archetypeCalc.ts, and the
// goal is read by the same pathNeeds. Store rules don't apply: no season cap and nothing locked, only the incentive
// ceilings.
//
// One purchase moves several ratings at once, so this isn't fastestPath's one-rating-at-a-time climb. It is an exact
// search, not a greedy one:
//  - the rows one player takes once (Speed, Throw Power, Bulk) are tried every way, on and off;
//  - an overall goal is tried through each archetype;
//  - for each, every number of each other row is tried, leaving a branch only when a lower bound on what it still has to
//    spend shows it can't beat the best plan found (bound() below). The bound is never above the true cost, so nothing
//    cheaper is ever skipped. tests/incentivePath.test.ts checks the plans against a brute force.
// Costs are counted in tenths of a point, so halves add up exactly.
import { RATING_KEYS, RATING_LABEL } from "./ratings";
import { bestOf, pathNeeds, score, type CalcFormula, type PathInput, type PathTarget } from "./archetypeCalc";
import { EML_INCENTIVES, INCENTIVE_RATINGS, incentiveCap, rowsRaising } from "./emlIncentives";
import { appliedText, hasApplied, type AppliedIncentives } from "./incentiveApplied";

export type IncentiveChange = { key: string; from: number; to: number };
/** cost: incentive points for all `count` purchases of the row. changes: only the ratings it moved. */
export type IncentivePurchase = { row: string; label: string; count: number; cost: number; changes: IncentiveChange[] };
/**
 * purchases are in the order to make them (Bulk first: at a ceiling, its −1 Speed makes room for the Speed row's +1),
 * and each one's from → to carries on from the one before. ratings: all of his ratings after, in RATING_KEYS order.
 * via: the archetype an overall goal is reached through. capped: ratings where a ceiling swallowed points of the plan.
 * already: "held" he has the ability at that tier, "met" his ratings are there with nothing bought.
 */
export type IncentivePlan = { estimated?: boolean } & (
  | { ok: true; purchases: IncentivePurchase[]; cost: number; ratings: number[]; via: string | null; capped: string[]; notes: string[]; already?: "held" | "met" }
  | { ok: false; reason: string });

const EPS = 1e-9;
const ROWS = EML_INCENTIVES;
const ALL = ROWS.map((_, i) => i);
const ONCE = ALL.filter((i) => ROWS[i].playerMax === 1);
/** The search counts on these only ever raising ratings (Bulk, which lowers one, is taken once). */
const MANY = ALL.filter((i) => ROWS[i].playerMax > 1);
const PRICE = ROWS.map((r) => Math.round(r.cost * 10));
/** Every cost is a whole number of these tenths, so a bound can be rounded up to one. */
const STEP = PRICE.reduce((a, b) => { while (b) [a, b] = [b, a % b]; return a; });
/** A plan's rank is its tenths × UNIT + its purchases: cheapest first, then fewest purchases. */
const UNIT = 1000;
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

/**
 * The ratings where a ceiling swallowed points of `counts` that cost him something: he wasn't already past it, or Bulk
 * took him down and it won't let him back. A rating already above its ceiling and left alone isn't one.
 */
function clipped(start: number[], counts: number[]): string[] {
  const after = apply(start, counts);
  const moved = new Map<string, { up: number; down: number }>();
  counts.forEach((n, ri) => {
    if (!n) return;
    for (const [k, d] of Object.entries(ROWS[ri].add)) {
      const m = moved.get(k) ?? { up: 0, down: 0 };
      if (d > 0) m.up += n * d; else m.down -= n * d;
      moved.set(k, m);
    }
  });
  return [...moved].filter(([k, { up, down }]) => {
    const i = idx(k);
    return up > 0 && after[i] < start[i] - down + up && (start[i] <= incentiveCap(k) || after[i] < start[i]);
  }).map(([k]) => k);
}

/** An archetype score he has to reach (t), for an archetype goal or as the route to an overall. */
type Con = { name: string; f: CalcFormula; t: number; min: number; overall: boolean };
type Best = { rank: number; counts: number[] } | null;

/**
 * The cheapest way to finish from `preset` (the once-only rows, on or off) that beats `best`, else `best`. The caller has
 * checked that buying everything reaches the goal. left: how many of each row he can still take. Exact: every count of
 * every row that can help is either tried or ruled out by bound().
 */
function cheapest(start: number[], preset: number[], left: number[], cons: Con[], mins: Map<number, number>, best: Best): Best {
  const counts = [...preset];
  const r = apply(start, preset);
  // only positive weights can bring a score up
  const weights = cons.map((c) => Object.entries(c.f.w).map(([k, w]) => [idx(k), w] as const).filter(([i, w]) => i >= 0 && w > 0));
  const total = cons.map((c) => Object.entries(c.f.w).map(([k, w]) => [idx(k), w] as const).filter(([i]) => i >= 0));
  const scoreOf = (ci: number) => total[ci].reduce((a, [i, w]) => a + w * (r[i] ?? 0), cons[ci].f.b);
  const top = (i: number) => Math.max(r[i], incentiveCap(RATING_KEYS[i]));
  const addsOf = (ri: number) => Object.entries(ROWS[ri].add).map(([k, d]) => [idx(k), d] as const);

  // the rows that can help, the best value first so a good plan is found early
  const value = (ri: number) => addsOf(ri).reduce((a, [i, d]) => a
    + weights.reduce((w, c) => w + (c.find(([j]) => j === i)?.[1] ?? 0), 0) * Math.max(0, Math.min(top(i), r[i] + d) - r[i])
    + (r[i] < (mins.get(i) ?? 0) ? 1 : 0), 0) / PRICE[ri];
  const rows = MANY.map((ri) => ({ ri, v: value(ri) })).filter((x) => x.v > 0 && left[x.ri] > 0).sort((a, b) => b.v - a.v).map((x) => x.ri);
  const adds = rows.map(addsOf);
  const price = rows.map((ri) => PRICE[ri]);
  const max = rows.map((ri) => left[ri]);

  // a minimum only one row can raise forces that many of it; one that two rows share (Impact Blocking) is bounded apart
  const forced = rows.map(() => 0);
  const shared: { i: number; min: number; from: number[] }[] = [];
  for (const [i, min] of mins) {
    if (r[i] >= min) continue;
    const from = rows.map((_, j) => j).filter((j) => adds[j].some(([x]) => x === i));
    if (from.length === 1) forced[from[0]] = Math.max(forced[from[0]], min - r[i]);
    else if (from.length) shared.push({ i, min, from: from.sort((a, b) => price[a] - price[b]) });
  }

  // what the k-th purchase of each row adds to each score, on its own: never less than it adds beside other rows
  const gain = (ci: number, j: number, k: number) => adds[j].reduce((a, [i, d]) => {
    const w = weights[ci].find(([x]) => x === i)?.[1];
    return w ? a + w * (Math.min(top(i), r[i] + k * d) - Math.min(top(i), r[i] + (k - 1) * d)) : a;
  }, 0);
  const units = cons.map((_, ci) => rows.flatMap((_, j) => Array.from({ length: max[j] }, (_, n) => ({ j, k: n + 1, g: gain(ci, j, n + 1) })))
    .filter((u) => u.g > 0).sort((a, b) => b.g / price[b.j] - a.g / price[a.j]));
  const forcedGain = units.map((list) => rows.map((_, j) => list.reduce((a, u) => (u.j === j && u.k <= forced[j] ? a + u.g : a), 0)));

  /** The least the rows from `d` on can add to a plan's rank: their forced purchases, then for the hardest score (or
   *  shared minimum) its missing amount bought at the best value going, part purchases allowed. Infinity: out of reach. */
  function bound(d: number): number {
    let cost = 0, n = 0, more = 0;
    for (let j = d; j < rows.length; j++) { cost += forced[j] * price[j]; n += forced[j]; }
    for (let ci = 0; ci < cons.length; ci++) {
      let gap = cons[ci].t - EPS - scoreOf(ci);
      for (let j = d; j < rows.length; j++) gap -= forcedGain[ci][j];
      if (gap <= 0) continue;
      let spend = 0;
      for (const u of units[ci]) {
        if (u.j < d || u.k <= forced[u.j]) continue;
        spend += price[u.j] * Math.min(1, gap / u.g);
        gap -= u.g;
        if (gap <= 0) break;
      }
      if (gap > EPS) return Infinity;
      more = Math.max(more, spend);
    }
    for (const m of shared) {
      let gap = m.min - r[m.i];
      for (const j of m.from) if (j >= d) gap -= forced[j];
      let spend = 0;
      for (const j of m.from) {
        if (j < d || gap <= 0) continue;
        const take = Math.min(gap, max[j] - forced[j]);
        spend += take * price[j];
        gap -= take;
      }
      if (gap > 0) return Infinity;
      more = Math.max(more, spend);
    }
    return Math.ceil((cost + more) / STEP - 1e-6) * STEP * UNIT + n + (more > 0 ? 1 : 0);
  }

  const met = () => {
    for (const [i, min] of mins) if (r[i] < min) return false;
    for (let ci = 0; ci < cons.length; ci++) if (scoreOf(ci) < cons[ci].t - EPS) return false;
    return true;
  };

  function walk(d: number, spent: number) {
    if (best && spent >= best.rank) return;
    if (met()) { best = { rank: spent, counts: [...counts] }; return; }
    if (d === rows.length) return;
    const least = bound(d);
    if (least === Infinity || (best && spent + least >= best.rank)) return;
    const ri = rows[d], was = adds[d].map(([i]) => r[i]);
    for (let n = max[d]; n >= forced[d]; n--) {
      counts[ri] = n;
      adds[d].forEach(([i, step], x) => { r[i] = Math.min(Math.max(was[x], incentiveCap(RATING_KEYS[i])), was[x] + n * step); });
      walk(d + 1, spent + n * (price[d] * UNIT + 1));
    }
    counts[ri] = 0;
    adds[d].forEach(([i], x) => { r[i] = was[x]; });
  }

  walk(0, preset.reduce((a, n, ri) => a + n * (PRICE[ri] * UNIT + 1), 0));
  return best;
}

/** Cheapest incentive purchases that reach the target from `p.ratings`, or why it can't be done. applied: purchases the
 *  calculator has already applied to those ratings, which come off each row's player max. */
export function incentivePath(target: PathTarget, p: PathInput, applied: AppliedIncentives = {}): IncentivePlan {
  const need = pathNeeds(target, p);
  if (!need.ok) return need;
  const flag = need.estimated ? { estimated: true } : {};
  const nothing = { ok: true as const, purchases: [], cost: 0, ratings: p.ratings, via: null, capped: [], notes: [] };
  if (need.already) return { ...nothing, already: "held" };
  const { formulas, mins, archMins, ovrMin } = need;
  const ovrAt = ovrMin - p.offset - 0.5;

  const left = ROWS.map((r) => Math.max(0, r.playerMax - (applied[r.key] || 0)));
  const base: Con[] = [...archMins].map(([name, min]) => ({ name, f: formulas[name], t: min - 0.5, min, overall: false }));
  const routes: (Con | null)[] = ovrMin > 0 ? Object.entries(formulas).map(([name, f]) => ({ name, f, t: ovrAt, min: ovrMin, overall: true })) : [null];

  let best: Best = null;
  // the nearest miss, to say what's short
  let miss: { short: number; off: number; all: number[]; cons: Con[] } | null = null;
  for (const route of routes) {
    const cons = route ? [...base, route] : base;
    for (let mask = 0; mask < 1 << ONCE.length; mask++) {
      const preset = ROWS.map(() => 0);
      ONCE.forEach((ri, b) => { if (mask & (1 << b)) preset[ri] = 1; });
      if (preset.some((n, ri) => n > left[ri])) continue; // already applied
      // with everything he has left bought: if that falls short, nothing less will do
      const all = preset.map((n, ri) => (ROWS[ri].playerMax > 1 ? left[ri] : n));
      const r = apply(p.ratings, all);
      const short = [...mins].reduce((a, [i, m]) => a + Math.max(0, m - r[i]), 0);
      const off = cons.reduce((a, c) => Math.max(a, c.t - score(c.f, r)), 0);
      if (short > 0 || off > EPS) {
        // of two equally short of a minimum, the later one (more of the once-only rows bought) explains it: it shows
        // what Bulk would take away
        if (!miss || short < miss.short || (short === miss.short && (short > 0 ? off <= miss.off + EPS : off < miss.off - EPS))) miss = { short, off, all, cons };
        continue;
      }
      best = cheapest(p.ratings, preset, left, cons, mins, best);
    }
  }
  if (!best) {
    let reason = miss ? why(miss.all, miss.cons, mins, p, left) : "can't get there";
    // say so when it's only what was applied here that stands in the way
    if (hasApplied(applied) && incentivePath(target, p).ok) reason += `; only the purchases already applied here (${appliedText(applied)}) put it out of reach`;
    return { ok: false, reason, ...flag };
  }
  const n = best.counts.reduce((a, c) => a + c, 0);
  if (!n) return { ...nothing, already: "met", ...flag };
  const cost = best.counts.reduce((a, c, ri) => a + c * PRICE[ri], 0);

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

  const capped = clipped(p.ratings, best.counts);
  const notes: string[] = [];
  // Bulk is listed first: its −1 makes room under Speed's ceiling for the Speed row's +1
  if (purchases.some((x) => x.row === "bulk") && purchases.some((x) => x.row === "speed")) {
    notes.push("Buy these in the order listed, Bulk before Speed: the other way round, the Speed ceiling can cost him a point.");
  }
  for (const cap of [...new Set(capped.map(incentiveCap))].sort((a, b) => a - b)) {
    const names = capped.filter((k) => incentiveCap(k) === cap).map((k) => label(p, k));
    notes.push(`${names.join(", ")} can't go past the ${cap} ceiling, so not every point bought counts.`);
  }
  for (const x of purchases) {
    const row = ROWS.find((row) => row.key === x.row)!;
    if (row.key === "bulk" && row.note) notes.push(`${row.label}: ${row.note} (weight isn't in the calculator's data).`);
  }
  for (const x of purchases) notes.push(`${x.label}: the team may take ${ROWS.find((row) => row.key === x.row)!.teamMax} a season; this isn't tracked.`);

  const startBest = Math.round(bestOf(Object.fromEntries(Object.entries(formulas).map(([n, f]) => [n, score(f, p.ratings)])))[1]) + p.offset;
  const via = ovrMin > startBest ? bestOf(Object.fromEntries(Object.entries(formulas).map(([n, f]) => [n, score(f, r)])))[0] : null;
  return { ok: true, purchases, cost: cost / 10, ratings: r, via, capped, notes, ...flag };
}

const label = (p: PathInput, key: string) => p.labels[key] || RATING_LABEL[key] || key;

/** Why the nearest miss (`all`: everything he has left, bought) falls short: a hard minimum first, else the archetype
 *  score it couldn't reach. */
function why(all: number[], cons: Con[], mins: Map<number, number>, p: PathInput, left: number[]): string {
  const r = apply(p.ratings, all);
  const short = [...mins].find(([i, m]) => r[i] < m);
  if (short) {
    const [i, min] = short;
    const key = RATING_KEYS[i], name = label(p, key), cap = incentiveCap(key);
    // he has it and buying takes it away: only Bulk lowers anything, and the Speed row can't always put it back (already
    // applied, or a Speed above its ceiling)
    if (p.ratings[i] >= min) return `Bulk's −1 would drop ${name} below the ${min} he needs`;
    if (min > cap) return `needs ${name} ${min}, above its ${cap} ceiling`;
    if (!INCENTIVE_RATINGS.has(key)) return `needs ${name} ${min}, which no incentive raises`;
    const rows = rowsRaising(key).map((x) => {
      const n = left[ROWS.indexOf(x)];
      return n < x.playerMax ? `${x.label} with ${n || "none"} of its ${x.playerMax} left` : `${x.label} at its player max of ${x.playerMax}`;
    }).join(" and ");
    return `even ${rows} leaves ${name} ${min - r[i]} short`;
  }
  const worst = [...cons].sort((a, b) => b.t - score(b.f, r) - (a.t - score(a.f, r)))[0];
  const n = Math.max(1, Math.ceil(worst.t - score(worst.f, r) - EPS));
  const stuck = clipped(p.ratings, all).filter((k) => (worst.f.w[k] ?? 0) > 0);
  const ceilings = stuck.length ? `; ${stuck.map((k) => `${label(p, k)} is at its ${incentiveCap(k)} ceiling`).join(", ")}` : "";
  const every = left.some((n, ri) => n < ROWS[ri].playerMax) ? "every incentive he has left" : "every incentive at its player max";
  return `even ${every} leaves ${worst.name} ${n} short of ${worst.min}${worst.overall ? " overall" : ""}${ceilings}`;
}
