// Team-wide Madden 27 Ability Stack Recommender (pure, client-safe optimizer).
//
// Given a team's active SS / X-Factor players, their exact unlocked ability slots,
// per-slot eligible legal abilities (filtered against league banned rules), league
// statistical-leader usage, ClutchTrait effect/matchup signals, and roster-wide
// limited-ability rules, solves for the highest-value legal ability stack across
// the entire roster.
//
// Safe to import in Client Components (no 185 KB abilities-data.json import) and
// fast enough (<10 ms) to re-run live as the user changes scheme or locks picks.

export type TierName = "Bronze" | "Silver" | "Gold" | "Single";
export type Side = "offense" | "defense" | "special";
export type OffenseScheme = "balanced" | "pass" | "run";
export type DefenseScheme = "balanced" | "zone" | "man" | "blitz";

export type SchemeTag = "pass" | "run" | "zone" | "man" | "blitz";

export type LimitRuleInput = {
  id: string;
  label: string;
  /** Normalized ability keys belonging to this limited group (e.g. ["edgethreat", "edgethreatelite"]). */
  keys: string[];
  max: number;
  perSide: boolean;
};

export type SlotCurrent = {
  /** 0 = X-Factor slot, 1..5 = numbered Superstar slots ordered by unlock OVR. */
  n: number;
  ovr: number;
  title: string;
  key: string;
  tier: string;
  banned?: string; // non-empty if this equipped ability currently breaks a banned rule
};

export type RatingGap = {
  key: string;
  label: string;
  short: string;
  min: number;
  have: number | null;
  delta: number;
};

export type NextTierReq = {
  tier: TierName;
  missing: RatingGap[];
};

export type CandidateAbility = {
  key: string;
  title: string;
  kind: "X-Factor" | "Superstar";
  ctUrl: string | null;
  /** Valid slot numbers -> best tier qualified in that slot (usually uniform across slots). */
  slotTiers: Record<number, { tier: TierName; borderline: boolean }>;
  /** Short hint for the next tier if not yet Gold (e.g. "Gold needs Speed 92 (has 90)"). */
  nextHint: string | null;
  /** Structured rating gaps for the next tier (used for live Madden XP & Store upgrade recommendations). */
  nextUpgrade?: NextTierReq | null;
  /** ClutchTrait trigger IDs (used to tell complementary field zones apart from true redundant overlap). */
  triggers: string[];
  /** ClutchTrait effect IDs (used to avoid wasting two slots on the same in-game effect). */
  effects: string[];
  /** Matching scheme tags derived from ClutchTrait effects/triggers and ability type. */
  schemeTags: SchemeTag[];
  /** Limited-ability group id if this ability is limited on the roster, else null. */
  limitRuleId: string | null;
  /** 0..100 score from how heavily top statistical performers at this position use this ability. */
  statScore: number;
  /** Top statistical leaders in this league using this ability (e.g. ["Maxx Crosby (13.0 sck)"]). */
  topLeaders: string[];
  /** 0..100 score for countering common opposing abilities in this league (ClutchTrait matchups). */
  counterScore: number;
  /** Short labels for top opposing abilities countered (e.g. ["Edge Threat (18)"]). */
  counters: string[];
  /** Number of active players in the league currently running this ability. */
  leagueCount: number;
};

export type RecommenderPlayer = {
  id: number;
  name: string;
  pos: string;
  cohort: string;
  side: Side;
  ovr: number;
  dev: 2 | 3;
  jersey: number;
  age: number;
  starter: boolean;
  /** True for CBs projected as a slot corner (primary Slot archetype or #3 CB on depth chart). */
  slotCb?: boolean;
  /** Priority weight for scarce 1-per-roster limited abilities & active XF selection (higher = more important). */
  priority: number;
  /** Stat summary line for this player (if any), e.g. "9.5 sck · 38 tkl". */
  statLine: string | null;
  /** Unlocked ability slots (n=0 for XF slot if dev===3, n=1..5 for unlocked Superstar slots). */
  slots: SlotCurrent[];
  /** Locked Superstar slots still waiting on a higher OVR. */
  lockedOvrs: number[];
  /** Legal (non-banned) eligible abilities for this player. */
  candidates: CandidateAbility[];
};

export type CurrentViolation = {
  rule: string;
  text: string;
  playerIds: number[];
};

export type TeamAbilityPlanInput = {
  slug: string;
  teamAbbr: string;
  teamName: string;
  seasonLabel: string;
  /** Human-readable description of the statistical benchmark pool (e.g. "NCL (2026–2028) + EML27 (2028)"). */
  metaScope?: string;
  hasRatings: boolean;
  rules: LimitRuleInput[];
  violations: CurrentViolation[];
  players: RecommenderPlayer[];
};

export type PlannerControls = {
  offenseScheme: OffenseScheme;
  defenseScheme: DefenseScheme;
  /** User-pinned slots: key = `${playerId}:${slotN}`, value = abilityKey. */
  locks: Record<string, string>;
  /** When true, only projected starters may receive scarce limited abilities (unless user-locked). */
  startersOnlyLimited: boolean;
};

export type SlotRecommendation = {
  slotN: number;
  slotOvr: number;
  current: SlotCurrent;
  recommended: {
    key: string;
    title: string;
    tier: TierName;
    borderline: boolean;
    limitRuleId: string | null;
    limitLabel: string | null;
    ctUrl: string | null;
    score: number;
    reasons: string[];
    topLeaders: string[];
    counters: string[];
    nextHint: string | null;
    nextUpgrade: NextTierReq | null;
  } | null;
  status: "keep" | "upgrade" | "swap" | "fill" | "fix" | "empty";
  locked: boolean;
};

export type PlayerRecommendation = {
  player: RecommenderPlayer;
  slots: SlotRecommendation[];
  /** Number of slots changing (swap / fill / fix / upgrade). */
  changeCount: number;
  /** True if any current slot had a banned ability or duplicate limited violation. */
  hasRuleFix: boolean;
  /** Recommended active X-Factor rank on this side (1..3 = active, >3 = bench XF, null = not XF). */
  xfActiveRank: number | null;
  xfActive: boolean;
  /** Pairs of recommended abilities that share ClutchTrait effects (ideally 0). */
  overlaps: { a: string; b: string; shared: number }[];
  totalScore: number;
};

export type LimitedAllocation = {
  rule: LimitRuleInput;
  /** "offense" | "defense" | "roster" */
  scope: "offense" | "defense" | "roster";
  scopeKey: string;
  assigned: { playerId: number; playerName: string; pos: string; ovr: number; abilityKey: string; abilityTitle: string; tier: TierName; slotN: number; locked: boolean }[];
  eligiblePlayers: { playerId: number; playerName: string; pos: string; ovr: number; abilityKey: string; abilityTitle: string; tier: TierName; bestSlotN: number; score: number }[];
  /** Non-null when unassigned despite having eligible players (e.g. every eligible slot is held by another limited ability). */
  blockedReason: string | null;
};

