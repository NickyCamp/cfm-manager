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
  Bronze: 4,
  Silver: 18,
  Gold: 36,
  Single: 28,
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

/** Blocking abilities that should stay on OL and never be auto-recommended on TEs (only Run Protector is allowed on TE). */
const TE_DISALLOWED_BLOCKING = new Set<string>([
  "allday", "matador", "passprotector", "screenprotector", "secureprotector",
  "edgeprotector", "postup", "nastystreak", "pullerelite", "lifeguard", "linchpin",
]);

/** Abilities that should never be automatically recommended regardless of tier (e.g. Persistent, Recuperation, Run Committed). */
const NEVER_RECOMMEND = new Set<string>(["persistent", "recuperation", "runcommitted"]);

/** Explicit meta weight boosts for high-impact abilities whose on-field value exceeds raw tier/count alone. */
const ABILITY_WEIGHT_BONUS: Record<string, number> = {
  menace: 16,         // forces catch-tackle knockouts across all coverage plays
  linchpin: 48,       // boosts run blocking across the entire 5-man offensive line
  defensiverally: 6,  // restores pass-rush points & composure for the entire DL on 3rd/4th down
  evasive: 10,        // combines Juke Box + Spin Cycle in one slot
  bruiser: 6,         // combines Arm Bar + Bulldozer in one slot
  humanjoystick: 48,  // eliminates speed/accel/COD movement penalties (elite even at Bronze)
};

/** Non-limited team-wide pre-snap/aura abilities that only need 1 holder on the roster. */
const TEAM_UNIQUE_NON_LIMITED = new Set<string>(["threatdetector", "defensiverally"]);

/** Limited abilities with questionable in-game effectiveness that should not be forced in Stage 1;
 *  they are only auto-suggested when unlocked at Gold tier replacing an empty or non-limited Bronze slot. */
const OPTIONAL_GOLD_ONLY_LIMITED = new Set<string>(["quickjump"]);

