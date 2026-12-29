// Archetype calculator math. Pure functions with the data passed in, so the
// calculator can run in the browser while the player's ratings are edited.
// Same rules as abilities.ts (eligibleAbilities / archetypeScores), which stays
// the server-side source for the Abilities pages.
import { RATING_KEYS } from "./ratings";

/** w/b: fitted score formula. k: Madden's key ratings for the archetype (what an in-game archetype upgrade raises). */
export type CalcFormula = { w: Record<string, number>; b: number; k?: string[] };
export type CalcArch = { positions: Record<string, string>; groups: Record<string, Record<string, CalcFormula>> };
export type CalcTierName = "Bronze" | "Silver" | "Gold" | "Single";
export type CalcReq = [type: "arch" | "rating" | "ovr", key: string, min: number];
/** estimated: our own numbers from league data, not published ones. */
export type CalcTier = { tier: CalcTierName; pos: string[]; slots: number[] | null; reqs: CalcReq[]; estimated?: boolean };
export type CalcAbility = { key: string; title: string; kind: string; tiers: CalcTier[] };
export type CalcSlot = { ovr: number; locked: boolean };

const idx = (k: string) => RATING_KEYS.indexOf(k as never);

/** Archetype ratings for a position from a full ratings array (unrounded). */
export function archetypeScores(arch: CalcArch, pos: string, ratings: number[]): Record<string, number> | null {
  const g = arch.positions[pos];
  const f = g ? arch.groups[g] : null;
  if (!f) return null;
  return Object.fromEntries(Object.entries(f).map(([name, x]) => [name, Object.entries(x.w).reduce((a, [k, w]) => a + w * (ratings[idx(k)] ?? 0), x.b)]));
}

/** Overall = the best archetype rating, rounded. */
export const bestOf = (s: Record<string, number>) => Object.entries(s).sort((a, b) => b[1] - a[1])[0];

/**
 * Ability slot unlock overalls for a dev trait (0 = the X-Factor slot).
 * Keeps the player's own slots when the dev trait is unchanged; otherwise uses the
 * layouts seen in league data (Superstar 75/80/85; X-Factor QB 70–90, others 75/80/85/95).
 */
export function slotLayout(dev: number, pos: string, own: number[] | null, ownDev: number): { slots: number[]; estimated: boolean } {
  if (dev < 2) return { slots: [], estimated: false };
  if (own && own.length && dev === ownDev) return { slots: own, estimated: false };
  if (own && own.length && dev === 2 && ownDev === 3) return { slots: own.filter((s) => s > 0), estimated: false };
  if (dev === 2) return { slots: [75, 80, 85], estimated: true };
  return { slots: pos === "QB" ? [0, 70, 75, 80, 85, 90] : [0, 75, 80, 85, 95], estimated: true };
}

/** Slots numbered the way ability requirements count them; a numbered slot is open once overall reaches its unlock. */
export function numberSlots(slots: number[], ovr: number) {
  const numbered = slots.filter((s) => s > 0).sort((a, b) => a - b).map((s, i) => ({ n: i + 1, unlock: s, open: ovr >= s }));
  return { xf: slots.includes(0), numbered };
}

export type CalcShortfall = { label: string; key: string; min: number; have: number | null };
export type CalcEligibility = {
  ability: CalcAbility; tier: CalcTierName; borderline: boolean; next: { tier: CalcTierName; missing: CalcShortfall[]; estimated?: boolean } | null;
  /** The tier's requirements are estimated. */
  estimated?: boolean;
  /** Listed at the tier he holds, which has no requirements, published or estimated. above: the highest published one
   *  (null: none at his position). */
  unpublished?: { above: CalcTierName | null };
};
export type CalcNear = { ability: CalcAbility; tier: CalcTierName; missing: CalcShortfall[] };

const TIER_ORDER: CalcTierName[] = ["Bronze", "Silver", "Gold"];

type Input = { pos: string; ovr: number; dev: number; ratings: number[]; scores: Record<string, number> | null; slots: number[]; labels: Record<string, string> };

