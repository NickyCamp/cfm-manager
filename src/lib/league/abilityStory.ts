// The story of one player's recommended ability stack (pure, client-safe):
// what works together, what to watch out for, and which small rating boosts would change the stack.
//
// Works and watch read the recommended stack directly. Boosts are computed, not guessed: each Superstar
// ability that is a few rating points from its next tier is simulated by re-solving the player's slots
// with those ratings raised, using the same pins and the same limited abilities as the recommendation.
// A boost is reported only when the ability really ends up in (or moves up in) the re-solved stack.
// The re-solve uses the same lineup bonuses the recommendation did (teammates' picks, lineupSynergy.ts), so a
// boost never promises a stack the recommender would not pick. What a boost is measured against is the recommended
// stack itself (keys and score), so the story can never disagree with the page about what is recommended.
//
// Mechanics text comes from the synergy rule table (abilitySynergy.ts). The Awareness note uses data-mined
// College Football 27 behavior that may not carry over to Madden 27, so it is worded as an estimate.

import {
  exactStackScore, isRecommendedPositionAllowed, lineupContextFromTeam, lineupValueOf, playerLockedSlots, recommendedLimitedKeys, solvePlayerWithLineup, TEAM_UNIQUE_NON_LIMITED,
  type CandidateAbility, type LineupContext, type PlannerControls, type PlayerRecommendation, type RatingGap, type RecommenderPlayer,
  type TeamRecommendation, type TierName,
} from "./abilityRecommender";
import {
  DON_MIN_STAMINA, stackSynergies, staminaReliefFactor, staysSharpBonus, tiredAwareness, type StackEntry,
} from "./abilitySynergy";

export type BoostAbility = {
  title: string;
  tier: TierName;
  /** Reaching that tier rests on estimated requirements. */
  estimated?: boolean;
  /** True when the ability is not in the recommended stack today and would enter it. */
  isNew: boolean;
  /** Titles of recommended abilities it would push out (only when isNew). */
  replaces?: string[];
  /** Titles of other abilities that would come in with it (only when isNew). */
  alsoAdds?: string[];
};

export type BoostTip = {
  text: string;
  /** Rating points needed in total. */
  totalDelta: number;
  gaps: RatingGap[];
  abilities: BoostAbility[];
};

export type PlayerStory = { works: string[]; watch: string[]; boosts: BoostTip[] };

export const STORY_MAX_WORKS = 3;
export const STORY_MAX_WATCH = 3;
export const STORY_MAX_BOOSTS = 3;
/** A boost never asks for more than this many rating points in total. */
export const STORY_MAX_BOOST_POINTS = 5;

const TIER_RANK: Record<string, number> = { Bronze: 1, Silver: 2, Gold: 3, Single: 4 };
const rank = (t: string | undefined) => (t ? TIER_RANK[t] ?? 0 : 0);

/** Extra stamina a Double Or Nothing rush move costs, by tier (Madden 27 tier text: +100% / +75% / +50%). */
const DON_COST: Record<string, string> = { Bronze: "2x", Silver: "1.75x", Gold: "1.5x" };
const DON_ROTATE_BELOW = 85;

const RUSHER_POS = new Set(["DT", "LEDG", "REDG"]);

type StackView = { entries: StackEntry[]; titles: string[] };

function recommendedStack(rec: PlayerRecommendation): StackView {
  const entries: StackEntry[] = [];
  const titles: string[] = [];
  for (const s of rec.slots) {
    if (!s.recommended) continue;
    entries.push({ key: s.recommended.key, tier: s.recommended.tier });
    titles.push(s.recommended.title);
  }
  return { entries, titles };
}

/** What is equipped now (banned abilities are on their way out, so they are left out). */
function currentStack(rec: PlayerRecommendation): StackView {
  const entries: StackEntry[] = [];
  const titles: string[] = [];
  for (const s of rec.slots) {
    if (!s.current.key || s.current.banned) continue;
    entries.push({ key: s.current.key, tier: s.current.tier });
    titles.push(s.current.title || s.current.key);
  }
  return { entries, titles };
}

const pairId = (a: string, b: string) => (a < b ? `${a}|${b}` : `${b}|${a}`);

// ---------------- works ----------------