export type TeamRecommendation = {
  players: PlayerRecommendation[];
  limited: LimitedAllocation[];
  activeXf: { offense: PlayerRecommendation[]; defense: PlayerRecommendation[] };
  benchXf: { offense: PlayerRecommendation[]; defense: PlayerRecommendation[] };
  lockWarnings: string[];
  summary: {
    totalPlayers: number;
    playersWithChanges: number;
    totalSlotChanges: number;
    emptySlotsFilled: number;
    limitedUsed: number;
    limitedAvailable: number;
    limitedSlotBlocked: number;
    currentViolations: number;
  };
};

// ---------------- scoring constants ----------------

const TIER_SCORE: Record<TierName, number> = {
  Bronze: 8,
  Silver: 16,
  Gold: 24,
  Single: 20,
};

const TIER_RANK: Record<string, number> = {
  Bronze: 1,
  Silver: 2,
  Gold: 3,
  Single: 4,
  "X-Factor": 4,
};

export const lockKey = (playerId: number, slotN: number) => `${playerId}:${slotN}`;

const CB_ONLY = new Set(["CB"]);
const LB_POS = new Set(["MIKE", "WILL", "SAM", "MLB", "LOLB", "ROLB"]);
const LURKER_KEYS = new Set(["lurker", "lurkartist"]);

/** Positional restrictions for automatic recommendations:
 *  - Route Technician -> WR/TE
 *  - Interior Threat -> DT
 *  - Man defense abilities (IsInManDefense trigger + man press) -> CB only (never FS/SS/LB)
 */
const RECOMMENDED_POSITIONS: Record<string, ReadonlySet<string>> = {
  routetechnician: new Set(["WR", "TE"]),
  interiorthreat: new Set(["DT"]),
  onestepahead: CB_ONLY,
  deeprouteko: CB_ONLY,
  mediumrouteko: CB_ONLY,
  shortrouteko: CB_ONLY,
  insideshade: CB_ONLY,
  outsideshade: CB_ONLY,
  benchpress: CB_ONLY,
  chuckout: CB_ONLY,
  bottleneck: CB_ONLY,
};

/** Abilities that should never be automatically recommended regardless of tier (e.g. Persistent, Recuperation). */
const NEVER_RECOMMEND = new Set<string>(["persistent", "recuperation"]);

/** Explicit meta weight boosts for high-impact abilities whose on-field value exceeds raw tier/count alone. */
const ABILITY_WEIGHT_BONUS: Record<string, number> = {
  menace: 14,         // forces catch-tackle knockouts across all coverage plays
  linchpin: 38,       // boosts run blocking across the entire 5-man offensive line
  defensiverally: 6,  // restores pass-rush points & composure for the entire DL on 3rd/4th down
};

/** Non-limited team-wide pre-snap/aura abilities that only need 1 holder on the roster. */
const TEAM_UNIQUE_NON_LIMITED = new Set<string>(["threatdetector", "defensiverally"]);

export function isRecommendedPositionAllowed(
  abilityKey: string,
  pos: string,
  triggers?: string[],
  slotCb?: boolean,
): boolean {
  if (NEVER_RECOMMEND.has(abilityKey)) return false;
  if (abilityKey === "flatzoneko") return pos === "SS" || (pos === "CB" && Boolean(slotCb));
  if (triggers?.includes("IsInManDefense") && pos !== "CB") return false;
  const allowed = RECOMMENDED_POSITIONS[abilityKey];
  return !allowed || allowed.has(pos);
}

export function quotaKey(rule: LimitRuleInput, side: Side): string {
  return rule.perSide ? `${rule.id}:${side}` : rule.id;
}

function effectOverlapRatio(a: string[], b: string[]): { shared: number; ratio: number } {
  if (!a.length || !b.length) return { shared: 0, ratio: 0 };
  const setA = new Set(a);
  let shared = 0;
  for (const e of b) if (setA.has(e)) shared++;
  if (!shared) return { shared: 0, ratio: 0 };
  return { shared, ratio: shared / Math.min(a.length, b.length) };
}

/** True when two abilities trigger in mutually exclusive areas/situations (e.g. Inside vs Outside,
 *  InThePocket vs OnTheRun, Deep vs Mid vs Flat, In vs Out), so sharing an effect is complementary coverage. */
function complementaryTriggers(a: CandidateAbility, b: CandidateAbility): boolean {
  const ta = new Set(a.triggers), tb = new Set(b.triggers);
  const disjointPairs: [string, string][] = [
    ["IsThrowTargetInsideNumbers", "IsThrowTargetOutsideHashmarks"],
    ["InThePocket", "OnTheRun"],
    ["IsPass19+YardsFromLOS", "IsPassBetween9And21YardsFromLOS"],
    ["IsPass19+YardsFromLOS", "DownfieldThrowDistanceFromLOS"],
    ["IsPassBetween9And21YardsFromLOS", "DownfieldThrowDistanceFromLOS"],
  ];
  for (const [x, y] of disjointPairs) {
    if ((ta.has(x) && tb.has(y)) || (ta.has(y) && tb.has(x))) return true;
  }
  // Complementary directional pairs by name when ClutchTrait triggers are abbreviated (e.g. Short In vs Short Out, Inside vs Sideline)
  const pairTokens: [RegExp, RegExp][] = [
    [/\bshort\b/i, /\b(mid|medium|deep)\b/i],
    [/\b(mid|medium)\b/i, /\bdeep\b/i],
    [/\bin\b|\binside\b/i, /\bout\b|\boutside\b|\bsideline\b/i],
  ];
  for (const [rx, ry] of pairTokens) {
    if ((rx.test(a.title) && ry.test(b.title)) || (ry.test(a.title) && rx.test(b.title))) return true;
  }
  return false;
}

function trueOverlap(a: CandidateAbility, b: CandidateAbility): { shared: number; ratio: number } {
  if (complementaryTriggers(a, b)) return { shared: 0, ratio: 0 };
  return effectOverlapRatio(a.effects, b.effects);
}

function overlapPenalty(a: CandidateAbility, b: CandidateAbility): number {
  const { shared, ratio } = trueOverlap(a, b);
  if (!shared) return 0;
  return Math.min(24, Math.round(14 * ratio + 3 * Math.min(shared, 3)));
}

function schemeBonus(c: CandidateAbility, side: Side, controls: PlannerControls): number {
  if (side === "offense" && controls.offenseScheme !== "balanced") {
    return c.schemeTags.includes(controls.offenseScheme) ? 13 : 0;
  }
  if (side === "defense" && controls.defenseScheme !== "balanced") {
    return c.schemeTags.includes(controls.defenseScheme) ? 13 : 0;
  }
  return 0;
}