/** An ability he holds. slot: the unlock overall of the slot it's in (0: the X-Factor slot). */
export type CalcHeld = { key: string; title: string; tier: string; slot: number };
/** What he holds, the player as he is (before any edits), and whether the position shown shares his archetype formulas. */
export type CalcHolding = { held: CalcHeld[]; own: Input; sameGroup: boolean };

function check(t: CalcTier, p: Input, slotOk: (s: number[] | null) => boolean) {
  const missing: CalcShortfall[] = [];
  let borderline = false;
  for (const [type, key, min] of t.reqs) {
    if (type === "ovr") { if (p.ovr < min) missing.push({ label: "Overall", key: "ovr", min, have: p.ovr }); continue; }
    if (type === "rating") {
      const have = p.ratings[idx(key)] ?? null;
      if (have == null || have < min) missing.push({ label: p.labels[key] || key, key, min, have });
      continue;
    }
    const s = p.scores?.[key];
    if (s == null) { missing.push({ label: `${key} archetype`, key: `arch:${key}`, min, have: null }); continue; }
    if (Math.abs(s - min) < 1) borderline = true;
    if (Math.round(s) < min) missing.push({ label: `${key} archetype`, key: `arch:${key}`, min, have: Math.round(s) });
  }
  if (!slotOk(t.slots)) missing.push({ label: t.slots ? `Ability slot ${t.slots.join(" or ")} unlocked` : "X-Factor slot", key: "slot", min: 0, have: null });
  return { ok: missing.length === 0, missing, borderline };
}

/** The best tier he meets the requirements for, in ladder order, and the first one he doesn't. */
function climb(tiers: CalcTier[], p: Input, xfactor: boolean) {
  const { xf, numbered } = numberSlots(p.slots, p.ovr);
  const open = new Set(numbered.filter((s) => s.open).map((s) => s.n));
  const slotOk = (s: number[] | null) => (xfactor ? xf : (s || []).some((n) => open.has(n)));
  const ladder = xfactor ? tiers : (TIER_ORDER.map((n) => tiers.find((t) => t.tier === n)).filter(Boolean) as CalcTier[]);
  let best: CalcTier | null = null, borderline = false;
  for (const t of ladder) {
    const r = check(t, p, slotOk);
    if (!r.ok) return { best, borderline, stop: { t, missing: r.missing } };
    best = t;
    borderline = borderline || r.borderline;
  }
  return { best, borderline, stop: null };
}

/**
 * The abilities he holds whose tier the published requirements don't settle: a tier above them, or estimated ones at his
 * position. What he holds is EA's to say (abilityTiers.ts), so it's listed as he has it until an edit changes that: a
 * requirement he newly meets raises it, and it's taken away (or down to what he still meets) by a dev trait or overall
 * that leaves no slot, a rating under a requirement he met, or a position where the requirements read differently.
 * `computed` is what the requirements alone give; entries here replace it.
 */