/** One plain sentence per active positive pair in the recommended stack, strongest first (max 3). */
export function storyWorks(rec: PlayerRecommendation): string[] {
  const p = rec.player;
  const { entries, titles } = recommendedStack(rec);
  const seen = new Set<string>();
  const found: { value: number; text: string }[] = [];
  for (const s of stackSynergies(entries, p.pos, staminaReliefFactor(p.stamina))) {
    if (s.value <= 0) continue;
    const id = pairId(entries[s.aIndex].key, entries[s.bIndex].key);
    if (seen.has(id)) continue;
    seen.add(id);
    // aWhy is written about the partner (b) as seen from a's slot, so b leads: "Instant Rebate + Double Or Nothing: its sheds ..."
    found.push({ value: s.value, text: `${titles[s.bIndex]} + ${titles[s.aIndex]}: ${s.rule.aWhy}.` });
  }
  found.sort((x, y) => y.value - x.value || x.text.localeCompare(y.text));
  return found.slice(0, STORY_MAX_WORKS).map((f) => f.text);
}

// ---------------- watch ----------------

function conflictNotes(rec: PlayerRecommendation): string[] {
  const p = rec.player;
  const sf = staminaReliefFactor(p.stamina);
  const find = (view: StackView) => stackSynergies(view.entries, p.pos, sf)
    .filter((s) => s.value < 0)
    .map((s) => ({
      id: pairId(view.entries[s.aIndex].key, view.entries[s.bIndex].key),
      pair: `${view.titles[s.bIndex]} + ${view.titles[s.aIndex]}`,
      why: s.rule.aWhy,
    }));
  const out: string[] = [];
  const recommended = find(recommendedStack(rec));
  const inRecommended = new Set(recommended.map((c) => c.id));
  for (const c of recommended) out.push(`${c.pair} work against each other: ${c.why}.`);
  for (const c of find(currentStack(rec))) {
    if (inRecommended.has(c.id)) continue;
    out.push(`Equipped now, ${c.pair} work against each other: ${c.why}. The recommended stack avoids this.`);
  }
  return out;
}

function donNote(rec: PlayerRecommendation): string | null {
  const don = rec.slots.find((s) => s.recommended?.key === "doubleornothing")?.recommended;
  if (!don) return null;
  const cost = DON_COST[don.tier];
  const stamina = rec.player.stamina;
  let text = cost
    ? `Double Or Nothing: each rush move costs ${cost} stamina at ${don.tier}.`
    : "Double Or Nothing: each rush move costs extra stamina.";
  if (stamina != null && stamina < DON_ROTATE_BELOW) text += ` Rotate him: ${Math.round(stamina)} Stamina tires fast with this.`;
  return text;
}

function passCommittedNote(rec: PlayerRecommendation): string | null {
  if (!rec.slots.some((s) => s.recommended?.key === "passcommitted")) return null;
  return "Pass Committed: rush wins on a correct pass guess, but a wrong guess costs him losses.";
}

/** A rusher whose Awareness clears 70 or 80 fresh but not half tired loses a pass-rush behavior. Estimate only. */
function awarenessNote(rec: PlayerRecommendation): string | null {
  const p = rec.player;
  if (!RUSHER_POS.has(p.pos) || p.awareness == null || !Number.isFinite(p.awareness)) return null;
  const aw = p.awareness;
  const tired = tiredAwareness(aw, 0.5);
  const lost80 = aw >= 80 && tired < 80;
  const lost70 = aw >= 70 && tired < 70;
  if (!lost80 && !lost70) return null;
  const stops: string[] = [];
  if (lost80) stops.push("considering the blocker's other side");
  if (lost70) stops.push("trying more moves once his are used up");
  let text = `Awareness ${Math.round(aw)} likely drops to about ${Math.round(tired)} when half tired, below ${lost70 ? 70 : 80}. He may stop ${stops.join(" and ")}.`;
  const helpers = rec.slots
    .filter((s) => s.recommended && staysSharpBonus(s.recommended.key, s.recommended.tier, p.pos, aw) > 0)
    .map((s) => s.recommended!.title);
  if (helpers.length) text += ` ${helpers.join(" and ")} ${helpers.length > 1 ? "help" : "helps"} here.`;
  return text;
}

