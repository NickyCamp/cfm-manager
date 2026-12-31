// From a plan to store items (Nick, 2026-12-16, store rebuild phase 3): given a player and the rating increases the archetype
// calculator asks for, work out the cheapest OTAs that deliver exactly those increases, and the dev upgrades for a dev trait
// change. Pure: no Discord, no database, no UnbelievaBoat. Prices and rules come from a catalog document (the built-in one unless
// passed) through rules.ts and eligibility.ts; every allocation made here is re-checked with checkOtaUse before it is returned.
//
// An OTA's unused points are leftover. One OTA can be split across two players: planOtas plans one player and reports the leftover,
// and splitLeftover (below) gives some of it to a second player the member picks. The search is exact: every useful count of each OTA kind is tried (increases are small), each
// candidate is tested with a small max-flow (points -> attributes, with each OTA's own per-attribute limit), and the best is picked by
//   1. Tickets to buy (items already held cost nothing; carried "Extra OTA" items are held OTAs),
//   2. the full price of the OTAs used (don't burn an expensive held one when a cheaper one does it),
//   3. leftover points, 4. how many OTAs.
// A league's own stat-upgrade items (custom fixed boosts, "+2 SPD") are planned in the same search: whole units of one choice, held
// first, bought when that is cheapest. Only OTAs have the season's cap (Nick, 2026-12-28): a stat upgrade goes to 99. So the OTAs run
// first, on the room under the cap, and the upgrades go on top of them. The points they raise that nobody asked for count as leftover.
import { RATING_KEY, cleanAdd, devTarget, devWaitingText, eligiblePlayers, type PlayerInfo } from "./eligibility";
import type { HeldRow } from "./catalog";
import type { LimitRow } from "./limits";
import { MAX_RATING, checkOtaUse, isOffensiveLine, otaSeasonCap, type OtaKey } from "./rules";
import { OTA_EXCLUDED, RATING_NAMES, isRatingCode } from "./catalogDoc/codes";
import { DEFAULT_CATALOG } from "./catalogDoc/defaults";
import { attributesOf, choiceShort, devCapKeys, devEffect, forSale, isLineOnly, isSiteKey, orderedItems, pointsEffect, positionAllows } from "./catalogDoc/lookup";
import type { Catalog, CatalogItem, FixedChoice, PointsEffect } from "./catalogDoc/types";
/** The most points one plan is searched for (a player never needs more than this from the store at once). */
const PLAN_MAX_POINTS = 150;

/** How many combinations of the OTAs a league added the search tries (the built-in ones are always searched in full). */
const ADDED_MAX_COMBOS = 500;

/** The most combinations searched for the stat upgrades a plan needs (held ones, and the only way to raise a rating); the others share
 *  ADDED_MAX_COMBOS. */
const BOOST_MAX_COMBOS = 2000;

/** One way to spend a league's own stat-upgrade item. `choice`: recorded with the use, only when the item has more than one. */
export type BoostOption = { key: string; item: CatalogItem; add: Record<string, number>; choice?: string; weight?: number };

/**
 * The custom fixed boosts a plan can use: the ones on sale, and the ones the member holds. A choice that lowers a rating is left to the
 * member (a plan only raises) and listed in `lowering`. An item whose boost can't be read is left out with a note; it never stops the
 * rest of the plan.
 */
export function boostOptions(catalog: Catalog, held: Partial<Record<string, number>> = {}): { options: BoostOption[]; lowering: { item: CatalogItem; choice: FixedChoice }[]; notes: string[] } {
  const options: BoostOption[] = [], lowering: { item: CatalogItem; choice: FixedChoice }[] = [], notes: string[] = [];
  for (const item of orderedItems(catalog)) {
    // the built-in Steroid and Bulking Diet aren't planned
    if (!isSiteKey(item.key)) continue;
    try {
      const effect = item.effect;
      if (effect.kind !== "fixed" || !(forSale(item) || Math.floor(held[item.key] ?? 0) > 0)) continue;
      const own = effect.choices.flatMap((c): BoostOption[] => {
        const changes = Object.entries(c.add);
        if (changes.some(([code, n]) => !isRatingCode(code) || !Number.isInteger(n) || n === 0)) throw new Error(`bad rating change in ${item.key}`);
        if (!changes.length) return [];
        if (changes.some(([, n]) => n < 0)) { lowering.push({ item, choice: c }); return []; }
        return [{ key: item.key, item, add: { ...c.add }, ...(effect.choices.length > 1 ? { choice: c.key } : {}), ...(c.weight ? { weight: c.weight } : {}) }];
      });
      options.push(...own);
    } catch (e) {
      console.error("store: the calculator left out a stat-upgrade item", e);
      notes.push(`${item.label}: its rating boost couldn't be read, so this plan leaves it out.`);
    }
  }
  return { options, lowering, notes };
}

/** An OTA the planner can use: a built-in one or one a league added (`key` is then its own, not one of OtaKey's four). */
type OtaKind = { key: OtaKey; item: CatalogItem; rule: PointsEffect; attributes: Set<string> };
const otaItems = (catalog: Catalog): OtaKind[] => orderedItems(catalog).flatMap((item) => (item.effect.kind === "points"
  ? [{ key: item.key as OtaKey, item, rule: item.effect, attributes: new Set(attributesOf(item.effect, catalog)) }] : []));

/** One OTA in the plan: which kind, and the points it puts on each attribute. */
export type PlanItem = {
  key: OtaKey;
  label: string;
  price: number;
  /** One the member holds already (nothing to buy). */
  fromHeld: boolean;
  add: Record<string, number>;
  /** Points put on attributes (the planned player's). */
  points: number;
  /** Points of this OTA nobody uses. */
  leftover: number;
  /** The second player's share of this OTA (splitLeftover). */
  second?: SecondShare;
  /** Third and later players' shares, for an OTA a catalog lets more than two players share. */
  more?: SecondShare[];
  /** Not an OTA but one unit of a stat-upgrade item: `add` is all it raises, `leftover` what of that nobody asked for. */
  boost?: { choice?: string; weight?: number };
};
/** What a second player gets from one OTA. */
export type SecondShare = { id: number; name: string; position: string; add: Record<string, number>; points: number };
type NotFromStore = { attr: string; points: number; reason: string };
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
  /** The second player the leftover goes to, and all the points they get (splitLeftover). */
  second?: SecondShare;
  /** Players after the second (splitLeftover called again). */
  more?: SecondShare[];
  /** The points being planned (after the season cap, or 99 where a stat upgrade can raise the rating). */
  planned: Record<string, number>;
  notFromStore: NotFromStore[];
  /** What stops the plan from being exactly what was asked. Empty: items deliver exactly the increases. */
  blockers: string[];
  /** Things to know that don't stop the plan (a stat-upgrade item or choice left out). */
  notes?: string[];
};

