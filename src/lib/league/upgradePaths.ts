// Pure, client-safe upgrade path planner for Madden 27 Franchise abilities.
// Maps each recommended ability's next-tier rating shortfalls to:
// 1) The best Madden Franchise XP archetype bucket(s) (derived from Madden Tools / archetypes.json)
// 2) League Store attribute purchases for physical / rare-roll stats (SPD, ACC, AGI, COD, STR, STA, JMP, TGH)
//    or ratings outside the player's position XP buckets.

import type { PlannerControls, PlayerRecommendation, RatingGap, TeamRecommendation, TierName } from "./abilityRecommender";
import { storyAdditions, type BoostTip } from "./abilityStory";

export type XpBucket = {
  name: string;
  /** Featured ratings reliably upgraded when spending Madden Franchise XP in this bucket. */
  primary: string[];
  /** Physical / rare-roll ratings that occasionally tick up in this bucket (best targeted via Store). */
  rare?: string[];
};

export type UpgradeRoute = "madden" | "store" | "hybrid";

export type ClassifiedGap = RatingGap & {
  via: "madden" | "store";
  /** Madden XP buckets that reliably upgrade this rating for the player's position. */
  maddenBuckets: string[];
  /** Madden XP buckets that only rarely upgrade this physical rating (if any). */
  rareBuckets: string[];
};

export type AbilityUpgradeItem = {
  abilityKey: string;
  abilityTitle: string;
  currentTier: TierName;
  targetTier: TierName;
  /** The target tier's requirements are estimated. */
  estimated?: boolean;
  isLimited: boolean;
  route: UpgradeRoute;
  gaps: ClassifiedGap[];
  totalDelta: number;
  maxDelta: number;
  /** Best Madden XP bucket(s) covering the XP-trainable gaps of this specific ability. */
  maddenBuckets: string[];
  /** Store-recommended gaps for this ability (physical / rare / out-of-bucket ratings). */
  storeGaps: ClassifiedGap[];
  isQuickWin: boolean;
};

/** A small rating boost that would add an ability to the player's stack (see abilityStory.ts). */
export type UpgradeAddition = Omit<BoostTip, "gaps"> & {
  gaps: ClassifiedGap[];
  route: UpgradeRoute;
  /** Madden XP buckets that reliably train the needed ratings. */
  maddenBuckets: string[];
};

export type BucketRecommendation = {
  name: string;
  /** Short rating labels covered across this player's recommended ability upgrades (e.g. ["AWR", "FMV"]). */
  covers: string[];
  /** Ability titles helped by upgrading this Madden XP bucket. */
  helpsAbilities: string[];
  /** Full summary of what this Madden bucket generally upgrades (short labels). */
  usuallyUpgrades: string[];
};

export type StoreTarget = {
  key: string;
  label: string;
  short: string;
  have: number | null;
  minNeeded: number;
  maxNeeded: number;
  minDelta: number;
  maxDelta: number;
  rareBuckets: string[];
  unlocks: { abilityTitle: string; targetTier: TierName; estimated?: boolean; delta: number; min: number; isLimited: boolean }[];
};

export type PlayerUpgradePlan = {
  playerId: number;
  playerName: string;
  pos: string;
  side: "offense" | "defense" | "special";
  ovr: number;
  dev: 2 | 3;
  starter: boolean;
  /** Best overall route for this player's actionable upgrades. */
  route: UpgradeRoute;
  /** Best Madden XP bucket(s) ranked by how many needed ratings/abilities they cover. */
  maddenBuckets: BucketRecommendation[];
  /** Deduplicated League Store attribute purchases for physical/rare/out-of-bucket gaps. */
  storeTargets: StoreTarget[];
  /** Individual recommended abilities that can reach a higher tier. */
  abilities: AbilityUpgradeItem[];
  /** Abilities a small boost would add to the stack. Only filled when planTeamUpgrades is given the planner controls. */
  additions: UpgradeAddition[];
  /** Next locked ability slot if within 4 OVR (e.g. 93 OVR -> Slot 4 at 95 OVR). */
  nextSlotMilestone: { unlockOvr: number; ovrNeeded: number } | null;
  /** Smallest point delta to unlock at least one next-tier upgrade on this player. */
  minAbilityDelta: number;
  hasQuickWin: boolean;
  hasLimitedUpgrade: boolean;
  priorityScore: number;
};