/** Things to watch in the stack, most actionable first (max 3). */
export function storyWatch(rec: PlayerRecommendation): string[] {
  if (!rec.slots.some((s) => s.recommended)) return [];
  const notes = [...conflictNotes(rec), donNote(rec), passCommittedNote(rec), awarenessNote(rec)];
  return notes.filter((n): n is string => Boolean(n)).slice(0, STORY_MAX_WATCH);
}

// ---------------- boosts ----------------

const isRealRating = (g: RatingGap) => g.key !== "OVR" && !g.key.startsWith("arch:") && g.key !== "slot" && g.have != null;

type BoostCandidate = {
  cand: CandidateAbility;
  gaps: RatingGap[];
  totalDelta: number;
  nextTier: TierName;
  /** Tier it holds in the recommended stack, or null when it is not in the stack. */
  stackTier: TierName | null;
};

/** Superstar abilities a few real rating points from their next tier (cheap: no solving). */
function boostCandidates(rec: PlayerRecommendation): BoostCandidate[] {
  const p = rec.player;
  const stackTier = new Map<string, TierName>();
  for (const s of rec.slots) if (s.recommended) stackTier.set(s.recommended.key, s.recommended.tier);
  const out: BoostCandidate[] = [];
  for (const cand of p.candidates) {
    if (cand.kind !== "Superstar" || !cand.nextUpgrade || !cand.nextUpgrade.missing.length) continue;
    const gaps = cand.nextUpgrade.missing;
    if (!gaps.every(isRealRating)) continue;
    const totalDelta = gaps.reduce((a, g) => a + g.delta, 0);
    if (totalDelta <= 0 || totalDelta > STORY_MAX_BOOST_POINTS) continue;
    const inStack = stackTier.get(cand.key) ?? null;
    // A limited ability is only placed when the allocation hands it to this player, so one he does not
    // hold (a teammate may have it) is never promised. Double Or Nothing has its own case below.
    if (!inStack && cand.limitRuleId) continue;
    if (inStack && rank(cand.nextUpgrade.tier) <= rank(inStack)) continue;
    out.push({ cand, gaps, totalDelta, nextTier: cand.nextUpgrade.tier, stackTier: inStack });
  }
  return out;
}

/** Ability keys other players on the team are recommended to hold. */
function teammateKeys(rec: PlayerRecommendation, team: TeamRecommendation): Set<string> {
  const keys = new Set<string>();
  for (const other of team.players) {
    if (other.player.id === rec.player.id) continue;
    for (const s of other.slots) if (s.recommended) keys.add(s.recommended.key);
  }
  return keys;
}

/** Stamina 75-79 and nobody else on the team holds Double Or Nothing: 80 Stamina makes him eligible. */
function donCandidate(rec: PlayerRecommendation, team: TeamRecommendation, controls: PlannerControls): CandidateAbility | null {
  const p = rec.player;
  if (p.stamina == null || p.stamina >= DON_MIN_STAMINA || p.stamina < DON_MIN_STAMINA - 5) return null;
  if (controls.startersOnlyLimited && !p.starter) return null;
  const cand = p.candidates.find((c) => c.key === "doubleornothing");
  if (!cand || !isRecommendedPositionAllowed(cand.key, p.pos, cand.triggers, p.slotCb)) return null;
  if (rec.slots.some((s) => s.recommended?.key === cand.key)) return null;
  if (teammateKeys(rec, team).has(cand.key)) return null;
  return cand;
}

/** True when a boost simulation could find something (cheap check used to decide whether to show the section). */
export function storyMayHaveBoosts(rec: PlayerRecommendation, team: TeamRecommendation, controls: PlannerControls): boolean {
  if (!rec.slots.some((s) => s.recommended)) return false;
  return boostCandidates(rec).length > 0 || donCandidate(rec, team, controls) != null;
}

type SimContext = {
  p: RecommenderPlayer;
  controls: PlannerControls;
  fixed: Map<number, string>;
  required: Set<string>;
  excluded: Set<string>;
  /** The cross-player lineup context the recommender used for this player (undefined for non-starters). */
  lineup: LineupContext | undefined;
  baselineKeys: Set<string>;
  baselineScore: number;
  /** Titles of the recommended stack, by key. */
  recTitles: Map<string, string>;
  recKeys: Set<string>;
};