function heldAbilities(abilities: CalcAbility[], p: Input, { held, own, sameGroup }: CalcHolding, computed: CalcEligibility[]): CalcEligibility[] {
  const out = new Map<string, CalcEligibility>();
  for (const h of held) {
    const a = abilities.find((x) => x.key === h.key) ?? { key: h.key, title: h.title, kind: h.tier === "X-Factor" ? "X-Factor" : "Superstar", tiers: [] };
    const tier = (h.tier === "X-Factor" ? "Single" : h.tier) as CalcTierName;
    const at = (pos: string) => a.tiers.filter((t) => t.pos.includes(pos));
    const listed = at(own.pos);
    const top = listed.reduce<CalcTierName | null>((best, t) => (!t.estimated && tierRank(t.tier) > tierRank(best) ? t.tier : best), null);
    if (tierRank(tier) <= tierRank(top) && !listed.some((t) => t.estimated)) continue;
    const reqs = (list: CalcTier[]) => JSON.stringify(list.map((t) => [t.tier, t.slots, t.reqs]));
    if (p.pos !== own.pos && !(sameGroup && reqs(at(p.pos)) === reqs(listed))) continue;
    if (p.dev < 2 || (a.kind === "X-Factor" && p.dev !== 3)) continue;
    const meets = (t: CalcTier, q: Input) => check(t, q, () => true).ok;
    const hasSlot = (q: Input) => {
      const { xf, numbered } = numberSlots(q.slots, q.ovr);
      return h.slot === 0 ? xf : q.ovr >= h.slot || numbered.some((s) => s.open && listed.some((t) => t.slots?.includes(s.n)));
    };
    const now = computed.find((e) => e.ability.key === a.key);
    const under = listed.filter((t) => tierRank(t.tier) <= tierRank(tier) && meets(t, own) && !meets(t, p));
    if (under.length || (!hasSlot(p) && hasSlot(own))) {
      // what's left of it; under an estimate, that lower tier is an estimate too
      if (now && under.some((t) => t.estimated)) out.set(a.key, { ...now, estimated: true });
      continue;
    }
    // raised by an edit, not by numbers he already met while holding it lower
    if (now && tierRank(now.tier) > tierRank(tier) && tierRank(now.tier) > tierRank(climb(at(own.pos), own, a.kind === "X-Factor").best?.tier)) continue;
    const next = at(p.pos).filter((t) => tierRank(t.tier) > tierRank(tier) && !meets(t, p)).sort((x, y) => tierRank(x.tier) - tierRank(y.tier))[0];
    out.set(a.key, {
      ability: a, tier, borderline: false,
      next: next ? { tier: next.tier, missing: check(next, p, () => true).missing, estimated: next.estimated } : null,
      ...(listed.some((t) => t.tier === tier) ? {} : { unpublished: { above: top } }),
    });
  }
  return [...out.values()];
}

/** The tier he still holds an ability at, after edits: null once they've taken it away or down. shown / before: the tier
 *  the calculator lists it at now and for the player as he is. */
export function heldStill(held: string | undefined, shown: CalcTierName | undefined, before: CalcTierName | undefined, samePos: boolean): CalcTierName | null {
  if (!held) return null;
  const tier = (held === "X-Factor" ? "Single" : held) as CalcTierName;
  const floor = samePos ? Math.min(tierRank(tier), tierRank(before)) : tierRank(tier);
  return tierRank(shown) >= floor ? tier : null;
}

/** What the player qualifies for, plus abilities he's close to (Bronze/X-Factor missing at most `nearMax` requirements). */
export function abilityEligibility(abilities: CalcAbility[], p: Input, nearMax = 2, holding?: CalcHolding): { eligible: CalcEligibility[]; near: CalcNear[] } {
  let eligible: CalcEligibility[] = [];
  let near: CalcNear[] = [];
  for (const a of abilities) {
    const tiers = a.tiers.filter((t) => t.pos.includes(p.pos));
    if (!tiers.length) continue;
    const xfactor = a.kind === "X-Factor";
    if (xfactor && p.dev !== 3) continue;
    if (!p.slots.length) continue;
    const { best, borderline, stop } = climb(tiers, p, xfactor);
    if (best) eligible.push({ ability: a, tier: best.tier, borderline, estimated: Boolean(best.estimated), next: stop && { tier: stop.t.tier, missing: stop.missing, estimated: stop.t.estimated } });
    else if (stop && stop.missing.length <= nearMax) near.push({ ability: a, tier: stop.t.tier, missing: stop.missing });
  }
  const kept = holding ? heldAbilities(abilities, p, holding, eligible) : [];
  const keptKeys = new Set(kept.map((e) => e.ability.key));
  eligible = [...eligible.filter((e) => !keptKeys.has(e.ability.key)), ...kept];
  near = near.filter((n) => !keptKeys.has(n.ability.key));
  const rank = (t: CalcTierName) => (t === "Single" ? 4 : TIER_ORDER.indexOf(t) + 1);
  eligible.sort((x, y) => rank(y.tier) - rank(x.tier) || x.ability.title.localeCompare(y.ability.title));
  near.sort((x, y) => x.missing.length - y.missing.length || x.ability.title.localeCompare(y.ability.title));
  return { eligible, near };
}

