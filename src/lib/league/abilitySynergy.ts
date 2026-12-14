// Ability pair synergies for the Team Ability Stack Recommender (pure, client-safe).
//
// What we know (Madden 27, from ClutchTrait's tier text):
// - Pass rush points are gone. Every rush move now costs stamina.
// - Double Or Nothing (DoN): dominant wins at 2x (Bronze), 1.75x (Silver), 1.5x (Gold) the move's
//   stamina cost. It was trimmed in the Oct 21 patch (amount unpublished).
// - Extra Credit: moves cost slightly less (Bronze), less (Silver) or greatly less (Gold) stamina.
//   It shares the effect id BlockingDef_DefMoveStaminaScaler with DoN but pushes the OPPOSITE way,
//   so the two are a pair, not a redundant overlap.
// - Instant Rebate: successful sheds restore stamina (Silver and Gold also restore fatigue).
// - B.O.G.O.: a free move after performing one. Adrenaline Rush: sacks heal fatigue.
// - Pass Committed: rush wins on a correct pass guess, losses on a wrong one.
// - El Toro: better bull rush wins from MAX stamina. Unpredictable: shed wins are less likely to add
//   blocker resistance. Relentless (X-Factor): rush moves are free. Run Stopper: shed attempts are
//   free on run plays.
// - Pressure switches Pocket/Inside/Sideline/High Point/Lofting/Long Range/Red Zone/No-Look Deadeye
//   off, and Fearless resists pressure in the pocket. Roaming Deadeye is left out because the pocket
//   shuts it off.
//
// Only Double Or Nothing's partners (Instant Rebate, B.O.G.O.) carry numbers from earlier tuning.
// EA publishes no exact numbers for the rest, so every bonus size below is our own judgment.

export type SynergyRule = {
  a: string;
  b: string;
  /** Base bonus. Negative means the two work against each other (never tier or stamina scaled). */
  bonus: number;
  /** Replaces `bonus` on a DT. */
  dtBonus?: number;
  /** Shown on a's slot after "Pairs with <b>". */
  aWhy: string;
  /** Shown on b's slot after "Pairs with <a>". */
  bWhy: string;
  /** Stamina relief: scaled by the player's Stamina rating when the bonus is positive. */
  stamina?: boolean;
  /** "tier" (default): lower tier of the pair. "none": flat. "donExtraCredit": a is DoN, b is Extra Credit. */
  scale?: "tier" | "none" | "donExtraCredit";
  /** The rule does not count while this ability key is also in the stack. */
  unless?: string;
  /** Rules in the same group count once per stack (the strongest one). */
  group?: string;
  /** The two abilities share an effect id but pull in opposite directions (no overlap penalty). */
  opposite?: boolean;
};

const DEADEYE_KEYS = [
  "pocketdeadeye", "insidedeadeye", "sidelinedeadeye", "highpointdeadeye",
  "loftingdeadeye", "longrangedeadeye", "redzonedeadeye", "nolookdeadeye",
];