/** What the story measures boosts against: exported so a test can hold it equal to the recommendation. */
export function storyBaseline(rec: PlayerRecommendation, team: TeamRecommendation, controls: PlannerControls): { keys: Set<string>; score: number } {
  const c = simContext(rec, team, controls);
  return { keys: c.baselineKeys, score: c.baselineScore };
}

function simContext(rec: PlayerRecommendation, team: TeamRecommendation, controls: PlannerControls): SimContext {
  const p = rec.player;
  const fixed = playerLockedSlots(p, controls);
  const required = recommendedLimitedKeys(rec);
  // One holder per team for the team-wide abilities: a teammate who has one keeps it, and its holder keeps his.
  const excluded = new Set<string>();
  const mine = new Set(rec.slots.map((s) => s.recommended?.key));
  const theirs = teammateKeys(rec, team);
  for (const k of TEAM_UNIQUE_NON_LIMITED) {
    if (theirs.has(k) && !mine.has(k)) excluded.add(k);
    else if (mine.has(k)) required.add(k);
  }
  const lineup = lineupContextFromTeam(p, team, controls);
  // The baseline IS the recommended stack, so a boost is only ever measured against what the page shows. Its score is
  // the player's own score for those picks plus (for a starter) what they are worth to the lineup.
  const recBySlot = new Map<number, string>();
  for (const s of rec.slots) if (s.recommended) recBySlot.set(s.slotN, s.recommended.key);
  const baselineScore = exactStackScore(p, controls, recBySlot) + (lineup ? lineupValueOf(p, recBySlot, lineup, controls) : 0);
  const recTitles = new Map<string, string>();
  for (const s of rec.slots) if (s.recommended) recTitles.set(s.recommended.key, s.recommended.title);
  return {
    p, controls, fixed, required, excluded, lineup,
    baselineKeys: new Set(recBySlot.values()), baselineScore,
    recTitles, recKeys: new Set(recTitles.keys()),
  };
}

type SimResult = { keys: Set<string>; tierOf: (key: string) => TierName | undefined; score: number };
type Raise = { cand: CandidateAbility; nextTier?: TierName };

/** Re-solve the player with each `raises` ability at its next tier (where it ranks lower) and the ratings raised. */
function simulate(ctx: SimContext, raises: Raise[], ratings: { stamina?: number; awareness?: number }, extraRequired?: string): SimResult {
  const swaps = new Map<CandidateAbility, CandidateAbility>();
  for (const { cand, nextTier } of raises) {
    const raised: CandidateAbility["slotTiers"] = {};
    for (const [n, st] of Object.entries(cand.slotTiers)) {
      raised[Number(n)] = nextTier && rank(st.tier) < rank(nextTier) ? { ...st, tier: nextTier } : st;
    }
    swaps.set(cand, { ...cand, slotTiers: raised, nextUpgrade: null });
  }
  const sim: RecommenderPlayer = {
    ...ctx.p,
    stamina: ratings.stamina != null ? Math.max(ctx.p.stamina ?? 0, ratings.stamina) : ctx.p.stamina,
    awareness: ratings.awareness != null ? Math.max(ctx.p.awareness ?? 0, ratings.awareness) : ctx.p.awareness,
    candidates: ctx.p.candidates.map((c) => swaps.get(c) ?? c),
  };
  const required = extraRequired ? new Set([...ctx.required, extraRequired]) : ctx.required;
  const out = solvePlayerWithLineup(sim, ctx.controls, ctx.fixed, required, ctx.excluded, ctx.lineup);
  const bySlot = out.bySlot;
  return {
    keys: new Set(bySlot.values()),
    score: (out.exact ?? out.score) + (out.bonus ?? 0),
    tierOf: (key) => {
      for (const [n, k] of bySlot) if (k === key) return sim.candidates.find((c) => c.key === key)?.slotTiers[n]?.tier;
      return undefined;
    },
  };
}

function ratingsFrom(gaps: RatingGap[]): { stamina?: number; awareness?: number } {
  const r: { stamina?: number; awareness?: number } = {};
  for (const g of gaps) {
    if (g.key === "staminaRating") r.stamina = g.min;
    else if (g.key === "awareRating") r.awareness = g.min;
  }
  return r;
}

