// Which EML incentive rows close a player's ability rating gaps (pure, client-safe). The table is
// emlIncentives.ts; its comments hold Nick's rules. In short: one purchase of a row raises every rating in it by
// a point, so a row bought N times closes all its gaps of N points or less at once; playerMax limits one player;
// an incentive never takes a rating past its ceiling. Nothing tracks a balance or what a team has spent.

import type { RatingGap } from "./abilityRecommender";
import { EML_INCENTIVES, incentiveCap, rowsRaising, type IncentiveRow } from "./emlIncentives";
import { RATING_LABEL, RATING_SHORT } from "./ratings";
import { focusAbilities, type PlayerUpgradePlan } from "./upgradePaths";

export type IncentiveGap = Pick<RatingGap, "key" | "short" | "min" | "have" | "delta">;

export type IncentivePurchase = {
  /** The row's key in EML_INCENTIVES. */
  key: string;
  label: string;
  count: number;
  unitCost: number;
  /** count × unitCost, in incentive points. */
  cost: number;
  playerMax: number;
  /** Season limit for the whole team. A note only: nothing tracks or enforces it. */
  teamMax: number;
  /** For a row that also lowers a rating (Bulk): what that costs him, in a sentence. */
  effect?: string;
};

export type IncentiveMissReason =
  | "no-row" // a rating nothing in the table raises (Long Snap)
  | "ceiling" // the tier asks for more than an incentive may reach
  | "unknown" // the rating isn't on file, so the gap can't be measured
  | "player-max" // more points than one player may buy
  | "conflict"; // within reach alone, but not together with his other gaps (Speed and Bulk share playerMax 1)

export type IncentiveMiss = {
  key: string;
  short: string;
  min: number;
  delta: number;
  reason: IncentiveMissReason;
  /** reason "ceiling". */
  ceiling?: number;
  /** reason "player-max": the most points one player can add to this rating. */
  most?: number;
};

export type IncentivePlan = {
  /** In the table's order. */
  rows: IncentivePurchase[];
  totalCost: number;
  /** Gaps no incentive can close at all ("no-row", "ceiling", "unknown"). */
  unreachable: IncentiveMiss[];
  /** Gaps a row raises, but not far enough for this player ("player-max", "conflict"). */
  outOfReach: IncentiveMiss[];
  /**
   * He also needs overall or archetype rating points. Incentives move those through the ratings, which the archetype
   * calculator works out and this planner doesn't: neither priced nor unreachable here.
   */
  calculator: boolean;
};

/** A gap in the overall or an archetype rating (abilities.ts), not in a rating of its own. */
const isCalculatorGap = (key: string) => key === "OVR" || key.startsWith("arch:");

/** The most points one player can add to a rating, buying every row that raises it up to its playerMax. */
const mostFor = (key: string): number => rowsRaising(key).reduce((a, r) => a + r.add[key] * r.playerMax, 0);

/** Rows that share a needed rating have to be decided together; the rest are independent. */
function linkedRows(rows: IncentiveRow[], needed: ReadonlySet<string>): IncentiveRow[][] {
  let groups: { rows: IncentiveRow[]; keys: Set<string> }[] = [];
  for (const row of rows) {
    const keys = new Set(Object.keys(row.add).filter((k) => needed.has(k)));
    const linked = groups.filter((g) => [...keys].some((k) => g.keys.has(k)));
    groups = groups.filter((g) => !linked.includes(g));
    groups.push({
      rows: [...linked.flatMap((g) => g.rows), row],
      keys: new Set([...keys, ...linked.flatMap((g) => [...g.keys])]),
    });
  }
  return groups.map((g) => g.rows);
}

type Choice = { counts: number[]; closed: number; lowered: number; halfCost: number; bought: number };

// Most gaps closed, then fewest needed ratings pushed backwards, then cheapest, then fewest purchases.
const better = (a: Choice, b: Choice) =>
  (b.closed - a.closed || a.lowered - b.lowered || a.halfCost - b.halfCost || a.bought - b.bought) < 0;