export const SYNERGY_RULES: readonly SynergyRule[] = [
  // Double Or Nothing: stamina relief and things that make a dominant win more likely
  { a: "doubleornothing", b: "instantrebate", bonus: 22, dtBonus: 34, stamina: true, scale: "none",
    aWhy: "its sheds refund the extra stamina cost", bWhy: "restores pass-rush stamina" },
  { a: "doubleornothing", b: "bogo", bonus: 8, dtBonus: 12, stamina: true, scale: "none", unless: "instantrebate",
    aWhy: "its free move softens the extra stamina cost", bWhy: "its free move softens the extra stamina cost" },
  { a: "doubleornothing", b: "extracredit", bonus: 16, stamina: true, scale: "donExtraCredit", opposite: true,
    aWhy: "cuts its extra stamina cost", bWhy: "cuts its extra stamina cost" },
  { a: "passcommitted", b: "doubleornothing", bonus: 10,
    aWhy: "correct guesses turn into bigger wins", bWhy: "correct guesses feed its upgraded wins" },
  { a: "edgethreat", b: "doubleornothing", bonus: 6,
    aWhy: "more dominant wins on edge moves", bWhy: "more dominant wins on edge moves" },
  { a: "edgethreatelite", b: "doubleornothing", bonus: 6,
    aWhy: "more dominant wins on edge moves", bWhy: "more dominant wins on edge moves" },
  { a: "interiorthreat", b: "doubleornothing", bonus: 6,
    aWhy: "more dominant wins on interior moves", bWhy: "more dominant wins on interior moves" },
  { a: "unpredictable", b: "doubleornothing", bonus: 6,
    aWhy: "dominant wins hold up against blocker resistance", bWhy: "dominant wins hold up against blocker resistance" },
  { a: "adrenalinerush", b: "doubleornothing", bonus: 5, stamina: true,
    aWhy: "sacks heal the fatigue its moves build up", bWhy: "sacks heal the fatigue it builds up" },
  { a: "relentless", b: "doubleornothing", bonus: 12, stamina: true,
    aWhy: "rush moves are free, so its cost disappears in the zone", bWhy: "its cost disappears while Relentless is active" },

  // Instant Rebate / Extra Credit / El Toro
  { a: "extracredit", b: "instantrebate", bonus: 8, stamina: true,
    aWhy: "cheaper moves plus stamina back on sheds", bWhy: "cheaper moves plus stamina back on sheds" },
  { a: "passcommitted", b: "instantrebate", bonus: 10,
    aWhy: "correct guesses lead to sheds that refund stamina", bWhy: "correct guesses lead to sheds that refund stamina" },
  { a: "unpredictable", b: "instantrebate", bonus: 6, stamina: true,
    aWhy: "less blocker resistance, so more sheds to refund stamina", bWhy: "less blocker resistance, so more sheds to refund stamina" },
  { a: "runstopper", b: "instantrebate", bonus: 6, stamina: true,
    aWhy: "free run sheds still refund stamina", bWhy: "free run sheds still refund stamina" },
  { a: "relentless", b: "eltoro", bonus: 8, stamina: true,
    aWhy: "free moves keep the full stamina it needs", bWhy: "free moves keep the full stamina it needs" },
  { a: "eltoro", b: "extracredit", bonus: 8, stamina: true,
    aWhy: "cheaper moves keep stamina high for bull rush wins", bWhy: "cheaper moves keep stamina high for bull rush wins" },
  { a: "eltoro", b: "instantrebate", bonus: 8, stamina: true,
    aWhy: "stamina back on sheds keeps it high for bull rush wins", bWhy: "stamina back on sheds keeps it high for bull rush wins" },
  { a: "eltoro", b: "doubleornothing", bonus: -10,
    aWhy: "it drains the full stamina bar El Toro needs", bWhy: "it drains the full stamina bar El Toro needs" },
  { a: "relentless", b: "extracredit", bonus: -8,
    aWhy: "redundant while Relentless is active", bWhy: "redundant while Relentless is active" },
  { a: "relentless", b: "bogo", bonus: -8,
    aWhy: "redundant while Relentless is active", bWhy: "redundant while Relentless is active" },

  // Run Stopper gives free shed attempts on runs; these make each one more likely to win big
  { a: "runstopper", b: "insidestuff", bonus: 6,
    aWhy: "free shed attempts plus better inside run sheds", bWhy: "free shed attempts plus better inside run sheds" },
  { a: "runstopper", b: "nooutsiders", bonus: 6,
    aWhy: "free shed attempts plus better outside run sheds", bWhy: "free shed attempts plus better outside run sheds" },

  // Skill moves refill stamina
  { a: "energizer", b: "evasive", bonus: 10, stamina: true,
    aWhy: "skill moves refill stamina", bWhy: "skill moves refill stamina" },
  { a: "energizer", b: "jukebox", bonus: 8, stamina: true,
    aWhy: "skill moves refill stamina", bWhy: "skill moves refill stamina" },
  { a: "energizer", b: "spincycle", bonus: 8, stamina: true,
    aWhy: "skill moves refill stamina", bWhy: "skill moves refill stamina" },

  // Fearless resists pressure in the pocket, which is what switches most Deadeyes off (counted once)
  ...DEADEYE_KEYS.map((k): SynergyRule => ({
    a: "fearless", b: k, bonus: 8, group: "fearless-deadeye",
    aWhy: "keeps its Deadeye on under pressure", bWhy: "stays on under pressure",
  })),
  { a: "protected", b: "pocketdeadeye", bonus: 6,
    aWhy: "a cleaner pocket keeps its Deadeye on", bWhy: "a cleaner pocket keeps it on" },

  // Coverage and blocking pairs
  { a: "allday", b: "toughnut", bonus: 6, aWhy: "both win the long block battle", bWhy: "both win the long block battle" },
  { a: "benchpress", b: "chuckout", bonus: 5, aWhy: "both tire out the receiver", bWhy: "both tire out the receiver" },
  { a: "menace", b: "benchpress", bonus: 4, aWhy: "both tire out the receiver", bWhy: "both tire out the receiver" },
  { a: "menace", b: "chuckout", bonus: 4, aWhy: "both tire out the receiver", bWhy: "both tire out the receiver" },
  { a: "grabngo", b: "slotomatic", bonus: 5, aWhy: "more yards after the catch from the slot", bWhy: "more yards after the catch from the slot" },
  { a: "balancebeam", b: "tank", bonus: 5, aWhy: "stays up through contact", bWhy: "stays up through contact" },
];