export function isRecommendedPositionAllowed(
  abilityKey: string,
  pos: string,
  triggers?: string[],
  slotCb?: boolean,
): boolean {
  if (NEVER_RECOMMEND.has(abilityKey)) return false;
  if (pos === "TE" && TE_DISALLOWED_BLOCKING.has(abilityKey)) return false;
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

/** Strict superset -> strictly redundant subset ability keys on the same player.
 *  The superset fires in a strict superset of situations with the exact same ClutchTrait
 *  effects, so equipping both on the same player wastes a slot. */
const STRICT_SUPERSETS: Record<string, ReadonlySet<string>> = {
  onestepahead: new Set(["insideshade", "outsideshade"]),
  deepzoneko: new Set(["deepinzoneko", "deepoutzoneko"]),
  deepelite: new Set(["deepinelite", "deepoutelite"]),
  midelite: new Set(["midinelite", "midoutelite"]),
  shortelite: new Set(["shortinelite", "shortoutelite"]),
  secureprotector: new Set(["passprotector", "runprotector"]),
  evasive: new Set(["jukebox", "spincycle"]),
  bruiser: new Set(["armbar", "bulldozer"]),
  humanjoystick: new Set(["grabngo"]),
};

export function isStrictSuperset(supKey: string, subKey: string): boolean {
  return Boolean(STRICT_SUPERSETS[supKey]?.has(subKey));
}

function isStrictSupersetPair(aKey: string, bKey: string): boolean {
  return isStrictSuperset(aKey, bKey) || isStrictSuperset(bKey, aKey);
}

/** True when two abilities trigger in mutually exclusive areas/situations (e.g. Inside vs Outside,
 *  InThePocket vs OnTheRun, Zone vs Man, Inside vs Outside Run, Pass vs Run play, Deep vs Mid vs Short/Flat),
 *  so sharing an effect is complementary coverage rather than redundant overlap. */
function complementaryTriggers(a: CandidateAbility, b: CandidateAbility): boolean {
  // Strict supersets (e.g. Deep Zone KO + Deep Out Zone KO, One Step Ahead + Inside Shade,
  // Deep Elite + Deep In Elite, Secure Protector + Pass Protector) are never complementary.
  if (isStrictSupersetPair(a.key, b.key)) return false;

  const ta = new Set(a.triggers), tb = new Set(b.triggers);
  const disjointPairs: [string, string][] = [
    ["IsThrowTargetInsideNumbers", "IsThrowTargetOutsideHashmarks"],
    ["InThePocket", "OnTheRun"],
    ["IsPass19+YardsFromLOS", "IsPassBetween9And21YardsFromLOS"],
    ["IsInZoneDefense", "IsInManDefense"],
    ["IsInsideRun", "IsOutsideRun"],
    ["IsPassPlay", "IsRunPlay"],
  ];
  for (const [x, y] of disjointPairs) {
    if ((ta.has(x) && tb.has(y)) || (ta.has(y) && tb.has(x))) return true;
  }
  // Complementary directional/depth pairs by name when ClutchTrait triggers are abbreviated
  // (e.g. Short In vs Short Out, Inside vs Sideline, Flat Zone KO vs Deep Zone KO).
  const pairTokens: [RegExp, RegExp][] = [
    [/\b(short|flat)\b/i, /\b(mid|medium|deep)\b/i],
    [/\b(mid|medium)\b/i, /\bdeep\b/i],
    [/\bin\b|\binside\b/i, /\bout\b|\boutside\b|\bsideline\b/i],
  ];
  for (const [rx, ry] of pairTokens) {
    if ((rx.test(a.title) && ry.test(b.title)) || (ry.test(a.title) && rx.test(b.title))) return true;
  }
  return false;
}

function trueOverlap(a: CandidateAbility, b: CandidateAbility): { shared: number; ratio: number } {
  // X-Factors occupy Slot 0 and only activate in the Zone rather than competing with always-on Superstar slots.
  if (a.kind === "X-Factor" || b.kind === "X-Factor") return { shared: 0, ratio: 0 };
  if (complementaryTriggers(a, b)) return { shared: 0, ratio: 0 };
  const r = effectOverlapRatio(a.effects, b.effects);
  if (isStrictSupersetPair(a.key, b.key)) {
    return { shared: Math.max(1, r.shared), ratio: Math.max(1, r.ratio) };
  }
  return r;
}

function overlapPenalty(a: CandidateAbility, b: CandidateAbility): number {
  if (isStrictSupersetPair(a.key, b.key)) return 65;
  const { shared, ratio } = trueOverlap(a, b);
  if (!shared) return 0;
  return Math.min(15, Math.round(9 * ratio + 2 * Math.min(shared, 3)));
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
  // League top statistical leaders signal (0..36) — primary Madden meta driver
  score += c.statScore * 0.36;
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
  if (c.limitRuleId && !OPTIONAL_GOLD_ONLY_LIMITED.has(c.key)) score += 11;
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
    const n = items.length;
    let total = 0;
    let hasDonInStack = false;
    let hasIrInStack = false;
    let hasBogoInStack = false;

    const partialAdj: number[][] = Array.from({ length: n }, () => []);
    const partialPen: number[][] = Array.from({ length: n }, () => new Array<number>(n).fill(0));
    const compPair: boolean[][] = Array.from({ length: n }, () => new Array<boolean>(n).fill(false));

    for (let i = 0; i < n; i++) {
      const k = items[i].c.key;
      if (k === "doubleornothing") hasDonInStack = true;
      else if (k === "instantrebate") hasIrInStack = true;
      else if (k === "bogo") hasBogoInStack = true;
      total += items[i].base;
      for (let j = i + 1; j < n; j++) {
        if (isStrictSupersetPair(items[i].c.key, items[j].c.key)) {
          total -= 65;
        } else {
          const pen = overlapPenalty(items[i].c, items[j].c);
          if (pen > 0) {
            partialAdj[i].push(j);
            partialAdj[j].push(i);
            partialPen[i][j] = pen;
            partialPen[j][i] = pen;
          } else {
            const comp = complementaryTriggers(items[i].c, items[j].c);
            compPair[i][j] = comp;
            compPair[j][i] = comp;
          }
        }
      }
    }

    // Score non-superset partial overlaps per connected component using the worst single-snap
    // overlap (subset of abilities in the component with no complementary triggers between them),
    // so e.g. Red Zone Threat overlapping 3 mutually exclusive route elites isn't triple-counted.
    const seen = new Array<boolean>(n).fill(false);
    for (let start = 0; start < n; start++) {
      if (seen[start] || partialAdj[start].length === 0) continue;
      const comp: number[] = [];
      const stack = [start];
      seen[start] = true;
      while (stack.length) {
        const u = stack.pop()!;
        comp.push(u);
        for (const v of partialAdj[u]) {
          if (!seen[v]) {
            seen[v] = true;
            stack.push(v);
          }
        }
      }
      const m = comp.length;
      let maxSnapPen = 0;
      for (let mask = 3; mask < (1 << m); mask++) {
        if ((mask & (mask - 1)) === 0) continue; // need >= 2 abilities
        let validSnap = true;
        let snapPen = 0;
        for (let a = 0; a < m && validSnap; a++) {
          if (!(mask & (1 << a))) continue;
          for (let b = a + 1; b < m; b++) {
            if (!(mask & (1 << b))) continue;
            if (compPair[comp[a]][comp[b]]) { validSnap = false; break; }
            snapPen += partialPen[comp[a]][comp[b]];
          }
        }
        if (validSnap && snapPen > maxSnapPen) maxSnapPen = snapPen;
      }
      total -= maxSnapPen;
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
    // Skip questionable optional limited abilities (e.g. Quick Jump) in Stage 1 so they never
    // displace strong non-limited abilities; Stage 3d places them only at Gold over a Bronze/empty slot.
    if (rule.keys.every((k) => OPTIONAL_GOLD_ONLY_LIMITED.has(k))) continue;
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

  // 2b. Stage 1b — Split overlapping limited abilities across different eligible teammates.
  //     Stage 1's linear min-cost flow maximizes total limited abilities deployed, but can place
  //     overlapping limited pairs on the same player (e.g. One Step Ahead + Inside/Outside Shade,
  //     Deep Zone KO + Deep Out/In Zone KO, Route Technician + Short/Mid/Deep Elite).
  //     Reassign or 1-swap overlapping limited abilities to other eligible teammates while keeping
  //     the exact same total count deployed. If a strict subset (e.g. Deep Out Zone KO alongside
  //     Deep Zone KO, or Inside Shade alongside One Step Ahead) still has no other eligible holder,
  //     drop the redundant subset rather than wasting a slot on the superset holder.
  const canFitLimitedKeys = (p: RecommenderPlayer, keys: Iterable<string>): boolean => {
    const fixed = fixedByPlayer.get(p.id) || new Map<number, string>();
    const lockedKeys = new Set(fixed.values());
    const cMap = playerByCandKey.get(p.id)!;
    const freeSlots = p.slots.map((s) => s.n).filter((n) => !fixed.has(n));
    const req: CandidateAbility[] = [];
    for (const k of keys) {
      if (lockedKeys.has(k)) continue;
      const c = cMap.get(k);
      if (!c) return false;
      req.push(c);
    }
    if (req.length > freeSlots.length) return false;
    req.sort((a, b) =>
      freeSlots.filter((n) => Boolean(a.slotTiers[n])).length
      - freeSlots.filter((n) => Boolean(b.slotTiers[n])).length,
    );
    const used = new Set<number>();
    const dfsFit = (idx: number): boolean => {
      if (idx === req.length) return true;
      const c = req[idx];
      for (const n of freeSlots) {
        if (used.has(n) || !c.slotTiers[n]) continue;
        used.add(n);
        if (dfsFit(idx + 1)) return true;
        used.delete(n);
      }
      return false;
    };
    return dfsFit(0);
  };

  const playerHeldCands = (p: RecommenderPlayer, limKeys: Set<string>): CandidateAbility[] => {
    const cMap = playerByCandKey.get(p.id)!;
    const fixed = fixedByPlayer.get(p.id);
    const seen = new Set<string>();
    const out: CandidateAbility[] = [];
    for (const k of limKeys) {
      if (seen.has(k)) continue;
      seen.add(k);
      const c = cMap.get(k);
      if (c) out.push(c);
    }
    if (fixed) {
      for (const k of fixed.values()) {
        if (seen.has(k)) continue;
        seen.add(k);
        const c = cMap.get(k);
        if (c) out.push(c);
      }
    }
    return out;
  };

  const limitedOverlapCost = (p: RecommenderPlayer, limKeys: Set<string>): { strict: number; total: number } => {
    const held = playerHeldCands(p, limKeys);
    let strict = 0;
    let total = 0;
    for (let i = 0; i < held.length; i++) {
      for (let j = i + 1; j < held.length; j++) {
        if (isStrictSupersetPair(held[i].key, held[j].key)) {
          strict += 1;
          total += 100;
        } else {
          total += overlapPenalty(held[i], held[j]);
        }
      }
    }
    return { strict, total };
  };

  const bestRuleCandidateOnPlayer = (
    p: RecommenderPlayer,
    rule: LimitRuleInput,
    excludeKeys: Set<string>,
  ): { key: string; value: number; tierRank: number } | null => {
    const fixed = fixedByPlayer.get(p.id) || new Map<number, string>();
    const lockedKeys = new Set(fixed.values());
    const freeSlots = p.slots.map((s) => s.n).filter((n) => !fixed.has(n));
    let best: { key: string; value: number; tierRank: number } | null = null;
    for (const c of p.candidates) {
      if (c.limitRuleId !== rule.id) continue;
      if (lockedKeys.has(c.key) || excludeKeys.has(c.key)) continue;
      if (!isRecommendedPositionAllowed(c.key, p.pos, c.triggers, p.slotCb)) continue;
      for (const sn of freeSlots) {
        const st = c.slotTiers[sn];
        if (!st) continue;
        const lbRoleBonus = LURKER_KEYS.has(c.key) && LB_POS.has(p.pos) && p.starter ? 250 : 0;
        const val = candidateSlotScore(p, sn, c, controls) * p.priority + lbRoleBonus;
        const tr = TIER_RANK[st.tier] || 0;
        if (!best || val > best.value) best = { key: c.key, value: val, tierRank: tr };
      }
    }
    return best;
  };

  const singleKeyMeta = (p: RecommenderPlayer, key: string): { value: number; tierRank: number } => {
    const c = playerByCandKey.get(p.id)?.get(key);
    if (!c) return { value: 0, tierRank: 0 };
    const fixed = fixedByPlayer.get(p.id) || new Map<number, string>();
    let best = -Infinity;
    let bestTr = 0;
    for (const s of p.slots) {
      const st = c.slotTiers[s.n];
      if (fixed.has(s.n) || !st) continue;
      const lbRoleBonus = LURKER_KEYS.has(c.key) && LB_POS.has(p.pos) && p.starter ? 250 : 0;
      const val = candidateSlotScore(p, s.n, c, controls) * p.priority + lbRoleBonus;
      if (val > best) {
        best = val;
        bestTr = TIER_RANK[st.tier] || 0;
      }
    }
    return { value: Number.isFinite(best) ? best : 0, tierRank: bestTr };
  };

  for (let iter = 0; iter < 30; iter++) {
    type SplitAction = {
      strictDrop: number;
      netGain: number;
      totalDrop: number;
      scoreDelta: number;
      apply: () => void;
    };
    let bestAction: SplitAction | null = null;

    const betterAction = (a: SplitAction, b: SplitAction | null): boolean => {
      if (!b) return true;
      if (a.strictDrop !== b.strictDrop) return a.strictDrop > b.strictDrop;
      if (a.strictDrop > 0) {
        return a.scoreDelta !== b.scoreDelta ? a.scoreDelta > b.scoreDelta : a.totalDrop > b.totalDrop;
      }
      return a.netGain !== b.netGain ? a.netGain > b.netGain : a.scoreDelta > b.scoreDelta;
    };

    for (const p of input.players) {
      const pSet = assignedLimited.get(p.id)!;
      if (pSet.size === 0) continue;
      const pOv = limitedOverlapCost(p, pSet);
      if (pOv.total <= 0) continue;

      const pHeld = playerHeldCands(p, pSet);
      for (const k of pSet) {
        const ck = playerByCandKey.get(p.id)?.get(k);
        if (!ck || !ck.limitRuleId) continue;
        // Only try moving keys that actually participate in an overlap on `p`
        const hasOwnOv = pHeld.some((o) => o.key !== k && (isStrictSupersetPair(o.key, k) || overlapPenalty(o, ck) > 0));
        if (!hasOwnOv) continue;

        const rule = ruleById.get(ck.limitRuleId);
        if (!rule) continue;
        const pWithoutK = new Set(pSet);
        pWithoutK.delete(k);
        const pOvAfterRemove = limitedOverlapCost(p, pWithoutK);
        const metaPK = singleKeyMeta(p, k);

        for (const q of input.players) {
          if (q.id === p.id) continue;
          if (controls.startersOnlyLimited && !q.starter) continue;
          if (rule.perSide && q.side !== p.side) continue;

          const qSet = assignedLimited.get(q.id)!;
          // Skip if `q` already holds any ability from this same limited rule
          const qFixed = fixedByPlayer.get(q.id) || new Map<number, string>();
          const qHasRule = [...qSet, ...qFixed.values()].some((ek) => rule.keys.includes(ek));
          if (qHasRule) continue;

          const candOnQ = bestRuleCandidateOnPlayer(q, rule, qSet);
          if (!candOnQ) continue;
          const qOvBefore = limitedOverlapCost(q, qSet);

          // Option 1: Direct move `k` from `p` -> `candOnQ.key` on `q`
          const qWithK = new Set(qSet);
          qWithK.add(candOnQ.key);
          if (canFitLimitedKeys(q, qWithK)) {
            const qOvAfter = limitedOverlapCost(q, qWithK);
            const strictDrop = (pOv.strict + qOvBefore.strict) - (pOvAfterRemove.strict + qOvAfter.strict);
            const totalDrop = (pOv.total + qOvBefore.total) - (pOvAfterRemove.total + qOvAfter.total);
            const scoreDelta = candOnQ.value - metaPK.value;
            const netGain = scoreDelta + totalDrop * Math.max(p.priority, q.priority);
            // For non-superset partial overlaps (e.g. Route Technician + Short Elite), never
            // downgrade an ability's tier (e.g. Gold WR1 -> Bronze TE), never demote starter -> backup,
            // and only split when net team value actually improves.
            const allowedPartial = strictDrop > 0 || (
              (q.starter || !p.starter)
              && candOnQ.tierRank >= metaPK.tierRank
              && netGain > 0
            );
            if (totalDrop > 0 && strictDrop >= 0 && allowedPartial) {
              const action: SplitAction = {
                strictDrop,
                netGain,
                totalDrop,
                scoreDelta,
                apply: () => {
                  pSet.delete(k);
                  qSet.add(candOnQ.key);
                },
              };
              if (betterAction(action, bestAction)) bestAction = action;
            }
          }

          // Option 2: 2-way swap (`k` from `p` -> `q`, and `m` from `q` -> `p`) when `q`'s slots are tight
          for (const m of qSet) {
            const cm = playerByCandKey.get(q.id)?.get(m);
            if (!cm || !cm.limitRuleId) continue;
            const ruleM = ruleById.get(cm.limitRuleId);
            if (!ruleM) continue;
            if (ruleM.perSide && p.side !== q.side) continue;
            const pFixed = fixedByPlayer.get(p.id) || new Map<number, string>();
            const pHasRuleM = [...pWithoutK, ...pFixed.values()].some((ek) => ruleM.keys.includes(ek));
            if (pHasRuleM) continue;

            const candMOnP = bestRuleCandidateOnPlayer(p, ruleM, pWithoutK);
            if (!candMOnP) continue;

            const pSwapped = new Set(pWithoutK);
            pSwapped.add(candMOnP.key);
            const qSwapped = new Set(qSet);
            qSwapped.delete(m);
            qSwapped.add(candOnQ.key);
            if (!canFitLimitedKeys(p, pSwapped) || !canFitLimitedKeys(q, qSwapped)) continue;

            const pOvAfter = limitedOverlapCost(p, pSwapped);
            const qOvAfter = limitedOverlapCost(q, qSwapped);
            const strictDrop = (pOv.strict + qOvBefore.strict) - (pOvAfter.strict + qOvAfter.strict);
            const totalDrop = (pOv.total + qOvBefore.total) - (pOvAfter.total + qOvAfter.total);
            const metaQM = singleKeyMeta(q, m);
            const scoreDelta = (candOnQ.value + candMOnP.value) - (metaPK.value + metaQM.value);
            const netGain = scoreDelta + totalDrop * Math.max(p.priority, q.priority);
            const allowedPartial = strictDrop > 0 || (
              (q.starter || !p.starter)
              && candOnQ.tierRank >= metaPK.tierRank
              && candMOnP.tierRank >= metaQM.tierRank
              && netGain > 0
            );
            if (totalDrop > 0 && strictDrop >= 0 && allowedPartial) {
              const action: SplitAction = {
                strictDrop,
                netGain,
                totalDrop,
                scoreDelta,
                apply: () => {
                  pSet.delete(k);
                  pSet.add(candMOnP.key);
                  qSet.delete(m);
                  qSet.add(candOnQ.key);
                },
              };
              if (betterAction(action, bestAction)) bestAction = action;
            }
          }
        }
      }
    }

    if (!bestAction) break;
    bestAction.apply();
  }

  // Drop any auto-assigned strict subset still stuck on the exact same player as its strict
  // superset (when no other eligible teammate could take it), so we never waste a slot on a
  // 100%-redundant ability (e.g. Deep Out Zone KO alongside Deep Zone KO on the only eligible CB).
  const droppedRedundant = new Map<string, { playerName: string; supersetTitle: string }>();
  for (const p of input.players) {
    const pSet = assignedLimited.get(p.id)!;
    const heldAll = playerHeldCands(p, pSet);
    for (const k of [...pSet]) {
      const sup = heldAll.find((o) => o.key !== k && isStrictSuperset(o.key, k));
      if (!sup) continue;
      pSet.delete(k);
      const ck = playerByCandKey.get(p.id)?.get(k);
      const rule = ck?.limitRuleId ? ruleById.get(ck.limitRuleId) : null;
      if (rule) {
        const sk = quotaKey(rule, p.side);
        quotaUsed.set(sk, Math.max(0, (quotaUsed.get(sk) || 1) - 1));
        if (!droppedRedundant.has(sk)) {
          droppedRedundant.set(sk, { playerName: p.name, supersetTitle: sup.title });
        }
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

  const excludedByPlayer = new Map<number, Set<string>>();

  // 2b (post-Stage-2). A strong Gold non-limited ability beats a lower-tier (Silver/Bronze)
  //     limited ability on the same player. When that happens, drop the Silver/Bronze limited
  //     ability off `p` in favor of the Gold ability and reassign the limited rule to another
  //     eligible teammate with a weaker slot (if one exists without hurting a Gold/Human Joystick slot).
  const outscoredByGold = new Map<string, { playerName: string; abilityTitle: string; tier: TierName; replacementTitle: string }>();
  for (let iter = 0; iter < 30; iter++) {
    type GoldBump = {
      p: RecommenderPlayer;
      k: string;
      rule: LimitRuleInput;
      kTier: TierName;
      withoutK: PlayerAssignment;
      gain: number;
      repTitle: string;
    };
    let bestBump: GoldBump | null = null;

    for (const p of input.players) {
      const pSet = assignedLimited.get(p.id)!;
      if (pSet.size === 0) continue;
      const curAssign = currentAssign.get(p.id)!;
      const cMap = playerByCandKey.get(p.id)!;
      const fixed = fixedByPlayer.get(p.id) || new Map<number, string>();
      const ex = excludedByPlayer.get(p.id);

      for (const k of pSet) {
        const ck = cMap.get(k);
        if (!ck || !ck.limitRuleId) continue;
        const rule = ruleById.get(ck.limitRuleId);
        if (!rule) continue;

        let sn = -1;
        for (const [slotN, key] of curAssign.bySlot) {
          if (key === k) { sn = slotN; break; }
        }
        const kTier = sn >= 0 ? ck.slotTiers[sn]?.tier : undefined;
        if (!kTier || TIER_RANK[kTier] >= TIER_RANK.Gold) continue;
        if (LURKER_KEYS.has(k) && LB_POS.has(p.pos) && p.starter) continue;

        const pWithoutK = new Set(pSet);
        pWithoutK.delete(k);
        const withoutK = solvePlayerSlots(p, controls, fixed, pWithoutK, ex);
        const gain = withoutK.score - curAssign.score;
        if (gain <= 0) continue;

        const curKeys = new Set(curAssign.bySlot.values());
        const added: { slotN: number; key: string; tier: TierName }[] = [];
        for (const [addSlot, addKey] of withoutK.bySlot) {
          if (curKeys.has(addKey)) continue;
          const addCand = cMap.get(addKey);
          const addTier = addCand?.slotTiers[addSlot]?.tier;
          if (!addTier) continue;
          added.push({ slotN: addSlot, key: addKey, tier: addTier });
        }
        if (added.length === 0) continue;
        const repEntry = added.find((a) => a.tier === "Gold" || a.key === "humanjoystick");
        if (!repEntry) continue;

        const repTitle = cMap.get(repEntry.key)?.title || repEntry.key;
        if (!bestBump || gain > bestBump.gain) {
          bestBump = { p, k, rule, kTier, withoutK, gain, repTitle };
        }
      }
    }

    if (!bestBump) break;
    const { p, k, rule, kTier, withoutK, repTitle } = bestBump;
    assignedLimited.get(p.id)!.delete(k);
    currentAssign.set(p.id, withoutK);

    // Try reassigning `rule` to another eligible teammate with a weaker slot
    const sk = quotaKey(rule, p.side);
    type ReassignTarget = {
      q: RecommenderPlayer;
      qKey: string;
      qWith: PlayerAssignment;
      qIsGold: number;
      qStarter: number;
      qDelta: number;
      qPriority: number;
    };
    let bestTarget: ReassignTarget | null = null;

    for (const q of input.players) {
      if (q.id === p.id) continue;
      if (controls.startersOnlyLimited && !q.starter) continue;
      if (rule.perSide && q.side !== p.side) continue;

      const qSet = assignedLimited.get(q.id)!;
      const qFixed = fixedByPlayer.get(q.id) || new Map<number, string>();
      const qHasRule = [...qSet, ...qFixed.values()].some((ek) => rule.keys.includes(ek));
      if (qHasRule) continue;

      const candOnQ = bestRuleCandidateOnPlayer(q, rule, qSet);
      if (!candOnQ) continue;

      const qWithSet = new Set(qSet);
      qWithSet.add(candOnQ.key);
      if (!canFitLimitedKeys(q, qWithSet)) continue;
      if (playerHeldCands(q, qSet).some((o) => isStrictSupersetPair(o.key, candOnQ.key))) continue;

      const qWith = solvePlayerSlots(q, controls, qFixed, qWithSet, excludedByPlayer.get(q.id));
      const qWithKeys = new Set(qWith.bySlot.values());
      if (![...qWithSet].every((reqK) => qWithKeys.has(reqK))) continue;

      let qSlot = -1;
      for (const [sn, key] of qWith.bySlot) {
        if (key === candOnQ.key) { qSlot = sn; break; }
      }
      const qCand = playerByCandKey.get(q.id)?.get(candOnQ.key);
      const qTier = qSlot >= 0 ? qCand?.slotTiers[qSlot]?.tier : undefined;
      if (!qTier) continue;

      const qCur = currentAssign.get(q.id)!;
      const qMap = playerByCandKey.get(q.id)!;
      let displacedGoldOrHj = false;
      for (const [sn, prevKey] of qCur.bySlot) {
        if (qWithKeys.has(prevKey)) continue;
        const prevTier = qMap.get(prevKey)?.slotTiers[sn]?.tier;
        if (prevTier === "Gold" || prevKey === "humanjoystick") {
          displacedGoldOrHj = true;
          break;
        }
      }

      const qDelta = qWith.score - qCur.score;
      const qIsGold = TIER_RANK[qTier] >= TIER_RANK.Gold ? 1 : 0;
      if (!qIsGold && (qDelta < 0 || displacedGoldOrHj)) continue;

      const candidate: ReassignTarget = {
        q,
        qKey: candOnQ.key,
        qWith,
        qIsGold,
        qStarter: q.starter ? 1 : 0,
        qDelta,
        qPriority: q.priority,
      };
      const isBetter = !bestTarget || (
        candidate.qIsGold !== bestTarget.qIsGold ? candidate.qIsGold > bestTarget.qIsGold
        : candidate.qStarter !== bestTarget.qStarter ? candidate.qStarter > bestTarget.qStarter
        : candidate.qDelta !== bestTarget.qDelta ? candidate.qDelta > bestTarget.qDelta
        : candidate.qPriority > bestTarget.qPriority
      );
      if (isBetter) bestTarget = candidate;
    }

    if (bestTarget) {
      assignedLimited.get(bestTarget.q.id)!.add(bestTarget.qKey);
      currentAssign.set(bestTarget.q.id, bestTarget.qWith);
    } else {
      quotaUsed.set(sk, Math.max(0, (quotaUsed.get(sk) || 1) - 1));
      if (!outscoredByGold.has(sk)) {
        outscoredByGold.set(sk, {
          playerName: p.name,
          abilityTitle: playerByCandKey.get(p.id)?.get(k)?.title || k,
          tier: kTier,
          replacementTitle: repTitle,
        });
      }
    }
  }

  // 3b. Deduplicate team-wide pre-snap abilities that only benefit one holder on the field
  //     (e.g. Threat Detector: only one OL or the QB needs it). Keep the best single holder
  //     (user-pinned if any; else starter > highest tier > largest net gain > OL over QB)
  //     and re-solve all other holders with that ability excluded.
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

  // 3c. Optional low-confidence limited abilities (e.g. Quick Jump): never forced in Stage 1,
  //     and only auto-suggested when unlocked at Gold tier replacing an empty slot or a weak
  //     non-limited Bronze ability (never displacing Silver/Gold or high-impact team auras).
  //     Runs before the Defensive Rally guarantee so if a DL can take Gold Quick Jump over a
  //     Bronze Defensive Rally and another starting DL can carry Defensive Rally, both fit cleanly.
  const DL_POS = new Set(["DT", "LEDG", "REDG"]);
  const canAnotherDlCarryDefensiveRally = (excludePlayerId: number): boolean =>
    input.players.some((other) => {
      if (other.id === excludePlayerId || !other.starter || !DL_POS.has(other.pos)) return false;
      const dr = playerByCandKey.get(other.id)?.get("defensiverally");
      if (!dr || dr.limitRuleId) return false;
      const fx = fixedByPlayer.get(other.id) || new Map();
      const rq = assignedLimited.get(other.id)!;
      if (rq.size >= other.slots.length - fx.size) return false;
      return other.slots.some((s) => !fx.has(s.n) && Boolean(dr.slotTiers[s.n]));
    });

  const OPTIONAL_PROTECTED_BRONZE = new Set<string>(["menace", "linchpin", "threatdetector", "humanjoystick"]);
  for (const rule of input.rules) {
    if (!rule.keys.every((k) => OPTIONAL_GOLD_ONLY_LIMITED.has(k))) continue;
    const scopes: ("offense" | "defense" | "roster")[] = rule.perSide ? ["offense", "defense"] : ["roster"];
    for (const scope of scopes) {
      const sk = scope === "roster" ? rule.id : `${rule.id}:${scope}`;
      let rem = Math.max(0, rule.max - (quotaUsed.get(sk) || 0));
      while (rem > 0) {
        let bestPick: {
          p: RecommenderPlayer;
          key: string;
          assign: PlayerAssignment;
          starter: number;
          emptyFill: number;
          displacedScore: number;
          priority: number;
        } | null = null;

        for (const p of input.players) {
          if (controls.startersOnlyLimited && !p.starter) continue;
          if (scope !== "roster" && p.side !== scope) continue;
          const fixed = fixedByPlayer.get(p.id) || new Map<number, string>();
          const req = assignedLimited.get(p.id)!;
          const alreadyHasRule = [...req, ...fixed.values()].some((k) => rule.keys.includes(k));
          if (alreadyHasRule) continue;

          const curAssign = currentAssign.get(p.id)!;
          const cMap = playerByCandKey.get(p.id)!;
          const freeSlots = p.slots.map((s) => s.n).filter((n) => !fixed.has(n));
          const hasDoN = [...curAssign.bySlot.values()].includes("doubleornothing");
          const otherDlDr = canAnotherDlCarryDefensiveRally(p.id);

          for (const ruleKey of rule.keys) {
            const qjCand = cMap.get(ruleKey);
            if (!qjCand || !isRecommendedPositionAllowed(qjCand.key, p.pos, qjCand.triggers, p.slotCb)) continue;
            const hasGoldSlot = freeSlots.some((sn) => qjCand.slotTiers[sn]?.tier === "Gold");
            if (!hasGoldSlot) continue;

            const trialReq = new Set(req);
            trialReq.add(qjCand.key);
            const trial = solvePlayerSlots(p, controls, fixed, trialReq, excludedByPlayer.get(p.id));
            const trialKeys = new Set(trial.bySlot.values());
            if (!trialKeys.has(qjCand.key)) continue;
            if (![...req].every((k) => trialKeys.has(k))) continue;

            // Verify Quick Jump landed in a Gold-tier slot (not Bronze/Silver)
            let qjSlot = -1;
            for (const [sn, k] of trial.bySlot) if (k === qjCand.key) { qjSlot = sn; break; }
            if (qjSlot < 0 || qjCand.slotTiers[qjSlot]?.tier !== "Gold") continue;

            // Check what was displaced from the player's previous stack: must be empty, a
            // non-protected Bronze ability (Bronze Defensive Rally only if another starting DL can
            // carry it), or a low-meta Silver filler significantly outscored by Gold Quick Jump.
            const qjScore = candidateSlotScore(p, qjSlot, qjCand, controls);
            const removed: { key: string; score: number }[] = [];
            let validDisplace = true;
            for (const [sn, prevKey] of curAssign.bySlot) {
              if (trialKeys.has(prevKey)) continue;
              const prevCand = cMap.get(prevKey);
              const prevTier = prevCand?.slotTiers[sn]?.tier;
              if (!prevCand || prevCand.limitRuleId) {
                validDisplace = false;
                break;
              }
              const prevScore = candidateSlotScore(p, sn, prevCand, controls);
              const isAllowedBronze = prevTier === "Bronze"
                && !OPTIONAL_PROTECTED_BRONZE.has(prevKey)
                && !(prevKey === "defensiverally" && !otherDlDr)
                && !(hasDoN && prevKey === "instantrebate");
              const isAllowedWeakSilver = prevTier === "Silver"
                && prevCand.statScore < 40
                && qjScore - prevScore >= 15
                && !(hasDoN && prevKey === "instantrebate");
              if (!isAllowedBronze && !isAllowedWeakSilver) {
                validDisplace = false;
                break;
              }
              removed.push({ key: prevKey, score: prevScore });
            }
            if (!validDisplace) continue;

            const entry = {
              p,
              key: qjCand.key,
              assign: trial,
              starter: p.starter ? 1 : 0,
              emptyFill: removed.length === 0 ? 1 : 0,
              displacedScore: removed.reduce((a, x) => a + x.score, 0),
              priority: p.priority,
            };
            const isBetter = !bestPick || (
              entry.starter !== bestPick.starter ? entry.starter > bestPick.starter
              : entry.emptyFill !== bestPick.emptyFill ? entry.emptyFill > bestPick.emptyFill
              : entry.displacedScore !== bestPick.displacedScore ? entry.displacedScore < bestPick.displacedScore
              : entry.priority > bestPick.priority
            );
            if (isBetter) bestPick = entry;
          }
        }

        if (!bestPick) break;
        currentAssign.set(bestPick.p.id, bestPick.assign);
        assignedLimited.get(bestPick.p.id)!.add(bestPick.key);
        quotaUsed.set(sk, (quotaUsed.get(sk) || 0) + 1);
        rem--;
      }
    }
  }

  // 3d. Ensure at least one starting DL carries Defensive Rally whenever eligible in a free slot
  //     (refreshes pass-rush points & composure for the ENTIRE defensive line on 3rd/4th downs).
  //     Prefers higher tier (Gold > Silver > Bronze) and smallest opportunity cost to the carrier's stack.
  const hasAnyDefensiveRally = input.players.some((p) =>
    [...currentAssign.get(p.id)!.bySlot.values()].includes("defensiverally"),
  );
  if (!hasAnyDefensiveRally) {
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
      if (c.key === "humanjoystick") reasons.push("Eliminates speed/accel/COD movement penalties");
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
          } else if (rule.keys.every((k) => OPTIONAL_GOLD_ONLY_LIMITED.has(k))) {
            blockedReason = "Optional — only auto-suggested at Gold over a Bronze, empty, or low-meta Silver slot (pin to force)";
          } else if (droppedRedundant.has(sk)) {
            const info = droppedRedundant.get(sk)!;
            blockedReason = `Redundant — ${info.playerName} already holds ${info.supersetTitle}`;
          } else if (outscoredByGold.has(sk)) {
            const info = outscoredByGold.get(sk)!;
            blockedReason = `Outscored by Gold — ${info.playerName} prefers ${info.replacementTitle} over ${info.tier} ${info.abilityTitle} (pin to force)`;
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
    (a, l) => a + (
      l.assigned.length === 0
      && l.eligiblePlayers.length > 0
      && !l.rule.keys.every((k) => OPTIONAL_GOLD_ONLY_LIMITED.has(k))
      && !outscoredByGold.has(l.scopeKey)
        ? l.rule.max
        : 0
    ),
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