export const tierRank = (t: CalcTierName | null | undefined) => (!t ? 0 : t === "Single" ? 4 : TIER_ORDER.indexOf(t) + 1);

/** The tiers the target picker lists for an ability at a position: every one, `listed` false (disabled) where there are
 *  no requirements, published or estimated. */
export function pickerTiers(a: CalcAbility | undefined, pos: string): { tier: CalcTierName; listed: boolean; estimated: boolean }[] {
  const at = a?.tiers.filter((t) => t.pos.includes(pos)) || [];
  const all: CalcTierName[] = at.some((t) => t.tier === "Single") ? ["Single"] : TIER_ORDER;
  return all.map((tier) => ({ tier, listed: at.some((t) => t.tier === tier), estimated: at.some((t) => t.tier === tier && t.estimated) }));
}

// ---- Fastest path -----------------------------------------------------------
// Fewest rating points to reach an overall, an archetype rating or an ability tier.
// Archetype ratings are linear in the ratings, so the cheapest way to raise one is to
// spend points where its weight is highest. With several targets at once (an ability
// needing two archetypes plus an overall), each point goes where it helps the unmet
// targets most, then any point that isn't needed is taken back.
// With store rules, once a better rating is stuck at the 91 cap, the next points go to
// Awareness first: it feeds every archetype, so it's the spillover rating.

/** Ratings the league store can't raise (NCL rules). */
export const STORE_LOCKED = ["throwPowerRating", "speedRating", "accelRating", "agilityRating", "changeOfDirectionRating", "strengthRating", "jumpRating"];
/**
 * Ratings in-game archetype upgrades (almost) never raise. The fitted formulas still
 * weight them heavily, since they matter for the overall, but a path built on them
 * isn't one you can follow in game.
 */
export const UPGRADE_LOCKED = ["speedRating", "accelRating", "agilityRating", "changeOfDirectionRating"];
/** Physical ratings that only move in game where they're one of the archetype's key ratings (e.g. STR for O-line pass protectors, JMP for man corners, THP for strong-arm QBs). */
const UPGRADE_PHYSICAL = ["strengthRating", "jumpRating", "throwPowerRating"];

/** Madden's key ratings for one archetype, or for every archetype at the position. */
export function upgradeRatings(arch: CalcArch, pos: string, name?: string): string[] {
  const f = arch.groups[arch.positions[pos]] || {};
  return [...new Set((name ? [f[name]] : Object.values(f)).flatMap((x) => x?.k || []))];
}

/** Ratings the "In-game upgrades" path won't touch at this position (or when upgrading one archetype, if named). */
export function upgradeLocked(arch: CalcArch, pos: string, name?: string): string[] {
  const keys = new Set(upgradeRatings(arch, pos, name));
  return [...UPGRADE_LOCKED, ...UPGRADE_PHYSICAL.filter((k) => !keys.has(k))];
}

/** A stat upgrade the path may propose: the item it is (its choices share what can be had) and what one adds, by rating. */
export type PathBoost = { item: string; add: Record<string, number> };
/** No more than `most` across `items`, not counting what is `held` of each. */
export type PathLimit = { items: string[]; most: number; held?: Record<string, number> };

/** cap: highest a single point may take a rating. locked: ratings points can't move; why[key] says why (default: the store can't
 *  raise it). boosts: the store's stat upgrades (rating key: how much it adds). They go where a single point can't, on a locked
 *  rating or past the cap, in whole upgrades and up to 99 (only OTAs have the season cap). limits: how many of them can be had. */
