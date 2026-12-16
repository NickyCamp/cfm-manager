// From a plan to store items (Nick, 2026-12-16, store rebuild phase 3): given a player and the rating increases the archetype
// calculator asks for, work out the cheapest OTAs that deliver exactly those increases, and the dev upgrades for a dev trait
// change. Pure: no Discord, no database, no UnbelievaBoat. Prices come from the catalog (items.ts), the rules from rules.ts and
// eligibility.ts; every allocation made here is re-checked with checkOtaUse before it is returned.
//
// An OTA's unused points are wasted (leftover). One OTA can be split across two players, but the calculator plans one player, so
// the plan only reports the leftover. The search is exact: every useful count of each OTA kind is tried (increases are small), each
// candidate is tested with a small max-flow (points -> attributes, with each OTA's own per-attribute limit), and the best is picked by
//   1. Tickets to buy (items already held cost nothing; carried "Extra OTA" items are held OTAs),
//   2. the full price of the OTAs used (don't burn an expensive held one when a cheaper one does it),
//   3. leftover points, 4. how many OTAs.
import { DEV_RULES, OTA_RATING_KEY, eligiblePlayers, type PlayerInfo } from "./eligibility";
import type { HeldRow } from "./catalog";
import { DEV_CAP_ITEMS, ITEM_BY_KEY } from "./items";
import { OTA_ATTRIBUTES, OTA_RULES, checkOtaUse, isOffensiveLine, otaSeasonCap, type OtaKey } from "./rules";

const OTA_ORDER: OtaKey[] = ["ota", "ota_xl", "ol_ota", "ol_ota_xl"];
/** The most points one plan is searched for (a player never needs more than this from the store at once). */
export const PLAN_MAX_POINTS = 150;

const priceOf = (key: string): number => ITEM_BY_KEY.get(key)?.price ?? 0;
const labelOf = (key: string): string => ITEM_BY_KEY.get(key)?.label ?? key;

/** One OTA in the plan: which kind, and the points it puts on each attribute. */
export type PlanItem = {
  key: OtaKey;
  label: string;
  price: number;
  /** One the member holds already (nothing to buy). */
  fromHeld: boolean;
  add: Record<string, number>;
  /** Points put on attributes. */
  points: number;
  /** Points of this OTA nobody uses. */
  leftover: number;
};
export type NotFromStore = { attr: string; points: number; reason: string };
export type OtaPlan = {
  /** Held ones first. */
  items: PlanItem[];
  /** What to buy (kind, how many, price each). */
  buy: { key: OtaKey; label: string; qty: number; price: number }[];
  /** Tickets to buy what is not held. */
  cost: number;
  /** The full price of every OTA in the plan, held or not. */
  value: number;
  /** Points on the OTAs that nothing is put on. */
  leftover: number;
  /** The points being planned (after the season cap). */
  planned: Record<string, number>;
  notFromStore: NotFromStore[];
  /** What stops the plan from being exactly what was asked. Empty: items deliver exactly the increases. */
  blockers: string[];
};

export type OtaPlanInput = {
  position: string;
  /** The player's current rating per attribute code, waiting uses included (applyPending). Missing ratings are reported. */
  ratings: Record<string, number>;
  /** Points wanted per attribute code (whole numbers). Codes the store can't raise are reported, not planned. */
  increases: Record<string, number>;
  season: number;
  /** How many of each OTA kind the member holds (carried "Extra OTA" ones counted in "ota" and "ota_xl"). */
  held?: Partial<Record<OtaKey, number>>;
};

/** The OTA kinds a player can use: OL players can also use the regular ones. */
export const otaKindsFor = (position: string): OtaKey[] => OTA_ORDER.filter((k) => !OTA_RULES[k].olOnly || isOffensiveLine(position));

// ---------- from the calculator's ratings ----------

const CODE_OF_KEY: Record<string, string> = Object.fromEntries(Object.entries(OTA_RATING_KEY).map(([code, key]) => [key, code]));