/** Every way of buying a small group of linked rows (at most two rows share a rating today: 7×7 choices). */
function bestCounts(rows: IncentiveRow[], reqs: IncentiveGap[]): Map<string, number> {
  const keys = [...new Set(reqs.map((g) => g.key))];
  const counts = rows.map(() => 0);
  let best: Choice | null = null;
  const visit = (i: number) => {
    if (i < rows.length) {
      for (let n = 0; n <= rows[i].playerMax; n++) { counts[i] = n; visit(i + 1); }
      return;
    }
    const gain = new Map(keys.map((k) => [k, rows.reduce((a, r, j) => a + (r.add[k] ?? 0) * counts[j], 0)]));
    const choice: Choice = {
      counts: [...counts],
      closed: reqs.filter((g) => gain.get(g.key)! >= g.delta).length,
      lowered: keys.filter((k) => gain.get(k)! < 0).length,
      halfCost: rows.reduce((a, r, j) => a + Math.round(r.cost * 2) * counts[j], 0), // costs are halves: whole numbers inside
      bought: counts.reduce((a, n) => a + n, 0),
    };
    if (!best || better(choice, best)) best = choice;
  };
  visit(0);
  return new Map(rows.map((r, i) => [r.key, best!.counts[i]]));
}

/** What a row that lowers a rating costs him. `net` is what the whole plan does to a rating. */
function sideEffect(row: IncentiveRow, count: number, net: (key: string) => number): string | undefined {
  const costs = Object.entries(row.add).filter(([, n]) => n < 0).map(([k, n]) => {
    const name = RATING_LABEL[k] ?? k, points = -n * count;
    const cost = `${row.label} costs ${points} ${points === 1 ? "point" : "points"} of ${name} (${RATING_SHORT[k] ?? k} −${points})`;
    return net(k) < 0
      ? `${cost}, so he can lose a ${name} requirement he meets today`
      : `${cost}, which the rest of this plan gives back`;
  });
  return costs.length ? `${costs.join("; ")}${row.note ? `; also ${row.note}` : ""}` : undefined;
}

function purchase(row: IncentiveRow, count: number, net: (key: string) => number): IncentivePurchase {
  const effect = sideEffect(row, count, net);
  return {
    key: row.key, label: row.label, count,
    unitCost: row.cost, cost: (Math.round(row.cost * 2) * count) / 2,
    playerMax: row.playerMax, teamMax: row.teamMax,
    ...(effect ? { effect } : {}),
  };
}

/** One miss per rating: the largest. */
function perRating(misses: IncentiveMiss[]): IncentiveMiss[] {
  const byKey = new Map<string, IncentiveMiss>();
  for (const m of misses) {
    const seen = byKey.get(m.key);
    if (!seen || m.delta > seen.delta) byKey.set(m.key, m);
  }
  return [...byKey.values()];
}

/**
 * The cheapest incentive purchases that close as many of these gaps as one player can. The same rating may appear
 * more than once (abilities ask for different values): the rows then cover the largest one within reach, and any
 * larger one is reported.
 */