export type OtaPlanInput = {
  position: string;
  /** The player's current rating per attribute code, waiting uses included (applyPending). Missing ratings are reported. */
  ratings: Record<string, number>;
  /** Points wanted per attribute code (whole numbers). Codes the store can't raise are reported, not planned. */
  increases: Record<string, number>;
  season: number;
  /** How many of each item (by key) the member holds (carried "Extra OTA" ones counted in "ota" and "ota_xl"). */
  held?: Partial<Record<string, number>>;
  /** The member's limit rows (limits.ts limitRows): the plan stays under every one holding an OTA. */
  limits?: LimitRow[];
  catalog?: Catalog;
  /** Local-only Christmas Bonus display: ignore the season cap (ratings still stop at 99; per-attribute limits stay). The server still enforces the season cap on buy/use. */
  noSeasonCap?: boolean;
};

// ---------- from the calculator's ratings ----------

const CODE_OF_KEY: Record<string, string> = Object.fromEntries(Object.entries(RATING_KEY).map(([code, key]) => [key, code]));

/**
 * The rating increases a calculator plan asks for. `target`/`original`: the calculator's ratings and the league data's, by `keys`
 * (RATING_KEYS). `current`: the player's ratings by OTA code as the store sees them (uses waiting for an admin already added), so
 * points those cover aren't planned twice (`covered`). Ratings with no code, and the physical ones no OTA here raises, are reported
 * under their label; lowered ones are listed.
 */
export function increasesFromRatings(a: { keys: readonly string[]; target: number[]; original: number[]; current: Record<string, number>; labels?: Record<string, string>; catalog?: Catalog; held?: Partial<Record<string, number>> }): { increases: Record<string, number>; lowered: string[]; covered: number } {
  const catalog = a.catalog ?? DEFAULT_CATALOG;
  const raisable = new Set([...otaItems(catalog).flatMap((k) => [...k.attributes]), ...boostOptions(catalog, a.held).options.flatMap((o) => Object.keys(o.add))]);
  const increases: Record<string, number> = {}, lowered: string[] = [];
  let covered = 0;
  a.keys.forEach((k, i) => {
    const d = a.target[i] - a.original[i];
    if (!d) return;
    const name = a.labels?.[k] || k;
    if (d < 0) { lowered.push(name); return; }
    const code = CODE_OF_KEY[k];
    const now = code ? a.current[code] : undefined;
    // what waiting uses already give is covered whatever the store sells now (the item used may be turned off and none held)
    if (typeof now === "number" && now > a.original[i]) {
      covered += Math.min(a.target[i], now) - a.original[i];
      if (now >= a.target[i]) return;
    }
    if (!code || (Object.hasOwn(OTA_EXCLUDED, code) && !raisable.has(code))) { increases[name] = typeof now === "number" && now > a.original[i] ? a.target[i] - now : d; return; }
    if (typeof now !== "number") { increases[code] = d; return; } // the plan names the missing rating
    if (a.target[i] > now) increases[code] = a.target[i] - now;
  });
  return { increases, lowered, covered };
}

// ---------- the flow: can these OTAs deliver these increases? ----------

/** Splits `demand` (points per attribute) over `bins` (each OTA's points, per-attribute limit and which attributes it takes; all of them
 *  when not said). A bin with a `cap` can't take a rating past it: with `now` (the ratings), what such bins add between them stops
 *  there. Returns points[bin][attribute] or null. */
function split(demand: number[], bins: { points: number; per: number; takes?: boolean[]; cap?: number }[], now?: number[]): number[][] | null {
  // the capped bins draw on each attribute through a shared, narrower node, one per cap, the higher cap's feeding the lower's (there is
  // more than one only with a wheel reward that takes another season's cap); only needed when a cap can bind
  const caps = now ? [...new Set(bins.flatMap((b) => (b.cap == null ? [] : [b.cap])))].sort((x, y) => x - y) : [];
  const roomOf = (l: number, a: number) => Math.max(0, caps[l] - now![a]);
  const held = caps.length > 0 && demand.some((d, a) => d > roomOf(0, a));
  const A = demand.length, L = held ? caps.length : 0, C = L * A, B = bins.length, N = A + C + B + 2, S = A + C + B, T = S + 1, first = A + C;
  const cap: number[][] = Array.from({ length: N }, () => new Array(N).fill(0));
  demand.forEach((d, a) => { cap[S][a] = d; });
  const node = (l: number, a: number) => A + l * A + a;
  for (let l = 0; l < L; l++) demand.forEach((_, a) => { cap[l === L - 1 ? a : node(l + 1, a)][node(l, a)] = roomOf(l, a); });
  const from = (b: (typeof bins)[number], a: number) => (held && b.cap != null ? node(caps.indexOf(b.cap), a) : a);
  const most = (b: (typeof bins)[number], a: number) => (b.takes?.[a] === false ? 0 : Math.min(b.per, demand[a]));
  bins.forEach((b, j) => { for (let a = 0; a < A; a++) cap[from(b, a)][first + j] = most(b, a); cap[first + j][T] = b.points; });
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
  return bins.map((b, j) => demand.map((_, a) => most(b, a) - cap[from(b, a)][first + j]));
}

/** score: points no boost covers, Tickets, full price, leftover, how many items. */
type Candidate = { counts: number[]; boosts: number[]; score: [number, number, number, number, number] };
const better = (a: Candidate["score"], b: Candidate["score"] | null): boolean => {
  if (!b) return true;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return a[i] < b[i];
  return false;
};