/**
 * The rating increases a calculator plan asks for. `target`/`original`: the calculator's ratings and the league data's, by `keys`
 * (RATING_KEYS). `current`: the player's ratings by OTA code as the store sees them (uses waiting for an admin already added), so
 * points those cover aren't planned twice (`covered`). Ratings with no OTA code are reported under their label; lowered ones are listed.
 */
export function increasesFromRatings(a: { keys: readonly string[]; target: number[]; original: number[]; current: Record<string, number>; labels?: Record<string, string> }): { increases: Record<string, number>; lowered: string[]; covered: number } {
  const increases: Record<string, number> = {}, lowered: string[] = [];
  let covered = 0;
  a.keys.forEach((k, i) => {
    const d = a.target[i] - a.original[i];
    if (!d) return;
    const name = a.labels?.[k] || k;
    if (d < 0) { lowered.push(name); return; }
    const code = CODE_OF_KEY[k];
    if (!code) { increases[name] = d; return; }
    const now = a.current[code];
    if (typeof now !== "number") { increases[code] = d; return; } // the plan names the missing rating
    if (now > a.original[i]) covered += Math.min(a.target[i], now) - a.original[i];
    if (a.target[i] > now) increases[code] = a.target[i] - now;
  });
  return { increases, lowered, covered };
}

// ---------- the flow: can these OTAs deliver these increases? ----------

/** Splits `demand` (points per attribute) over `bins` (each OTA's points and per-attribute limit). Returns points[bin][attribute] or null. */
function split(demand: number[], bins: { points: number; per: number }[]): number[][] | null {
  const A = demand.length, B = bins.length, N = A + B + 2, S = A + B, T = A + B + 1;
  const cap: number[][] = Array.from({ length: N }, () => new Array(N).fill(0));
  demand.forEach((d, a) => { cap[S][a] = d; });
  bins.forEach((b, j) => { for (let a = 0; a < A; a++) cap[a][A + j] = Math.min(b.per, demand[a]); cap[A + j][T] = b.points; });
  const total = demand.reduce((x, y) => x + y, 0);
  let flow = 0;
  while (flow < total) {
    const prev = new Array(N).fill(-1);
    prev[S] = S;
    const queue = [S];
    for (let h = 0; h < queue.length && prev[T] < 0; h++) {
      const u = queue[h];
      for (let v = 0; v < N; v++) if (prev[v] < 0 && cap[u][v] > 0) { prev[v] = u; queue.push(v); }
    }
    if (prev[T] < 0) return null;
    let push = Infinity;
    for (let v = T; v !== S; v = prev[v]) push = Math.min(push, cap[prev[v]][v]);
    for (let v = T; v !== S; v = prev[v]) { cap[prev[v]][v] -= push; cap[v][prev[v]] += push; }
    flow += push;
  }
  // what went attribute -> bin is what is left on the way back
  return bins.map((b, j) => demand.map((d, a) => Math.min(b.per, d) - cap[a][A + j]));
}

type Candidate = { counts: number[]; score: [number, number, number, number] };
const better = (a: Candidate["score"], b: Candidate["score"] | null): boolean => {
  if (!b) return true;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return a[i] < b[i];
  return false;
};