export type PathRules = { cap: number; locked: string[]; why?: Record<string, string>; boosts?: PathBoost[]; limits?: PathLimit[] };
/** The fastest path's rules for the ticks that are on. The store's upgrades come only with its rules (or the Christmas Bonus's) on,
 *  and they aren't Madden's in-game upgrades, so "In-game upgrades" doesn't hold them back. */
export function pathRules(o: { upgrades: boolean; upLocked: string[]; store: boolean; christmas: boolean; cap: number; locked: string[]; boosts: PathBoost[]; limits?: PathLimit[] }): PathRules {
  const why: Record<string, string> = {};
  if (o.upgrades) for (const k of o.upLocked) why[k] = "in-game upgrades rarely raise";
  if (o.store || o.christmas) for (const k of o.locked) why[k] = "the store can't raise";
  return { cap: o.cap, locked: Object.keys(why), why, ...((o.store || o.christmas) && o.boosts.length ? { boosts: o.boosts, limits: o.limits ?? [] } : {}) };
}
export type PathTarget =
  | { kind: "ovr"; min: number }
  | { kind: "arch"; name: string; min: number }
  | { kind: "ability"; key: string; tier: CalcTierName };
export type PathStep = { key: string; from: number; to: number };
/** estimated: the ability tier asked for rests on estimated requirements. */
export type PathResult = { estimated?: boolean } & (
  | { ok: true; ratings: number[]; steps: PathStep[]; points: number; via: string | null; capped: string[]; already?: boolean }
  | { ok: false; reason: string });
/** has: the tier he holds the target ability at (heldStill). */
export type PathInput = { arch: CalcArch; pos: string; dev: number; ratings: number[]; offset: number; slots: number[]; abilities: CalcAbility[]; labels: Record<string, string>; has?: CalcTierName | null };

const EPS = 1e-9;
export const score = (f: CalcFormula, r: number[]) => Object.entries(f.w).reduce((a, [k, w]) => a + w * (r[idx(k)] ?? 0), f.b);

const AWR = idx("awareRating");
/** Awareness takes over from a capped rating only when it's at least this share as useful per point (keeps it out of e.g. TE Blocking, where it barely counts). */
const AWR_MIN_SHARE = 0.5;