// ---------------- lookup (pre-indexed, O(1)) ----------------

export type SynergyEdge = {
  rule: SynergyRule;
  partner: string;
  /** True when the key this edge hangs off is rule.a. */
  isA: boolean;
};

const EDGES_BY_KEY = new Map<string, SynergyEdge[]>();
const PAIR_INDEX = new Map<string, Map<string, SynergyEdge>>();

function indexEdge(key: string, edge: SynergyEdge) {
  const list = EDGES_BY_KEY.get(key);
  if (list) list.push(edge);
  else EDGES_BY_KEY.set(key, [edge]);
  const row = PAIR_INDEX.get(key);
  if (row) row.set(edge.partner, edge);
  else PAIR_INDEX.set(key, new Map([[edge.partner, edge]]));
}

for (const rule of SYNERGY_RULES) {
  indexEdge(rule.a, { rule, partner: rule.b, isA: true });
  indexEdge(rule.b, { rule, partner: rule.a, isA: false });
}

const NO_EDGES: readonly SynergyEdge[] = [];

/** Every synergy rule an ability takes part in. */
export function synergyEdges(key: string): readonly SynergyEdge[] {
  return EDGES_BY_KEY.get(key) ?? NO_EDGES;
}

/** The rule between two abilities (either order), if any. */
export function synergyRule(x: string, y: string): SynergyRule | undefined {
  return PAIR_INDEX.get(x)?.get(y)?.rule;
}

/** True when two abilities share an effect id but work in opposite directions (Double Or Nothing / Extra Credit). */
export function hasOppositeEffects(x: string, y: string): boolean {
  return Boolean(synergyRule(x, y)?.opposite);
}

// ---------------- values ----------------

const TIER_SCALE: Record<string, number> = { Bronze: 0.6, Silver: 0.85, Gold: 1, Single: 1 };
const DON_EXTRA_CREDIT_MULT: Record<string, number> = { Bronze: 1.2, Silver: 1, Gold: 0.8, Single: 1 };

const tierScale = (tier: string | undefined) => (tier ? TIER_SCALE[tier] ?? 1 : 1);

/** A rusher who tires sooner gains more from stamina relief: clamp(1 + (88 - stamina) / 40, 0.75, 1.35). 1 when unknown. */
export function staminaReliefFactor(stamina: number | null | undefined): number {
  if (stamina == null || !Number.isFinite(stamina)) return 1;
  return Math.min(1.35, Math.max(0.75, 1 + (88 - stamina) / 40));
}

/** Points per Stamina rating point: 2 x the published extra move cost (100% / 75% / 50%). */
const DON_DRAIN_PER_POINT: Record<string, number> = { Bronze: 2, Silver: 1.5, Gold: 1 };

/**
 * Double Or Nothing is only recommended at 80+ Stamina: below that a player can only have it at Bronze
 * (2x cost), and most users don't rotate their line. Pins still allow it.
 */
export const DON_MIN_STAMINA = 80;
export function tiresTooFastForDon(key: string, stamina: number | null | undefined): boolean {
  return key === "doubleornothing" && stamina != null && stamina < DON_MIN_STAMINA;
}

/**
 * Double Or Nothing drains a low-stamina rusher fastest, so his Stamina rating moves its own value.
 * Kept steeper than the extra Instant Rebate credit in staminaReliefFactor: relief matters more to a
 * low-stamina holder, but must never make him a better holder than a high-stamina one.
 */
export function donStaminaAdjust(key: string, tier: string, stamina: number | null | undefined): number {
  if (key !== "doubleornothing" || stamina == null || !Number.isFinite(stamina)) return 0;
  return Math.min(10, Math.max(-14, stamina - 88)) * (DON_DRAIN_PER_POINT[tier] ?? 1);
}

function baseBonus(rule: SynergyRule, pos: string): number {
  return pos === "DT" && rule.dtBonus != null ? rule.dtBonus : rule.bonus;
}