/** Ratings that Madden Franchise XP buckets rarely (~1-5%) or never upgrade reliably — best targeted in a league store. */
export const STORE_PREFERRED_RATINGS = new Set<string>([
  "speedRating",
  "accelRating",
  "agilityRating",
  "changeOfDirectionRating",
  "strengthRating",
  "staminaRating",
  "toughRating",
  "jumpRating",
]);

const SHORT_LABEL: Record<string, string> = {
  accelRating: "ACC", agilityRating: "AGI", awareRating: "AWR", bCVRating: "BCV",
  blockShedRating: "BSH", breakSackRating: "BSK", breakTackleRating: "BTK", cITRating: "CIT",
  carryRating: "CAR", catchRating: "CTH", changeOfDirectionRating: "COD", finesseMovesRating: "FMV",
  hitPowerRating: "POW", impactBlockRating: "IBL", jukeMoveRating: "JKM", jumpRating: "JMP",
  leadBlockRating: "LBK", manCoverRating: "MCV", passBlockFinesseRating: "PBF",
  passBlockPowerRating: "PBP", passBlockRating: "PBK", playActionRating: "PAC",
  playRecRating: "PRC", powerMovesRating: "PMV", pressRating: "PRS", pursuitRating: "PUR",
  releaseRating: "RLS", routeRunDeepRating: "DRR", routeRunMedRating: "MRR",
  routeRunShortRating: "SRR", runBlockFinesseRating: "RBF", runBlockPowerRating: "RBP",
  runBlockRating: "RBK", specCatchRating: "SPC", speedRating: "SPD", spinMoveRating: "SPM",
  staminaRating: "STA", stiffArmRating: "SFA", strengthRating: "STR", tackleRating: "TAK",
  throwAccDeepRating: "TAD", throwAccMidRating: "TAM", throwAccShortRating: "TAS",
  throwOnRunRating: "TOR", throwPowerRating: "THP", throwUnderPressureRating: "TUP",
  toughRating: "TGH", truckRating: "TRK", zoneCoverRating: "ZCV",
};