/** The cheapest OTAs for `increases` on `position`. See the file's comment for the order of what is cheapest. */
export function planOtas(input: OtaPlanInput): OtaPlan {
  const { position, ratings, season, catalog = DEFAULT_CATALOG } = input;
  // the kinds this player can use; a turned-off one only as far as the member holds it
  const usable = otaItems(catalog).filter((k) => positionAllows(position, k.rule.positions) && !k.item.archived && (k.item.enabled || Math.floor(input.held?.[k.key] ?? 0) > 0));
  // a kind's ceiling: the cap of the season being planned, or of its own (a capped wheel reward's: the season the wheel was posted for)
  const seasonOfKind = (k: OtaKind) => k.rule.capSeason ?? season;
  const capOf = (k: OtaKind) => (input.noSeasonCap || !k.rule.seasonCap ? MAX_RATING : otaSeasonCap(seasonOfKind(k), catalog));
  /** The one of `list` that takes a rating highest (all of them season-capped). */
  const highest = (list: OtaKind[]) => list.reduce((a, b) => (capOf(b) > capOf(a) ? b : a));
  const boosts = boostOptions(catalog, input.held);
  const notes = [...boosts.notes];
  const withNotes = (plan: OtaPlan): OtaPlan => (notes.length ? { ...plan, notes } : plan);
  const norm = (c: string) => c.trim().toUpperCase();
  const have = (c: string) => { for (const [k, v] of Object.entries(ratings)) if (norm(k) === c) return v; return undefined; };
  const notFromStore: NotFromStore[] = [];
  const blockers: string[] = [];
  const planned: Record<string, number> = {};

  const asked = Object.entries(input.increases).filter(([, pts]) => pts > 0).map(([raw]) => norm(raw));
  for (const l of boosts.lowering) {
    if (asked.some((attr) => (l.choice.add[attr] ?? 0) > 0)) notes.push(`${l.item.label}: ${choiceShort(l.choice)} lowers a rating, so the plan leaves it to you (use it on the Store page).`);
  }

  for (const [raw, pts] of Object.entries(input.increases)) {
    if (!(pts > 0)) continue;
    const attr = norm(raw);
    const takers = usable.filter((k) => k.attributes.has(attr));
    const boosting = boosts.options.some((o) => (o.add[attr] ?? 0) > 0);
    if (!takers.length && !boosting) { notFromStore.push({ attr: raw, points: pts, reason: "the store can't raise it" }); continue; }
    const now = have(attr);
    if (typeof now !== "number" || !Number.isFinite(now)) { blockers.push(`${attr} (${RATING_NAMES[attr]}): the current rating isn't in the league data yet, so an OTA can't be planned for it.`); continue; }
    // each OTA has its own ceiling: one with no season cap takes a rating past it, and so does a stat upgrade (what OTAs alone
    // can't reach of it is judged with the upgrades below)
    const bound = !boosting && takers.every((k) => k.rule.seasonCap), top = bound ? highest(takers) : null, cap = top ? capOf(top) : MAX_RATING;
    const room = cap - now;
    if (pts > room) blockers.push(`${attr} (${RATING_NAMES[attr]}): ${now} + ${pts} = ${now + pts} is over ${top ? `season ${seasonOfKind(top)}'s cap of ${cap}` : `the highest rating there is (${cap})`}${room > 0 ? ` (most +${room})` : ` (already at the cap)`}.`);
    const n = Math.min(Math.round(pts), Math.max(0, room));
    if (n > 0) planned[attr] = (planned[attr] || 0) + n;
  }

  const attrs = Object.keys(planned).sort();
  const demand = attrs.map((a) => planned[a]);
  const T = demand.reduce((a, b) => a + b, 0);
  const base: OtaPlan = { items: [], buy: [], cost: 0, value: 0, leftover: 0, planned, notFromStore, blockers };
  if (T === 0) return withNotes(base);
  if (T > PLAN_MAX_POINTS) { blockers.push(`${T} points is more than one plan can cover (${PLAN_MAX_POINTS}). Aim for fewer rating points.`); return withNotes(base); }

  const heldOfKind = (k: OtaKind) => Math.max(0, Math.floor(input.held?.[k.key] ?? 0));
  const per = (k: OtaKind) => k.rule.perAttribute ?? k.rule.points;
  // The search grows with every kind, and a league can add any number: the held and the cheapest per point of the added ones are searched
  // while the combinations stay few, and always one that is the only way to raise a rating asked for.
  const chosenKinds = new Set(usable.filter((k) => !isSiteKey(k.key)));
  let combos = 1;
  for (const k of usable.filter((x) => isSiteKey(x.key)).sort((a, b) => Number(heldOfKind(b) > 0) - Number(heldOfKind(a) > 0) || a.item.price / a.rule.points - b.item.price / b.rule.points)) {
    const n = (k.item.enabled ? Math.ceil(T / Math.min(k.rule.points, per(k))) : heldOfKind(k)) + 1;
    const onlyWay = attrs.some((a) => k.attributes.has(a) && ![...chosenKinds].some((x) => x.attributes.has(a)));
    if (!onlyWay && combos > 1 && combos * n > ADDED_MAX_COMBOS) continue;
    chosenKinds.add(k);
    combos *= n;
  }
  const kinds = usable.filter((k) => chosenKinds.has(k));
  const held = kinds.map(heldOfKind);
  const takes = (k: OtaKind) => attrs.map((a) => k.attributes.has(a));
  const binOf = (k: OtaKind) => ({ points: k.rule.points, per: per(k), takes: takes(k), ...(k.rule.seasonCap && !input.noSeasonCap ? { cap: capOf(k) } : {}) });
  const ratingsNow = attrs.map((a) => have(a) as number);
  // no kind is ever needed more times than there are points to put on it, at the most one OTA of that kind can take
  const most = kinds.map((k, j) => { const n = Math.ceil(T / Math.min(k.rule.points, per(k))); return k.item.enabled ? n : Math.min(n, held[j]); });

  // ---------- the stat-upgrade items ----------
  const heldOfKey = (key: string) => Math.max(0, Math.floor(input.held?.[key] ?? 0));
  /** A rating only a boost can raise here: what no boost covers of it is left out, and the rest of the plan stands. */
  const boostOnly = attrs.map((a) => !kinds.some((k) => k.attributes.has(a)));
  /** A rating a stat upgrade raises here (asked for, or on the side of another). */
  const boosting = attrs.map((a) => boosts.options.some((o) => (o.add[a] ?? 0) > 0));
  /** What OTAs can add to a rating. They go on before any upgrade, so an upgrade takes none of this room. */
  const otaRoom = (i: number) => {
    if (boostOnly[i]) return 0;
    const takers = kinds.filter((k) => k.attributes.has(attrs[i]));
    return Math.max(0, (takers.every((k) => k.rule.seasonCap) ? capOf(highest(takers)) : MAX_RATING) - (have(attrs[i]) as number));
  };
  /** A rating OTAs alone can't take as far as asked: only a stat upgrade gets the rest. */
  const beyondOtas = demand.map((d, i) => boostOnly[i] || d > otaRoom(i));
  const perPoint = (o: BoostOption) => o.item.price / attrs.reduce((n, a, i) => n + Math.min(o.add[a] ?? 0, demand[i]), 0);
  const candidates = boosts.options.filter((x) => attrs.some((a) => (x.add[a] ?? 0) > 0));
  /** The one item on the list for a rating OTAs can't deliver. */
  const onlyItem = (o: BoostOption) => attrs.some((a, i) => beyondOtas[i] && o.add[a] && new Set(candidates.filter((x) => x.add[a]).map((x) => x.key)).size === 1);
  const tried: { o: BoostOption; most: number }[] = [];
  /** Left out, or searched over fewer units, because there are too many upgrades to compare. */
  const crowded: BoostOption[] = [], dropped: string[] = [], partly: string[] = [];
  let boostCombos = 1;
  // searched first: what nothing else can deliver, then what the member holds, then the cheapest per point
  for (const o of [...candidates].sort((a, b) => Number(onlyItem(b)) - Number(onlyItem(a)) || Number(heldOfKey(b.key) > 0) - Number(heldOfKey(a.key) > 0) || perPoint(a) - perPoint(b))) {
    const unknown = Object.keys(o.add).filter((code) => !Number.isFinite(have(code)));
    if (unknown.length) { notes.push(`${o.item.label}: it also changes ${unknown.map((c) => RATING_NAMES[c]).join(" and ")}, which isn't in the league data yet, so this plan leaves it out.`); continue; }
    const wanted = Math.max(...attrs.map((a, i) => (o.add[a] ? Math.ceil(demand[i] / o.add[a]) : 0)));
    // units until a rating it raises, asked for or not, reaches the highest there is
    const room = Math.min(...Object.entries(o.add).map(([code, n]) => Math.floor((MAX_RATING - (have(code) as number)) / n)));
    let most = Math.min(wanted, room, forSale(o.item) ? wanted : heldOfKey(o.key));
    if (most < 1) continue;
    const needed = heldOfKey(o.key) > 0 || onlyItem(o) || attrs.some((a, i) => beyondOtas[i] && o.add[a] && !tried.some((t) => t.o.add[a]));
    const fitting = Math.floor((needed ? BOOST_MAX_COMBOS : ADDED_MAX_COMBOS) / boostCombos) - 1;
    if (boostCombos > 1 && most > fitting) {
      crowded.push(o);
      if (!needed || fitting < 1) { dropped.push(o.item.label); continue; }
      // fewer of the held ones than the plan could use: what it buys instead needs a reason
      if (fitting < Math.min(most, heldOfKey(o.key))) partly.push(o.item.label);
      most = fitting;
    }
    tried.push({ o, most });
    boostCombos *= most + 1;
  }
  if (dropped.length) notes.push(`Too many stat upgrades to compare at once, so this plan leaves out ${[...new Set(dropped)].join(", ")}.`);
  if (partly.length) notes.push(`Too many stat upgrades to compare at once, so this plan uses only some of the ${[...new Set(partly)].join(", ")} you hold.`);
  /** What the OTAs are asked for after the upgrades: all that is left, or as far as they can go. */
  const forOtas = (gained: Record<string, number>) => demand.map((d, i) => {
    const left = d - Math.min(gained[attrs[i]] ?? 0, d);
    return boosting[i] ? Math.min(left, otaRoom(i)) : left;
  });

  // only limits on an item this plan can use matter. On a season's first day they are judged by the new season too, which is never
  // too loose: the server only counts a use in the season before while that one has room.
  const limited = (input.limits ?? []).filter((r) => r.keys.some((key) => kinds.some((k) => k.key === key) || tried.some((t) => t.o.key === key)));
  /** Units by key: each boost option's (`b`) counted with its item's other choices. */
  const boostUnits = (b: number[]) => b.reduce<Record<string, number>>((a, n, j) => (n ? { ...a, [tried[j].o.key]: (a[tried[j].o.key] ?? 0) + n } : a), {});
  const itemOfKey = (key: string) => tried.find((t) => t.o.key === key)!.o.item;
  const boostSpend = (units: Record<string, number>) => Object.entries(units).reduce((a, [key, n]) => a + Math.max(0, n - heldOfKey(key)) * itemOfKey(key).price, 0);
  const fits = (n: number[], units: Record<string, number>) => {
    if (!limited.length) return true;
    const used = { ...units, ...Object.fromEntries(kinds.map((k, j) => [k.key, n[j]])) };
    const buys = { ...Object.fromEntries(Object.entries(units).map(([key, c]) => [key, Math.max(0, c - heldOfKey(key))])), ...Object.fromEntries(kinds.map((k, j) => [k.key, Math.max(0, n[j] - held[j])])) };
    return limited.every((row) => !shortOf(row, used, buys, input.held, catalog));
  };

  let best: Candidate | null = null;
  const counts = new Array(kinds.length).fill(0);
  const boostCounts: number[] = new Array(tried.length).fill(0);
  /** The OTAs for what the boosts in `boostCounts` leave. */
  const otas = () => {
    const units = boostUnits(boostCounts);
    // two choices of one item share what is held of it, and what a limit allows
    if (Object.entries(units).some(([key, n]) => n > heldOfKey(key) && !forSale(itemOfKey(key)))) return;
    if (!fits(counts.map(() => 0), units)) return;
    const gained: Record<string, number> = {};
    boostCounts.forEach((c, j) => { if (c) for (const [code, n] of Object.entries(tried[j].o.add)) gained[code] = (gained[code] ?? 0) + n * c; });
    // two items on one rating stop at 99 together
    if (Object.entries(gained).some(([code, n]) => (have(code) as number) + n > MAX_RATING)) return;
    const covered = attrs.map((a, i) => Math.min(gained[a] ?? 0, demand[i]));
    const rest = forOtas(gained);
    const need = rest.reduce((a, b) => a + b, 0);
    const short = demand.reduce((a, d, i) => a + d - covered[i] - rest[i], 0);
    const spend = boostSpend(units);
    const value = Object.entries(units).reduce((a, [key, n]) => a + n * itemOfKey(key).price, 0);
    const waste = Object.values(gained).reduce((a, b) => a + b, 0) - covered.reduce((a, b) => a + b, 0);
    const used = boostCounts.reduce((a, b) => a + b, 0);
    const visit = (i: number) => {
      if (i === kinds.length) {
        const capacity = counts.reduce((a, c, j) => a + c * kinds[j].rule.points, 0);
        if (capacity < need) return;
        // each attribute needs room on enough OTAs
        for (const [ai, d] of rest.entries()) if (counts.reduce((a, c, j) => a + (kinds[j].attributes.has(attrs[ai]) ? c * per(kinds[j]) : 0), 0) < d) return;
        const buyCost = counts.reduce((a, c, j) => a + Math.max(0, c - held[j]) * kinds[j].item.price, 0);
        const price = counts.reduce((a, c, j) => a + c * kinds[j].item.price, 0);
        const score: Candidate["score"] = [short, spend + buyCost, value + price, capacity - need + waste, used + counts.reduce((a, c) => a + c, 0)];
        if (!better(score, best?.score ?? null) || !fits(counts, units)) return;
        const bins = kinds.flatMap((k, j) => new Array(counts[j]).fill(binOf(k)));
        if (!split(rest, bins, ratingsNow)) return;
        best = { counts: [...counts], boosts: [...boostCounts], score };
        return;
      }
      for (let c = 0; c <= most[i]; c++) {
        counts[i] = c;
        // buying more of a kind never gets cheaper: stop when the Tickets alone are already worse (equal cost still needs the other tie-breaks)
        const spent = spend + counts.slice(0, i + 1).reduce((a, n, j) => a + Math.max(0, n - held[j]) * kinds[j].item.price, 0);
        const found = best as Candidate | null;
        if (found && (found.score[0] < short || (found.score[0] === short && spent > found.score[1]))) break;
        visit(i + 1);
      }
      counts[i] = 0;
    };
    visit(0);
  };
  const boost = (i: number) => {
    if (i === tried.length) { otas(); return; }
    for (let c = 0; c <= tried[i].most; c++) {
      boostCounts[i] = c;
      const found = best as Candidate | null;
      if (found && found.score[0] === 0 && boostSpend(boostUnits(boostCounts)) > found.score[1]) break;
      boost(i + 1);
    }
    boostCounts[i] = 0;
  };
  boost(0);

  if (!best) {
    // say which limit is in the way: what the cheapest plan without the limits would have needed
    const free = limited.length ? planOtas({ ...input, limits: [] }).items : [];
    const tally = (items: PlanItem[]) => items.reduce<Record<string, number>>((a, i) => ({ ...a, [i.key]: (a[i.key] ?? 0) + 1 }), {});
    const reasons = free.length ? limited.flatMap((row) => { const short = shortOf(row, tally(free), tally(free.filter((i) => !i.fromHeld)), input.held, catalog); return short ? [noRoom(row, short.left, short.needed)] : []; }) : [];
    blockers.push(...(reasons.length ? reasons : ["No set of OTAs delivers those increases."]));
    return withNotes(base);
  }
  const chosen = best as Candidate;

  const remaining = [...demand], gained: Record<string, number> = {};
  const heldLeft = new Map<string, number>(tried.map((t) => [t.o.key, heldOfKey(t.o.key)]));
  const boosted: PlanItem[] = tried
    .flatMap((t, j) => new Array<BoostOption>(chosen.boosts[j]).fill(t.o))
    .map((o) => {
      let points = 0, total = 0;
      for (const [code, n] of Object.entries(o.add)) {
        total += n;
        gained[code] = (gained[code] ?? 0) + n;
        const at = attrs.indexOf(code);
        if (at >= 0) { const put = Math.min(n, remaining[at]); remaining[at] -= put; points += put; }
      }
      const fromHeld = (heldLeft.get(o.key) ?? 0) > 0;
      if (fromHeld) heldLeft.set(o.key, (heldLeft.get(o.key) ?? 0) - 1);
      return { key: o.key as OtaKey, label: o.item.label, price: o.item.price, fromHeld, add: { ...o.add }, points, leftover: total - points, boost: { ...(o.choice ? { choice: o.choice } : {}), ...(o.weight ? { weight: o.weight } : {}) } };
    })
    .sort((a, b) => Number(b.fromHeld) - Number(a.fromHeld));
  const open = forOtas(gained);
  const stopsAt = (attr: string) => {
    const top = highest(kinds.filter((k) => k.attributes.has(attr)));
    return `OTAs stop at season ${seasonOfKind(top)}'s cap of ${input.noSeasonCap ? MAX_RATING : otaSeasonCap(seasonOfKind(top), catalog)}`;
  };
  // what neither the upgrades nor the OTAs can add: said, with what is in the way
  attrs.forEach((a, i) => {
    const got = Math.min(gained[a] ?? 0, demand[i]) + open[i];
    if (got >= demand[i]) return;
    const raising = boosts.options.filter((o) => (o.add[a] ?? 0) > 0);
    const planUnits = boostUnits(chosen.boosts);
    const full = (input.limits ?? []).map((row) => {
      if (!raising.some((o) => row.keys.includes(o.key))) return null;
      const inPlan = row.keys.reduce((n, key) => n + (planUnits[key] ?? 0), 0), left = Math.max(0, row.limit - row.used);
      return inPlan >= left ? noRoom(row, left, inPlan + 1) : null;
    }).find(Boolean);
    const cut = raising.filter((o) => crowded.includes(o)).map((o) => o.item.label);
    const past = raising.some((o) => Object.entries(o.add).some(([code, n]) => { const now = have(code); return typeof now === "number" && now + (gained[code] ?? 0) + n > MAX_RATING; }));
    const why = full ? ` ${full}` : cut.length ? ` ${[...new Set(cut)].join(", ")}: too many stat upgrades to compare at once. Aim for fewer rating points.` : past ? ` Another would take a rating past ${MAX_RATING}.` : "";
    const what = boostOnly[i]
      ? (got ? `the store's stat upgrades only give +${got} of +${demand[i]} here.` : `no stat upgrade can add +${demand[i]} here.`)
      : `${got ? `only +${got} of +${demand[i]} can be added here` : `nothing can add +${demand[i]} here`}: ${stopsAt(a)}.`;
    blockers.push(`${a} (${RATING_NAMES[a]}): ${what}${why}`);
  });

  const bins = kinds.flatMap((k, j) => new Array(chosen.counts[j]).fill(null).map(() => k));
  const alloc = split(open, bins.map(binOf), ratingsNow)!;
  const left = new Map(kinds.map((k, j) => [k.key, held[j]] as const));
  const items: PlanItem[] = bins.map(({ key, item, rule }, j) => {
    const add: Record<string, number> = {};
    attrs.forEach((a, ai) => { if (alloc[j][ai] > 0) add[a] = alloc[j][ai]; });
    const points = Object.values(add).reduce((a, b) => a + b, 0);
    const fromHeld = (left.get(key) ?? 0) > 0;
    if (fromHeld) left.set(key, (left.get(key) ?? 0) - 1);
    return { key, label: item.label, price: item.price, fromHeld, add, points, leftover: rule.points - points };
  });
  // run order: the lowest season cap first and uncapped OTAs last (one can't go on once another has passed its cap), then held ones
  const order = kinds.map((k) => k.key);
  const ceiling = (i: PlanItem) => { const k = kinds[order.indexOf(i.key)]; return k.rule.seasonCap ? otaSeasonCap(seasonOfKind(k), catalog) : MAX_RATING + 1; };
  items.sort((a, b) => ceiling(a) - ceiling(b) || Number(b.fromHeld) - Number(a.fromHeld) || order.indexOf(a.key) - order.indexOf(b.key));

  // the rules have the last word: anything checkOtaUse refuses is a blocker, not a plan
  for (const it of items) {
    const errs = checkOtaUse(it.key, season, [{ playerId: "plan", position, ratings, add: it.add }], input.noSeasonCap ? { seasonCap: false } : {}, catalog);
    for (const e of errs) blockers.push(e);
  }

  const boostBuys = Object.entries(boostUnits(chosen.boosts)).map(([key, n]) => ({ key: key as OtaKey, label: itemOfKey(key).label, qty: Math.max(0, n - heldOfKey(key)), price: itemOfKey(key).price }));
  const buy = [...boostBuys, ...kinds.map((k, j) => ({ key: k.key, label: k.item.label, qty: Math.max(0, chosen.counts[j] - held[j]), price: k.item.price }))].filter((b) => b.qty > 0);
  // the upgrades after every OTA: an OTA can't go on a rating an upgrade has already taken past the cap
  items.push(...boosted);
  return withNotes({
    ...base, items, buy,
    cost: buy.reduce((a, b) => a + b.qty * b.price, 0),
    value: items.reduce((a, i) => a + i.price, 0),
    leftover: items.reduce((a, i) => a + i.leftover, 0),
  });
}

// ---------- limits on a plan ----------

/**
 * A limit row the planned items don't fit under: what it still allows of them, and what they need. Null: they fit. `used`: planned items
 * by key; `bought`: those of them that have to be bought (all a purchases-only limit counts). A limit counting both also refuses a
 * purchase while what was used and is held already fills it, as buyBlock does.
 */
export function shortOf(row: LimitRow, used: Record<string, number>, bought: Record<string, number>, held: Partial<Record<string, number>> | undefined, catalog: Catalog): { left: number; needed: number } | null {
  const sum = (by: Partial<Record<string, number>>) => row.keys.reduce((a, k) => a + Math.max(0, Math.floor(by[k] ?? 0)), 0);
  const needed = sum(row.counts === "purchases" ? bought : used), left = Math.max(0, row.limit - row.used);
  if (needed > left) return { left, needed };
  const buying = sum(bought);
  const both = buying > 0 && catalog.limits.some((l) => l.counts === "both" && l.scope === row.scope && l.keys.length === row.keys.length && l.keys.every((k) => row.keys.includes(k)));
  if (!both) return null;
  const canBuy = Math.max(0, left - sum(held ?? {}));
  return buying > canBuy ? { left: canBuy, needed: buying } : null;
}

// ---------- the leftover on a second player ----------

/** Can one more player at `position` take part of this OTA? (The planned player and those already sharing it count.) */
const shareable = (rule: PointsEffect | null, position: string, it: PlanItem): rule is PointsEffect =>
  rule != null && 1 + (it.second ? 1 : 0) + (it.more?.length ?? 0) < rule.maxPlayers && positionAllows(position, rule.positions);

/** The points of the plan's leftover a player at `position` could take: OL-OTA leftover is for offensive linemen only. */
export function usableLeftover(plan: OtaPlan, position: string, catalog: Catalog = DEFAULT_CATALOG): number {
  return plan.items.reduce((a, i) => a + (shareable(pointsEffect(catalog, i.key), position, i) ? i.leftover : 0), 0);
}

/** Has the plan leftover another player can be given? Only an OTA two can share does: what a stat upgrade raises unasked can't move,
 *  and the panel shows no way to take back a teammate picked before the plan lost its shareable leftover. */
export const canShareLeftover = (plan: OtaPlan, catalog: Catalog): boolean => plan.items.some((i) => i.leftover > 0 && (pointsEffect(catalog, i.key)?.maxPlayers ?? 0) > 1);

/**
 * Gives some of the plan's leftover to a second player (`b`), the way the rules allow: one OTA spread over two players, each rating at
 * most the OTA's own per-attribute limit for that player. `a` is the planned player, `b` the second; both are as the store sees them,
 * waiting uses already applied (applyPending), so the season's cap counts what is waiting for either of them. `wanted`: the points per
 * rating `b` should get. Which OTA's leftover carries which points is worked out with the same flow as the plan itself (the OTAs with the
 * most leftover first, so as few as possible are split). Every OTA that is shared is checked again with checkOtaUse, both players
 * together. Whatever can't be done comes back as blockers on the plan; the plan is then returned with no second player.
 * Called again on its result it adds a third player, and so on, as far as each OTA's maxPlayers goes.
 */
export function splitLeftover(plan: OtaPlan, a: PlayerInfo, b: PlayerInfo, wanted: Record<string, number>, season: number, catalog: Catalog = DEFAULT_CATALOG, noSeasonCap = false): OtaPlan {
  const bad: string[] = [];
  const refuse = (): OtaPlan => ({ ...plan, blockers: [...plan.blockers, ...bad] });
  const who = b.name || "The second player";
  if (a.id === b.id || [plan.second, ...(plan.more ?? [])].some((s) => s?.id === b.id)) { bad.push("Pick a different player for the leftover: this one is already in the plan."); return refuse(); }
  const merged = cleanAdd(wanted);
  // as in planOtas: an OTA's own cap season where it has one
  const seasonOfRule = (rule: PointsEffect) => rule.capSeason ?? season;
  const capOf = (rule: PointsEffect) => (noSeasonCap ? MAX_RATING : otaSeasonCap(seasonOfRule(rule), catalog));
  /** The season whose cap is the highest of the season-capped `rules`, and that cap (none: the season being planned). */
  const topOf = (rules: PointsEffect[]) => {
    const top = rules.filter((r) => r.seasonCap).sort((x, y) => capOf(y) - capOf(x))[0];
    return { season: top ? seasonOfRule(top) : season, cap: top ? capOf(top) : noSeasonCap ? MAX_RATING : otaSeasonCap(season, catalog) };
  };
  // the OTAs whose leftover b can take (an OL-OTA's only if b is an offensive lineman), most leftover first
  const bins = plan.items.flatMap((it, index) => { const rule = pointsEffect(catalog, it.key); return it.leftover > 0 && shareable(rule, b.pos, it) ? [{ it, index, rule, attributes: new Set(attributesOf(rule, catalog)) }] : []; })
    .sort((x, y) => y.it.leftover - x.it.leftover || x.index - y.index);
  const raisable = new Set(otaItems(catalog).flatMap((k) => [...k.attributes]));
  const demandOf: Record<string, number> = {};
  for (const [attr, pts] of Object.entries(merged)) {
    if (!raisable.has(attr)) { bad.push(`${attr} (${who}) can't be raised with an OTA.`); continue; }
    if (!Number.isInteger(pts) || pts < 1) { bad.push(`${attr} (${who}): points must be a whole number, 1 or more.`); continue; }
    const now = b.ratings[attr];
    if (typeof now !== "number" || !Number.isFinite(now)) { bad.push(`${attr} (${who}): the current rating isn't in the league data yet.`); continue; }
    // past the season cap only on an OTA that has none (or under Christmas Bonus rules, which have no season cap)
    const takers = bins.filter((x) => x.attributes.has(attr)).map((x) => x.rule);
    const past = noSeasonCap || takers.some((r) => !r.seasonCap), top = topOf(takers), cap = past ? MAX_RATING : top.cap;
    if (now + pts > cap) { bad.push(`${attr} (${who}): ${now} + ${pts} = ${now + pts} is over ${past ? `the highest rating there is (${cap})` : `season ${top.season}'s cap of ${cap}`}${cap - now > 0 ? ` (most +${cap - now})` : " (already at the cap)"}.`); continue; }
    demandOf[attr] = pts;
  }
  if (bad.length) return refuse();
  const attrs = Object.keys(demandOf).sort();
  const demand = attrs.map((x) => demandOf[x]);
  const total = demand.reduce((x, y) => x + y, 0);
  if (!total) return plan;

  const room = bins.reduce((x, { it }) => x + it.leftover, 0);
  if (total > room) {
    const olLeft = plan.items.reduce((x, it) => x + (isLineOnly(pointsEffect(catalog, it.key)?.positions ?? null) ? it.leftover : 0), 0);
    bad.push(`${who} can take ${room} of the leftover points, and ${total} were asked for${olLeft > 0 && !isOffensiveLine(b.pos) ? ` (${olLeft} of the leftover is on an OL-OTA, which is only for offensive linemen)` : ""}.`);
    return refuse();
  }
  const shareBins = bins.map(({ it, rule, attributes }) => ({ points: it.leftover, per: rule.perAttribute ?? it.leftover, takes: attrs.map((x) => attributes.has(x)), ...(rule.seasonCap && !noSeasonCap ? { cap: capOf(rule) } : {}) }));
  const flow = split(demand, shareBins, attrs.map((x) => b.ratings[x]));
  if (!flow) {
    const top = topOf(bins.map((x) => x.rule));
    if (split(demand, shareBins)) bad.push(noSeasonCap ? `Those points would take ${who} past the highest rating there is (${MAX_RATING}). Put fewer on the ratings near 99.` : `Those points would take ${who} past season ${top.season}'s cap of ${top.cap} on an OTA that has it. Put fewer on the ratings near the cap.`);
    else bad.push(`Those points don't fit the leftover: each OTA puts at most +${Math.max(...bins.map(({ rule }) => rule.perAttribute ?? 0))} on one rating of a player (unless it's an XL), so spread them over more ratings or use fewer.`);
    return refuse();
  }
  const shares = new Map<number, Record<string, number>>();
  bins.forEach(({ index }, j) => {
    const add: Record<string, number> = {};
    attrs.forEach((x, ai) => { if (flow[j][ai] > 0) add[x] = flow[j][ai]; });
    if (Object.keys(add).length) shares.set(index, add);
  });

  const shareOf = (add: Record<string, number>, points: number): SecondShare => ({ id: b.id, name: b.name, position: b.pos, add, points });
  const shared = (to: { second?: SecondShare; more?: SecondShare[] }, share: SecondShare) => (to.second ? { more: [...(to.more ?? []), share] } : { second: share });
  const items = plan.items.map((it, index): PlanItem => {
    const add = shares.get(index);
    if (!add) return it;
    const points = Object.values(add).reduce((x, y) => x + y, 0);
    return { ...it, leftover: it.leftover - points, ...shared(it, shareOf(add, points)) };
  });
  // the rules have the last word: both players together, on each OTA that is shared
  const errors: string[] = [];
  items.forEach((it, index) => {
    const add = shares.get(index);
    if (!add) return;
    for (const e of checkOtaUse(it.key, season, [
      { playerId: String(a.id), playerName: a.name || undefined, position: a.pos, ratings: a.ratings, add: it.add },
      { playerId: String(b.id), playerName: b.name || undefined, position: b.pos, ratings: b.ratings, add },
    ], noSeasonCap ? { seasonCap: false } : {}, catalog)) errors.push(e);
  });
  return {
    ...plan, items,
    ...shared(plan, shareOf(Object.fromEntries(attrs.map((x) => [x, demandOf[x]])), total)),
    leftover: items.reduce((x, i) => x + i.leftover, 0),
    blockers: [...plan.blockers, ...errors],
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
 * `startDay`: it is a season's first day, when the server decides which season a limited upgrade counts in (limits.ts), so the season
 * limits aren't judged here and only one limited step is planned: the rest comes back once that one is used.
 * `limits`: the member's limit rows (limits.ts limitRows): every one holding a planned upgrade is judged, whatever its number or period.
 */
export function planDev(input: { player: PlayerInfo; to: number; held?: Record<string, number>; capLeft?: number | null; limits?: LimitRow[]; startDay?: boolean; catalog?: Catalog }): DevPlan {
  const { player, to, catalog = DEFAULT_CATALOG } = input;
  const out: DevPlan = { steps: [], cost: 0, limited: 0, blockers: [], warnings: [] };
  if (to === player.dev) return out;
  if (to < player.dev) { out.blockers.push("The store can't lower a dev trait."); return out; }
  if (player.grantDevWaiting) { out.blockers.push(devWaitingText(player.name || "This player")); return out; }
  const left = { ...(input.held || {}) };
  const upgrades = orderedItems(catalog).filter((i) => !i.archived && i.effect.kind === "dev");
  // every limit on a dev upgrade counts, whether its number is fixed, the season's, or a list
  const onDev = catalog.limits.filter((l) => l.keys.some((k) => devEffect(catalog, k)));
  const limitedKeys = new Set(onDev.flatMap((l) => l.keys)), seasonKeys = new Set(onDev.filter((l) => l.scope === "season").flatMap((l) => l.keys));
  const startDay = Boolean(input.startDay) && catalog.startDayCarryback;
  let sim: PlayerInfo = { ...player };
  while (sim.dev < to) {
    // a turned-off upgrade only as far as the member holds it
    // one already held first (two items can give the same step), else the first one on sale
    const fits = upgrades.filter((i) => (i.enabled || (left[i.key] ?? 0) > 0) && eligiblePlayers(i.key, [sim], catalog).length === 1);
    const item = fits.find((i) => (left[i.key] ?? 0) > 0) ?? fits[0];
    if (!item || item.effect.kind !== "dev") { out.blockers.push(`No store item takes ${player.name || "this player"} (${player.pos}) up from dev trait ${sim.dev}.`); return out; }
    const fromHeld = (left[item.key] ?? 0) > 0, next = devTarget(item.effect, sim.dev)!;
    if (fromHeld) left[item.key]--;
    out.steps.push({ key: item.key, label: item.label, price: item.price, from: sim.dev, to: next, fromHeld });
    sim = { ...sim, dev: next };
  }
  if (startDay) {
    const first = out.steps.findIndex((s) => seasonKeys.has(s.key));
    if (first >= 0 && out.steps.slice(first + 1).some((s) => seasonKeys.has(s.key))) {
      const what = devCapKeys(catalog).includes(out.steps[first].key) ? "an SS/XF upgrade" : "a limited upgrade";
      out.steps = out.steps.slice(0, first + 1);
      out.warnings.push(`It's a season's first day, when the server decides which season ${what} counts in, so only one is planned now. Do the next one after this is used.`);
    }
  }
  out.cost = out.steps.filter((s) => !s.fromHeld).reduce((a, s) => a + s.price, 0);
  out.limited = out.steps.filter((s) => limitedKeys.has(s.key)).length;
  if (input.capLeft != null && out.limited > input.capLeft) {
    const limit = onDev.find((l) => out.steps.some((s) => l.keys.includes(s.key)))!;
    out.blockers.push(noRoom(limit, Math.max(0, input.capLeft), out.limited));
  }
  for (const row of input.limits ?? []) {
    if (startDay && row.scope === "season") continue;
    const tally = (steps: DevStep[]) => steps.reduce<Record<string, number>>((a, s) => ({ ...a, [s.key]: (a[s.key] ?? 0) + 1 }), {});
    const short = shortOf(row, tally(out.steps), tally(out.steps.filter((s) => !s.fromHeld)), input.held, catalog);
    if (short) out.blockers.push(noRoom(row, short.left, short.needed));
  }
  return out;
}

/** "Only 1 SS/XF dev upgrade is left this season, and this needs 2." `of`: a limit or its row (whose name says the period too). */
export function noRoom(of: { label: string; scope: LimitRow["scope"] }, left: number, needed: number): string {
  const scope = of.scope, label = of.label.replace(/ \((per Madden cycle|ever)\)$/, "");
  const when = scope === "season" ? "this season" : scope === "cycle" ? "this Madden cycle" : "ever";
  const plural = label.endsWith("s");
  if (left <= 0) return `No ${label} ${plural ? "are" : "is"} left ${when}.`;
  const name = plural && left === 1 ? label.slice(0, -1) : label;
  return `Only ${left} ${name} ${left === 1 ? "is" : "are"} left ${when}, and this needs ${needed}.`;
}

// ---------- running the plan ----------

/** One thing to buy-and-use, or just use: the order the site runs them in. */
export type RunStep = {
  kind: "ota" | "boost" | "dev";
  key: string;
  label: string;
  price: number;
  /** Buy it first (it isn't held). */
  buy: boolean;
  /** The item to use: the held row's id, or the id one to buy will have (UnbelievaBoat's item, or "site:<key>"). null: not known (blocker). */
  ubItemId: string | null;
  /** OTA: points per attribute. Boost: what it raises. */
  add?: Record<string, number>;
  /** Boost: the item's choice, when it has more than one. */
  choice?: string;
  /** Boost: the pounds it adds. */
  weight?: number;
  /** OTA: the second player this one is shared with, and their points per attribute. */
  second?: { id: number; name: string; add: Record<string, number> };
  /** OTA: the third player on, for one more than two can share. */
  more?: { id: number; name: string; add: Record<string, number> }[];
  /** A redeemed item (redemptions/calcPlan.ts): used through the redemption route, not bought and not the store's. */
  grant?: { eventId: string; optionItemId: string; /** What it is used as, when not as itself. */ as?: string };
};

/** What the leftover points line says about the limit per rating, for the OTAs with points left. "XL" at the end of a name is how the
 *  built-in ones without a limit are named; any other set of names just says some have none. */
export function perRatingText(spare: readonly { label: string; perAttribute: number | null }[]): string {
  const limits = [...new Set(spare.map((s) => s.perAttribute))];
  if (limits.every((l) => l == null)) return "no limit per rating";
  const uncapped = spare.filter((s) => s.perAttribute == null).every((s) => /\bXL$/.test(s.label)) ? "the XL ones have no limit" : "some have no limit";
  return `at most ${limits.filter((l): l is number => l != null).sort((a, b) => a - b).map((l) => `+${l}`).join(" or ")} on one rating for each OTA${limits.includes(null) ? ` (${uncapped})` : ""}`;
}

/**
 * The steps in order: stat upgrades and OTAs (as the plan has them: upgrades first, held first), then dev upgrades. A held item is taken from the member's rows (the carried "Extra OTA" ones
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
  const who = (s: SecondShare) => ({ id: s.id, name: s.name, add: s.add });
  const make = (kind: RunStep["kind"], key: string, label: string, price: number, fromHeld: boolean, add?: Record<string, number>, second?: SecondShare, more?: SecondShare[]): RunStep => {
    const own = fromHeld ? take(key) : null;
    const buy = own == null;
    const id = own ?? ubIds[key] ?? null;
    if (buy && !id) missing.push(label);
    return { kind, key, label, price, buy, ubItemId: id, ...(add ? { add } : {}), ...(second ? { second: who(second) } : {}), ...(more ? { more: more.map(who) } : {}) };
  };
  const steps = [
    ...ota.map((i) => ({ ...make(i.boost ? "boost" : "ota", i.key, i.label, i.price, i.fromHeld, i.add, i.second, i.more), ...(i.boost?.choice ? { choice: i.boost.choice } : {}), ...(i.boost?.weight ? { weight: i.boost.weight } : {}) })),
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
export const runSignature = (playerId: number, steps: RunStep[]): string => JSON.stringify([playerId, steps.map((s) => [s.kind, s.key, s.buy, s.ubItemId, s.add, s.second ? [s.second.id, s.second.add] : null, ...(s.choice ? [s.choice] : []), ...(s.more ? [s.more.map((m) => [m.id, m.add])] : []), ...(s.grant ? [[s.grant.eventId, s.grant.optionItemId, s.grant.as ?? null]] : [])])]);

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