/** Standalone score for putting candidate `c` in `slotN` on `p`. */
export function candidateSlotScore(
  p: RecommenderPlayer,
  slotN: number,
  c: CandidateAbility,
  controls: PlannerControls,
): number {
  const st = c.slotTiers[slotN];
  if (!st) return -Infinity;
  let score = TIER_SCORE[st.tier];
  if (st.borderline) score -= 2.5;
  // League top statistical leaders signal (0..42) — primary Madden meta driver
  score += c.statScore * 0.42;
  // Broader league adoption among SS/XF rosters (0..12) so proven abilities beat unused fluff
  score += Math.min(12, Math.sqrt(c.leagueCount) * 2.2);
  // Penalize abilities that literally nobody in the league runs (e.g. weather/stamina fillers)
  if (c.statScore === 0 && c.leagueCount === 0 && !c.limitRuleId) score -= 12;
  // ClutchTrait matchup counter signal (0..10)
  score += c.counterScore * 0.1;
  // Scheme fit bonus (+13 when aligned with selected offense/defense scheme)
  score += schemeBonus(c, p.side, controls);
  // Limited abilities are restricted because of high on-field leverage (and can only appear 1x/team,
  // which naturally caps their raw league count vs non-limited abilities).
  if (c.limitRuleId) score += 11;
  // Explicit meta weight boost for standout non-limited abilities (e.g. Menace catch-tackle knockouts)
  const weightBonus = ABILITY_WEIGHT_BONUS[c.key];
  if (weightBonus) score += weightBonus;
  // Lurker / Lurk Artist is far more impactful on LBs (unlocks DB-style jumping INT animations)
  if (LURKER_KEYS.has(c.key) && LB_POS.has(p.pos)) score += 20;
  // Small stability tie-breaker if the player already has this exact ability in any unlocked slot
  // (avoids sideways churn when two abilities are practically tied).
  const cur = p.slots.find((s) => s.key === c.key && !s.banned);
  if (cur) score += 2.5;
  return Math.round(score * 10) / 10;
}

type PlayerAssignment = {
  /** slotN -> abilityKey */
  bySlot: Map<number, string>;
  score: number;
};

/**
 * Exact best slot assignment for one player, given:
 * - `fixed`: pre-assigned slotN -> abilityKey (from user locks)
 * - `requiredLimited`: set of limited ability keys awarded to this player (must be placed if possible)
 * - `allowedLimited`: set of limited ability keys allowed on this player (only `requiredLimited` + locked ones)
 */
function solvePlayerSlots(
  p: RecommenderPlayer,
  controls: PlannerControls,
  fixed: Map<number, string>,
  requiredLimited: Set<string>,
  excludedKeys?: Set<string>,
): PlayerAssignment {
  const byKey = new Map(p.candidates.map((c) => [c.key, c]));
  const openSlots = p.slots.map((s) => s.n);

  // Separate XF slot (0) from numbered Superstar slots (1..5): XF abilities only go in slot 0.
  const fixedValid = new Map<number, CandidateAbility>();
  const usedFixedKeys = new Set<string>();
  for (const [slotN, key] of fixed) {
    const c = byKey.get(key);
    if (c && c.slotTiers[slotN] && !usedFixedKeys.has(key)) {
      fixedValid.set(slotN, c);
      usedFixedKeys.add(key);
    }
  }

  // Remaining slots to fill
  const freeSlots = openSlots.filter((n) => !fixedValid.has(n));
  const reqKeys = [...requiredLimited].filter((k) => !usedFixedKeys.has(k) && byKey.has(k));

  // Precompute top candidate lists per free slot:
  // Always include any requiredLimited candidates eligible for that slot, plus top K non-limited candidates
  // (plus stamina synergy companions like Instant Rebate / B.O.G.O. whenever Double Or Nothing is in play).
  const hasDoN = requiredLimited.has("doubleornothing")
    || usedFixedKeys.has("doubleornothing")
    || p.candidates.some((c) => c.key === "doubleornothing" && !c.limitRuleId && !excludedKeys?.has("doubleornothing"));
  const synergyKeepKeys = hasDoN ? new Set(["instantrebate", "bogo"]) : null;
  const maxSynergyBound = hasDoN ? (p.pos === "DT" ? 34 : 22) : 0;

  const MAX_PER_SLOT = freeSlots.length >= 4 ? 7 : 10;
  const perSlot: Map<number, { c: CandidateAbility; base: number }[]> = new Map();
  for (const slotN of freeSlots) {
    const reqHere: { c: CandidateAbility; base: number }[] = [];
    const freeHere: { c: CandidateAbility; base: number }[] = [];
    for (const c of p.candidates) {
      if (usedFixedKeys.has(c.key)) continue;
      if (!c.slotTiers[slotN]) continue;
      const base = candidateSlotScore(p, slotN, c, controls);
      if (requiredLimited.has(c.key)) reqHere.push({ c, base });
      else if (!c.limitRuleId && !excludedKeys?.has(c.key) && isRecommendedPositionAllowed(c.key, p.pos, c.triggers, p.slotCb)) freeHere.push({ c, base });
    }
    freeHere.sort((a, b) => b.base - a.base || a.c.key.localeCompare(b.c.key));
    const topFree = freeHere.slice(0, MAX_PER_SLOT);
    if (synergyKeepKeys) {
      const topSet = new Set(topFree.map((x) => x.c.key));
      for (const item of freeHere) {
        if (synergyKeepKeys.has(item.c.key) && !topSet.has(item.c.key)) topFree.push(item);
      }
    }
    perSlot.set(slotN, [...reqHere, ...topFree]);
  }

  // Order free slots from fewest options to most options so constrained slots (like XF or Slot 3) resolve fast.
  const orderedSlots = [...freeSlots].sort((a, b) => (perSlot.get(a)?.length ?? 0) - (perSlot.get(b)?.length ?? 0));

  let bestScore = -Infinity;
  let bestMap = new Map<number, string>();
  let bestReqPlaced = -1;

  const chosen: { slotN: number; c: CandidateAbility; base: number }[] = [];
  for (const [slotN, c] of fixedValid) {
    chosen.push({ slotN, c, base: candidateSlotScore(p, slotN, c, controls) });
  }
  const usedKeys = new Set<string>(usedFixedKeys);

  // Upper bound on remaining slots for branch-and-bound pruning
  const slotMax = orderedSlots.map((n) => {
    const list = perSlot.get(n);
    return list?.length ? Math.max(...list.map((x) => x.base)) : 0;
  });
  const suffixMax = new Array<number>(orderedSlots.length + 1).fill(0);
  for (let i = orderedSlots.length - 1; i >= 0; i--) suffixMax[i] = suffixMax[i + 1] + Math.max(0, slotMax[i]);

  function scoreStack(items: { slotN: number; c: CandidateAbility; base: number }[]): number {
    let total = 0;
    let hasDonInStack = false;
    let hasIrInStack = false;
    let hasBogoInStack = false;
    for (let i = 0; i < items.length; i++) {
      const k = items[i].c.key;
      if (k === "doubleornothing") hasDonInStack = true;
      else if (k === "instantrebate") hasIrInStack = true;
      else if (k === "bogo") hasBogoInStack = true;
      total += items[i].base;
      for (let j = i + 1; j < items.length; j++) {
        total -= overlapPenalty(items[i].c, items[j].c);
      }
    }
    // Pair synergy: Double Or Nothing spends 2x pass-rush stamina per move; DTs especially need
    // Instant Rebate (or B.O.G.O. as fallback) to refund pass-rush points and avoid burning out.
    if (hasDonInStack) {
      if (hasIrInStack) total += p.pos === "DT" ? 34 : 22;
      else if (hasBogoInStack) total += p.pos === "DT" ? 12 : 8;
    }
    return total;
  }

  function dfs(idx: number, reqPlaced: number, optimisticSoFar: number) {
    // Count how many required limited keys could still be placed
    const reqRemaining = reqKeys.length - reqPlaced;
    if (reqPlaced + Math.min(reqRemaining, orderedSlots.length - idx) < bestReqPlaced) return;

    if (idx === orderedSlots.length) {
      const sc = scoreStack(chosen);
      if (reqPlaced > bestReqPlaced || (reqPlaced === bestReqPlaced && sc > bestScore)) {
        bestReqPlaced = reqPlaced;
        bestScore = sc;
        bestMap = new Map(chosen.map((x) => [x.slotN, x.c.key]));
      }
      return;
    }

    if (reqPlaced === bestReqPlaced && reqRemaining === 0 && optimisticSoFar + suffixMax[idx] + maxSynergyBound <= bestScore) {
      return;
    }

    const slotN = orderedSlots[idx];
    const opts = perSlot.get(slotN) || [];
    let triedAny = false;

    for (const opt of opts) {
      if (usedKeys.has(opt.c.key)) continue;
      triedAny = true;
      usedKeys.add(opt.c.key);
      chosen.push({ slotN, c: opt.c, base: opt.base });
      dfs(idx + 1, reqPlaced + (requiredLimited.has(opt.c.key) ? 1 : 0), optimisticSoFar + opt.base);
      chosen.pop();
      usedKeys.delete(opt.c.key);
    }

    // Also allow leaving slot empty if no legal option fit
    if (!triedAny) {
      dfs(idx + 1, reqPlaced, optimisticSoFar);
    }
  }

  const fixedBase = chosen.reduce((a, x) => a + x.base, 0);
  dfs(0, 0, fixedBase);

  const aligned = alignSlotsToCurrent(p, controls, fixedValid, bestMap, byKey);
  return { bySlot: aligned, score: Number.isFinite(bestScore) ? Math.round(bestScore * 10) / 10 : 0 };
}