/** Madden 27 Franchise XP upgrade archetype buckets per position group (key attributes from Madden Tools / archetypes.json). */
export const MADDEN_XP_BUCKETS: Record<string, XpBucket[]> = {
  QB: [
    { name: "Field General", primary: ["throwAccMidRating", "throwAccShortRating", "throwAccDeepRating", "throwUnderPressureRating", "playActionRating", "awareRating"] },
    { name: "Improviser", primary: ["throwOnRunRating", "throwUnderPressureRating", "throwAccDeepRating", "throwAccShortRating", "throwAccMidRating", "breakSackRating"], rare: ["agilityRating", "changeOfDirectionRating", "speedRating"] },
    { name: "Scrambler", primary: ["breakSackRating", "throwOnRunRating", "throwAccShortRating", "throwAccMidRating", "throwUnderPressureRating", "awareRating"], rare: ["speedRating", "accelRating", "agilityRating", "changeOfDirectionRating"] },
    { name: "Strong Arm", primary: ["throwPowerRating", "throwAccDeepRating", "throwAccMidRating", "throwUnderPressureRating", "playActionRating", "throwOnRunRating"] },
  ],
  HB: [
    { name: "Elusive Back", primary: ["spinMoveRating", "jukeMoveRating", "bCVRating", "awareRating", "carryRating"], rare: ["changeOfDirectionRating", "agilityRating", "speedRating", "accelRating"] },
    { name: "Power Back", primary: ["stiffArmRating", "truckRating", "breakTackleRating", "carryRating", "awareRating", "bCVRating"], rare: ["strengthRating"] },
    { name: "Receiving Back", primary: ["catchRating", "releaseRating", "routeRunShortRating", "jukeMoveRating", "spinMoveRating", "awareRating"], rare: ["accelRating", "changeOfDirectionRating"] },
  ],
  FB: [
    { name: "Blocking", primary: ["impactBlockRating", "leadBlockRating", "runBlockRating", "routeRunShortRating", "breakTackleRating", "awareRating"], rare: ["strengthRating"] },
    { name: "Utility", primary: ["catchRating", "carryRating", "routeRunShortRating", "impactBlockRating", "awareRating", "routeRunMedRating"] },
  ],
  WR: [
    { name: "Deep Threat", primary: ["routeRunDeepRating", "releaseRating", "specCatchRating", "catchRating", "routeRunMedRating", "awareRating"], rare: ["speedRating", "accelRating", "jumpRating"] },
    { name: "Physical", primary: ["cITRating", "specCatchRating", "releaseRating", "routeRunShortRating", "catchRating", "breakTackleRating"], rare: ["jumpRating", "strengthRating"] },
    { name: "Playmaker", primary: ["bCVRating", "jukeMoveRating", "breakTackleRating", "releaseRating", "specCatchRating", "catchRating", "routeRunMedRating"], rare: ["speedRating", "agilityRating", "changeOfDirectionRating"] },
    { name: "Slot", primary: ["routeRunShortRating", "cITRating", "catchRating", "routeRunMedRating", "awareRating", "releaseRating"], rare: ["agilityRating", "changeOfDirectionRating", "accelRating"] },
  ],
  TE: [
    { name: "Blocking", primary: ["runBlockRating", "impactBlockRating", "leadBlockRating", "runBlockFinesseRating", "runBlockPowerRating", "catchRating"], rare: ["strengthRating"] },
    { name: "Possession", primary: ["cITRating", "routeRunShortRating", "releaseRating", "routeRunMedRating", "specCatchRating", "breakTackleRating"] },
    { name: "Vertical Threat", primary: ["routeRunDeepRating", "routeRunMedRating", "releaseRating", "catchRating", "cITRating", "routeRunShortRating"], rare: ["speedRating", "jumpRating"] },
  ],
  OL: [
    { name: "Pass Protector", primary: ["passBlockRating", "passBlockFinesseRating", "passBlockPowerRating", "awareRating", "impactBlockRating"], rare: ["strengthRating"] },
    { name: "Power", primary: ["runBlockPowerRating", "passBlockPowerRating", "runBlockRating", "passBlockRating", "leadBlockRating", "impactBlockRating"], rare: ["strengthRating"] },
    { name: "Agile", primary: ["runBlockFinesseRating", "passBlockFinesseRating", "impactBlockRating", "passBlockRating", "awareRating", "leadBlockRating"], rare: ["agilityRating", "accelRating"] },
  ],
  EDGE: [
    { name: "Power Rusher", primary: ["powerMovesRating", "tackleRating", "pursuitRating", "playRecRating", "awareRating", "hitPowerRating"], rare: ["strengthRating"] },
    { name: "Run Stopper", primary: ["blockShedRating", "tackleRating", "playRecRating", "pursuitRating", "hitPowerRating", "powerMovesRating"], rare: ["strengthRating"] },
    { name: "Speed Rusher", primary: ["finesseMovesRating", "tackleRating", "pursuitRating", "awareRating", "playRecRating", "hitPowerRating"], rare: ["speedRating", "accelRating", "agilityRating"] },
  ],
  DT: [
    { name: "Nose Tackle", primary: ["blockShedRating", "tackleRating", "playRecRating", "pursuitRating", "hitPowerRating", "powerMovesRating"], rare: ["strengthRating"] },
    { name: "Power Rusher", primary: ["powerMovesRating", "tackleRating", "pursuitRating", "playRecRating", "awareRating", "hitPowerRating"], rare: ["strengthRating"] },
    { name: "Speed Rusher", primary: ["finesseMovesRating", "tackleRating", "pursuitRating", "awareRating", "playRecRating", "hitPowerRating"], rare: ["accelRating", "agilityRating"] },
  ],
  MIKE: [
    { name: "Field General", primary: ["playRecRating", "pursuitRating", "tackleRating", "hitPowerRating", "powerMovesRating", "awareRating"] },
    { name: "Pass Coverage", primary: ["zoneCoverRating", "manCoverRating", "tackleRating", "playRecRating", "pursuitRating", "awareRating"], rare: ["speedRating", "changeOfDirectionRating", "agilityRating"] },
    { name: "Run Stopper", primary: ["hitPowerRating", "pursuitRating", "tackleRating", "blockShedRating", "playRecRating", "awareRating"], rare: ["strengthRating"] },
  ],
  OLB: [
    { name: "Pass Coverage", primary: ["zoneCoverRating", "manCoverRating", "tackleRating", "playRecRating", "pursuitRating", "awareRating"], rare: ["speedRating", "changeOfDirectionRating", "agilityRating"] },
    { name: "Run Stopper", primary: ["hitPowerRating", "pursuitRating", "tackleRating", "blockShedRating", "playRecRating", "awareRating"], rare: ["strengthRating"] },
  ],
  CB: [
    { name: "Man", primary: ["manCoverRating", "pressRating", "awareRating", "tackleRating"], rare: ["jumpRating", "speedRating", "accelRating", "changeOfDirectionRating", "agilityRating"] },
    { name: "Slot", primary: ["manCoverRating", "playRecRating", "tackleRating", "zoneCoverRating", "pursuitRating", "awareRating"], rare: ["changeOfDirectionRating", "agilityRating"] },
    { name: "Zone", primary: ["zoneCoverRating", "pressRating", "playRecRating", "tackleRating", "awareRating", "manCoverRating"], rare: ["speedRating", "accelRating"] },
  ],
  S: [
    { name: "Hybrid", primary: ["manCoverRating", "pressRating", "playRecRating", "zoneCoverRating", "tackleRating", "pursuitRating"], rare: ["speedRating", "changeOfDirectionRating"] },
    { name: "Run Support", primary: ["playRecRating", "hitPowerRating", "tackleRating", "pursuitRating", "blockShedRating"], rare: ["strengthRating"] },
    { name: "Zone", primary: ["zoneCoverRating", "playRecRating", "pursuitRating", "awareRating", "tackleRating", "catchRating"], rare: ["speedRating", "jumpRating"] },
  ],
};