/** The cheapest OTAs for `increases` on `position`. See the file's comment for the order of what is cheapest. */
export function planOtas(input: OtaPlanInput): OtaPlan {
  const { position, ratings, season } = input;
  const cap = otaSeasonCap(season);
  const norm = (c: string) => c.trim().toUpperCase();
  const have = (c: string) => { for (const [k, v] of Object.entries(ratings)) if (norm(k) === c) return v; return undefined; };
  const notFromStore: NotFromStore[] = [];
  const blockers: string[] = [];
  const planned: Record<string, number> = {};

  for (const [raw, pts] of Object.entries(input.increases)) {
    if (!(pts > 0)) continue;
    const attr = norm(raw);
    if (!OTA_ATTRIBUTES[attr]) { notFromStore.push({ attr: raw, points: pts, reason: "the store can't raise it" }); continue; }
    const now = have(attr);
    if (typeof now !== "number" || !Number.isFinite(now)) { blockers.push(`${attr} (${OTA_ATTRIBUTES[attr]}): the current rating isn't in the league data yet, so an OTA can't be planned for it.`); continue; }
    const room = cap - now;
    if (pts > room) blockers.push(`${attr} (${OTA_ATTRIBUTES[attr]}): ${now} + ${pts} = ${now + pts} is over season ${season}'s cap of ${cap}${room > 0 ? ` (most +${room})` : ` (already at the cap)`}.`);
    const n = Math.min(Math.round(pts), Math.max(0, room));
    if (n > 0) planned[attr] = (planned[attr] || 0) + n;
  }

  const attrs = Object.keys(planned).sort();
  const demand = attrs.map((a) => planned[a]);
  const T = demand.reduce((a, b) => a + b, 0);
  const base: OtaPlan = { items: [], buy: [], cost: 0, value: 0, leftover: 0, planned, notFromStore, blockers };
  if (T === 0) return base;
  if (T > PLAN_MAX_POINTS) { blockers.push(`${T} points is more than one plan can cover (${PLAN_MAX_POINTS}). Aim for fewer rating points.`); return base; }

  const kinds = otaKindsFor(position);
  const held = kinds.map((k) => Math.max(0, Math.floor(input.held?.[k] ?? 0)));
  const per = (k: OtaKey) => OTA_RULES[k].perAttribute ?? OTA_RULES[k].points;
  // no kind is ever needed more times than there are points to put on it, at the most one OTA of that kind can take
  const most = kinds.map((k) => Math.ceil(T / Math.min(OTA_RULES[k].points, per(k))));

  let best: Candidate | null = null;
  const counts = new Array(kinds.length).fill(0);
  const visit = (i: number) => {
    if (i === kinds.length) {
      const capacity = counts.reduce((a, c, j) => a + c * OTA_RULES[kinds[j]].points, 0);
      if (capacity < T) return;
      // each attribute needs room on enough OTAs
      for (const d of demand) if (counts.reduce((a, c, j) => a + c * per(kinds[j]), 0) < d) return;
      const buyCost = counts.reduce((a, c, j) => a + Math.max(0, c - held[j]) * priceOf(kinds[j]), 0);
      const value = counts.reduce((a, c, j) => a + c * priceOf(kinds[j]), 0);
      const score: Candidate["score"] = [buyCost, value, capacity - T, counts.reduce((a, c) => a + c, 0)];
      if (!better(score, best?.score ?? null)) return;
      const bins = kinds.flatMap((k, j) => new Array(counts[j]).fill({ points: OTA_RULES[k].points, per: per(k) }));
      if (!split(demand, bins)) return;
      best = { counts: [...counts], score };
      return;
    }
    for (let c = 0; c <= most[i]; c++) {
      counts[i] = c;
      // buying more of a kind never gets cheaper: stop when the Tickets alone are already worse (equal cost still needs the other tie-breaks)
      const spent = counts.slice(0, i + 1).reduce((a, n, j) => a + Math.max(0, n - held[j]) * priceOf(kinds[j]), 0);
      if (best && spent > (best as Candidate).score[0]) break;
      visit(i + 1);
    }
    counts[i] = 0;
  };
  visit(0);

  if (!best) { blockers.push("No set of OTAs delivers those increases."); return base; }
  const chosen = best as Candidate;

  const bins = kinds.flatMap((k, j) => new Array(chosen.counts[j]).fill(null).map(() => k));
  const alloc = split(demand, bins.map((k) => ({ points: OTA_RULES[k].points, per: per(k) })))!;
  const left = new Map(kinds.map((k, j) => [k, held[j]] as const));
  const items: PlanItem[] = bins.map((key, j) => {
    const add: Record<string, number> = {};
    attrs.forEach((a, ai) => { if (alloc[j][ai] > 0) add[a] = alloc[j][ai]; });
    const points = Object.values(add).reduce((a, b) => a + b, 0);
    const fromHeld = (left.get(key) ?? 0) > 0;
    if (fromHeld) left.set(key, (left.get(key) ?? 0) - 1);
    return { key, label: labelOf(key), price: priceOf(key), fromHeld, add, points, leftover: OTA_RULES[key].points - points };
  });
  items.sort((a, b) => Number(b.fromHeld) - Number(a.fromHeld) || OTA_ORDER.indexOf(a.key) - OTA_ORDER.indexOf(b.key));

  // the rules have the last word: anything checkOtaUse refuses is a blocker, not a plan
  for (const it of items) {
    const errs = checkOtaUse(it.key, season, [{ playerId: "plan", position, ratings, add: it.add }]);
    for (const e of errs) blockers.push(e);
  }

  const buy = kinds.map((k, j) => ({ key: k, label: labelOf(k), qty: Math.max(0, chosen.counts[j] - held[j]), price: priceOf(k) })).filter((b) => b.qty > 0);
  return {
    items, buy, planned, notFromStore, blockers,
    cost: buy.reduce((a, b) => a + b.qty * b.price, 0),
    value: items.reduce((a, i) => a + i.price, 0),
    leftover: items.reduce((a, i) => a + i.leftover, 0),
  };
}