/**
 * Permute non-pinned abilities chosen by `solvePlayerSlots` across the player's
 * non-pinned unlocked slots so already-equipped (non-banned) abilities stay in
 * their exact current slots whenever legally possible without reducing score.
 */
function alignSlotsToCurrent(
  p: RecommenderPlayer,
  controls: PlannerControls,
  fixedValid: Map<number, CandidateAbility>,
  bySlot: Map<number, string>,
  byKey: Map<string, CandidateAbility>,
): Map<number, string> {
  const freeSlots = p.slots.map((s) => s.n).filter((n) => !fixedValid.has(n));
  const movableKeys: string[] = [];
  for (const [slotN, key] of bySlot) {
    if (!fixedValid.has(slotN)) movableKeys.push(key);
  }
  if (movableKeys.length === 0 || freeSlots.length <= 1) return bySlot;

  const curKeyBySlot = new Map<number, string>();
  for (const s of p.slots) {
    if (s.key && !s.banned) curKeyBySlot.set(s.n, s.key);
  }

  const cands = movableKeys
    .map((key) => {
      const c = byKey.get(key);
      if (!c) return null;
      const opts = freeSlots
        .filter((n) => Boolean(c.slotTiers[n]))
        .map((n) => ({
          slotN: n,
          score: candidateSlotScore(p, n, c, controls),
          sameSlot: curKeyBySlot.get(n) === key ? 1 : 0,
        }));
      return { key, opts };
    })
    .filter((x): x is NonNullable<typeof x> => Boolean(x));

  if (cands.length !== movableKeys.length) return bySlot;

  // Most-constrained abilities first (e.g. X-Factor slot 0 or Slot-3-only abilities)
  cands.sort((a, b) => a.opts.length - b.opts.length || a.key.localeCompare(b.key));
  for (const item of cands) {
    item.opts.sort((a, b) => b.sameSlot - a.sameSlot || b.score - a.score || a.slotN - b.slotN);
  }

  let bestScore = 0;
  let bestSame = 0;
  for (const [slotN, key] of bySlot) {
    if (fixedValid.has(slotN)) continue;
    const c = byKey.get(key)!;
    bestScore += candidateSlotScore(p, slotN, c, controls);
    if (curKeyBySlot.get(slotN) === key) bestSame++;
  }
  bestScore = Math.round(bestScore * 10) / 10;

  let bestAssign = new Map<number, string>();
  let improved = false;
  const usedSlots = new Set<number>();
  const current = new Map<number, string>();

  function search(idx: number, scoreSoFar: number, sameSoFar: number) {
    if (idx === cands.length) {
      const rounded = Math.round(scoreSoFar * 10) / 10;
      if (rounded > bestScore || (rounded === bestScore && sameSoFar > bestSame)) {
        bestScore = rounded;
        bestSame = sameSoFar;
        bestAssign = new Map(current);
        improved = true;
      }
      return;
    }

    const item = cands[idx];
    for (const opt of item.opts) {
      if (usedSlots.has(opt.slotN)) continue;
      usedSlots.add(opt.slotN);
      current.set(opt.slotN, item.key);
      search(idx + 1, scoreSoFar + opt.score, sameSoFar + opt.sameSlot);
      current.delete(opt.slotN);
      usedSlots.delete(opt.slotN);
    }
  }

  search(0, 0, 0);

  if (!improved) return bySlot;
  const merged = new Map<number, string>();
  for (const [slotN, c] of fixedValid) merged.set(slotN, c.key);
  for (const [slotN, key] of bestAssign) merged.set(slotN, key);
  return merged;
}

/**
 * Full team-wide ability stack optimizer.
 */