export function bucketGroupForPos(pos: string): string {
  if (pos === "LT" || pos === "RT" || pos === "LG" || pos === "RG" || pos === "C") return "OL";
  if (pos === "LEDG" || pos === "REDG" || pos === "LE" || pos === "RE") return "EDGE";
  if (pos === "WILL" || pos === "SAM" || pos === "LOLB" || pos === "ROLB") return "OLB";
  if (pos === "MIKE" || pos === "MLB") return "MIKE";
  if (pos === "FS" || pos === "SS") return "S";
  return pos;
}

export function xpBucketsForPos(pos: string): XpBucket[] {
  return MADDEN_XP_BUCKETS[bucketGroupForPos(pos)] || [];
}

function classifyGap(gap: RatingGap, buckets: XpBucket[]): ClassifiedGap {
  if (gap.key === "OVR") {
    return { ...gap, via: "madden", maddenBuckets: buckets.map((b) => b.name), rareBuckets: [] };
  }
  if (gap.key.startsWith("arch:")) {
    const archName = gap.key.slice(5);
    const exact = buckets.find((b) => b.name.toLowerCase() === archName.toLowerCase());
    return { ...gap, via: "madden", maddenBuckets: exact ? [exact.name] : [archName], rareBuckets: [] };
  }
  const primaryMatches = buckets.filter((b) => b.primary.includes(gap.key)).map((b) => b.name);
  const rareMatches = buckets.filter((b) => b.rare?.includes(gap.key)).map((b) => b.name);
  const isStore = STORE_PREFERRED_RATINGS.has(gap.key) || primaryMatches.length === 0;
  return {
    ...gap,
    via: isStore ? "store" : "madden",
    maddenBuckets: isStore ? [] : primaryMatches,
    rareBuckets: isStore ? [...rareMatches, ...primaryMatches] : [],
  };
}