function solve(start: number[], mins: Map<number, number>, cons: { f: CalcFormula; t: number }[], rules: PathRules, labels: Record<string, string>): { r: number[]; capped: number[] } | { reason: string } {
  const locked = new Set(rules.locked.map(idx));
  const usable = (rules.boosts || []).map((b) => ({ item: b.item, add: Object.entries(b.add).map(([k, n]) => [idx(k), n] as const) }))
    .filter((b) => b.add.length > 0 && b.add.every(([i, n]) => i >= 0 && n > 0));
  const boosts = usable.map((b) => b.add);
  const boosted = new Set(boosts.flatMap((b) => b.map(([i]) => i)));
  /** The highest a single point may take a rating, and the highest it may end up at. */
  const single = (i: number) => (locked.has(i) ? start[i] : Math.max(start[i], rules.cap));
  const top = (i: number) => Math.max(start[i], 99);
  const cap = (i: number) => (boosted.has(i) ? top(i) : single(i));
  let r = [...start];
  const units = boosts.map(() => 0);
  /** What the upgrades in the path add to a rating. */
  const given = (i: number) => boosts.reduce((a, b, j) => a + units[j] * (b.find(([x]) => x === i)?.[1] ?? 0), 0);
  /** Can another single point go on rating `i`? They go on before any upgrade, so what an upgrade adds takes none of the room under
   *  the cap; 99 is as far as any rating goes. */
  const pointRoom = (i: number) => r[i] - given(i) < single(i) && r[i] < top(i);
  /** Are there `k` more of upgrade `j` to be had, on top of the path's? */
  const inStock = (j: number, k: number) => (rules.limits || []).every((l) => l.items.reduce((a, item) => {
    const inPath = usable.reduce((n, b, x) => n + (b.item === item ? units[x] + (x === j ? k : 0) : 0), 0);
    return a + Math.max(0, inPath - (l.held?.[item] ?? 0));
  }, 0) <= l.most);
  let short = false; // a path was turned down because no more of an upgrade can be had
  /** The ratings with `k` more (or fewer) of upgrade `j`, on top of the single points. null: a rating would pass 99, or there
   *  aren't that many. */
  const withUnits = (j: number, k: number) => {
    if (k > 0 && !inStock(j, k)) { short = true; return null; }
    const next = [...r];
    for (const [i, n] of boosts[j]) {
      next[i] += k * n;
      if (next[i] > top(i)) return null;
    }
    return next;
  };
  /** The fewest of upgrade `j` that take rating `i` to at least `to`. */
  const raise = (j: number, i: number, to: number) => {
    const n = boosts[j].find(([x]) => x === i)?.[1];
    if (!n) return null;
    const k = Math.max(1, Math.ceil((to - r[i]) / n)), next = withUnits(j, k);
    return next && { j, k, next };
  };
  const moved = (next: number[]) => next.reduce((a, v, x) => a + v - r[x], 0);
  const capped = new Set<number>();
  for (const [i, min] of mins) {
    if (r[i] >= min) continue;
    const label = labels[RATING_KEYS[i]] || RATING_KEYS[i];
    if (min > cap(i)) return { reason: `needs ${label} ${min}${locked.has(i) && !boosted.has(i) ? `, which ${rules.why?.[RATING_KEYS[i]] || "the store can't raise"}` : `, above the ${boosted.has(i) ? 99 : rules.cap} cap`}` };
    // single points as far as they go (under the cap), then the upgrades on top
    const reach = Math.min(min, single(i) + given(i));
    r[i] = Math.max(r[i], reach);
    if (r[i] >= min) continue;
    // only stat upgrades get the rest of the way: the one that gets there moving the fewest points, else one more of the biggest
    // there still is, and again
    while (r[i] < min) {
      let got: ReturnType<typeof raise> = null, big: ReturnType<typeof raise> = null;
      for (let j = 0; j < boosts.length; j++) {
        const x = raise(j, i, min);
        if (x) { if (!got || moved(x.next) < moved(got.next)) got = x; continue; }
        const one = raise(j, i, r[i] + 1);
        if (one && (!big || one.next[i] > big.next[i])) big = one;
      }
      const up = got ?? big;
      if (!up) return { reason: `needs ${label} ${min}, which ${short ? "takes more store upgrades than you can get" : "no store upgrade reaches without passing 99"}` };
      units[up.j] += up.k; r = up.next;
    }
  }
  const weights = cons.map((c) => Object.entries(c.f.w).map(([k, w]) => [idx(k), w] as const).filter(([i, w]) => i >= 0 && w > 0));
  const met = (rr: number[]) => cons.map((c) => score(c.f, rr) >= c.t - EPS);
  for (let guard = 0; guard < 6000; guard++) {
    const m = met(r);
    if (m.every(Boolean)) break;
    const gain = new Map<number, number>();
    const all = new Map<number, number>();
    cons.forEach((_, ci) => { if (!m[ci]) for (const [i, w] of weights[ci]) { all.set(i, (all.get(i) || 0) + w); if (pointRoom(i)) gain.set(i, (gain.get(i) || 0) + w); } });
    let best = -1, bg = 0;
    for (const [i, g] of gain) if (g > bg) { bg = g; best = i; }
    // A better rating is at the cap (not store-locked): spill into Awareness instead.
    const ag = gain.get(AWR) || 0;
    if (best >= 0 && rules.cap < 99 && best !== AWR && ag > 0 && ag >= AWR_MIN_SHARE * bg) {
      const stuck = [...all].filter(([i, g]) => i !== AWR && !locked.has(i) && r[i] >= cap(i) && g > ag).map(([i]) => i);
      if (stuck.length) { best = AWR; stuck.forEach((i) => capped.add(i)); }
    }
    // a stat upgrade, where a single point can't go: taken when it adds more per point moved than the best single point
    // (neither counts past what a target still needs: a whole upgrade can overshoot where one point would finish)
    const useful = (next: number[]) => cons.reduce((a, c, ci) => a + (m[ci] ? 0 : Math.min(c.t - score(c.f, r), score(c.f, next) - score(c.f, r))), 0) / moved(next);
    let up: ReturnType<typeof raise> = null, upGain = best < 0 || !boosts.length ? 0 : useful(r.map((v, i) => (i === best ? v + 1 : v)));
    for (let j = 0; j < boosts.length; j++) {
      for (const [i] of boosts[j]) {
        if (pointRoom(i)) continue;
        const x = raise(j, i, r[i] + 1);
        if (!x) continue;
        const g = useful(x.next);
        if (g > upGain + EPS) { upGain = g; up = x; }
      }
    }
    if (up) { units[up.j] += up.k; r = up.next; continue; }
    if (best < 0) return { reason: `can't get there: ${short ? "it takes more store upgrades than you can get" : "the ratings that feed it are maxed out"}` };
    r[best]++;
  }
  // Take back points that turned out not to be needed (cheapest-weight ratings first).
  const total = (i: number) => cons.reduce((a, c) => a + (c.f.w[RATING_KEYS[i]] || 0), 0);
  // whole upgrades first, then single points
  const enough = (next: number[]) => [...mins].every(([i, min]) => next[i] >= min) && met(next).every(Boolean);
  for (let j = 0; j < boosts.length; j++) {
    while (units[j] > 0) {
      const next = withUnits(j, -1)!; // taking one out only lowers ratings
      if (!enough(next)) break;
      units[j]--; r = next;
    }
  }
  const points = (i: number) => r[i] - start[i] - given(i);
  const raised = r.map((v, i) => i).filter((i) => r[i] > start[i]).sort((a, b) => total(a) - total(b));
  for (const i of raised) {
    while (points(i) > 0 && r[i] > (mins.get(i) ?? -1)) {
      r[i]--;
      if (!met(r).every(Boolean)) { r[i]++; break; }
    }
  }
  return { r, capped: r[AWR] > start[AWR] ? [...capped] : [] };
}