// ---------- dev trait ----------

export type DevStep = { key: string; label: string; price: number; from: number; to: number; fromHeld: boolean };
export type DevPlan = {
  steps: DevStep[];
  cost: number;
  /** How many of the steps count toward the season's SS/XF dev upgrade limit. */
  limited: number;
  blockers: string[];
  /** Things to know that don't stop the plan. */
  warnings: string[];
};

/**
 * The dev upgrades that take `player` from `player.dev` to `to`, one item per step (N->S, S->SS, SS->XF), each checked for the
 * player's position (OL and QB have their own versions). `capLeft`: SS/XF upgrades still allowed this season (null: not checked).
 * `startDay`: it is a season's first day, when the server decides which season a limited upgrade counts in (limits.ts), so the limit
 * isn't judged here and only one SS/XF step is planned: the rest comes back once that one is used.
 */
export function planDev(input: { player: PlayerInfo; to: number; held?: Record<string, number>; capLeft?: number | null; startDay?: boolean }): DevPlan {
  const { player, to } = input;
  const out: DevPlan = { steps: [], cost: 0, limited: 0, blockers: [], warnings: [] };
  if (to === player.dev) return out;
  if (to < player.dev) { out.blockers.push("The store can't lower a dev trait."); return out; }
  const left = { ...(input.held || {}) };
  let sim: PlayerInfo = { ...player };
  while (sim.dev < to) {
    const key = Object.keys(DEV_RULES).find((k) => DEV_RULES[k].from === sim.dev && eligiblePlayers(k, [sim]).length === 1);
    if (!key) { out.blockers.push(`No store item takes ${player.name || "this player"} (${player.pos}) up from dev trait ${sim.dev}.`); return out; }
    const fromHeld = (left[key] ?? 0) > 0;
    if (fromHeld) left[key]--;
    out.steps.push({ key, label: labelOf(key), price: priceOf(key), from: sim.dev, to: DEV_RULES[key].to, fromHeld });
    sim = { ...sim, dev: DEV_RULES[key].to };
  }
  if (input.startDay) {
    const first = out.steps.findIndex((s) => DEV_CAP_ITEMS.includes(s.key));
    if (first >= 0 && out.steps.slice(first + 1).some((s) => DEV_CAP_ITEMS.includes(s.key))) {
      out.steps = out.steps.slice(0, first + 1);
      out.warnings.push("It's a season's first day, when the server decides which season an SS/XF upgrade counts in, so only one is planned now. Do the next one after this is used.");
    }
  }
  out.cost = out.steps.filter((s) => !s.fromHeld).reduce((a, s) => a + s.price, 0);
  out.limited = out.steps.filter((s) => DEV_CAP_ITEMS.includes(s.key)).length;
  if (input.capLeft != null && out.limited > input.capLeft) {
    out.blockers.push(input.capLeft <= 0 ? "No SS/XF dev upgrades are left this season." : `Only ${input.capLeft} SS/XF dev upgrade${input.capLeft === 1 ? " is" : "s are"} left this season, and this needs ${out.limited}.`);
  }
  return out;
}