function pickBestBuckets(
  items: AbilityUpgradeItem[],
  buckets: XpBucket[],
): BucketRecommendation[] {
  if (!buckets.length) return [];
  const scored: (BucketRecommendation & { score: number })[] = [];

  for (const b of buckets) {
    const covers = new Set<string>();
    const helps = new Set<string>();
    let score = 0;

    for (const item of items) {
      const maddenGaps = item.gaps.filter((g) => g.via === "madden" && g.maddenBuckets.includes(b.name));
      if (!maddenGaps.length) continue;
      helps.add(item.abilityTitle);
      const itemWeight = (item.isLimited ? 2.2 : 1.0) * (item.targetTier === "Gold" ? 1.25 : 1.0) * (item.isQuickWin ? 1.5 : 0.9);
      for (const g of maddenGaps) {
        covers.add(g.short);
        // Prefer buckets where the needed rating is earlier (higher weight) in the bucket's primary list
        const posIdx = b.primary.indexOf(g.key);
        const rankBonus = posIdx >= 0 ? Math.max(0.5, 1.3 - posIdx * 0.12) : 0.7;
        const closeness = 1 / Math.max(1, Math.min(g.delta, 10) * 0.35);
        score += itemWeight * rankBonus * closeness;
      }
    }

    if (covers.size > 0) {
      scored.push({
        name: b.name,
        covers: [...covers],
        helpsAbilities: [...helps],
        usuallyUpgrades: b.primary.map((k) => SHORT_LABEL[k] || k),
        score,
      });
    }
  }

  scored.sort((a, b) => b.covers.length - a.covers.length || b.helpsAbilities.length - a.helpsAbilities.length || b.score - a.score);

  // Greedy set cover: return top bucket, plus a 2nd bucket only if it covers at least one additional rating
  const picked: BucketRecommendation[] = [];
  const covered = new Set<string>();
  for (const s of scored) {
    const addsNew = s.covers.some((c) => !covered.has(c));
    if (picked.length === 0 || addsNew) {
      picked.push({ name: s.name, covers: s.covers, helpsAbilities: s.helpsAbilities, usuallyUpgrades: s.usuallyUpgrades });
      s.covers.forEach((c) => covered.add(c));
      if (picked.length >= 2) break;
    }
  }
  return picked;
}

/** The abilities the bucket, store and incentive summaries cover: those within 10 points, or all if none is. */
export function focusAbilities<A extends { totalDelta: number }>(abilities: A[]): A[] {
  const actionable = abilities.filter((a) => a.totalDelta <= 10);
  return actionable.length > 0 ? actionable : abilities;
}

function classifyAddition(tip: BoostTip, buckets: XpBucket[]): UpgradeAddition {
  const gaps = tip.gaps.map((g) => classifyGap(g, buckets));
  const hasMadden = gaps.some((g) => g.via === "madden");
  const hasStore = gaps.some((g) => g.via === "store");
  return {
    ...tip,
    gaps,
    route: hasMadden && hasStore ? "hybrid" : hasMadden ? "madden" : "store",
    maddenBuckets: [...new Set(gaps.flatMap((g) => g.maddenBuckets))].slice(0, 2),
  };
}