export function planIncentives(gaps: readonly IncentiveGap[]): IncentivePlan {
  const unreachable: IncentiveMiss[] = [];
  const outOfReach: IncentiveMiss[] = [];
  const reqs = new Map<string, IncentiveGap>(); // gaps still worth trying, one per rating and size
  let calculator = false;

  for (const g of gaps) {
    if (g.key === "slot") continue; // the next-slot milestone line covers slots
    if (g.have != null && g.delta <= 0) continue;
    if (isCalculatorGap(g.key)) { calculator = true; continue; }
    const miss = { key: g.key, short: g.short, min: g.min, delta: g.delta };
    if (!rowsRaising(g.key).length) unreachable.push({ ...miss, reason: "no-row" });
    else if (g.min > incentiveCap(g.key)) unreachable.push({ ...miss, reason: "ceiling", ceiling: incentiveCap(g.key) });
    else if (g.have == null || !Number.isFinite(g.delta)) unreachable.push({ ...miss, reason: "unknown" });
    else if (g.delta > mostFor(g.key)) outOfReach.push({ ...miss, reason: "player-max", most: mostFor(g.key) });
    else reqs.set(`${g.key}:${g.delta}`, g);
  }

  const wanted = [...reqs.values()];
  const needed = new Set(wanted.map((g) => g.key));
  const relevant = EML_INCENTIVES.filter((r) => Object.entries(r.add).some(([k, n]) => n > 0 && needed.has(k)));
  const counts = new Map<string, number>();
  for (const group of linkedRows(relevant, needed)) {
    const groupReqs = wanted.filter((g) => group.some((r) => r.add[g.key]));
    for (const [key, n] of bestCounts(group, groupReqs)) counts.set(key, n);
  }

  const net = (key: string) => relevant.reduce((a, r) => a + (r.add[key] ?? 0) * (counts.get(r.key) ?? 0), 0);
  for (const g of wanted) {
    if (net(g.key) < g.delta) outOfReach.push({ key: g.key, short: g.short, min: g.min, delta: g.delta, reason: "conflict" });
  }

  const rows = relevant.filter((r) => counts.get(r.key)).map((r) => purchase(r, counts.get(r.key)!, net));
  return {
    rows,
    totalCost: rows.reduce((a, r) => a + Math.round(r.cost * 2), 0) / 2,
    unreachable: perRating(unreachable),
    outOfReach: perRating(outOfReach),
    calculator,
  };
}

/** "0.5 points", "1 point", "5 points". */
export function formatPoints(n: number): string {
  const v = Math.round(n * 2) / 2;
  return `${v} ${v === 1 ? "point" : "points"}`;
}

/** "Mind × 2, Receiving × 3" (empty when nothing is bought). The "×" stays with its row when the line wraps. */
export const describeRows = (plan: IncentivePlan): string =>
  plan.rows.map((r) => `${r.label}\u00a0×\u00a0${r.count}`).join(", ");

export function describeMiss(m: IncentiveMiss): string {
  switch (m.reason) {
    case "no-row": return `no incentive raises ${m.short}`;
    case "ceiling": return `${m.short} ${m.min} is above the ${m.ceiling} ceiling`;
    case "unknown": return `${m.short} has no rating on file`;
    case "player-max": return `${m.short} +${m.delta} is past the +${m.most} one player can buy`;
    case "conflict": return `${m.short} +${m.delta} doesn't fit with his other gaps`;
  }
}

/** What a plan costs him besides points (Bulk's Speed). Shown wherever its rows are. */
export const incentiveEffects = (plan: IncentivePlan): string[] => plan.rows.flatMap((r) => (r.effect ? [r.effect] : []));

/** The short notes under a plan: what it can't close, then its side effects. The calculator note is a link: the page's. */
export const incentiveNotes = (plan: IncentivePlan): string[] => [
  ...[...plan.unreachable, ...plan.outOfReach].map(describeMiss),
  ...incentiveEffects(plan),
];

export type PlayerIncentives = {
  /** For his next-tier unlocks (the same abilities the Store line covers). Null when there are none. */
  abilities: IncentivePlan | null;
  /** One per entry of the plan's `additions`, each priced on its own. */
  additions: IncentivePlan[];
};

/** Incentive figures for one player's upgrade plan. Null if they can't be worked out: his other advice stands. */
export function playerIncentives(u: Pick<PlayerUpgradePlan, "playerId" | "abilities" | "additions">): PlayerIncentives | null {
  try {
    const focus = focusAbilities(u.abilities);
    return {
      abilities: focus.length ? planIncentives(focus.flatMap((a) => a.gaps)) : null,
      additions: u.additions.map((a) => planIncentives(a.gaps)),
    };
  } catch (e) {
    console.error(`incentives: player ${u.playerId}: ${(e as Error).message}`);
    return null;
  }
}

/** True when incentives can do something for him: a row to buy, or a goal to plan in the calculator. */
export const incentivesHelp = (p: PlayerIncentives | null | undefined): boolean =>
  Boolean(p && (p.abilities?.rows.length || p.abilities?.calculator || p.additions.some((a) => a.rows.length)));

/** The season's team limits, for the footnote (never enforced). */
export const teamLimitsText = (): string => EML_INCENTIVES.map((r) => `${r.label} ${r.teamMax}`).join(", ");