export const gapText = (g: RatingGap) => `+${g.delta} ${g.label} (to ${g.min})`;

function abilityText(a: BoostAbility): string {
  const tier = a.estimated ? `${a.tier} (estimated)` : a.tier;
  if (!a.isNew) return `${a.title} ${tier}`;
  const bits = ["new"];
  if (a.alsoAdds?.length) bits.push(`also adds ${a.alsoAdds.join(" and ")}`);
  if (a.replaces?.length) bits.push(`replaces ${a.replaces.join(" and ")}`);
  return `${a.title} ${tier} (${bits.join(", ")})`;
}

function tipText(gaps: RatingGap[], abilities: BoostAbility[]): string {
  return `${gaps.map(gapText).join(", ")}: ${abilities.map(abilityText).join(", ")}`;
}

type Tip = BoostTip & { special?: boolean };

/** What changed in the re-solved stack: recommended abilities pushed out, and abilities that came in besides `members`. */
function stackChange(ctx: SimContext, sim: SimResult, members: Set<string>): { replaces: string[]; alsoAdds: string[] } {
  const replaces = [...ctx.recKeys].filter((k) => !sim.keys.has(k)).map((k) => ctx.recTitles.get(k)!);
  const alsoAdds = [...sim.keys]
    .filter((k) => !ctx.recKeys.has(k) && !members.has(k))
    .map((k) => ctx.p.candidates.find((c) => c.key === k)?.title ?? k);
  return { replaces, alsoAdds };
}