// ---------- running the plan ----------

/** One thing to buy-and-use, or just use: the order the site runs them in. */
export type RunStep = {
  kind: "ota" | "dev";
  key: string;
  label: string;
  price: number;
  /** Buy it first (it isn't held). */
  buy: boolean;
  /** The UnbelievaBoat item to use: the held row's, or the store's item for one to buy. null: not known (blocker). */
  ubItemId: string | null;
  /** OTA: points per attribute. */
  add?: Record<string, number>;
};

/**
 * The steps in order: OTAs (held first), then dev upgrades. A held item is taken from the member's rows (the carried "Extra OTA" ones
 * first); one to buy uses the store's item id (`ubIds`, by catalog key). `missing`: items that need buying and aren't in the store.
 */
export function runSteps(ota: PlanItem[], dev: DevStep[], held: HeldRow[], ubIds: Record<string, string>): { steps: RunStep[]; missing: string[] } {
  const rows = [...held].sort((a, b) => Number(b.carried) - Number(a.carried)).map((h) => ({ ...h }));
  const missing: string[] = [];
  const take = (key: string): string | null => {
    const r = rows.find((x) => x.key === key && x.qty > 0);
    if (!r) return null;
    r.qty--;
    return r.itemId;
  };
  const make = (kind: RunStep["kind"], key: string, label: string, price: number, fromHeld: boolean, add?: Record<string, number>): RunStep => {
    const own = fromHeld ? take(key) : null;
    const buy = own == null;
    const id = own ?? ubIds[key] ?? null;
    if (buy && !id) missing.push(label);
    return { kind, key, label, price, buy, ubItemId: id, ...(add ? { add } : {}) };
  };
  const steps = [
    ...ota.map((i) => make("ota", i.key, i.label, i.price, i.fromHeld, i.add)),
    ...dev.map((d) => make("dev", d.key, d.label, d.price, d.fromHeld)),
  ];
  return { steps, missing: [...new Set(missing)] };
}

/** How many of each catalog key a member holds, for the planners. */
export function heldCounts(held: HeldRow[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const h of held) out[h.key] = (out[h.key] || 0) + h.qty;
  return out;
}

// ---------- one tap's progress ----------

/** What one tap on "Buy and use" is working through. It outlives the dialog, so a retry sends the same request ids (a repeat of a request
 *  that went through is answered "already sent", never charged twice). */
export type Run = { sig: string; /** Which run this is: the dialog remounts for each new one. */ n: number; ids: { buy: string; use: string }[]; bought: Set<number>; done: Set<number>; /** A tap is working through the steps. */ busy: boolean };

/** Same plan for the same player: the same run. */
export const runSignature = (playerId: number, steps: RunStep[]): string => JSON.stringify([playerId, steps.map((s) => [s.kind, s.key, s.buy, s.ubItemId, s.add])]);

/** Every step is done: the run is over and can't be reused. */
export const runFinished = (run: Run, stepCount: number): boolean => stepCount > 0 && run.done.size >= stepCount;

/**
 * The run for the plan `sig` (of `stepCount` steps): the earlier one `prev` when it is for the same plan and not finished (a retry keeps
 * its ids and what is already bought and used), else a new one with fresh ids. A finished run is never reused: the same plan made again
 * later (a second OTA for the same ratings) is a new purchase.
 */
export function openRun(prev: Run | null, sig: string, stepCount: number, mkId: () => string, n: number): Run {
  if (prev && prev.sig === sig && !runFinished(prev, stepCount)) return prev;
  return { sig, n, ids: Array.from({ length: stepCount }, () => ({ buy: mkId(), use: mkId() })), bought: new Set(), done: new Set(), busy: false };
}