/** What a target asks of him: the least each rating, archetype and the overall must be. Shared by fastestPath and the
 *  EML incentive planner (incentivePath.ts). already: he holds the ability at that tier. mins is keyed by RATING_KEYS
 *  index; ovrMin 0: no overall needed. estimated: the ability tier asked for rests on estimated requirements. */
export type PathNeeds = { estimated?: boolean } & (
  | { ok: true; already?: boolean; formulas: Record<string, CalcFormula>; mins: Map<number, number>; archMins: Map<string, number>; ovrMin: number }
  | { ok: false; reason: string });

export function pathNeeds(target: PathTarget, p: PathInput): PathNeeds {
  const group = p.arch.positions[p.pos];
  const formulas = group ? p.arch.groups[group] : null;
  if (!formulas) return { ok: false, reason: `no archetype formulas for ${p.pos}` };
  const mins = new Map<number, number>();
  const archMins = new Map<string, number>();
  let ovrMin = 0;
  const flag: { estimated?: boolean } = {};

  if (target.kind === "ovr") ovrMin = target.min;
  else if (target.kind === "arch") {
    if (!formulas[target.name]) return { ok: false, reason: `${p.pos} has no ${target.name} archetype` };
    archMins.set(target.name, target.min);
  } else {
    const a = p.abilities.find((x) => x.key === target.key);
    const tiers = a?.tiers.filter((t) => t.pos.includes(p.pos)) || [];
    if (!a || !tiers.length) return { ok: false, reason: `${p.pos}s can't get this ability` };
    const xfactor = a.kind === "X-Factor";
    if (xfactor && p.dev !== 3) return { ok: false, reason: "X-Factor abilities need X-Factor dev" };
    if (p.dev < 2) return { ok: false, reason: "only Superstar and X-Factor players get ability slots" };
    if (tierRank(p.has) >= tierRank(target.tier)) return { ok: true, already: true, formulas, mins, archMins, ovrMin };
    // A tier only counts once every tier below it is met, so take the requirements of the whole ladder.
    const ladder = xfactor ? tiers : (TIER_ORDER.map((n) => tiers.find((t) => t.tier === n)).filter(Boolean) as CalcTier[]);
    const upto = ladder.findIndex((t) => t.tier === target.tier);
    // some abilities only publish Bronze: never claim a path to a tier there are no requirements for
    if (upto < 0) return { ok: false, reason: `${target.tier === "Single" ? "X-Factor" : target.tier} requirements aren't published for ${p.pos}s` };
    const { xf, numbered } = numberSlots(p.slots, 0);
    if (ladder.slice(0, upto + 1).some((t) => t.estimated)) flag.estimated = true;
    for (const t of ladder.slice(0, upto + 1)) {
      for (const [type, key, min] of t.reqs) {
        if (type === "ovr") ovrMin = Math.max(ovrMin, min);
        else if (type === "rating") { const i = idx(key); if (i >= 0) mins.set(i, Math.max(mins.get(i) ?? 0, min)); }
        else { if (!formulas[key]) return { ok: false, reason: `needs the ${key} archetype, which ${p.pos}s don't have`, ...flag }; archMins.set(key, Math.max(archMins.get(key) ?? 0, min)); }
      }
      if (xfactor) { if (!xf) return { ok: false, reason: "no X-Factor slot", ...flag }; continue; }
      const unlocks = numbered.filter((s) => (t.slots || []).includes(s.n)).map((s) => s.unlock);
      if (!unlocks.length) return { ok: false, reason: `needs ability slot ${(t.slots || []).join(" or ")}, which he doesn't have`, ...flag };
      ovrMin = Math.max(ovrMin, Math.min(...unlocks));
    }
  }
  return { ok: true, formulas, mins, archMins, ovrMin, ...flag };
}