function buildPlayerUpgradePlan(rec: PlayerRecommendation, quickWinsOnly: boolean, additionTips: BoostTip[] = []): PlayerUpgradePlan | null {
  const p = rec.player;
  const buckets = xpBucketsForPos(p.pos);
  const allAbilities: AbilityUpgradeItem[] = [];

  for (const s of rec.slots) {
    const r = s.recommended;
    if (!r || !r.nextUpgrade || !r.nextUpgrade.missing.length) continue;
    const gaps = r.nextUpgrade.missing.map((g) => classifyGap(g, buckets));
    const totalDelta = gaps.reduce((a, g) => a + g.delta, 0);
    const maxDelta = Math.max(...gaps.map((g) => g.delta));
    const maddenGaps = gaps.filter((g) => g.via === "madden");
    const storeGaps = gaps.filter((g) => g.via === "store");
    const route: UpgradeRoute = maddenGaps.length > 0 && storeGaps.length > 0
      ? "hybrid"
      : maddenGaps.length > 0 ? "madden" : "store";
    const isLimited = Boolean(r.limitRuleId);
    const isQuickWin = totalDelta <= (isLimited ? 6 : 5) && maxDelta <= 4;

    // Best single/pair bucket names for this individual ability
    const abBucketNames = maddenGaps.length > 0
      ? [...new Set(
          buckets
            .map((b) => ({
              name: b.name,
              hits: maddenGaps.filter((g) => g.maddenBuckets.includes(b.name)).length,
              firstIdx: Math.min(...maddenGaps.map((g) => {
                const idx = b.primary.indexOf(g.key);
                return idx >= 0 ? idx : 99;
              })),
            }))
            .filter((x) => x.hits > 0)
            .sort((a, b) => b.hits - a.hits || a.firstIdx - b.firstIdx)
            .slice(0, 2)
            .map((x) => x.name),
        )]
      : [];

    allAbilities.push({
      abilityKey: r.key,
      abilityTitle: r.title,
      currentTier: r.tier,
      targetTier: r.nextUpgrade.tier,
      estimated: r.nextUpgrade.estimated,
      isLimited,
      route,
      gaps,
      totalDelta,
      maxDelta,
      maddenBuckets: abBucketNames,
      storeGaps,
      isQuickWin,
    });
  }

  const nextSlotMilestone = p.lockedOvrs.length > 0 && p.lockedOvrs[0] - p.ovr <= 4
    ? { unlockOvr: p.lockedOvrs[0], ovrNeeded: p.lockedOvrs[0] - p.ovr }
    : null;

  const abilities = quickWinsOnly ? allAbilities.filter((a) => a.isQuickWin) : allAbilities;
  const additions = additionTips.map((t) => classifyAddition(t, buckets));
  if (!abilities.length && !nextSlotMilestone && !additions.length) return null;

  abilities.sort((a, b) =>
    Number(b.isQuickWin) - Number(a.isQuickWin)
    || Number(b.isLimited) - Number(a.isLimited)
    || a.totalDelta - b.totalDelta
    || (b.targetTier === "Gold" ? 1 : 0) - (a.targetTier === "Gold" ? 1 : 0),
  );

  // Focus bucket/store synthesis on displayed abilities (or actionable <= 10 pts when showing all;
  // quick wins are all within 10, so the one rule covers both views)
  const focus = focusAbilities(abilities);

  const maddenBuckets = pickBestBuckets(focus, buckets);

  // Deduplicate Store targets across focus abilities
  const storeMap = new Map<string, StoreTarget>();
  for (const ab of focus) {
    for (const g of ab.storeGaps) {
      const existing = storeMap.get(g.key);
      const unlock = { abilityTitle: ab.abilityTitle, targetTier: ab.targetTier, estimated: ab.estimated, delta: g.delta, min: g.min, isLimited: ab.isLimited };
      if (!existing) {
        storeMap.set(g.key, {
          key: g.key,
          label: g.label,
          short: g.short,
          have: g.have,
          minNeeded: g.min,
          maxNeeded: g.min,
          minDelta: g.delta,
          maxDelta: g.delta,
          rareBuckets: g.rareBuckets,
          unlocks: [unlock],
        });
      } else {
        existing.minNeeded = Math.min(existing.minNeeded, g.min);
        existing.maxNeeded = Math.max(existing.maxNeeded, g.min);
        existing.minDelta = Math.min(existing.minDelta, g.delta);
        existing.maxDelta = Math.max(existing.maxDelta, g.delta);
        existing.unlocks.push(unlock);
      }
    }
  }
  const storeTargets = [...storeMap.values()].sort(
    (a, b) => a.minDelta - b.minDelta || b.unlocks.length - a.unlocks.length,
  );

  const hasMadden = maddenBuckets.length > 0 || (abilities.length === 0 && Boolean(nextSlotMilestone))
    || additions.some((a) => a.route !== "store");
  const hasStore = storeTargets.length > 0 || additions.some((a) => a.route !== "madden");
  const route: UpgradeRoute = hasMadden && hasStore ? "hybrid" : hasStore ? "store" : "madden";

  const minAbilityDelta = abilities.length > 0 ? Math.min(...abilities.map((a) => a.totalDelta)) : 99;
  const hasQuickWin = abilities.some((a) => a.isQuickWin);
  const hasLimitedUpgrade = focus.some((a) => a.isLimited);

  // Priority score: reward starters, quick wins, limited-ability upgrades, multi-ability unlocks, and close slot milestones
  let priorityScore = 0;
  if (p.starter) priorityScore += 25;
  if (hasQuickWin) priorityScore += 40;
  if (hasLimitedUpgrade) priorityScore += 25;
  if (minAbilityDelta <= 2) priorityScore += 30;
  else if (minAbilityDelta <= 4) priorityScore += 18;
  else if (minAbilityDelta <= 7) priorityScore += 8;
  // Reward multi-ability synergy from a single bucket or single store rating
  if (maddenBuckets[0]?.helpsAbilities.length >= 2) priorityScore += 16;
  if (storeTargets[0]?.unlocks.length >= 2) priorityScore += 16;
  if (nextSlotMilestone && nextSlotMilestone.ovrNeeded <= 2) priorityScore += 15;
  if (additions.length) priorityScore += 12;
  priorityScore += p.ovr * 0.2;

  return {
    playerId: p.id,
    playerName: p.name,
    pos: p.pos,
    side: p.side,
    ovr: p.ovr,
    dev: p.dev,
    starter: p.starter,
    route,
    maddenBuckets,
    storeTargets,
    abilities,
    additions,
    nextSlotMilestone,
    minAbilityDelta,
    hasQuickWin,
    hasLimitedUpgrade,
    priorityScore: Math.round(priorityScore * 10) / 10,
  };
}

/**
 * Per-player upgrade plans. Pass the planner `controls` to also list the small boosts that would add an
 * ability to a stack (each one is a re-solve of that player, so leave it out when the plan is not shown).
 */
export function planTeamUpgrades(rec: TeamRecommendation, quickWinsOnly = true, controls?: PlannerControls): PlayerUpgradePlan[] {
  const plans: PlayerUpgradePlan[] = [];
  for (const pr of rec.players) {
    const plan = buildPlayerUpgradePlan(pr, quickWinsOnly, controls ? storyAdditions(pr, rec, controls) : []);
    if (plan) plans.push(plan);
  }
  plans.sort((a, b) => b.priorityScore - a.priorityScore || a.minAbilityDelta - b.minAbilityDelta || b.ovr - a.ovr);
  return plans;
}