/** Every boost that really changes the stack, cheapest first. */
function allTips(rec: PlayerRecommendation, team: TeamRecommendation, controls: PlannerControls, onlyNew: boolean): Tip[] {
  if (!rec.slots.some((s) => s.recommended)) return [];
  const candidates = boostCandidates(rec).filter((bc) => !onlyNew || !bc.stackTier);
  const don = donCandidate(rec, team, controls);
  if (!candidates.length && !don) return [];

  const ctx = simContext(rec, team, controls);
  const tips: Tip[] = [];

  const abilityFor = (bc: BoostCandidate, sim: SimResult, members: Set<string>, withChange: boolean): BoostAbility | null => {
    const after = sim.tierOf(bc.cand.key);
    if (!after || rank(after) < rank(bc.nextTier)) return null;
    const estimated = bc.cand.nextUpgrade?.estimated ? { estimated: true } : {};
    if (bc.stackTier) return { title: bc.cand.title, tier: after, isNew: false, ...estimated };
    if (ctx.baselineKeys.has(bc.cand.key)) return null; // already in the solved stack, so the boost is not what adds it
    const { replaces, alsoAdds } = stackChange(ctx, sim, members);
    return {
      title: bc.cand.title, tier: after, isNew: true, ...estimated,
      ...(withChange && alsoAdds.length ? { alsoAdds } : {}),
      ...(withChange && replaces.length ? { replaces } : {}),
    };
  };

  // Each ability on its own first; abilities needing the same single rating level are then re-checked together.
  const groups = new Map<string, BoostCandidate[]>();
  const loose: BoostCandidate[] = [];
  for (const bc of candidates) {
    const key = bc.gaps.length === 1 ? `${bc.gaps[0].key}:${bc.gaps[0].min}` : null;
    if (!key) { loose.push(bc); continue; }
    const g = groups.get(key);
    if (g) g.push(bc);
    else groups.set(key, [bc]);
  }
  const solo = (bc: BoostCandidate): Tip | null => {
    const sim = simulate(ctx, [{ cand: bc.cand, nextTier: bc.nextTier }], ratingsFrom(bc.gaps));
    const ability = abilityFor(bc, sim, new Set([bc.cand.key]), true);
    return ability ? { text: tipText(bc.gaps, [ability]), totalDelta: bc.totalDelta, gaps: bc.gaps, abilities: [ability] } : null;
  };
  for (const bc of loose) {
    const tip = solo(bc);
    if (tip) tips.push(tip);
  }
  for (const group of groups.values()) {
    if (group.length === 1) {
      const tip = solo(group[0]);
      if (tip) tips.push(tip);
      continue;
    }
    // Two abilities can compete for the same slot, so the merged tip is checked with all of them raised.
    const members = new Set(group.map((bc) => bc.cand.key));
    const sim = simulate(ctx, group.map((bc) => ({ cand: bc.cand, nextTier: bc.nextTier })), ratingsFrom(group[0].gaps));
    const abilities: BoostAbility[] = [];
    let changeGiven = false;
    for (const bc of group) {
      const a = abilityFor(bc, sim, members, !changeGiven);
      if (!a) continue;
      // The replaced / added abilities belong to the group, so say them once.
      if (a.isNew && (a.replaces || a.alsoAdds)) changeGiven = true;
      abilities.push(a);
    }
    if (abilities.length) tips.push({ text: tipText(group[0].gaps, abilities), totalDelta: group[0].totalDelta, gaps: group[0].gaps, abilities });
  }

  if (don) {
    const delta = DON_MIN_STAMINA - (ctx.p.stamina ?? DON_MIN_STAMINA);
    // At 80 Stamina Double Or Nothing is only a higher tier when its next tier needs nothing but Stamina.
    const next = don.nextUpgrade;
    const staminaOnly = next && next.missing.length > 0 && next.missing.every((g) => g.key === "staminaRating" && g.min <= DON_MIN_STAMINA);
    const sim = simulate(ctx, [{ cand: don, nextTier: staminaOnly ? next.tier : undefined }], { stamina: DON_MIN_STAMINA }, don.key);
    const after = sim.tierOf(don.key);
    if (after) {
      const picked = sim.score > ctx.baselineScore + 1e-9;
      const { replaces, alsoAdds } = stackChange(ctx, sim, new Set([don.key]));
      const gap: RatingGap = { key: "staminaRating", label: "Stamina", short: "STA", min: DON_MIN_STAMINA, have: ctx.p.stamina ?? null, delta };
      const head = `+${delta} Stamina (to ${DON_MIN_STAMINA}) makes him eligible`;
      let text: string;
      if (!picked) {
        text = `${head} to be considered for ${don.title}.`;
      } else {
        const changes: string[] = [];
        if (alsoAdds.length) changes.push(`also adds ${alsoAdds.join(" and ")}`);
        if (replaces.length) changes.push(`replaces ${replaces.join(" and ")}`);
        text = `${head} for ${don.title}${changes.length ? `. It ${changes.join(" and ")}` : ""}.`;
      }
      tips.push({
        text, totalDelta: delta, gaps: [gap], special: true,
        abilities: [{ title: don.title, tier: after, isNew: true, ...(replaces.length ? { replaces } : {}), ...(alsoAdds.length ? { alsoAdds } : {}) }],
      });
    }
  }

  tips.sort((a, b) => a.totalDelta - b.totalDelta || b.abilities.length - a.abilities.length || a.text.localeCompare(b.text));
  return tips;
}

const plain = ({ special: _special, ...tip }: Tip): BoostTip => { void _special; return tip; };

/** Which boosts really change the stack, cheapest first (max 3, each at most 5 rating points). */
export function storyBoosts(rec: PlayerRecommendation, team: TeamRecommendation, controls: PlannerControls): BoostTip[] {
  return allTips(rec, team, controls, false).slice(0, STORY_MAX_BOOSTS).map(plain);
}

/** Boosts that would add an ability to the stack (the upgrade planner lists these as their own tips). */
export function storyAdditions(rec: PlayerRecommendation, team: TeamRecommendation, controls: PlannerControls): BoostTip[] {
  const out: BoostTip[] = [];
  for (const t of allTips(rec, team, controls, true)) {
    const added = t.abilities.filter((a) => a.isNew);
    if (!added.length) continue;
    if (added.length === t.abilities.length) out.push(plain(t));
    else out.push({ text: tipText(t.gaps, added), totalDelta: t.totalDelta, gaps: t.gaps, abilities: added });
  }
  return out;
}

/** The whole story for one player: what works, what to watch, and which small boosts change the stack. */
export function playerStory(rec: PlayerRecommendation, team: TeamRecommendation, controls: PlannerControls): PlayerStory {
  return { works: storyWorks(rec), watch: storyWatch(rec), boosts: storyBoosts(rec, team, controls) };
}