/** Cheapest ratings to hit the target from `p.ratings`, or why it can't be done. */
export function fastestPath(target: PathTarget, p: PathInput, rules: PathRules): PathResult {
  const need = pathNeeds(target, p);
  if (!need.ok) return need;
  if (need.already) return { ok: true, already: true, ratings: p.ratings, steps: [], points: 0, via: null, capped: [] };
  const { formulas, mins, archMins, ovrMin } = need;
  const flag = need.estimated ? { estimated: true } : {};

  const base = [...archMins].map(([name, min]) => ({ f: formulas[name], t: min - 0.5 }));
  // Overall is the best archetype (plus calibration), so try reaching it through each one and keep the cheapest.
  const routes: (string | null)[] = ovrMin > 0 ? Object.keys(formulas) : [null];
  let best: { r: number[]; points: number; via: string | null; capped: number[] } | null = null;
  let reason = "can't get there";
  for (const via of routes) {
    const cons = via ? [...base, { f: formulas[via], t: ovrMin - p.offset - 0.5 }] : base;
    const s = solve(p.ratings, mins, cons, rules, p.labels);
    if ("reason" in s) { reason = s.reason; continue; }
    const points = s.r.reduce((a, v, i) => a + v - p.ratings[i], 0);
    if (!best || points < best.points) best = { r: s.r, points, via, capped: s.capped };
  }
  if (!best) return { ok: false, reason, ...flag };
  const steps = best.r.map((v, i) => ({ key: RATING_KEYS[i], from: p.ratings[i], to: v })).filter((s) => s.to !== s.from).sort((a, b) => b.to - b.from - (a.to - a.from));
  // If the overall was already there, don't credit an archetype for it.
  const startBest = Math.round(bestOf(Object.fromEntries(Object.entries(formulas).map(([n, f]) => [n, score(f, p.ratings)])))[1]) + p.offset;
  return { ok: true, ratings: best.r, steps, points: best.points, via: ovrMin > startBest ? best.via : null, capped: best.capped.map((i) => RATING_KEYS[i]), ...flag };
}