export function recommendTeamAbilities(
  input: TeamAbilityPlanInput,
  controls: PlannerControls,
): TeamRecommendation {
  const ruleById = new Map(input.rules.map((r) => [r.id, r]));
  const playerById = new Map(input.players.map((p) => [p.id, p]));

  // 1. Parse and validate user locks, tracking limited-ability quota already consumed by locks.
  const fixedByPlayer = new Map<number, Map<number, string>>();
  const quotaUsed = new Map<string, number>();
  const lockWarnings: string[] = [];

  for (const [k, abilityKey] of Object.entries(controls.locks)) {
    if (!abilityKey) continue;
    const [pidStr, slotStr] = k.split(":");
    const pid = Number(pidStr), slotN = Number(slotStr);
    const p = playerById.get(pid);
    if (!p) continue;
    const c = p.candidates.find((x) => x.key === abilityKey && x.slotTiers[slotN]);
    if (!c) continue;
    const map = fixedByPlayer.get(pid) || new Map<number, string>();
    // Prevent duplicate key locked on two slots of the same player
    if ([...map.values()].includes(abilityKey)) continue;
    map.set(slotN, abilityKey);
    fixedByPlayer.set(pid, map);

    if (c.limitRuleId) {
      const rule = ruleById.get(c.limitRuleId);
      if (rule) {
        const qk = quotaKey(rule, p.side);
        const next = (quotaUsed.get(qk) || 0) + 1;
        quotaUsed.set(qk, next);
        if (next > rule.max) {
          lockWarnings.push(`Pinned picks exceed the ${rule.label} limit (${next}/${rule.max}${rule.perSide ? ` on ${p.side}` : ""}).`);
        }
      }
    }
  }

  // 2. Stage 1 — Place ALL limited abilities FIRST using an exact Min-Cost Max-Flow solver
  //    (Successive Shortest Augmenting Path). This guarantees:
  //    (a) Strictly maximum number of limited abilities deployed across the roster (handles arbitrary
  //        multi-hop swap chains, never leaving a deployable limited ability unassigned), and
  //    (b) Among all maximum-cardinality placements, strictly highest total value scored from league
  //        statistical-leader meta, external Madden School cutoffs & ClutchTrait matchup counters,
  //        scheme fit, player priority, and positional rules (e.g. Route Technician -> WR/TE).
  type FlowEdge = {
    to: number;
    rev: number;
    cap: number;
    cost: number;
    meta?: { playerId: number; slotN: number; abilityKey: string; scopeKey: string };
  };
  const adj: FlowEdge[][] = [];
  const addNode = () => { adj.push([]); return adj.length - 1; };
  const addEdge = (u: number, v: number, cap: number, cost: number, meta?: FlowEdge["meta"]) => {
    const fwd: FlowEdge = { to: v, rev: adj[v].length, cap, cost, meta };
    const bwd: FlowEdge = { to: u, rev: adj[u].length, cap: 0, cost: -cost };
    adj[u].push(fwd);
    adj[v].push(bwd);
  };

  const SRC = addNode();
  const SNK = addNode();

  // Right nodes: every unlocked, non-pinned (player, slotN) eligible to receive a limited ability.
  const slotNodeByKey = new Map<string, number>();
  const playerByCandKey = new Map<number, Map<string, CandidateAbility>>();
  for (const p of input.players) {
    playerByCandKey.set(p.id, new Map(p.candidates.map((c) => [c.key, c])));
    if (controls.startersOnlyLimited && !p.starter) continue;
    const fixed = fixedByPlayer.get(p.id) || new Map();
    for (const s of p.slots) {
      if (fixed.has(s.n)) continue;
      const node = addNode();
      addEdge(node, SNK, 1, 0);
      slotNodeByKey.set(`${p.id}:${s.n}`, node);
    }
  }

  // Left & intermediate nodes: (rule, scope) -> (rule, scope, playerId) -> (playerId, slotN).
  for (const rule of input.rules) {
    const scopes: ("offense" | "defense" | "roster")[] = rule.perSide ? ["offense", "defense"] : ["roster"];
    for (const scope of scopes) {
      const sk = scope === "roster" ? rule.id : `${rule.id}:${scope}`;
      const rem = Math.max(0, rule.max - (quotaUsed.get(sk) || 0));
      if (rem <= 0) continue;

      let ruleNode = -1;
      for (const p of input.players) {
        if (controls.startersOnlyLimited && !p.starter) continue;
        if (scope !== "roster" && p.side !== scope) continue;

        const fixed = fixedByPlayer.get(p.id) || new Map();
        const lockedKeys = new Set(fixed.values());
        const cMap = playerByCandKey.get(p.id)!;
        const fixedCands = [...lockedKeys].map((k) => cMap.get(k)).filter((x): x is CandidateAbility => Boolean(x));

        // Eligible candidates for this rule on this player
        const ruleCands = p.candidates.filter(
          (c) => c.limitRuleId === rule.id && !lockedKeys.has(c.key) && isRecommendedPositionAllowed(c.key, p.pos, c.triggers, p.slotCb),
        );
        if (!ruleCands.length) continue;

        // Precheck if this player is a Center whose only Linchpin-eligible slot is a single slot
        const linchpinCand = p.pos === "C" ? cMap.get("linchpin") : undefined;
        const linchpinFreeSlots = linchpinCand
          ? Object.keys(linchpinCand.slotTiers).map(Number).filter((sn) => slotNodeByKey.has(`${p.id}:${sn}`))
          : [];
        const freeSlotCount = p.slots.filter((sl) => slotNodeByKey.has(`${p.id}:${sl.n}`)).length;
        // Count how many distinct OTHER limited rules this DT qualifies for (e.g. Inside Stuff + Interior Threat)
        const otherDtLimRules = p.pos === "DT"
          ? new Set(p.candidates.filter((x) => x.limitRuleId && x.key !== "doubleornothing" && isRecommendedPositionAllowed(x.key, p.pos, x.triggers, p.slotCb)).map((x) => x.limitRuleId)).size
          : 0;
        const canPairInstantRebate = Boolean(cMap.get("instantrebate"))
          && freeSlotCount >= 2
          && (p.pos !== "DT" || freeSlotCount >= 4 || otherDtLimRules < 2);

        // Best candidate per free slot (in case a shared rule like Edge Threat / Edge Threat Elite has 2 options)
        const slotEdges: { slotNode: number; slotN: number; c: CandidateAbility; weight: number }[] = [];
        for (const s of p.slots) {
          const snNode = slotNodeByKey.get(`${p.id}:${s.n}`);
          if (snNode == null) continue;
          let best: { c: CandidateAbility; weight: number } | null = null;
          for (const c of ruleCands) {
            if (!c.slotTiers[s.n]) continue;
            let ovPen = 0;
            for (const fc of fixedCands) ovPen += overlapPenalty(c, fc);
            let sc = candidateSlotScore(p, s.n, c, controls) - ovPen;
            // Avoid blocking a Center's only Linchpin slot when another OL can hold a Slot-3 limited ability
            if (linchpinFreeSlots.length === 1 && linchpinFreeSlots[0] === s.n && c.key !== "linchpin") {
              sc -= 12;
            }
            // Prefer giving Double Or Nothing to a DT/EDGE who actually has room + eligibility to pair Instant Rebate
            if (c.key === "doubleornothing" && p.pos === "DT" && !canPairInstantRebate) {
              sc -= 18;
            }
            // Ensure any eligible starting LB strictly beats DBs for Lurker / Lurk Artist
            const lbRoleBonus = LURKER_KEYS.has(c.key) && LB_POS.has(p.pos) && p.starter ? 250 : 0;
            const weight = Math.round((sc * p.priority + lbRoleBonus) * 100);
            if (!best || weight > best.weight || (weight === best.weight && c.key < best.c.key)) {
              best = { c, weight };
            }
          }
          if (best) slotEdges.push({ slotNode: snNode, slotN: s.n, c: best.c, weight: best.weight });
        }

        if (!slotEdges.length) continue;
        if (ruleNode === -1) {
          ruleNode = addNode();
          addEdge(SRC, ruleNode, rem, 0);
        }
        const rpNode = addNode();
        addEdge(ruleNode, rpNode, 1, 0);
        for (const se of slotEdges) {
          addEdge(rpNode, se.slotNode, 1, -se.weight, {
            playerId: p.id,
            slotN: se.slotN,
            abilityKey: se.c.key,
            scopeKey: sk,
          });
        }
      }
    }
  }

  // Run Successive Shortest Augmenting Path (SPFA) to find exact max-flow at min-cost (= max-weight).
  const nNodes = adj.length;
  const dist = new Array<number>(nNodes);
  const inQ = new Array<boolean>(nNodes);
  const prevNode = new Array<number>(nNodes);
  const prevEdge = new Array<number>(nNodes);

  while (true) {
    dist.fill(Infinity);
    inQ.fill(false);
    prevNode.fill(-1);
    prevEdge.fill(-1);
    dist[SRC] = 0;
    const q: number[] = [SRC];
    inQ[SRC] = true;
    for (let head = 0; head < q.length; head++) {
      const u = q[head];
      inQ[u] = false;
      const edges = adj[u];
      for (let ei = 0; ei < edges.length; ei++) {
        const e = edges[ei];
        if (e.cap <= 0) continue;
        const nd = dist[u] + e.cost;
        if (nd < dist[e.to]) {
          dist[e.to] = nd;
          prevNode[e.to] = u;
          prevEdge[e.to] = ei;
          if (!inQ[e.to]) {
            q.push(e.to);
            inQ[e.to] = true;
          }
        }
      }
    }
    if (!Number.isFinite(dist[SNK])) break;
    // Push 1 unit along the shortest augmenting path
    for (let v = SNK; v !== SRC; v = prevNode[v]) {
      const u = prevNode[v];
      const ei = prevEdge[v];
      const e = adj[u][ei];
      e.cap -= 1;
      adj[v][e.rev].cap += 1;
    }
  }

  const assignedLimited = new Map<number, Set<string>>();
  for (const p of input.players) assignedLimited.set(p.id, new Set<string>());
  for (let u = 0; u < nNodes; u++) {
    for (const e of adj[u]) {
      if (e.meta && e.cap === 0) {
        assignedLimited.get(e.meta.playerId)!.add(e.meta.abilityKey);
        quotaUsed.set(e.meta.scopeKey, (quotaUsed.get(e.meta.scopeKey) || 0) + 1);
      }
    }
  }

  // 3. Stage 2 — Now that all limited abilities are placed first, fill every player's remaining
  //    unlocked slots with the highest-value complementary non-limited abilities (minimizing
  //    ClutchTrait effect overlaps across the full stack).
  const currentAssign = new Map<number, PlayerAssignment>();
  for (const p of input.players) {
    currentAssign.set(
      p.id,
      solvePlayerSlots(p, controls, fixedByPlayer.get(p.id) || new Map(), assignedLimited.get(p.id)!),
    );
  }

  // 3b. Deduplicate team-wide pre-snap abilities that only benefit one holder on the field
  //     (e.g. Threat Detector: only one OL or the QB needs it). Keep the best single holder
  //     (user-pinned if any; else starter > highest tier > largest net gain > OL over QB)
  //     and re-solve all other holders with that ability excluded.
  const excludedByPlayer = new Map<number, Set<string>>();
  for (const uniqueKey of TEAM_UNIQUE_NON_LIMITED) {
    const pinnedHolders: RecommenderPlayer[] = [];
    const autoHolders: RecommenderPlayer[] = [];
    for (const p of input.players) {
      const assign = currentAssign.get(p.id)!;
      const hasIt = [...assign.bySlot.values()].includes(uniqueKey);
      if (!hasIt) continue;
      const fixed = fixedByPlayer.get(p.id);
      const isPinned = fixed ? [...fixed.values()].includes(uniqueKey) : false;
      if (isPinned) pinnedHolders.push(p);
      else autoHolders.push(p);
    }
    if (pinnedHolders.length + autoHolders.length <= 1) continue;

    let keepId: number | null = pinnedHolders.length > 0 ? pinnedHolders[0].id : null;
    const altAssign = new Map<number, PlayerAssignment>();

    if (keepId === null) {
      let best: { id: number; starter: number; tierRank: number; netGain: number; nonQb: number; ovr: number } | null = null;
      for (const p of autoHolders) {
        const cur = currentAssign.get(p.id)!;
        const ex = new Set(excludedByPlayer.get(p.id) || []);
        ex.add(uniqueKey);
        const without = solvePlayerSlots(p, controls, fixedByPlayer.get(p.id) || new Map(), assignedLimited.get(p.id)!, ex);
        altAssign.set(p.id, without);

        let placedSlot = -1;
        for (const [sn, k] of cur.bySlot) if (k === uniqueKey) { placedSlot = sn; break; }
        const cand = playerByCandKey.get(p.id)?.get(uniqueKey);
        const tier = placedSlot >= 0 ? cand?.slotTiers[placedSlot]?.tier : undefined;
        const entry = {
          id: p.id,
          starter: p.starter ? 1 : 0,
          tierRank: tier ? (TIER_RANK[tier] || 0) : 0,
          netGain: Math.round((cur.score - without.score) * 10) / 10,
          nonQb: p.pos === "QB" ? 0 : 1,
          ovr: p.ovr,
        };
        const isBetter = !best || (
          entry.starter !== best.starter ? entry.starter > best.starter
          : entry.tierRank !== best.tierRank ? entry.tierRank > best.tierRank
          : entry.netGain !== best.netGain ? entry.netGain > best.netGain
          : entry.nonQb !== best.nonQb ? entry.nonQb > best.nonQb
          : entry.ovr > best.ovr
        );
        if (isBetter) {
          best = entry;
        }
      }
      keepId = best?.id ?? null;
    }

    for (const p of autoHolders) {
      if (p.id === keepId) continue;
      const ex = excludedByPlayer.get(p.id) || new Set<string>();
      ex.add(uniqueKey);
      excludedByPlayer.set(p.id, ex);
      const next = altAssign.get(p.id)
        ?? solvePlayerSlots(p, controls, fixedByPlayer.get(p.id) || new Map(), assignedLimited.get(p.id)!, ex);
      currentAssign.set(p.id, next);
    }
  }

  // 3c. Ensure at least one starting DL carries Defensive Rally whenever eligible in a free slot
  //     (refreshes pass-rush points & composure for the ENTIRE defensive line on 3rd/4th downs).
  //     Prefers higher tier (Gold > Silver > Bronze) and smallest opportunity cost to the carrier's stack.
  const hasAnyDefensiveRally = input.players.some((p) =>
    [...currentAssign.get(p.id)!.bySlot.values()].includes("defensiverally"),
  );
  if (!hasAnyDefensiveRally) {
    const DL_POS = new Set(["DT", "LEDG", "REDG"]);
    let bestDr: { p: RecommenderPlayer; assign: PlayerAssignment; rank: number } | null = null;
    for (const p of input.players) {
      if (!p.starter || !DL_POS.has(p.pos)) continue;
      const drCand = playerByCandKey.get(p.id)?.get("defensiverally");
      if (!drCand || drCand.limitRuleId) continue;
      const fixed = fixedByPlayer.get(p.id) || new Map();
      const req = assignedLimited.get(p.id)!;
      if (req.size >= p.slots.length - fixed.size) continue;

      const trialReq = new Set(req);
      trialReq.add("defensiverally");
      const trial = solvePlayerSlots(p, controls, fixed, trialReq, excludedByPlayer.get(p.id));
      if (![...trial.bySlot.values()].includes("defensiverally")) continue;
      // Ensure every previously required limited ability still fits
      const placed = new Set(trial.bySlot.values());
      if (![...req].every((k) => placed.has(k))) continue;

      let placedSlot = -1;
      for (const [sn, k] of trial.bySlot) if (k === "defensiverally") { placedSlot = sn; break; }
      const tier = placedSlot >= 0 ? drCand.slotTiers[placedSlot]?.tier : undefined;
      const tierRank = tier ? (TIER_RANK[tier] || 0) : 0;
      const delta = trial.score - currentAssign.get(p.id)!.score;
      // Strongly prefer Gold/Silver Defensive Rally, and smallest drop (least displacement of rush moves)
      const rank = tierRank * 14 + delta;
      if (!bestDr || rank > bestDr.rank) bestDr = { p, assign: trial, rank };
    }
    if (bestDr) {
      currentAssign.set(bestDr.p.id, bestDr.assign);
    }
  }

  // 4. Build per-player recommendation details, diff vs current, and overlaps.
  const violatedPlayerIds = new Set(input.violations.flatMap((v) => v.playerIds));
  const playerRecs: PlayerRecommendation[] = input.players.map((p) => {
    const assign = currentAssign.get(p.id)!;
    const fixed = fixedByPlayer.get(p.id) || new Map();
    const byKey = new Map(p.candidates.map((c) => [c.key, c]));

    const assignedKeys = new Set(assign.bySlot.values());
    const slots: SlotRecommendation[] = p.slots.map((cur) => {
      const recKey = assign.bySlot.get(cur.n);
      const c = recKey ? byKey.get(recKey) : undefined;
      const st = c?.slotTiers[cur.n];
      const locked = fixed.has(cur.n);

      if (!c || !st) {
        return { slotN: cur.n, slotOvr: cur.ovr, current: cur, recommended: null, status: "empty", locked };
      }

      const rule = c.limitRuleId ? ruleById.get(c.limitRuleId) : null;
      const reasons: string[] = [];
      if (cur.banned) reasons.push(`Replaces banned ${cur.title}`);
      reasons.push(st.tier === "Single" ? "X-Factor" : `${st.tier} tier`);
      if (c.statScore >= 40) reasons.push("Top league stat meta");
      else if (c.statScore >= 20) reasons.push("Popular with top producers");
      if (c.key === "menace") reasons.push("Forces catch-tackle knockouts");
      if (LURKER_KEYS.has(c.key) && LB_POS.has(p.pos)) reasons.push("Best on LB (user lurk animations)");
      if (c.key === "linchpin") reasons.push("Improves entire OL run blocking");
      if (c.key === "defensiverally") reasons.push("Refreshes entire DL pass-rush points on 3rd/4th down");
      if ((c.key === "instantrebate" || c.key === "bogo") && assignedKeys.has("doubleornothing")) {
        reasons.push("Pairs with Double Or Nothing (restores pass-rush stamina)");
      }
      if (rule) reasons.push(`Limited ${rule.perSide ? `(${p.side} 1/${rule.max})` : `(roster 1/${rule.max})`}`);
      if (schemeBonus(c, p.side, controls) > 0) {
        const scName = p.side === "offense" ? controls.offenseScheme : controls.defenseScheme;
        reasons.push(`Fits ${scName} scheme`);
      }
      if (c.counterScore >= 25 && c.counters.length) reasons.push(`Counters ${c.counters[0]}`);
      if (st.borderline) reasons.push("Close archetype call");

      let status: SlotRecommendation["status"];
      if (cur.banned) status = "fix";
      else if (!cur.key) status = "fill";
      else if (cur.key === c.key) {
        status = (TIER_RANK[st.tier] || 0) > (TIER_RANK[cur.tier] || 0) ? "upgrade" : "keep";
      } else {
        // Also mark as "keep" if the player already holds this exact ability at >= tier in another slot
        const elsewhere = p.slots.find((s) => s.key === c.key && !s.banned);
        if (elsewhere) {
          status = (TIER_RANK[st.tier] || 0) > (TIER_RANK[elsewhere.tier] || 0) ? "upgrade" : "keep";
        } else {
          status = "swap";
        }
      }

      return {
        slotN: cur.n,
        slotOvr: cur.ovr,
        current: cur,
        recommended: {
          key: c.key,
          title: c.title,
          tier: st.tier,
          borderline: st.borderline,
          limitRuleId: c.limitRuleId,
          limitLabel: rule?.label ?? null,
          ctUrl: c.ctUrl,
          score: candidateSlotScore(p, cur.n, c, controls),
          reasons,
          topLeaders: c.topLeaders,
          counters: c.counters,
          nextHint: c.nextHint,
          nextUpgrade: c.nextUpgrade ?? null,
        },
        status,
        locked,
      };
    });

    // Detect any ClutchTrait overlaps in the final stack
    const pickedCands = slots
      .map((s) => (s.recommended ? byKey.get(s.recommended.key) : undefined))
      .filter((x): x is CandidateAbility => Boolean(x));
    const overlaps: { a: string; b: string; shared: number }[] = [];
    for (let i = 0; i < pickedCands.length; i++) {
      for (let j = i + 1; j < pickedCands.length; j++) {
        const { shared } = trueOverlap(pickedCands[i], pickedCands[j]);
        if (shared > 0) overlaps.push({ a: pickedCands[i].title, b: pickedCands[j].title, shared });
      }
    }

    // Count true stack changes (ignore pure slot reordering of identical abilities)
    const curHeld = new Map(p.slots.filter((s) => s.key && !s.banned).map((s) => [s.key, s.tier]));
    let changeCount = 0;
    for (const s of slots) {
      if (!s.recommended) continue;
      if (s.current.banned) { changeCount++; continue; }
      const hadTier = curHeld.get(s.recommended.key);
      if (!hadTier || (TIER_RANK[s.recommended.tier] || 0) > (TIER_RANK[hadTier] || 0)) changeCount++;
    }
    const hasRuleFix = p.slots.some((s) => Boolean(s.banned)) || violatedPlayerIds.has(p.id);

    return {
      player: p,
      slots,
      changeCount,
      hasRuleFix,
      xfActiveRank: null,
      xfActive: false,
      overlaps,
      totalScore: assign.score,
    };
  });

  // 5. Recommend Top 3 Active X-Factors per side (Offense & Defense).
  const rankXf = (side: "offense" | "defense") => {
    const xfs = playerRecs
      .filter((r) => r.player.dev === 3 && r.player.side === side)
      .sort((a, b) => {
        const aXf = a.slots.find((s) => s.slotN === 0)?.recommended?.score ?? 0;
        const bXf = b.slots.find((s) => s.slotN === 0)?.recommended?.score ?? 0;
        const aVal = a.player.priority * (a.player.ovr + aXf * 0.6);
        const bVal = b.player.priority * (b.player.ovr + bXf * 0.6);
        return bVal - aVal || b.player.ovr - a.player.ovr;
      });
    xfs.forEach((r, i) => {
      r.xfActiveRank = i + 1;
      r.xfActive = i < 3;
    });
    return { active: xfs.slice(0, 3), bench: xfs.slice(3) };
  };
  const offXf = rankXf("offense");
  const defXf = rankXf("defense");

  // 6. Build Limited Ability Allocation Board (for interactive reassignment).
  const recByPlayerId = new Map(playerRecs.map((r) => [r.player.id, r]));
  const limited: LimitedAllocation[] = [];
  for (const rule of input.rules) {
    const scopes: ("offense" | "defense" | "roster")[] = rule.perSide ? ["offense", "defense"] : ["roster"];
    for (const scope of scopes) {
      const sk = scope === "roster" ? rule.id : `${rule.id}:${scope}`;
      const assigned: LimitedAllocation["assigned"] = [];
      const eligiblePlayers: LimitedAllocation["eligiblePlayers"] = [];

      for (const rec of playerRecs) {
        const p = rec.player;
        if (scope !== "roster" && p.side !== scope) continue;
        // Check if assigned
        for (const s of rec.slots) {
          if (s.recommended?.limitRuleId === rule.id) {
            assigned.push({
              playerId: p.id, playerName: p.name, pos: p.pos, ovr: p.ovr,
              abilityKey: s.recommended.key, abilityTitle: s.recommended.title,
              tier: s.recommended.tier, slotN: s.slotN, locked: s.locked,
            });
          }
        }
        // Check best eligible slot on this player for this limited rule
        let bestCand: { c: CandidateAbility; slotN: number; tier: TierName; score: number; pref: number } | null = null;
        for (const c of p.candidates) {
          if (c.limitRuleId !== rule.id) continue;
          if (!isRecommendedPositionAllowed(c.key, p.pos, c.triggers, p.slotCb)) continue;
          for (const [snStr, st] of Object.entries(c.slotTiers)) {
            const sn = Number(snStr);
            const lbRoleBonus = LURKER_KEYS.has(c.key) && LB_POS.has(p.pos) && p.starter ? 250 : 0;
            const sc = candidateSlotScore(p, sn, c, controls) * p.priority + lbRoleBonus;
            const curSlot = p.slots.find((s) => s.n === sn);
            const recSlot = rec.slots.find((s) => s.slotN === sn);
            const pref = curSlot && curSlot.key === c.key && !curSlot.banned ? 3
              : recSlot?.recommended?.key === c.key ? 2
              : recSlot && recSlot.status !== "keep" && recSlot.status !== "upgrade" ? 1
              : 0;
            if (
              !bestCand
              || sc > bestCand.score
              || (sc === bestCand.score && pref > bestCand.pref)
            ) {
              bestCand = { c, slotN: sn, tier: st.tier, score: sc, pref };
            }
          }
        }
        if (bestCand) {
          eligiblePlayers.push({
            playerId: p.id, playerName: p.name, pos: p.pos, ovr: p.ovr,
            abilityKey: bestCand.c.key, abilityTitle: bestCand.c.title,
            tier: bestCand.tier, bestSlotN: bestCand.slotN, score: Math.round(bestCand.score * 10) / 10,
          });
        }
      }

      if (eligiblePlayers.length > 0 || assigned.length > 0) {
        eligiblePlayers.sort((a, b) => b.score - a.score || b.ovr - a.ovr);
        let blockedReason: string | null = null;
        if (assigned.length === 0 && eligiblePlayers.length > 0) {
          const activeElig = controls.startersOnlyLimited
            ? eligiblePlayers.filter((ep) => recByPlayerId.get(ep.playerId)?.player.starter)
            : eligiblePlayers;
          if (!activeElig.length) {
            blockedReason = "Starters-only filter active (only backups qualify)";
          } else {
            const parts: string[] = [];
            for (const ep of activeElig.slice(0, 2)) {
              const pr = recByPlayerId.get(ep.playerId);
              if (!pr) continue;
              const slotNums = new Set<number>();
              for (const c of pr.player.candidates) {
                if (c.limitRuleId !== rule.id || !isRecommendedPositionAllowed(c.key, pr.player.pos, c.triggers, pr.player.slotCb)) continue;
                for (const snStr of Object.keys(c.slotTiers)) slotNums.add(Number(snStr));
              }
              const holders = [...slotNums]
                .sort((a, b) => a - b)
                .map((sn) => {
                  const recSlot = pr.slots.find((s) => s.slotN === sn);
                  const title = recSlot?.recommended?.title || "another ability";
                  return `Slot ${sn} holds ${title}`;
                });
              if (holders.length) {
                const unlockNote = activeElig.length === 1 && pr.player.lockedOvrs.length > 0
                  ? ` (next slot at ${pr.player.lockedOvrs[0]} OVR)`
                  : "";
                parts.push(`${ep.playerName}: ${holders.join(", ")}${unlockNote}`);
              }
            }
            if (parts.length) {
              const extra = activeElig.length > 2 ? ` (+${activeElig.length - 2} more)` : "";
              blockedReason = `Slot conflict — ${parts.join("; ")}${extra}`;
            }
          }
        }
        limited.push({ rule, scope, scopeKey: sk, assigned, eligiblePlayers, blockedReason });
      }
    }
  }
  // Show allocated limited abilities first, then unallocated ones with eligible players
  limited.sort((a, b) => (b.assigned.length - a.assigned.length) || a.rule.label.localeCompare(b.rule.label));

  // 7. Sort players cleanly: starters first, then OVR desc, then dev desc.
  playerRecs.sort((a, b) =>
    Number(b.player.starter) - Number(a.player.starter)
    || b.player.priority - a.player.priority
    || b.player.ovr - a.player.ovr
    || a.player.name.localeCompare(b.player.name),
  );

  let playersWithChanges = 0, totalSlotChanges = 0, emptySlotsFilled = 0;
  for (const r of playerRecs) {
    if (r.changeCount > 0) playersWithChanges++;
    totalSlotChanges += r.changeCount;
    for (const s of r.slots) if (s.status === "fill") emptySlotsFilled++;
  }
  const limitedUsed = limited.reduce((a, l) => a + l.assigned.length, 0);
  const limitedAvailable = limited.reduce((a, l) => a + l.rule.max, 0);
  const limitedSlotBlocked = limited.reduce(
    (a, l) => a + (l.assigned.length === 0 && l.eligiblePlayers.length > 0 ? l.rule.max : 0),
    0,
  );

  return {
    players: playerRecs,
    limited,
    activeXf: { offense: offXf.active, defense: defXf.active },
    benchXf: { offense: offXf.bench, defense: defXf.bench },
    lockWarnings,
    summary: {
      totalPlayers: playerRecs.length,
      playersWithChanges,
      totalSlotChanges,
      emptySlotsFilled,
      limitedUsed,
      limitedAvailable,
      limitedSlotBlocked,
      currentViolations: input.violations.length,
    },
  };
}