/** Value of one pair. `tierA` / `tierB` are the tiers of rule.a / rule.b in the stack. */
export function synergyPairValue(
  rule: SynergyRule,
  tierA: string | undefined,
  tierB: string | undefined,
  pos: string,
  staminaFactor: number,
): number {
  const base = baseBonus(rule, pos);
  if (base <= 0) return base;
  let v = base;
  if (rule.scale === "donExtraCredit") {
    v *= (tierA ? DON_EXTRA_CREDIT_MULT[tierA] ?? 1 : 1) * tierScale(tierB);
  } else if (rule.scale !== "none") {
    v *= Math.min(tierScale(tierA), tierScale(tierB));
  }
  if (rule.stamina) v *= staminaFactor;
  return v;
}

/** Largest value a rule can reach for this player (best tiers). Used for admissible search bounds. */
export function synergyMaxValue(rule: SynergyRule, pos: string, staminaFactor: number): number {
  const base = baseBonus(rule, pos);
  if (base <= 0) return 0;
  let v = base;
  if (rule.scale === "donExtraCredit") v *= 1.2;
  if (rule.stamina) v *= staminaFactor;
  return v;
}

// ---------------- staying sharp when tired ----------------
// Mechanism from Preston Choate's data-mined College Football 27 pages (prestonchoate.dev); assumed, not
// confirmed, to carry over to Madden 27:
// - Full fatigue removes 40% of Awareness above 25, and a Cold player loses another 10.
// - At 70+ Awareness a rusher keeps trying moves after his are used up; at 80+ he also considers
//   attacking the blocker's other side. Both are on/off switches that read current Awareness.
// So restoring fatigue or composure is worth most to a rusher who clears a switch fresh but not tired.

const RUSHER_POS = new Set(["DT", "LEDG", "REDG"]);
const RUSHER_AWARENESS_SWITCHES = [70, 80];
/** Judgment, not an EA number. */
const SWITCH_BONUS = 3;
/** Abilities that restore fatigue or composure. Instant Rebate only restores fatigue from Silver up. */
const KEEPS_RUSHER_SHARP = new Set(["instantrebate", "adrenalinerush", "defensiverally", "mrbigstop"]);

/** Awareness at a given fatigue (0 fresh, 1 fully tired). */
export function tiredAwareness(awareness: number, fatigue: number): number {
  return awareness <= 25 ? awareness : awareness - 0.4 * fatigue * (awareness - 25);
}

/** Bonus for a fatigue/composure ability on a rusher who loses an Awareness switch once half tired. */
export function staysSharpBonus(key: string, tier: string, pos: string, awareness: number | null | undefined): number {
  if (awareness == null || !RUSHER_POS.has(pos) || !KEEPS_RUSHER_SHARP.has(key)) return 0;
  if (key === "instantrebate" && tier === "Bronze") return 0;
  const tired = tiredAwareness(awareness, 0.5);
  const lost = RUSHER_AWARENESS_SWITCHES.filter((g) => awareness >= g && tired < g).length;
  return lost * SWITCH_BONUS * tierScale(tier);
}

export type StackEntry = { key: string; tier?: string };

export type ActiveSynergy = {
  rule: SynergyRule;
  /** Indexes into the stack entries passed in (aIndex holds rule.a). */
  aIndex: number;
  bIndex: number;
  value: number;
};

/**
 * Every active pair in one player's stack. Groups count once (their strongest pair) and `unless`
 * rules drop out when the blocking ability is present.
 */
export function stackSynergies(entries: StackEntry[], pos: string, staminaFactor: number): ActiveSynergy[] {
  const out: ActiveSynergy[] = [];
  const n = entries.length;
  for (let i = 0; i < n; i++) {
    const row = PAIR_INDEX.get(entries[i].key);
    if (!row) continue;
    for (let j = i + 1; j < n; j++) {
      const edge = row.get(entries[j].key);
      if (!edge) continue;
      const { rule } = edge;
      if (rule.unless && entries.some((e) => e.key === rule.unless)) continue;
      const aIndex = edge.isA ? i : j;
      const bIndex = edge.isA ? j : i;
      const value = synergyPairValue(rule, entries[aIndex].tier, entries[bIndex].tier, pos, staminaFactor);
      if (value !== 0) out.push({ rule, aIndex, bIndex, value });
    }
  }
  if (!out.some((s) => s.rule.group)) return out;
  const best = new Map<string, ActiveSynergy>();
  for (const s of out) {
    const g = s.rule.group;
    if (!g) continue;
    const cur = best.get(g);
    if (!cur || s.value > cur.value) best.set(g, s);
  }
  return out.filter((s) => !s.rule.group || best.get(s.rule.group) === s);
}

/** Total synergy (positive minus penalties) for one player's stack. */
export function stackSynergyTotal(entries: StackEntry[], pos: string, staminaFactor: number): number {
  let total = 0;
  for (const s of stackSynergies(entries, pos, staminaFactor)) total += s.value;
  return total;
}
