// Ability stack recommender checks: run with `npm test` and in CI (.github/workflows/tests.yml).
// Pins down league ability rules (banned, conditional Bazooka, 1-per-roster limited, per-side
// Quick Jump / Acrobat, shared groups like Edge Threat / Edge Threat Elite), exact slot placement,
// ClutchTrait overlap penalties, user pin re-optimization, and top-3 active X-Factor selection.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  candidateSlotScore, lockKey, recommendTeamAbilities, scoreAbilityStack, solvePlayerSlots,
  isAutoPickAllowed,
  type CandidateAbility, type LimitRuleInput, type PlannerControls, type RecommenderPlayer, type TeamAbilityPlanInput, type TierName,
} from "../src/lib/league/abilityRecommender";
import { donStaminaAdjust, SYNERGY_RULES, stackSynergies, staminaReliefFactor, staysSharpBonus, synergyRule, tiredAwareness } from "../src/lib/league/abilitySynergy";
import { pickSlotReason } from "../src/lib/discord/abilityRec";
import { planTeamUpgrades } from "../src/lib/league/upgradePaths";
import { buildTeamAbilityPlanInput } from "../src/lib/league/abilityRecommenderData";
import { mergeSeasonStats } from "../src/lib/league/seasonStats";
import { bannedReasonForPlayer, DEFAULT_AUDIT_RULES, parseAbilityRules } from "../src/lib/league/audit";
import { eligibleAbilitySlots } from "../src/lib/league/abilities";
import { RATING_KEYS } from "../src/lib/league/ratings";
import type { LeagueData, Player } from "../src/lib/league/types";

const BASE_CONTROLS: PlannerControls = {
  offenseScheme: "balanced",
  defenseScheme: "balanced",
  locks: {},
  startersOnlyLimited: false,
};

function cand(o: Partial<CandidateAbility> & { key: string; title: string }): CandidateAbility {
  return {
    kind: "Superstar",
    ctUrl: null,
    slotTiers: { 1: { tier: "Gold", borderline: false }, 2: { tier: "Gold", borderline: false } },
    nextHint: null,
    triggers: [],
    effects: [],
    schemeTags: [],
    limitRuleId: null,
    statScore: 40,
    topLeaders: [],
    counterScore: 0,
    counters: [],
    leagueCount: 8,
    ...o,
  };
}

function player(o: Partial<RecommenderPlayer> & { id: number; name: string; pos: string; side: "offense" | "defense" }): RecommenderPlayer {
  return {
    cohort: o.pos,
    ovr: 90,
    dev: 2,
    jersey: 1,
    age: 25,
    starter: true,
    priority: 1.2,
    statLine: null,
    slots: [
      { n: 1, ovr: 75, title: "", key: "", tier: "" },
      { n: 2, ovr: 80, title: "", key: "", tier: "" },
    ],
    lockedOvrs: [],
    candidates: [],
    ...o,
  };
}

test("banned rules: Bazooka requires 96+ THP, Mind Reader always banned", () => {
  const { banned } = parseAbilityRules(DEFAULT_AUDIT_RULES.abilities);
  const mkPlayer = (thp: number): Player => ({
    id: 1, team: 1, first: "Test", last: "QB", pos: "QB", age: 24, ovr: 92, dev: 3, jersey: 1, yearsPro: 2,
    college: "Test", height: 75, weight: 220, draft: { round: 1, pick: 1, year: 2025 }, ps: false, ir: false, injury: 0,
    contract: { length: 4, yearsLeft: 3, salary: 1, bonus: 1, capHit: 1, releasePenalty: 1, releaseSavings: 0 },
    abilities: [],
    ratings: RATING_KEYS.map((k) => (k === "throwPowerRating" ? thp : 80)),
  });

  assert.ok(bannedReasonForPlayer(mkPlayer(94), "Bazooka", banned), "94 THP QB cannot have Bazooka");
  assert.equal(bannedReasonForPlayer(mkPlayer(96), "Bazooka", banned), null, "96 THP QB is allowed Bazooka");
  assert.ok(bannedReasonForPlayer(mkPlayer(99), "Mind Reader", banned), "Mind Reader is always banned");
  assert.ok(bannedReasonForPlayer(mkPlayer(99), "Omaha", banned), "Omaha is always banned");
});

test("limited rules: Edge Threat and Edge Threat Elite share 1 roster slot and go to highest-priority starter", () => {
  const rules: LimitRuleInput[] = [
    { id: "lim-et", label: "Edge Threat / Edge Threat Elite", keys: ["edgethreat", "edgethreatelite"], max: 1, perSide: false },
  ];
  const et = cand({ key: "edgethreat", title: "Edge Threat", limitRuleId: "lim-et", statScore: 95 });
  const ete = cand({ key: "edgethreatelite", title: "Edge Threat Elite", limitRuleId: "lim-et", statScore: 90 });
  const unp = cand({ key: "unpredictable", title: "Unpredictable", statScore: 50, effects: ["E_UNP"] });
  const up = cand({ key: "underpressure", title: "Under Pressure", statScore: 45, effects: ["E_UP"] });

  const input: TeamAbilityPlanInput = {
    slug: "test", teamAbbr: "CLE", teamName: "Cleveland Browns", seasonLabel: "2028 Week 9",
    hasRatings: true, rules, violations: [],
    players: [
      player({ id: 1, name: "Star Edge", pos: "LEDG", side: "defense", ovr: 95, priority: 1.6, candidates: [et, unp, up] }),
      player({ id: 2, name: "Edge Two", pos: "REDG", side: "defense", ovr: 86, priority: 1.0, candidates: [ete, et, unp, up] }),
    ],
  };

  const rec = recommendTeamAbilities(input, BASE_CONTROLS);
  const allLim = rec.players.flatMap((r) => r.slots.filter((s) => s.recommended?.limitRuleId === "lim-et"));
  assert.equal(allLim.length, 1, "only 1 Edge Threat / Edge Threat Elite allowed on roster");
  const starRec = rec.players.find((r) => r.player.id === 1)!;
  assert.ok(starRec.slots.some((s) => s.recommended?.key === "edgethreat"), "higher-priority starter gets Edge Threat");

  // Reassigning Edge Threat Elite via pin to Edge Two removes Edge Threat from Star Edge automatically
  const pinned = recommendTeamAbilities(input, {
    ...BASE_CONTROLS,
    locks: { [lockKey(2, 1)]: "edgethreatelite" },
  });
  const limAfter = pinned.players.flatMap((r) => r.slots.filter((s) => s.recommended?.limitRuleId === "lim-et"));
  assert.equal(limAfter.length, 1, "still only 1 limited pick after reassignment");
  assert.equal(pinned.players.find((r) => r.player.id === 1)!.slots.some((s) => s.recommended?.limitRuleId === "lim-et"), false);
  assert.equal(pinned.players.find((r) => r.player.id === 2)!.slots.some((s) => s.recommended?.key === "edgethreatelite"), true);
});

test("per-side limited rules: Quick Jump allows 1 on offense and 1 on defense (Gold over Bronze), never 2 on defense", () => {
  const rules: LimitRuleInput[] = [
    { id: "lim-qj", label: "Quick Jump", keys: ["quickjump"], max: 1, perSide: true },
  ];
  const bronzeSlots = { 1: { tier: "Bronze" as const, borderline: false }, 2: { tier: "Bronze" as const, borderline: false } };
  const qj = cand({ key: "quickjump", title: "Quick Jump", limitRuleId: "lim-qj", statScore: 95 });
  const alt1 = cand({ key: "alt1", title: "Alt One", statScore: 30, effects: ["E1"], slotTiers: bronzeSlots });
  const alt2 = cand({ key: "alt2", title: "Alt Two", statScore: 25, effects: ["E2"], slotTiers: bronzeSlots });

  const input: TeamAbilityPlanInput = {
    slug: "test", teamAbbr: "CLE", teamName: "Cleveland Browns", seasonLabel: "2028 Week 9",
    hasRatings: true, rules, violations: [],
    players: [
      player({ id: 1, name: "WR One", pos: "WR", side: "offense", priority: 1.5, candidates: [qj, alt1, alt2] }),
      player({ id: 2, name: "Edge One", pos: "LEDG", side: "defense", priority: 1.5, candidates: [qj, alt1, alt2] }),
      player({ id: 3, name: "Edge Two", pos: "REDG", side: "defense", priority: 1.1, candidates: [qj, alt1, alt2] }),
    ],
  };

  const rec = recommendTeamAbilities(input, BASE_CONTROLS);
  const offQj = rec.players.filter((r) => r.player.side === "offense").flatMap((r) => r.slots).filter((s) => s.recommended?.key === "quickjump");
  const defQj = rec.players.filter((r) => r.player.side === "defense").flatMap((r) => r.slots).filter((s) => s.recommended?.key === "quickjump");
  assert.equal(offQj.length, 1, "1 Quick Jump on offense");
  assert.equal(defQj.length, 1, "1 Quick Jump on defense (not 2)");
});

test("slot restrictions, overlap penalty vs complementary triggers, and banned slot fix", () => {
  const slot3Only = cand({
    key: "gunslinger", title: "Gunslinger", statScore: 100,
    slotTiers: { 3: { tier: "Gold", borderline: false } }, effects: ["Pass_Speed"],
  });
  const dupA = cand({ key: "dupa", title: "Rush A", statScore: 60, triggers: ["Same"], effects: ["E_SAME_1", "E_SAME_2"] });
  const dupB = cand({ key: "dupb", title: "Rush B", statScore: 59, triggers: ["Same"], effects: ["E_SAME_1", "E_SAME_2"] });
  const compC = cand({ key: "compc", title: "Distinct C", statScore: 55, triggers: ["Other"], effects: ["E_OTHER"] });

  const input: TeamAbilityPlanInput = {
    slug: "test", teamAbbr: "CLE", teamName: "Cleveland Browns", seasonLabel: "2028 Week 9",
    hasRatings: true, rules: [], violations: [],
    players: [
      player({
        id: 10, name: "Test QB", pos: "QB", side: "offense",
        slots: [
          { n: 1, ovr: 75, title: "Mind Reader", key: "mindreader", tier: "Bronze", banned: "Banned (Mind Reader)" },
          { n: 2, ovr: 80, title: "", key: "", tier: "" },
          { n: 3, ovr: 85, title: "", key: "", tier: "" },
        ],
        candidates: [slot3Only, dupA, dupB, compC].map((c) => c.key === "gunslinger" ? c : { ...c, slotTiers: { 1: { tier: "Gold", borderline: false }, 2: { tier: "Gold", borderline: false }, 3: { tier: "Gold", borderline: false } } }),
      }),
    ],
  };

  const rec = recommendTeamAbilities(input, BASE_CONTROLS);
  const p = rec.players[0];
  assert.equal(p.slots.find((s) => s.slotN === 3)?.recommended?.key, "gunslinger", "slot-3-only ability placed in slot 3");
  assert.equal(p.slots.find((s) => s.slotN === 1)?.status, "fix", "banned Mind Reader slot marked as fix");
  const keys = new Set(p.slots.map((s) => s.recommended?.key));
  assert.ok(keys.has("compc"), "non-overlapping Distinct C beats overlapping Rush B");
  assert.equal(p.overlaps.length, 0, "0 redundant overlaps in recommended stack");
});

test("top 3 active X-Factors per side when team has 4 XFs on defense", () => {
  const xf = cand({ key: "shutdown", title: "Shutdown", kind: "X-Factor", slotTiers: { 0: { tier: "Single", borderline: false } } });
  const ss = cand({ key: "menace", title: "Menace", slotTiers: { 1: { tier: "Gold", borderline: false } } });

  const mkXf = (id: number, ovr: number, priority: number) =>
    player({
      id, name: `XF ${id}`, pos: "CB", side: "defense", dev: 3, ovr, priority,
      slots: [
        { n: 0, ovr: 0, title: "Shutdown", key: "shutdown", tier: "X-Factor" },
        { n: 1, ovr: 75, title: "Menace", key: "menace", tier: "Gold" },
      ],
      candidates: [xf, ss],
    });

  const input: TeamAbilityPlanInput = {
    slug: "test", teamAbbr: "CHI", teamName: "Chicago Bears", seasonLabel: "2028 Week 10",
    hasRatings: true, rules: [], violations: [],
    players: [mkXf(1, 98, 1.8), mkXf(2, 96, 1.6), mkXf(3, 94, 1.4), mkXf(4, 82, 0.9)],
  };

  const rec = recommendTeamAbilities(input, BASE_CONTROLS);
  assert.equal(rec.activeXf.defense.length, 3);
  assert.equal(rec.benchXf.defense.length, 1);
  assert.equal(rec.benchXf.defense[0].player.id, 4);
});

test("prioritizes using all eligible limited abilities first, including Bronze limited and augmenting swaps", () => {
  const rules: LimitRuleInput[] = [
    { id: "lim-a", label: "Lurker / Lurk Artist", keys: ["lurker"], max: 1, perSide: false },
    { id: "lim-b", label: "One Step Ahead", keys: ["onestepahead"], max: 1, perSide: false },
  ];
  // Player 1 has 1 slot and qualifies for BOTH Lurker (Gold) and One Step Ahead (Bronze).
  // Player 2 has 1 slot and qualifies for Lurker (Bronze) and an unlimited Gold ability.
  // Prioritizing all limited abilities first should place One Step Ahead on Player 1 and Lurker on Player 2!
  const lurkerGold = cand({ key: "lurker", title: "Lurker", limitRuleId: "lim-a", statScore: 80, slotTiers: { 1: { tier: "Gold", borderline: false } } });
  const lurkerBronze = cand({ key: "lurker", title: "Lurker", limitRuleId: "lim-a", statScore: 20, slotTiers: { 1: { tier: "Bronze", borderline: false } } });
  const osaBronze = cand({ key: "onestepahead", title: "One Step Ahead", limitRuleId: "lim-b", statScore: 10, slotTiers: { 1: { tier: "Bronze", borderline: false } } });
  const unlimGold = cand({ key: "menace", title: "Menace", statScore: 30, slotTiers: { 1: { tier: "Bronze", borderline: false } } });

  const input: TeamAbilityPlanInput = {
    slug: "test", teamAbbr: "CHI", teamName: "Chicago Bears", seasonLabel: "2028 Week 10",
    hasRatings: true, rules, violations: [],
    players: [
      player({
        id: 1, name: "Corner One", pos: "CB", side: "defense", ovr: 93, priority: 1.5,
        slots: [{ n: 1, ovr: 75, title: "", key: "", tier: "" }],
        candidates: [lurkerGold, osaBronze, unlimGold],
      }),
      player({
        id: 2, name: "Corner Two", pos: "CB", side: "defense", ovr: 86, priority: 1.1,
        slots: [{ n: 1, ovr: 75, title: "", key: "", tier: "" }],
        candidates: [lurkerBronze, unlimGold],
      }),
    ],
  };

  const rec = recommendTeamAbilities(input, BASE_CONTROLS);
  assert.equal(rec.summary.limitedUsed, 2, "both limited abilities are deployed");
  assert.equal(rec.players.find((r) => r.player.id === 1)!.slots[0].recommended?.key, "onestepahead");
  assert.equal(rec.players.find((r) => r.player.id === 2)!.slots[0].recommended?.key, "lurker");
});

test("Route Technician is always assigned to a WR or TE, never an HB (even via augmenting swap or when HB is sole qualifier)", () => {
  const rules: LimitRuleInput[] = [
    { id: "lim-rt", label: "Route Technician", keys: ["routetechnician"], max: 1, perSide: false },
    { id: "lim-me", label: "Mid Elite", keys: ["midelite"], max: 1, perSide: false },
  ];
  const rtGold = cand({ key: "routetechnician", title: "Route Technician", limitRuleId: "lim-rt", statScore: 85, slotTiers: { 3: { tier: "Gold", borderline: false } } });
  const rtBronze = cand({ key: "routetechnician", title: "Route Technician", limitRuleId: "lim-rt", statScore: 30, slotTiers: { 3: { tier: "Bronze", borderline: false } } });
  const midBronze = cand({ key: "midelite", title: "Mid Elite", limitRuleId: "lim-me", statScore: 40, slotTiers: { 3: { tier: "Bronze", borderline: false } } });
  const juke = cand({ key: "jukebox", title: "Juke Box", statScore: 70, slotTiers: { 3: { tier: "Silver", borderline: false } } });

  // Case 1: WR qualifies for Route Technician (Gold) and Mid Elite (Bronze) in slot 3; HB qualifies for Route Technician (Bronze).
  // Augmenting swap must NOT move Route Technician onto the HB just to squeeze Mid Elite onto the WR.
  const withWr: TeamAbilityPlanInput = {
    slug: "test", teamAbbr: "CLE", teamName: "Cleveland Browns", seasonLabel: "2028 Week 9",
    hasRatings: true, rules, violations: [],
    players: [
      player({
        id: 1, name: "Star WR", pos: "WR", side: "offense", ovr: 94, priority: 1.5,
        slots: [{ n: 3, ovr: 85, title: "", key: "", tier: "" }],
        candidates: [rtGold, midBronze],
      }),
      player({
        id: 2, name: "Star HB", pos: "HB", side: "offense", ovr: 96, priority: 1.6,
        slots: [{ n: 3, ovr: 85, title: "", key: "", tier: "" }],
        candidates: [rtBronze, juke],
      }),
    ],
  };

  const recWr = recommendTeamAbilities(withWr, BASE_CONTROLS);
  assert.equal(recWr.players.find((r) => r.player.id === 1)!.slots[0].recommended?.key, "routetechnician");
  assert.equal(recWr.players.find((r) => r.player.id === 2)!.slots[0].recommended?.key, "jukebox");
  const rtBoard = recWr.limited.find((l) => l.rule.id === "lim-rt")!;
  assert.deepEqual(rtBoard.eligiblePlayers.map((e) => e.pos), ["WR"], "only WR/TE listed on limited board");

  // Case 2: Only an HB qualifies -> Route Technician is never auto-assigned to HB.
  const hbOnly: TeamAbilityPlanInput = {
    ...withWr,
    players: [
      player({
        id: 2, name: "Star HB", pos: "HB", side: "offense", ovr: 96, priority: 1.6,
        slots: [{ n: 3, ovr: 85, title: "", key: "", tier: "" }],
        candidates: [rtBronze, juke],
      }),
    ],
  };
  const recHbOnly = recommendTeamAbilities(hbOnly, BASE_CONTROLS);
  assert.equal(recHbOnly.players[0].slots[0].recommended?.key, "jukebox");
  assert.equal(recHbOnly.limited.some((l) => l.rule.id === "lim-rt"), false);

  // Case 3: TE qualifies -> TE receives Route Technician.
  const withTe: TeamAbilityPlanInput = {
    ...withWr,
    players: [
      player({
        id: 3, name: "Star TE", pos: "TE", side: "offense", ovr: 95, priority: 1.4,
        slots: [{ n: 3, ovr: 85, title: "", key: "", tier: "" }],
        candidates: [rtBronze],
      }),
      player({
        id: 2, name: "Star HB", pos: "HB", side: "offense", ovr: 96, priority: 1.6,
        slots: [{ n: 3, ovr: 85, title: "", key: "", tier: "" }],
        candidates: [rtBronze, juke],
      }),
    ],
  };
  const recTe = recommendTeamAbilities(withTe, BASE_CONTROLS);
  assert.equal(recTe.players.find((r) => r.player.id === 3)!.slots[0].recommended?.key, "routetechnician");
  assert.equal(recTe.players.find((r) => r.player.id === 2)!.slots[0].recommended?.key, "jukebox");
});

test("exact limited-first solver handles 2-hop chain swaps and reports true slot-blocked conflicts", () => {
  const rules: LimitRuleInput[] = [
    { id: "lim-1", label: "Deep Route KO", keys: ["deeprouteko"], max: 1, perSide: false },
    { id: "lim-2", label: "Inside Shade", keys: ["insideshade"], max: 1, perSide: false },
    { id: "lim-3", label: "Short Route KO", keys: ["shortrouteko"], max: 1, perSide: false },
    { id: "lim-4", label: "One Step Ahead", keys: ["onestepahead"], max: 1, perSide: false },
  ];
  // 2-hop chain:
  //   P1 (slot 3 only) qualifies for Inside Shade (high score) AND Deep Route KO + One Step Ahead (slot 3 only)
  //   P2 (slot 1 only) qualifies for Short Route KO (high score) AND Inside Shade
  //   P3 (slot 1 only) qualifies for Short Route KO ONLY
  // Optimal max-cardinality matching MUST place 3/4 limited abilities:
  //   P3 -> Short Route KO, P2 -> Inside Shade, P1 -> higher of Deep Route KO / One Step Ahead
  // And the 4th (losing Slot-3 ability on P1) is genuinely slot-blocked on P1 Slot 3!
  const drko = cand({ key: "deeprouteko", title: "Deep Route KO", limitRuleId: "lim-1", statScore: 80, slotTiers: { 3: { tier: "Bronze", borderline: false } } });
  const osa = cand({ key: "onestepahead", title: "One Step Ahead", limitRuleId: "lim-4", statScore: 60, slotTiers: { 3: { tier: "Bronze", borderline: false } } });
  const ish = cand({ key: "insideshade", title: "Inside Shade", limitRuleId: "lim-2", statScore: 95, slotTiers: { 1: { tier: "Gold", borderline: false }, 3: { tier: "Gold", borderline: false } } });
  const srko = cand({ key: "shortrouteko", title: "Short Route KO", limitRuleId: "lim-3", statScore: 90, slotTiers: { 1: { tier: "Gold", borderline: false } } });
  const filler = cand({ key: "menace", title: "Menace", statScore: 30, slotTiers: { 1: { tier: "Bronze", borderline: false }, 2: { tier: "Bronze", borderline: false }, 3: { tier: "Bronze", borderline: false } } });

  const input: TeamAbilityPlanInput = {
    slug: "test", teamAbbr: "CHI", teamName: "Chicago Bears", seasonLabel: "2028 Week 10",
    hasRatings: true, rules, violations: [],
    players: [
      player({
        id: 1, name: "Corner One", pos: "CB", side: "defense", ovr: 93, priority: 1.6,
        slots: [{ n: 3, ovr: 85, title: "", key: "", tier: "" }],
        lockedOvrs: [95],
        candidates: [ish, drko, osa, filler],
      }),
      player({
        id: 2, name: "Corner Two", pos: "CB", side: "defense", ovr: 90, priority: 1.4,
        slots: [{ n: 1, ovr: 75, title: "", key: "", tier: "" }],
        candidates: [srko, ish, filler],
      }),
      player({
        id: 3, name: "Corner Three", pos: "CB", side: "defense", ovr: 86, priority: 1.1,
        slots: [{ n: 1, ovr: 75, title: "", key: "", tier: "" }, { n: 2, ovr: 80, title: "", key: "", tier: "" }],
        candidates: [srko, filler],
      }),
    ],
  };

  const rec = recommendTeamAbilities(input, BASE_CONTROLS);
  assert.equal(rec.summary.limitedUsed, 3, "2-hop chain deploys all 3 deployable limited abilities");
  assert.equal(rec.summary.limitedSlotBlocked, 1, "exactly 1 limited ability is genuinely slot-blocked");
  assert.equal(rec.players.find((r) => r.player.id === 1)!.slots[0].recommended?.key, "deeprouteko");
  assert.equal(rec.players.find((r) => r.player.id === 2)!.slots[0].recommended?.key, "insideshade");
  const p3Keys = rec.players.find((r) => r.player.id === 3)!.slots.map((s) => s.recommended?.key);
  assert.ok(p3Keys.includes("shortrouteko"), "P3 receives Short Route KO");
  assert.ok(p3Keys.includes("menace"), "remaining open slot on P3 filled with best non-limited ability");

  const blocked = rec.limited.find((l) => l.rule.id === "lim-4")!;
  assert.equal(blocked.assigned.length, 0);
  assert.ok(blocked.blockedReason?.includes("Corner One"), "blockedReason names conflicting player");
  assert.ok(blocked.blockedReason?.includes("Deep Route KO"), "blockedReason names ability holding the slot");
  assert.ok(blocked.blockedReason?.includes("95 OVR"), "blockedReason notes locked next slot");
});

test("Threat Detector is assigned to at most one OL or QB on the roster", () => {
  const tdGold = cand({ key: "threatdetector", title: "Threat Detector", statScore: 80, slotTiers: { 1: { tier: "Gold", borderline: false } } });
  const tdBronze = cand({ key: "threatdetector", title: "Threat Detector", statScore: 80, slotTiers: { 1: { tier: "Bronze", borderline: false } } });
  const altOl = cand({ key: "postup", title: "Post Up", statScore: 40, slotTiers: { 1: { tier: "Bronze", borderline: false } } });
  const altQb = cand({ key: "fearless", title: "Fearless", statScore: 50, slotTiers: { 1: { tier: "Bronze", borderline: false } } });

  const input: TeamAbilityPlanInput = {
    slug: "test", teamAbbr: "CHI", teamName: "Chicago Bears", seasonLabel: "2028 Week 10",
    hasRatings: true, rules: [], violations: [],
    players: [
      player({ id: 1, name: "Center Gold", pos: "C", side: "offense", ovr: 94, slots: [{ n: 1, ovr: 75, title: "", key: "", tier: "" }], candidates: [tdGold, altOl] }),
      player({ id: 2, name: "Tackle Bronze", pos: "LT", side: "offense", ovr: 87, slots: [{ n: 1, ovr: 75, title: "", key: "", tier: "" }], candidates: [tdBronze, altOl] }),
      player({ id: 3, name: "Guard Bronze", pos: "RG", side: "offense", ovr: 85, slots: [{ n: 1, ovr: 75, title: "", key: "", tier: "" }], candidates: [tdBronze, altOl] }),
      player({ id: 4, name: "Quarterback", pos: "QB", side: "offense", ovr: 92, slots: [{ n: 1, ovr: 75, title: "", key: "", tier: "" }], candidates: [tdBronze, altQb] }),
    ],
  };

  const rec = recommendTeamAbilities(input, BASE_CONTROLS);
  const tdHolders = rec.players.filter((r) => r.slots.some((s) => s.recommended?.key === "threatdetector"));
  assert.equal(tdHolders.length, 1, "only 1 player on the offense gets Threat Detector");
  assert.equal(tdHolders[0].player.id, 1, "highest-tier starter OL keeps Threat Detector");
  assert.equal(rec.players.find((r) => r.player.id === 2)!.slots[0].recommended?.key, "postup");
  assert.equal(rec.players.find((r) => r.player.id === 3)!.slots[0].recommended?.key, "postup");
  assert.equal(rec.players.find((r) => r.player.id === 4)!.slots[0].recommended?.key, "fearless");

  // Pinning Threat Detector on the QB automatically removes it from all OL
  const qbPinned = recommendTeamAbilities(input, {
    ...BASE_CONTROLS,
    locks: { [lockKey(4, 1)]: "threatdetector" },
  });
  const tdAfter = qbPinned.players.filter((r) => r.slots.some((s) => s.recommended?.key === "threatdetector"));
  assert.equal(tdAfter.length, 1, "still only 1 Threat Detector when pinned on QB");
  assert.equal(tdAfter[0].player.id, 4, "QB holds pinned Threat Detector");
  assert.equal(qbPinned.players.find((r) => r.player.id === 1)!.slots[0].recommended?.key, "postup");
});

test("Persistent and Run Committed are never recommended (even at Gold) and Menace gets boosted knockout weight", () => {
  const persGold = cand({ key: "persistent", title: "Persistent", statScore: 95, leagueCount: 40, slotTiers: { 1: { tier: "Gold", borderline: false } } });
  const runCommGold = cand({ key: "runcommitted", title: "Run Committed", statScore: 95, leagueCount: 40, slotTiers: { 1: { tier: "Gold", borderline: false } } });
  const altBronze = cand({ key: "fearless", title: "Fearless", statScore: 15, leagueCount: 3, slotTiers: { 1: { tier: "Bronze", borderline: false } } });
  const defAltBronze = cand({ key: "securetackler", title: "Secure Tackler", statScore: 15, leagueCount: 3, slotTiers: { 1: { tier: "Bronze", borderline: false } } });

  const menaceBronze = cand({
    key: "menace", title: "Menace", statScore: 40, leagueCount: 10,
    effects: ["CatchingDef_ChancePerfectCatchTackleOutcome_Knockout", "Tackle_ElitePerfectCatchTackleAnims", "Tackle_FatigueTargetAfterPerfectCatchTackle"],
    slotTiers: { 1: { tier: "Bronze", borderline: false } },
  });
  const onTheBallSilver = cand({
    key: "ontheball", title: "On The Ball", statScore: 40, leagueCount: 10,
    effects: ["CatchingDef_Other"],
    slotTiers: { 1: { tier: "Silver", borderline: false } },
  });

  const input: TeamAbilityPlanInput = {
    slug: "test", teamAbbr: "CHI", teamName: "Chicago Bears", seasonLabel: "2028 Week 10",
    hasRatings: true, rules: [], violations: [],
    players: [
      player({
        id: 1, name: "Star QB", pos: "QB", side: "offense", ovr: 99,
        slots: [{ n: 1, ovr: 75, title: "Persistent", key: "persistent", tier: "Gold" }],
        candidates: [persGold, altBronze],
      }),
      player({
        id: 2, name: "Star CB", pos: "CB", side: "defense", ovr: 90,
        slots: [{ n: 1, ovr: 75, title: "", key: "", tier: "" }],
        candidates: [menaceBronze, onTheBallSilver],
      }),
      player({
        id: 3, name: "Star Edge", pos: "LEDG", side: "defense", ovr: 94,
        slots: [{ n: 1, ovr: 75, title: "Run Committed", key: "runcommitted", tier: "Gold" }],
        candidates: [runCommGold, defAltBronze],
      }),
    ],
  };

  const rec = recommendTeamAbilities(input, BASE_CONTROLS);
  assert.equal(rec.players.find((r) => r.player.id === 1)!.slots[0].recommended?.key, "fearless", "Gold Persistent is never recommended");
  const cbSlot = rec.players.find((r) => r.player.id === 2)!.slots[0].recommended!;
  assert.equal(cbSlot.key, "menace", "Menace beats comparable Silver filler due to knockout weight boost");
  assert.ok(cbSlot.reasons.includes("Forces catch-tackle knockouts"));
  assert.equal(rec.players.find((r) => r.player.id === 3)!.slots[0].recommended?.key, "securetackler", "Gold Run Committed is never recommended");
});

test("Interior Threat is only assigned to DTs, never LEDG or REDG", () => {
  const rules: LimitRuleInput[] = [
    { id: "lim-it", label: "Interior Threat", keys: ["interiorthreat"], max: 1, perSide: false },
  ];
  const itGold = cand({ key: "interiorthreat", title: "Interior Threat", limitRuleId: "lim-it", statScore: 90, slotTiers: { 3: { tier: "Gold", borderline: false } } });
  const itBronze = cand({ key: "interiorthreat", title: "Interior Threat", limitRuleId: "lim-it", statScore: 50, slotTiers: { 3: { tier: "Bronze", borderline: false } } });
  const unp = cand({ key: "unpredictable", title: "Unpredictable", statScore: 40, slotTiers: { 3: { tier: "Bronze", borderline: false } } });

  // Case 1: Only EDGE qualifies -> Interior Threat is NOT assigned and not on the limited board
  const edgeOnly: TeamAbilityPlanInput = {
    slug: "test", teamAbbr: "CLE", teamName: "Cleveland Browns", seasonLabel: "2028 Week 9",
    hasRatings: true, rules, violations: [],
    players: [
      player({ id: 1, name: "Star Edge", pos: "LEDG", side: "defense", ovr: 95, priority: 1.6, slots: [{ n: 3, ovr: 85, title: "", key: "", tier: "" }], candidates: [itGold, unp] }),
    ],
  };
  const recEdge = recommendTeamAbilities(edgeOnly, BASE_CONTROLS);
  assert.equal(recEdge.players[0].slots[0].recommended?.key, "unpredictable");
  assert.equal(recEdge.limited.some((l) => l.rule.id === "lim-it"), false);

  // Case 2: Both EDGE (Gold) and DT (Bronze) qualify -> DT receives Interior Threat
  const withDt: TeamAbilityPlanInput = {
    ...edgeOnly,
    players: [
      ...edgeOnly.players,
      player({ id: 2, name: "Nose Tackle", pos: "DT", side: "defense", ovr: 90, priority: 1.2, slots: [{ n: 3, ovr: 85, title: "", key: "", tier: "" }], candidates: [itBronze, unp] }),
    ],
  };
  const recDt = recommendTeamAbilities(withDt, BASE_CONTROLS);
  assert.equal(recDt.players.find((r) => r.player.id === 1)!.slots[0].recommended?.key, "unpredictable");
  assert.equal(recDt.players.find((r) => r.player.id === 2)!.slots[0].recommended?.key, "interiorthreat");
  assert.deepEqual(recDt.limited.find((l) => l.rule.id === "lim-it")!.eligiblePlayers.map((e) => e.pos), ["DT"]);
});

test("Man defense abilities (One Step Ahead, Route KOs, Bench Press, IsInManDefense) are only assigned to CBs, never FS/SS/LB", () => {
  const rules: LimitRuleInput[] = [
    { id: "lim-osa", label: "One Step Ahead", keys: ["onestepahead"], max: 1, perSide: false },
    { id: "lim-drko", label: "Deep Route KO", keys: ["deeprouteko"], max: 1, perSide: false },
    { id: "lim-mrko", label: "Medium Route KO", keys: ["mediumrouteko"], max: 1, perSide: false },
    { id: "lim-srko", label: "Short Route KO", keys: ["shortrouteko"], max: 1, perSide: false },
  ];
  const osaGold = cand({ key: "onestepahead", title: "One Step Ahead", limitRuleId: "lim-osa", triggers: ["IsInManDefense"], statScore: 90, slotTiers: { 3: { tier: "Gold", borderline: false } } });
  const drkoGold = cand({ key: "deeprouteko", title: "Deep Route KO", limitRuleId: "lim-drko", triggers: ["IsInManDefense"], statScore: 88, slotTiers: { 3: { tier: "Gold", borderline: false } } });
  const mrkoGold = cand({ key: "mediumrouteko", title: "Medium Route KO", limitRuleId: "lim-mrko", triggers: ["IsInManDefense"], statScore: 85, slotTiers: { 1: { tier: "Gold", borderline: false } } });
  const srkoGold = cand({ key: "shortrouteko", title: "Short Route KO", limitRuleId: "lim-srko", triggers: ["IsInManDefense"], statScore: 85, slotTiers: { 2: { tier: "Gold", borderline: false } } });
  const benchPressGold = cand({ key: "benchpress", title: "Bench Press", statScore: 85, slotTiers: { 1: { tier: "Gold", borderline: false } } });
  const customMan = cand({ key: "customman", title: "Custom Man", triggers: ["IsInManDefense"], statScore: 95, slotTiers: { 1: { tier: "Gold", borderline: false } } });
  const osaBronze = cand({ key: "onestepahead", title: "One Step Ahead", limitRuleId: "lim-osa", triggers: ["IsInManDefense"], statScore: 50, slotTiers: { 3: { tier: "Bronze", borderline: false } } });
  const menace = cand({ key: "menace", title: "Menace", statScore: 60, slotTiers: { 1: { tier: "Bronze", borderline: false }, 2: { tier: "Bronze", borderline: false }, 3: { tier: "Bronze", borderline: false } } });
  const secureTackler = cand({ key: "securetackler", title: "Secure Tackler", statScore: 50, slotTiers: { 1: { tier: "Bronze", borderline: false }, 2: { tier: "Bronze", borderline: false } } });

  // Case 1: Only FS/SS/MIKE qualify -> no man defense ability is assigned or listed on limited board
  const nonCbOnly: TeamAbilityPlanInput = {
    slug: "test", teamAbbr: "CHI", teamName: "Chicago Bears", seasonLabel: "2028 Week 10",
    hasRatings: true, rules, violations: [],
    players: [
      player({ id: 1, name: "Star FS", pos: "FS", side: "defense", ovr: 93, priority: 1.6, slots: [{ n: 1, ovr: 75, title: "", key: "", tier: "" }, { n: 3, ovr: 85, title: "", key: "", tier: "" }], candidates: [osaGold, drkoGold, benchPressGold, customMan, menace, secureTackler] }),
      player({ id: 2, name: "Star SS", pos: "SS", side: "defense", ovr: 91, priority: 1.5, slots: [{ n: 3, ovr: 85, title: "", key: "", tier: "" }], candidates: [osaGold, drkoGold, menace] }),
      player({ id: 3, name: "Star LB", pos: "MIKE", side: "defense", ovr: 90, priority: 1.4, slots: [{ n: 1, ovr: 75, title: "", key: "", tier: "" }, { n: 2, ovr: 80, title: "", key: "", tier: "" }], candidates: [mrkoGold, srkoGold, secureTackler] }),
    ],
  };
  const recNonCb = recommendTeamAbilities(nonCbOnly, BASE_CONTROLS);
  const manKeys = new Set(["onestepahead", "deeprouteko", "mediumrouteko", "shortrouteko", "benchpress", "customman"]);
  for (const pr of recNonCb.players) {
    for (const s of pr.slots) {
      assert.equal(manKeys.has(s.recommended?.key || ""), false, `${pr.player.pos} must not get ${s.recommended?.key}`);
    }
  }
  assert.equal(recNonCb.limited.length, 0, "no man-defense limited rules shown when only FS/SS/LB qualify");

  // Case 2: Both FS (Gold) and CB (Bronze) qualify -> CB receives One Step Ahead
  const withCb: TeamAbilityPlanInput = {
    ...nonCbOnly,
    players: [
      ...nonCbOnly.players,
      player({ id: 4, name: "Corner One", pos: "CB", side: "defense", ovr: 90, priority: 1.3, slots: [{ n: 3, ovr: 85, title: "", key: "", tier: "" }], candidates: [osaBronze, menace] }),
    ],
  };
  const recCb = recommendTeamAbilities(withCb, BASE_CONTROLS);
  assert.equal(recCb.players.find((r) => r.player.id === 4)!.slots[0].recommended?.key, "onestepahead");
  assert.deepEqual(recCb.limited.find((l) => l.rule.id === "lim-osa")!.eligiblePlayers.map((e) => e.pos), ["CB"]);
});

test("Flat Zone KO only goes to SS or slot CB (never FS, LB, or outside CB) and Recuperation is never recommended", () => {
  const rules: LimitRuleInput[] = [
    { id: "lim-fzko", label: "Flat Zone KO", keys: ["flatzoneko"], max: 1, perSide: false },
  ];
  const fzko = cand({ key: "flatzoneko", title: "Flat Zone KO", limitRuleId: "lim-fzko", statScore: 85, slotTiers: { 1: { tier: "Bronze", borderline: false } } });
  const recupGold = cand({ key: "recuperation", title: "Recuperation", statScore: 90, leagueCount: 30, slotTiers: { 1: { tier: "Gold", borderline: false } } });
  const menace = cand({ key: "menace", title: "Menace", statScore: 50, slotTiers: { 1: { tier: "Bronze", borderline: false } } });
  const st = cand({ key: "securetackler", title: "Secure Tackler", statScore: 40, slotTiers: { 1: { tier: "Bronze", borderline: false } } });

  // Case 1: Only FS, outside CB, and MIKE qualify -> Flat Zone KO is not assigned; Recuperation is never picked
  const nonSlot: TeamAbilityPlanInput = {
    slug: "test", teamAbbr: "CHI", teamName: "Chicago Bears", seasonLabel: "2028 Week 10",
    hasRatings: true, rules, violations: [],
    players: [
      player({ id: 1, name: "Free Safety", pos: "FS", side: "defense", ovr: 93, priority: 1.6, slots: [{ n: 1, ovr: 75, title: "", key: "", tier: "" }], candidates: [fzko, recupGold, menace] }),
      player({ id: 2, name: "Outside CB", pos: "CB", side: "defense", ovr: 91, priority: 1.5, slotCb: false, slots: [{ n: 1, ovr: 75, title: "", key: "", tier: "" }], candidates: [fzko, recupGold, menace] }),
      player({ id: 3, name: "Middle LB", pos: "MIKE", side: "defense", ovr: 90, priority: 1.4, slots: [{ n: 1, ovr: 75, title: "", key: "", tier: "" }], candidates: [fzko, recupGold, st] }),
    ],
  };
  const recNonSlot = recommendTeamAbilities(nonSlot, BASE_CONTROLS);
  assert.equal(recNonSlot.limited.length, 0, "Flat Zone KO not assigned to FS, outside CB, or MIKE");
  for (const pr of recNonSlot.players) {
    assert.notEqual(pr.slots[0].recommended?.key, "recuperation", "Recuperation is never recommended");
  }

  // Case 2: SS qualifies -> SS receives Flat Zone KO
  const withSs: TeamAbilityPlanInput = {
    ...nonSlot,
    players: [
      ...nonSlot.players,
      player({ id: 4, name: "Strong Safety", pos: "SS", side: "defense", ovr: 84, priority: 1.1, slots: [{ n: 1, ovr: 75, title: "", key: "", tier: "" }], candidates: [fzko, recupGold, menace] }),
    ],
  };
  const recSs = recommendTeamAbilities(withSs, BASE_CONTROLS);
  assert.equal(recSs.players.find((r) => r.player.id === 4)!.slots[0].recommended?.key, "flatzoneko");

  // Case 3: Slot CB qualifies -> Slot CB receives Flat Zone KO
  const withSlotCb: TeamAbilityPlanInput = {
    ...nonSlot,
    players: [
      ...nonSlot.players,
      player({ id: 5, name: "Slot Corner", pos: "CB", side: "defense", ovr: 86, priority: 1.2, slotCb: true, slots: [{ n: 1, ovr: 75, title: "", key: "", tier: "" }], candidates: [fzko, recupGold, menace] }),
    ],
  };
  const recSlotCb = recommendTeamAbilities(withSlotCb, BASE_CONTROLS);
  assert.equal(recSlotCb.players.find((r) => r.player.id === 5)!.slots[0].recommended?.key, "flatzoneko");
});

test("Lurker is always prioritized on an eligible starting LB over DBs, falling back to DB if no LB qualifies", () => {
  const rules: LimitRuleInput[] = [
    { id: "lim-lurk", label: "Lurker / Lurk Artist", keys: ["lurker", "lurkartist"], max: 1, perSide: false },
  ];
  const lurkGold = cand({ key: "lurker", title: "Lurker", limitRuleId: "lim-lurk", statScore: 95, slotTiers: { 1: { tier: "Gold", borderline: false } } });
  const lurkBronze = cand({ key: "lurker", title: "Lurker", limitRuleId: "lim-lurk", statScore: 30, slotTiers: { 1: { tier: "Bronze", borderline: false } } });
  const menace = cand({ key: "menace", title: "Menace", statScore: 60, slotTiers: { 1: { tier: "Bronze", borderline: false } } });
  const st = cand({ key: "securetackler", title: "Secure Tackler", statScore: 50, slotTiers: { 1: { tier: "Bronze", borderline: false } } });

  // Case 1: 99 OVR XF CB (Gold Lurker) vs 86 OVR starting WILL (Bronze Lurker) -> LB wins!
  const withLb: TeamAbilityPlanInput = {
    slug: "test", teamAbbr: "LAC", teamName: "Los Angeles Chargers", seasonLabel: "2028 Week 10",
    hasRatings: true, rules, violations: [],
    players: [
      player({ id: 1, name: "Elite CB", pos: "CB", side: "defense", ovr: 99, dev: 3, priority: 1.8, slots: [{ n: 1, ovr: 75, title: "", key: "", tier: "" }], candidates: [lurkGold, menace] }),
      player({ id: 2, name: "Starting LB", pos: "WILL", side: "defense", ovr: 86, priority: 1.1, slots: [{ n: 1, ovr: 75, title: "", key: "", tier: "" }], candidates: [lurkBronze, st] }),
    ],
  };
  const recLb = recommendTeamAbilities(withLb, BASE_CONTROLS);
  assert.equal(recLb.players.find((r) => r.player.id === 2)!.slots[0].recommended?.key, "lurker", "starting LB wins Lurker over Gold CB");
  assert.equal(recLb.players.find((r) => r.player.id === 1)!.slots[0].recommended?.key, "menace");

  // Case 2: No LB qualifies -> falls back to DB so the limited ability is still deployed
  const noLb: TeamAbilityPlanInput = {
    ...withLb,
    players: [withLb.players[0]],
  };
  const recNoLb = recommendTeamAbilities(noLb, BASE_CONTROLS);
  assert.equal(recNoLb.players[0].slots[0].recommended?.key, "lurker");
});

test("Double Or Nothing pairs with Instant Rebate on DT, Linchpin prioritized on C, and Defensive Rally on 1 DL", () => {
  const rules: LimitRuleInput[] = [
    { id: "lim-don", label: "Double Or Nothing", keys: ["doubleornothing"], max: 1, perSide: false },
  ];
  const don = cand({ key: "doubleornothing", title: "Double Or Nothing", limitRuleId: "lim-don", statScore: 80, effects: ["BlockingDef_ChanceUpgradeDefWinToSuper_DefensiveMove", "BlockingDef_DefMoveStaminaScaler"], slotTiers: { 1: { tier: "Bronze", borderline: false }, 2: { tier: "Bronze", borderline: false } } });
  const ir = cand({ key: "instantrebate", title: "Instant Rebate", statScore: 20, leagueCount: 5, effects: ["BlockingDef_ChanceSheddingBlockRestoresStamina", "BlockingDef_RestoreFatigueOnShedWin"], slotTiers: { 1: { tier: "Silver", borderline: false }, 2: { tier: "Silver", borderline: false } } });
  const runStop = cand({ key: "runstopper", title: "Run Stopper", statScore: 55, leagueCount: 15, effects: ["BlockingDef_RunOther"], slotTiers: { 1: { tier: "Silver", borderline: false }, 2: { tier: "Silver", borderline: false } } });
  const drGold = cand({ key: "defensiverally", title: "Defensive Rally", statScore: 15, leagueCount: 5, effects: ["Defense_DLineRestoreFatigue"], slotTiers: { 1: { tier: "Gold", borderline: false }, 2: { tier: "Gold", borderline: false } } });
  const drBronze = cand({ key: "defensiverally", title: "Defensive Rally", statScore: 15, leagueCount: 5, effects: ["Defense_DLineRestoreFatigue"], slotTiers: { 1: { tier: "Bronze", borderline: false }, 2: { tier: "Bronze", borderline: false } } });
  const swim = cand({ key: "swimclub", title: "Swim Club", statScore: 45, leagueCount: 15, effects: ["BlockingDef_Swim"], slotTiers: { 1: { tier: "Gold", borderline: false }, 2: { tier: "Gold", borderline: false } } });

  const linchpin = cand({ key: "linchpin", title: "Linchpin", statScore: 15, leagueCount: 3, effects: ["Running_BlockShedInitialTimerPenalty"], slotTiers: { 3: { tier: "Bronze", borderline: false } } });
  const nasty = cand({ key: "nastystreak", title: "Nasty Streak", statScore: 30, leagueCount: 20, effects: ["Blocking_Impact"], slotTiers: { 3: { tier: "Gold", borderline: false } } });

  const input: TeamAbilityPlanInput = {
    slug: "test", teamAbbr: "CHI", teamName: "Chicago Bears", seasonLabel: "2028 Week 10",
    hasRatings: true, rules, violations: [],
    players: [
      player({ id: 1, name: "Star DT", pos: "DT", side: "defense", ovr: 96, priority: 1.5, slots: [{ n: 1, ovr: 75, title: "", key: "", tier: "" }, { n: 2, ovr: 80, title: "", key: "", tier: "" }], candidates: [don, ir, runStop, drBronze] }),
      player({ id: 2, name: "Star Edge", pos: "LEDG", side: "defense", ovr: 97, priority: 1.6, slots: [{ n: 1, ovr: 75, title: "", key: "", tier: "" }], candidates: [swim, drGold] }),
      player({ id: 3, name: "Second DT", pos: "DT", side: "defense", ovr: 89, priority: 1.2, slots: [{ n: 1, ovr: 75, title: "", key: "", tier: "" }], candidates: [runStop, drBronze] }),
      player({ id: 4, name: "Star Center", pos: "C", side: "offense", ovr: 94, priority: 1.4, slots: [{ n: 3, ovr: 85, title: "", key: "", tier: "" }], candidates: [linchpin, nasty] }),
    ],
  };

  const rec = recommendTeamAbilities(input, BASE_CONTROLS);
  const dtKeys = rec.players.find((r) => r.player.id === 1)!.slots.map((s) => s.recommended?.key);
  assert.ok(dtKeys.includes("doubleornothing") && dtKeys.includes("instantrebate"), "DT pairs Double Or Nothing with Instant Rebate");
  const irSlot = rec.players.find((r) => r.player.id === 1)!.slots.find((s) => s.recommended?.key === "instantrebate")!;
  assert.ok(irSlot.recommended?.reasons.some((r) => r.includes("Double Or Nothing")));

  const drHolders = rec.players.filter((r) => r.slots.some((s) => s.recommended?.key === "defensiverally"));
  assert.equal(drHolders.length, 1, "exactly 1 starter DL carries Defensive Rally");
  assert.equal(drHolders[0].player.id, 2, "Gold Defensive Rally starter DL carries it for the whole DL");

  assert.equal(rec.players.find((r) => r.player.id === 4)!.slots[0].recommended?.key, "linchpin", "eligible Center picks Linchpin for the entire OL");
});

test("planTeamUpgrades maps DT/CB/FS/OL next-tier gaps to Madden XP buckets vs League Store targets", () => {
  const rules: LimitRuleInput[] = [
    { id: "lim-it", label: "Interior Threat", keys: ["interiorthreat"], max: 1, perSide: false },
    { id: "lim-don", label: "Double Or Nothing", keys: ["doubleornothing"], max: 1, perSide: false },
    { id: "lim-doz", label: "Deep Out Zone KO", keys: ["deepoutzoneko"], max: 1, perSide: false },
    { id: "lim-mz", label: "Mid Zone KO", keys: ["midzoneko"], max: 1, perSide: false },
    { id: "lim-is", label: "Inside Shade", keys: ["insideshade"], max: 1, perSide: false },
    { id: "lim-srko", label: "Short Route KO", keys: ["shortrouteko"], max: 1, perSide: false },
  ];

  // 1. DT hybrid: Interior Threat Silver -> Gold needs +1 PMV (Power Rusher XP) + +2 STR (Store)
  const itSilver = cand({
    key: "interiorthreat", title: "Interior Threat", limitRuleId: "lim-it", statScore: 80,
    slotTiers: { 3: { tier: "Silver", borderline: false } },
    nextUpgrade: {
      tier: "Gold",
      missing: [
        { key: "powerMovesRating", label: "Power Moves", short: "PMV", min: 90, have: 89, delta: 1 },
        { key: "strengthRating", label: "Strength", short: "STR", min: 93, have: 91, delta: 2 },
      ],
    },
  });
  // 2. DT pure Store: Double Or Nothing Bronze -> Silver needs +1 STA (Store)
  const donBronze = cand({
    key: "doubleornothing", title: "Double Or Nothing", limitRuleId: "lim-don", statScore: 80,
    slotTiers: { 1: { tier: "Bronze", borderline: false } },
    nextUpgrade: {
      tier: "Silver",
      missing: [{ key: "staminaRating", label: "Stamina", short: "STA", min: 85, have: 84, delta: 1 }],
    },
  });
  // 3. FS pure Madden XP (Zone) + Slot 4 milestone at 95 OVR
  const dozSilver = cand({
    key: "deepoutzoneko", title: "Deep Out Zone KO", limitRuleId: "lim-doz", statScore: 80,
    slotTiers: { 1: { tier: "Silver", borderline: false } },
    nextUpgrade: { tier: "Gold", missing: [{ key: "awareRating", label: "Awareness", short: "AWR", min: 90, have: 89, delta: 1 }] },
  });
  const mzSilver = cand({
    key: "midzoneko", title: "Mid Zone KO", limitRuleId: "lim-mz", statScore: 80,
    slotTiers: { 2: { tier: "Silver", borderline: false } },
    nextUpgrade: { tier: "Gold", missing: [{ key: "awareRating", label: "Awareness", short: "AWR", min: 91, have: 89, delta: 2 }] },
  });
  // 4. CB multi-ability bucket synergy: Inside Shade (+4 PRC) + Short Route KO (+2 AWR, +1 MCV) -> Slot covers all 3!
  const isBronze = cand({
    key: "insideshade", title: "Inside Shade", limitRuleId: "lim-is", statScore: 80,
    slotTiers: { 1: { tier: "Bronze", borderline: false } },
    nextUpgrade: { tier: "Silver", missing: [{ key: "playRecRating", label: "Play Recognition", short: "PRC", min: 88, have: 84, delta: 4 }] },
  });
  const srkoSilver = cand({
    key: "shortrouteko", title: "Short Route KO", limitRuleId: "lim-srko", statScore: 80,
    slotTiers: { 2: { tier: "Silver", borderline: false } },
    nextUpgrade: {
      tier: "Gold",
      missing: [
        { key: "awareRating", label: "Awareness", short: "AWR", min: 88, have: 86, delta: 2 },
        { key: "manCoverRating", label: "Man Coverage", short: "MCV", min: 90, have: 89, delta: 1 },
      ],
    },
  });
  // 5. OT with 1 quick win (+2 PBF -> Pass Protector) and 1 unrealistic gap (+9 SPD -> Nasty Streak)
  const ppSilver = cand({
    key: "passprotector", title: "Pass Protector", statScore: 80,
    slotTiers: { 1: { tier: "Silver", borderline: false } },
    nextUpgrade: { tier: "Gold", missing: [{ key: "passBlockFinesseRating", label: "Pass Block Finesse", short: "PBF", min: 93, have: 91, delta: 2 }] },
  });
  const nsBronze = cand({
    key: "nastystreak", title: "Nasty Streak", statScore: 60,
    slotTiers: { 2: { tier: "Bronze", borderline: false } },
    nextUpgrade: { tier: "Silver", missing: [{ key: "speedRating", label: "Speed", short: "SPD", min: 69, have: 60, delta: 9 }] },
  });

  const input: TeamAbilityPlanInput = {
    slug: "test", teamAbbr: "CHI", teamName: "Chicago Bears", seasonLabel: "2028 Week 10",
    hasRatings: true, rules, violations: [],
    players: [
      player({ id: 1, name: "Mason DT", pos: "DT", side: "defense", ovr: 91, slots: [{ n: 3, ovr: 85, title: "", key: "", tier: "" }], candidates: [itSilver] }),
      player({ id: 2, name: "Shemar DT", pos: "DT", side: "defense", ovr: 96, slots: [{ n: 1, ovr: 75, title: "", key: "", tier: "" }], candidates: [donBronze] }),
      player({ id: 3, name: "Dillon FS", pos: "FS", side: "defense", ovr: 93, lockedOvrs: [95], slots: [{ n: 1, ovr: 75, title: "", key: "", tier: "" }, { n: 2, ovr: 80, title: "", key: "", tier: "" }], candidates: [dozSilver, mzSilver] }),
      player({ id: 4, name: "Malik CB", pos: "CB", side: "defense", ovr: 87, slots: [{ n: 1, ovr: 75, title: "", key: "", tier: "" }, { n: 2, ovr: 80, title: "", key: "", tier: "" }], candidates: [isBronze, srkoSilver] }),
      player({ id: 5, name: "Joey LT", pos: "LT", side: "offense", ovr: 87, slots: [{ n: 1, ovr: 75, title: "", key: "", tier: "" }, { n: 2, ovr: 80, title: "", key: "", tier: "" }], candidates: [ppSilver, nsBronze] }),
    ],
  };

  const rec = recommendTeamAbilities(input, BASE_CONTROLS);
  const quick = planTeamUpgrades(rec, true);

  const mason = quick.find((u) => u.playerId === 1)!;
  assert.equal(mason.route, "hybrid");
  assert.equal(mason.maddenBuckets[0].name, "Power Rusher");
  assert.equal(mason.storeTargets[0].short, "STR");

  const shemar = quick.find((u) => u.playerId === 2)!;
  assert.equal(shemar.route, "store");
  assert.equal(shemar.storeTargets[0].short, "STA");
  assert.equal(shemar.storeTargets[0].minDelta, 1);

  const dillon = quick.find((u) => u.playerId === 3)!;
  assert.equal(dillon.route, "madden");
  assert.equal(dillon.maddenBuckets[0].name, "Zone");
  assert.equal(dillon.maddenBuckets[0].helpsAbilities.length, 2);
  assert.deepEqual(dillon.nextSlotMilestone, { unlockOvr: 95, ovrNeeded: 2 });

  const malik = quick.find((u) => u.playerId === 4)!;
  assert.equal(malik.route, "madden");
  assert.equal(malik.maddenBuckets[0].name, "Slot");
  assert.equal(malik.maddenBuckets[0].covers.length, 3, "Slot CB bucket covers PRC, AWR, and MCV together");

  const joeyQuick = quick.find((u) => u.playerId === 5)!;
  assert.equal(joeyQuick.route, "madden", "quick-wins mode excludes +9 SPD outlier on LT");
  assert.equal(joeyQuick.maddenBuckets[0].name, "Pass Protector");

  const all = planTeamUpgrades(rec, false);
  const joeyAll = all.find((u) => u.playerId === 5)!;
  assert.equal(joeyAll.route, "hybrid", "all-gaps mode includes +9 SPD Store target too");
});

test("mergeSeasonStats archives SS/XF abilities and cycle-long cross-league pooling scores archived season abilities", () => {
  const mkRatings = () => RATING_KEYS.map(() => 95);
  const mkPlayer = (id: number, team: number, pos: string, abilities: { title: string; tier: string }[]): Player => ({
    id, team, first: "Player", last: String(id), pos, age: 25, ovr: 95, dev: 2, jersey: id, yearsPro: 3,
    college: "Test", height: 74, weight: 215, draft: { round: 1, pick: 1, year: 2025 }, ps: false, ir: false, injury: 0,
    contract: { length: 4, yearsLeft: 3, salary: 1, bonus: 1, capHit: 1, releasePenalty: 1, releaseSavings: 0 },
    abilities,
    slots: [
      { ovr: 75, locked: false, title: abilities[0]?.title || "", tier: abilities[0]?.tier || "Gold" },
      { ovr: 80, locked: false, title: "", tier: "" },
      { ovr: 85, locked: false, title: "", tier: "" },
    ],
    ratings: mkRatings(),
  });

  const makeLeague = (year: number, players: Player[], lines: LeagueData["lines"]): LeagueData => ({
    version: 1, builtAt: "2028-01-01T00:00:00Z", pulledAt: "2028-01-01T00:00:00Z",
    season: { year, stage: 1, week: 8, title: "Week 9", secsSinceAdvance: null },
    weeks: [{ stage: 1, week: 0, title: "Week 1", games: 1, played: 1 }],
    teams: [{
      id: 1, abbr: "CLE", city: "Cleveland", name: "Browns", conference: "AFC", division: "AFC North", ovr: 90, user: "Matt",
      primary: "#311D00", secondary: "#FF3C00",
      rec: { w: 7, l: 1, t: 0, pct: 0.875, divW: 2, divL: 0, divT: 0, confW: 5, confL: 1, confT: 0, homeW: 4, homeL: 0, homeT: 0, awayW: 3, awayL: 1, awayT: 0, streak: 3, rank: 1, pf: 200, pa: 120, seed: 1 },
      ranks: { offYds: 2, defYds: 3, offPass: 2, offRush: 4, defPass: 3, defRush: 5 },
      cap: { spent: 200, room: 50, available: 250 },
    }],
    players,
    games: [{ id: 100, stage: 1, week: 0, home: 1, away: 2, hs: 28, as: 14, final: true, simmed: false, gotw: false }],
    lines,
    teamGames: [],
    admins: [],
  });

  // League 1 (current 2028): QB has Fearless currently, no stats yet
  const qbCur = mkPlayer(10, 1, "QB", [{ title: "Fearless", tier: "Gold" }]);
  const lg1 = makeLeague(2028, [qbCur], []);

  // Verify mergeSeasonStats archives SS/XF abilities for future seasons
  const archived2028 = mergeSeasonStats(null, lg1);
  assert.deepEqual(archived2028.abilities?.["10"], [{ title: "Fearless", tier: "Gold" }]);

  // League 2 (EML27): Top producer QB runs Gunslinger in 2028 + archived 2027 snapshot had Pocket Deadeye
  const qbSister = mkPlayer(20, 1, "QB", [{ title: "Gunslinger", tier: "Gold" }]);
  const lg2 = makeLeague(2028, [qbSister], [{ g: 100, p: 20, t: 1, py: 420, ptd: 4 }]);

  const plan = buildTeamAbilityPlanInput(lg1, lg1.teams[0], "ncl", DEFAULT_AUDIT_RULES, [
    {
      slug: "ncl", label: "NCL", data: lg1,
      pastSeasons: [{
        year: 2027,
        lines: [{ g: 99, p: 10, t: 1, py: 380, ptd: 4 }],
        abilities: { "10": [{ title: "Pocket Deadeye", tier: "Gold" }] },
        names: { "10": ["Player", "10", "QB"] },
      }],
    },
    { slug: "eml27", label: "EML27", data: lg2 },
  ]);

  assert.equal(plan.metaScope, "NCL (2027–2028) + EML27 (2028)");
  const cands = plan.players[0].candidates;
  const gs = cands.find((c) => c.key === "gunslinger");
  const pd = cands.find((c) => c.key === "pocketdeadeye");
  assert.ok(gs && gs.statScore > 0, "sister league top producer boosts Gunslinger statScore");
  assert.ok(pd && pd.statScore > 0, "archived 2027 ability snapshot boosts Pocket Deadeye statScore");
  assert.equal(plan.players[0].stamina, 95, "the player's Stamina rating is passed to the optimizer");
});

test("keeps existing abilities in their current slots instead of shuffling when swapping a single slot", () => {
  const rules: LimitRuleInput[] = [
    { id: "lim-no", label: "No Outsiders", keys: ["nooutsiders"], max: 1, perSide: false },
    { id: "lim-pc", label: "Pass Committed", keys: ["passcommitted"], max: 1, perSide: false },
    { id: "lim-et", label: "Edge Threat", keys: ["edgethreat"], max: 1, perSide: false },
    { id: "lim-don", label: "Double Or Nothing", keys: ["doubleornothing"], max: 1, perSide: false },
  ];
  const all4 = {
    1: { tier: "Gold" as const, borderline: false },
    2: { tier: "Gold" as const, borderline: false },
    3: { tier: "Gold" as const, borderline: false },
    4: { tier: "Gold" as const, borderline: false },
  };
  const all4Silver = {
    1: { tier: "Silver" as const, borderline: false },
    2: { tier: "Silver" as const, borderline: false },
    3: { tier: "Silver" as const, borderline: false },
    4: { tier: "Silver" as const, borderline: false },
  };

  // Put No Outsiders first in candidates (simulating solver order that previously shuffled S4 -> S1)
  const fearmonger = cand({ key: "fearmonger", title: "Fearmonger", kind: "X-Factor", slotTiers: { 0: { tier: "Single", borderline: false } } });
  const noOutsiders = cand({ key: "nooutsiders", title: "No Outsiders", limitRuleId: "lim-no", statScore: 80, slotTiers: all4 });
  const passCommitted = cand({ key: "passcommitted", title: "Pass Committed", limitRuleId: "lim-pc", statScore: 75, slotTiers: all4Silver });
  const edgeThreat = cand({ key: "edgethreat", title: "Edge Threat", limitRuleId: "lim-et", statScore: 90, slotTiers: { 3: { tier: "Gold", borderline: false }, 4: { tier: "Gold", borderline: false } } });
  const doubleOrNothing = cand({ key: "doubleornothing", title: "Double Or Nothing", limitRuleId: "lim-don", statScore: 55, slotTiers: all4 });
  const unpredictable = cand({ key: "unpredictable", title: "Unpredictable", statScore: 40, slotTiers: all4 });

  const input: TeamAbilityPlanInput = {
    slug: "test", teamAbbr: "NYJ", teamName: "New York Jets", seasonLabel: "2028 Week 9",
    hasRatings: true, rules, violations: [],
    players: [
      player({
        id: 31, name: "David Bailey", pos: "REDG", side: "defense", dev: 3, ovr: 95, priority: 1.7,
        slots: [
          { n: 0, ovr: 0, title: "Fearmonger", key: "fearmonger", tier: "X-Factor" },
          { n: 1, ovr: 75, title: "Pass Committed", key: "passcommitted", tier: "Silver" },
          { n: 2, ovr: 80, title: "Unpredictable", key: "unpredictable", tier: "Gold" },
          { n: 3, ovr: 85, title: "Edge Threat", key: "edgethreat", tier: "Gold" },
          { n: 4, ovr: 95, title: "No Outsiders", key: "nooutsiders", tier: "Gold" },
        ],
        candidates: [fearmonger, noOutsiders, passCommitted, edgeThreat, doubleOrNothing, unpredictable],
      }),
    ],
  };

  const rec = recommendTeamAbilities(input, BASE_CONTROLS);
  const p = rec.players[0];
  assert.equal(p.changeCount, 1);
  assert.deepEqual(
    p.slots.map((s) => [s.slotN, s.recommended?.key, s.status]),
    [
      [0, "fearmonger", "keep"],
      [1, "passcommitted", "keep"],
      [2, "doubleornothing", "swap"],
      [3, "edgethreat", "keep"],
      [4, "nooutsiders", "keep"],
    ],
    "Double Or Nothing replaces Unpredictable directly in Slot 2 without moving Pass Committed, Edge Threat, or No Outsiders",
  );

  // Limited board bestSlotN should also point to the ability's current/recommended slot
  const noLim = rec.limited.find((l) => l.rule.id === "lim-no")!;
  assert.equal(noLim.eligiblePlayers[0].bestSlotN, 4, "No Outsiders bestSlotN stays on Slot 4");
  const donLim = rec.limited.find((l) => l.rule.id === "lim-don")!;
  assert.equal(donLim.eligiblePlayers[0].bestSlotN, 2, "Double Or Nothing bestSlotN targets Slot 2");
});

test("splits overlapping limited supersets across teammates and drops unsplit strict subsets", () => {
  const rules: LimitRuleInput[] = [
    { id: "lim-osa", label: "One Step Ahead", keys: ["onestepahead"], max: 1, perSide: false },
    { id: "lim-ish", label: "Inside Shade", keys: ["insideshade"], max: 1, perSide: false },
    { id: "lim-osh", label: "Outside Shade", keys: ["outsideshade"], max: 1, perSide: false },
    { id: "lim-dzko", label: "Deep Zone KO", keys: ["deepzoneko"], max: 1, perSide: false },
    { id: "lim-dozko", label: "Deep Out Zone KO", keys: ["deepoutzoneko"], max: 1, perSide: false },
    { id: "lim-sp", label: "Secure Protector", keys: ["secureprotector"], max: 1, perSide: false },
  ];
  const s123 = {
    1: { tier: "Gold" as const, borderline: false },
    2: { tier: "Gold" as const, borderline: false },
    3: { tier: "Gold" as const, borderline: false },
  };
  const s3 = { 3: { tier: "Gold" as const, borderline: false } };
  const manEff = ["CatchingDef_ChanceCounterOutcome_DefWin", "CatchingDef_ChanceDefenderWinOnCut"];
  const zoneEff = ["CatchingDef_BreakOnThrowTimeReductionPercent", "CatchingDef_ChanceMidAirOutcome_Knockout"];
  const olEff = ["Blocking_ChanceBlockDefMoveOutcome_DefSuperWin", "Blocking_ChanceBlockStandardOutcome_DefSuperWin"];

  const osa = cand({ key: "onestepahead", title: "One Step Ahead", limitRuleId: "lim-osa", statScore: 90, triggers: ["IsInManDefense"], effects: manEff, slotTiers: s3 });
  const ish = cand({ key: "insideshade", title: "Inside Shade", limitRuleId: "lim-ish", statScore: 85, triggers: ["IsBetweenTheNumbers", "IsInManDefense"], effects: manEff, slotTiers: s123 });
  const osh = cand({ key: "outsideshade", title: "Outside Shade", limitRuleId: "lim-osh", statScore: 85, triggers: ["IsInManDefense"], effects: manEff, slotTiers: s123 });
  const dzko = cand({ key: "deepzoneko", title: "Deep Zone KO", limitRuleId: "lim-dzko", statScore: 90, triggers: ["DownfieldThrowDistanceFromLOS", "IsInZoneDefense", "IsPass19+YardsFromLOS"], effects: zoneEff, slotTiers: s3 });
  const dozko = cand({ key: "deepoutzoneko", title: "Deep Out Zone KO", limitRuleId: "lim-dozko", statScore: 85, triggers: ["IsInZoneDefense", "IsPass19+YardsFromLOS", "IsThrowTargetOutsideHashmarks"], effects: zoneEff, slotTiers: s123 });
  const menace = cand({ key: "menace", title: "Menace", statScore: 55, effects: ["Tackle_Elite"], slotTiers: s123 });
  const pickArt = cand({ key: "pickartist", title: "Pick Artist", statScore: 45, effects: ["CatchingDef_Pick"], slotTiers: s123 });

  const secProt = cand({ key: "secureprotector", title: "Secure Protector", limitRuleId: "lim-sp", statScore: 90, triggers: [], effects: olEff, slotTiers: s3 });
  const passProt = cand({ key: "passprotector", title: "Pass Protector", statScore: 85, triggers: ["IsPassPlay"], effects: olEff, slotTiers: s123 });
  const runProt = cand({ key: "runprotector", title: "Run Protector", statScore: 80, triggers: ["IsRunPlay"], effects: olEff, slotTiers: s123 });
  const postUp = cand({ key: "postup", title: "Post Up", statScore: 40, effects: ["Blocking_DblTeam"], slotTiers: s123 });
  const allDay = cand({ key: "allday", title: "All Day", statScore: 35, effects: ["Blocking_PocketTime"], slotTiers: s123 });

  // Case 1: Two eligible CBs + one eligible FS -> split OSA off Inside/Outside Shade, split Deep Zone KO off Deep Out Zone KO,
  // and OL with Secure Protector avoids redundant Pass/Run Protector.
  const twoCbs: TeamAbilityPlanInput = {
    slug: "test", teamAbbr: "NYJ", teamName: "New York Jets", seasonLabel: "2028 Week 10",
    hasRatings: true, rules, violations: [],
    players: [
      player({
        id: 1, name: "CB One", pos: "CB", side: "defense", ovr: 97, priority: 1.8,
        slots: [{ n: 1, ovr: 75, title: "", key: "", tier: "" }, { n: 2, ovr: 80, title: "", key: "", tier: "" }, { n: 3, ovr: 85, title: "", key: "", tier: "" }],
        candidates: [osa, ish, osh, dzko, dozko, menace, pickArt],
      }),
      player({
        id: 2, name: "CB Two", pos: "CB", side: "defense", ovr: 90, priority: 1.3,
        slots: [{ n: 1, ovr: 75, title: "", key: "", tier: "" }, { n: 2, ovr: 80, title: "", key: "", tier: "" }, { n: 3, ovr: 85, title: "", key: "", tier: "" }],
        candidates: [ish, osh, dzko, dozko, menace, pickArt],
      }),
      player({
        id: 3, name: "Star RT", pos: "RT", side: "offense", ovr: 95, priority: 1.4,
        slots: [{ n: 1, ovr: 75, title: "", key: "", tier: "" }, { n: 2, ovr: 80, title: "", key: "", tier: "" }, { n: 3, ovr: 85, title: "", key: "", tier: "" }],
        candidates: [secProt, passProt, runProt, postUp, allDay],
      }),
    ],
  };

  const rec = recommendTeamAbilities(twoCbs, BASE_CONTROLS);
  const cb1Keys = new Set(rec.players.find((r) => r.player.id === 1)!.slots.map((s) => s.recommended?.key));
  const cb2Keys = new Set(rec.players.find((r) => r.player.id === 2)!.slots.map((s) => s.recommended?.key));
  const rtKeys = new Set(rec.players.find((r) => r.player.id === 3)!.slots.map((s) => s.recommended?.key));

  assert.ok(cb1Keys.has("onestepahead"), "CB1 keeps One Step Ahead");
  assert.equal(cb1Keys.has("insideshade"), false, "Inside Shade split off CB1");
  assert.equal(cb1Keys.has("outsideshade"), false, "Outside Shade split off CB1");
  assert.ok(cb2Keys.has("insideshade") && cb2Keys.has("outsideshade"), "CB2 receives complementary Inside + Outside Shade");
  assert.ok(cb2Keys.has("deepzoneko") && cb1Keys.has("deepoutzoneko"), "Deep Zone KO and Deep Out Zone KO are split across CB1 and CB2");
  assert.equal(rec.players.find((r) => r.player.id === 1)!.overlaps.length, 0);
  assert.equal(rec.players.find((r) => r.player.id === 2)!.overlaps.length, 0);
  assert.ok(rtKeys.has("secureprotector"), "RT keeps Secure Protector");
  assert.equal(rtKeys.has("passprotector"), false, "RT does not stack redundant Pass Protector with Secure Protector");
  assert.equal(rtKeys.has("runprotector"), false, "RT does not stack redundant Run Protector with Secure Protector");

  // Case 2: Only ONE DB qualifies for both Deep Zone KO and Deep Out Zone KO -> drop redundant Deep Out Zone KO
  const oneCb: TeamAbilityPlanInput = {
    slug: "test", teamAbbr: "NYJ", teamName: "New York Jets", seasonLabel: "2028 Week 10",
    hasRatings: true, rules: [rules[3], rules[4]], violations: [],
    players: [
      player({
        id: 1, name: "Solo CB", pos: "CB", side: "defense", ovr: 97, priority: 1.8,
        slots: [{ n: 1, ovr: 75, title: "", key: "", tier: "" }, { n: 3, ovr: 85, title: "", key: "", tier: "" }],
        candidates: [dzko, dozko, menace],
      }),
    ],
  };
  const recOne = recommendTeamAbilities(oneCb, BASE_CONTROLS);
  const soloKeys = new Set(recOne.players[0].slots.map((s) => s.recommended?.key));
  assert.ok(soloKeys.has("deepzoneko"), "Solo CB keeps Deep Zone KO");
  assert.equal(soloKeys.has("deepoutzoneko"), false, "Solo CB does not waste a slot on redundant Deep Out Zone KO");
  assert.ok(soloKeys.has("menace"), "Freed slot goes to non-redundant Menace");
  const dozLim = recOne.limited.find((l) => l.rule.id === "lim-dozko")!;
  assert.ok(dozLim.blockedReason?.includes("Redundant") && dozLim.blockedReason?.includes("Deep Zone KO"));
});

test("Quick Jump is only auto-suggested at Gold over a Bronze/empty slot, never Bronze/Silver over Gold Unpredictable", () => {
  const rules: LimitRuleInput[] = [
    { id: "lim-qj", label: "Quick Jump", keys: ["quickjump"], max: 1, perSide: true },
  ];
  const s1Gold = { 1: { tier: "Gold" as const, borderline: false } };
  const s1Silver = { 1: { tier: "Silver" as const, borderline: false } };
  const s1Bronze = { 1: { tier: "Bronze" as const, borderline: false } };

  const qjBronze = cand({ key: "quickjump", title: "Quick Jump", limitRuleId: "lim-qj", statScore: 60, slotTiers: s1Bronze });
  const qjSilver = cand({ key: "quickjump", title: "Quick Jump", limitRuleId: "lim-qj", statScore: 60, slotTiers: s1Silver });
  const qjGold = cand({ key: "quickjump", title: "Quick Jump", limitRuleId: "lim-qj", statScore: 60, slotTiers: s1Gold });
  const unpGold = cand({ key: "unpredictable", title: "Unpredictable", statScore: 45, slotTiers: s1Gold });
  const unpSilver = cand({ key: "unpredictable", title: "Unpredictable", statScore: 45, slotTiers: s1Silver });
  const fillerBronze = cand({ key: "bogo", title: "B.O.G.O.", statScore: 20, slotTiers: s1Bronze });

  // 1. Bronze Quick Jump vs Gold Unpredictable -> keeps Gold Unpredictable
  const recBronze = recommendTeamAbilities({
    slug: "test", teamAbbr: "NYJ", teamName: "New York Jets", seasonLabel: "2028 Week 10",
    hasRatings: true, rules, violations: [],
    players: [
      player({
        id: 1, name: "David Bailey", pos: "REDG", side: "defense", ovr: 95,
        slots: [{ n: 1, ovr: 75, title: "Unpredictable", key: "unpredictable", tier: "Gold" }],
        candidates: [qjBronze, unpGold],
      }),
    ],
  }, BASE_CONTROLS);
  assert.equal(recBronze.players[0].slots[0].recommended?.key, "unpredictable", "Bronze Quick Jump never replaces Gold Unpredictable");
  assert.equal(recBronze.summary.limitedSlotBlocked, 0, "Optional skipped Quick Jump does not count as slot-blocked");
  assert.ok(recBronze.limited[0].blockedReason?.includes("Optional"));

  // 2. Silver Quick Jump vs Bronze filler -> still keeps Bronze filler (Gold-only threshold)
  const recSilver = recommendTeamAbilities({
    slug: "test", teamAbbr: "NYJ", teamName: "New York Jets", seasonLabel: "2028 Week 10",
    hasRatings: true, rules, violations: [],
    players: [
      player({
        id: 2, name: "Edge Silver", pos: "LEDG", side: "defense", ovr: 88,
        slots: [{ n: 1, ovr: 75, title: "", key: "", tier: "" }],
        candidates: [qjSilver, fillerBronze],
      }),
    ],
  }, BASE_CONTROLS);
  assert.equal(recSilver.players[0].slots[0].recommended?.key, "bogo", "Silver Quick Jump is not auto-suggested");

  // 3. Gold Quick Jump vs Silver Unpredictable -> keeps Silver Unpredictable
  const recGoldVsSilver = recommendTeamAbilities({
    slug: "test", teamAbbr: "NYJ", teamName: "New York Jets", seasonLabel: "2028 Week 10",
    hasRatings: true, rules, violations: [],
    players: [
      player({
        id: 3, name: "Edge Gold", pos: "LEDG", side: "defense", ovr: 94,
        slots: [{ n: 1, ovr: 75, title: "", key: "", tier: "" }],
        candidates: [qjGold, unpSilver],
      }),
    ],
  }, BASE_CONTROLS);
  assert.equal(recGoldVsSilver.players[0].slots[0].recommended?.key, "unpredictable", "Gold Quick Jump does not displace Silver Unpredictable");

  // 4. Gold Quick Jump vs Bronze filler -> suggests Gold Quick Jump!
  const recGoldVsBronze = recommendTeamAbilities({
    slug: "test", teamAbbr: "NYJ", teamName: "New York Jets", seasonLabel: "2028 Week 10",
    hasRatings: true, rules, violations: [],
    players: [
      player({
        id: 4, name: "Edge Gold", pos: "LEDG", side: "defense", ovr: 94,
        slots: [{ n: 1, ovr: 75, title: "", key: "", tier: "" }],
        candidates: [qjGold, fillerBronze],
      }),
    ],
  }, BASE_CONTROLS);
  assert.equal(recGoldVsBronze.players[0].slots[0].recommended?.key, "quickjump", "Gold Quick Jump replaces Bronze filler");

  // 5. Gold Quick Jump vs low-meta Silver filler (Max Effort, statScore 20) -> suggests Gold Quick Jump!
  const lowSilver = cand({ key: "maxeffort", title: "Max Effort", statScore: 20, leagueCount: 5, slotTiers: s1Silver });
  const recGoldVsWeakSilver = recommendTeamAbilities({
    slug: "test", teamAbbr: "NYJ", teamName: "New York Jets", seasonLabel: "2028 Week 10",
    hasRatings: true, rules, violations: [],
    players: [
      player({
        id: 5, name: "Danielle Hunter", pos: "LEDG", side: "defense", ovr: 89,
        slots: [{ n: 1, ovr: 75, title: "Quick Jump", key: "quickjump", tier: "Gold" }],
        candidates: [qjGold, lowSilver],
      }),
    ],
  }, BASE_CONTROLS);
  assert.equal(recGoldVsWeakSilver.players[0].slots[0].recommended?.key, "quickjump", "Gold Quick Jump beats low-meta Silver filler");
});

test("retains Gold abilities over Bronze hype fillers, keeps Gold Route Technician on WR1 during partial overlap splits, and prefers Gold Evasive over Juke Box", () => {
  const rules: LimitRuleInput[] = [
    { id: "lim-rt", label: "Route Technician", keys: ["routetechnician"], max: 1, perSide: false },
    { id: "lim-se", label: "Short Elite", keys: ["shortelite"], max: 1, perSide: false },
    { id: "lim-me", label: "Mid Elite", keys: ["midelite"], max: 1, perSide: false },
  ];
  const s1234 = {
    1: { tier: "Gold" as const, borderline: false },
    2: { tier: "Gold" as const, borderline: false },
    3: { tier: "Gold" as const, borderline: false },
    4: { tier: "Gold" as const, borderline: false },
  };
  const s1234Bronze = {
    1: { tier: "Bronze" as const, borderline: false },
    2: { tier: "Bronze" as const, borderline: false },
    3: { tier: "Bronze" as const, borderline: false },
    4: { tier: "Bronze" as const, borderline: false },
  };
  const cutEff = ["Catching_ChanceReceiverWinOnCut"];
  const routeTechGold = cand({ key: "routetechnician", title: "Route Technician", limitRuleId: "lim-rt", statScore: 93, leagueCount: 16, counterScore: 100, effects: ["Catching_ChanceCounterOutcome_OffWin", ...cutEff], slotTiers: { 3: { tier: "Gold", borderline: false }, 4: { tier: "Gold", borderline: false } } });
  const routeTechBronze = cand({ key: "routetechnician", title: "Route Technician", limitRuleId: "lim-rt", statScore: 31, leagueCount: 16, counterScore: 100, effects: ["Catching_ChanceCounterOutcome_OffWin", ...cutEff], slotTiers: { 3: { tier: "Bronze", borderline: false }, 4: { tier: "Bronze", borderline: false } } });
  const shortEliteBronze = cand({ key: "shortelite", title: "Short Elite", limitRuleId: "lim-se", statScore: 95, leagueCount: 16, effects: cutEff, slotTiers: s1234Bronze });
  const midEliteGold = cand({ key: "midelite", title: "Mid Elite", limitRuleId: "lim-me", statScore: 57, leagueCount: 6, effects: cutEff, slotTiers: s1234 });
  const deepOutGold = cand({ key: "deepoutelite", title: "Deep Out Elite", statScore: 53, leagueCount: 8, effects: ["Catching_DeepOut"], slotTiers: s1234 });
  const deepInBronze = cand({ key: "deepinelite", title: "Deep In Elite", statScore: 100, leagueCount: 15, effects: ["Catching_DeepIn"], slotTiers: s1234Bronze });
  const acrobatSilver = cand({ key: "acrobat", title: "Acrobat", statScore: 15, leagueCount: 6, effects: ["Catching_Diving"], slotTiers: { 1: { tier: "Silver", borderline: false }, 2: { tier: "Silver", borderline: false } } });
  const midInGold = cand({ key: "midinelite", title: "Mid In Elite", statScore: 60, leagueCount: 10, effects: ["Catching_MidIn"], slotTiers: s1234 });
  const evasiveGold = cand({ key: "evasive", title: "Evasive", statScore: 40, leagueCount: 6, effects: ["BallCarrier_Juke", "BallCarrier_Spin"], slotTiers: s1234 });
  const jukeGold = cand({ key: "jukebox", title: "Juke Box", statScore: 55, leagueCount: 15, effects: ["BallCarrier_Juke"], slotTiers: s1234 });

  const input: TeamAbilityPlanInput = {
    slug: "test", teamAbbr: "NYJ", teamName: "New York Jets", seasonLabel: "2028 Week 10",
    hasRatings: true, rules, violations: [],
    players: [
      player({
        id: 1, name: "WR One", pos: "WR", side: "offense", ovr: 99, priority: 1.84,
        slots: [
          { n: 1, ovr: 75, title: "", key: "", tier: "" },
          { n: 2, ovr: 80, title: "Deep Out Elite", key: "deepoutelite", tier: "Gold" },
          { n: 3, ovr: 85, title: "Route Technician", key: "routetechnician", tier: "Gold" },
          { n: 4, ovr: 95, title: "Mid Elite", key: "midelite", tier: "Gold" },
        ],
        candidates: [routeTechGold, shortEliteBronze, midEliteGold, deepOutGold, deepInBronze, acrobatSilver],
      }),
      player({
        id: 2, name: "WR Two", pos: "WR", side: "offense", ovr: 92, priority: 1.59,
        slots: [
          { n: 1, ovr: 75, title: "Short Elite", key: "shortelite", tier: "Bronze" },
          { n: 2, ovr: 80, title: "", key: "", tier: "" },
        ],
        candidates: [shortEliteBronze, midInGold],
      }),
      player({
        id: 3, name: "TE One", pos: "TE", side: "offense", ovr: 97, priority: 1.61,
        slots: [{ n: 3, ovr: 85, title: "", key: "", tier: "" }],
        candidates: [routeTechBronze, deepOutGold],
      }),
      player({
        id: 4, name: "HB One", pos: "HB", side: "offense", ovr: 99, priority: 1.76,
        slots: [{ n: 1, ovr: 75, title: "Evasive", key: "evasive", tier: "Gold" }],
        candidates: [evasiveGold, jukeGold],
      }),
    ],
  };

  const rec = recommendTeamAbilities(input, BASE_CONTROLS);
  const wr1Keys = new Set(rec.players.find((r) => r.player.id === 1)!.slots.map((s) => s.recommended?.key));
  const wr2Keys = new Set(rec.players.find((r) => r.player.id === 2)!.slots.map((s) => s.recommended?.key));
  const hbKeys = new Set(rec.players.find((r) => r.player.id === 4)!.slots.map((s) => s.recommended?.key));

  assert.ok(wr1Keys.has("routetechnician"), "WR1 keeps Gold Route Technician instead of downgrading to Bronze on TE");
  assert.ok(wr1Keys.has("deepoutelite"), "Gold Deep Out Elite beats Bronze Deep In Elite");
  assert.ok(wr1Keys.has("midelite"), "WR1 keeps Gold Mid Elite");
  assert.ok(wr2Keys.has("shortelite"), "WR2 gets Bronze Short Elite split off WR1");
  assert.ok(hbKeys.has("evasive"), "Gold Evasive beats Gold Juke Box");
});

test("strong Gold non-limited ability beats lower-tier limited (reassigning to teammate or marking Outscored by Gold), and Bronze Human Joystick beats Gold fillers", () => {
  const rules: LimitRuleInput[] = [
    { id: "lim-acro", label: "Acrobat", keys: ["acrobat"], max: 1, perSide: false },
  ];
  const s1Gold = { 1: { tier: "Gold" as const, borderline: false } };
  const s1Silver = { 1: { tier: "Silver" as const, borderline: false } };
  const s1Bronze = { 1: { tier: "Bronze" as const, borderline: false } };
  const s34Bronze = { 3: { tier: "Bronze" as const, borderline: false }, 4: { tier: "Bronze" as const, borderline: false } };
  const s34Gold = { 3: { tier: "Gold" as const, borderline: false }, 4: { tier: "Gold" as const, borderline: false } };

  const acroSilver = cand({ key: "acrobat", title: "Acrobat", limitRuleId: "lim-acro", statScore: 20, leagueCount: 5, effects: ["Catching_Diving"], slotTiers: s1Silver });
  const slotOMaticGold = cand({ key: "slotomatic", title: "Slot-O-Matic", statScore: 55, leagueCount: 15, effects: ["Catching_Slot"], slotTiers: s1Gold });
  const fillerBronze = cand({ key: "energizer", title: "Energizer", statScore: 20, leagueCount: 3, effects: ["Stamina_Gain"], slotTiers: s1Bronze });

  // Case 1: WR1 has Gold Slot-O-Matic vs Silver Acrobat, WR2 only has Bronze filler ->
  // WR1 keeps Gold Slot-O-Matic and Silver Acrobat moves to WR2!
  const recSplit = recommendTeamAbilities({
    slug: "test", teamAbbr: "NYJ", teamName: "New York Jets", seasonLabel: "2028 Week 10",
    hasRatings: true, rules, violations: [],
    players: [
      player({
        id: 1, name: "WR One", pos: "WR", side: "offense", ovr: 99, priority: 1.84,
        slots: [{ n: 1, ovr: 75, title: "", key: "", tier: "" }],
        candidates: [acroSilver, slotOMaticGold],
      }),
      player({
        id: 2, name: "WR Two", pos: "WR", side: "offense", ovr: 86, priority: 1.2,
        slots: [{ n: 1, ovr: 75, title: "", key: "", tier: "" }],
        candidates: [acroSilver, fillerBronze],
      }),
    ],
  }, BASE_CONTROLS);
  assert.equal(recSplit.players.find((r) => r.player.id === 1)!.slots[0].recommended?.key, "slotomatic", "WR1 takes Gold Slot-O-Matic over Silver Acrobat");
  assert.equal(recSplit.players.find((r) => r.player.id === 2)!.slots[0].recommended?.key, "acrobat", "Silver Acrobat reassigns to WR2");

  // Case 2: Only WR1 qualifies -> Acrobat is left unassigned as Outscored by Gold (not slot-blocked)
  const recAlone = recommendTeamAbilities({
    slug: "test", teamAbbr: "NYJ", teamName: "New York Jets", seasonLabel: "2028 Week 10",
    hasRatings: true, rules, violations: [],
    players: [
      player({
        id: 1, name: "WR One", pos: "WR", side: "offense", ovr: 99, priority: 1.84,
        slots: [{ n: 1, ovr: 75, title: "", key: "", tier: "" }],
        candidates: [acroSilver, slotOMaticGold],
      }),
    ],
  }, BASE_CONTROLS);
  assert.equal(recAlone.players[0].slots[0].recommended?.key, "slotomatic");
  assert.equal(recAlone.summary.limitedSlotBlocked, 0);
  assert.ok(recAlone.limited[0].blockedReason?.includes("Outscored by Gold"));

  // Case 3: Bronze Human Joystick beats Gold Energizer and Silver Acrobat on an HB
  const hjBronze = cand({ key: "humanjoystick", title: "Human Joystick", statScore: 40, leagueCount: 8, effects: ["Running_EnableSwerveLoco"], slotTiers: s34Bronze });
  const energizerGold = cand({ key: "energizer", title: "Energizer", statScore: 50, leagueCount: 15, effects: ["Stamina_Gain"], slotTiers: s34Gold });
  const acroSlot3Silver = cand({ key: "acrobat", title: "Acrobat", limitRuleId: "lim-acro", statScore: 20, leagueCount: 5, effects: ["Catching_Diving"], slotTiers: { 3: { tier: "Silver", borderline: false } } });
  const recHb = recommendTeamAbilities({
    slug: "test", teamAbbr: "CLE", teamName: "Cleveland Browns", seasonLabel: "2028 Week 10",
    hasRatings: true, rules, violations: [],
    players: [
      player({
        id: 3, name: "Star HB", pos: "HB", side: "offense", ovr: 97, priority: 1.7,
        slots: [{ n: 3, ovr: 85, title: "", key: "", tier: "" }],
        candidates: [hjBronze, energizerGold, acroSlot3Silver],
      }),
    ],
  }, BASE_CONTROLS);
  assert.equal(recHb.players[0].slots[0].recommended?.key, "humanjoystick", "Bronze Human Joystick beats Gold Energizer and Silver Acrobat");
});

test("TE only allows Run Protector among blocking abilities, and Stage 2b never pushes Bronze limited onto a teammate's Gold/higher slot", () => {
  const rules: LimitRuleInput[] = [
    { id: "lim-sp", label: "Secure Protector", keys: ["secureprotector"], max: 1, perSide: false },
    { id: "lim-ad", label: "All Day", keys: ["allday"], max: 1, perSide: false },
  ];
  const s1Bronze = { 1: { tier: "Bronze" as const, borderline: false } };
  const s1Silver = { 1: { tier: "Silver" as const, borderline: false } };
  const s1Gold = { 1: { tier: "Gold" as const, borderline: false } };

  const secProtBronze = cand({ key: "secureprotector", title: "Secure Protector", limitRuleId: "lim-sp", statScore: 40, effects: ["Blocking_Pass"], slotTiers: s1Bronze });
  const secProtSilver = cand({ key: "secureprotector", title: "Secure Protector", limitRuleId: "lim-sp", statScore: 40, effects: ["Blocking_Pass"], slotTiers: s1Silver });
  const allDayBronze = cand({ key: "allday", title: "All Day", limitRuleId: "lim-ad", statScore: 30, effects: ["Blocking_Pocket"], slotTiers: s1Bronze });
  const passProtGold = cand({ key: "passprotector", title: "Pass Protector", statScore: 80, effects: ["Blocking_Pass"], slotTiers: s1Gold });
  const runProtBronze = cand({ key: "runprotector", title: "Run Protector", statScore: 35, effects: ["Blocking_Run"], slotTiers: s1Bronze });
  const matadorSilver = cand({ key: "matador", title: "Matador", statScore: 50, effects: ["Blocking_Bull"], slotTiers: s1Silver });
  const screenProtGold = cand({ key: "screenprotector", title: "Screen Protector", statScore: 60, effects: ["Blocking_Screen"], slotTiers: s1Gold });
  const midOutGold = cand({ key: "midoutelite", title: "Mid Out Elite", statScore: 55, effects: ["Catching_Mid"], slotTiers: s1Gold });

  // Case 1: TE with Run Protector + disallowed blocking abilities -> TE picks Run Protector and ignores Secure Protector / All Day / Pass Protector / Matador / Screen Protector
  const teOnly = recommendTeamAbilities({
    slug: "test", teamAbbr: "NYJ", teamName: "New York Jets", seasonLabel: "2028 Week 10",
    hasRatings: true, rules, violations: [],
    players: [
      player({
        id: 1, name: "Star TE", pos: "TE", side: "offense", ovr: 96, priority: 1.6,
        slots: [{ n: 1, ovr: 75, title: "", key: "", tier: "" }],
        candidates: [secProtBronze, allDayBronze, passProtGold, matadorSilver, screenProtGold, runProtBronze],
      }),
    ],
  }, BASE_CONTROLS);
  assert.equal(teOnly.players[0].slots[0].recommended?.key, "runprotector", "TE picks Run Protector over disallowed blocking abilities");
  assert.equal(teOnly.limited.length, 0, "TE is not listed on Secure Protector or All Day limited board");

  // Case 2: RT prefers Gold Pass Protector over Silver Secure Protector, and Center already has Gold Mid/Pass/Run Protector (higher score than Bronze Secure Protector) ->
  // Stage 2b does not force Bronze Secure Protector onto Center (left unassigned as Outscored by Gold)
  const noPushToGold = recommendTeamAbilities({
    slug: "test", teamAbbr: "NYJ", teamName: "New York Jets", seasonLabel: "2028 Week 10",
    hasRatings: true, rules: [rules[0]], violations: [],
    players: [
      player({
        id: 2, name: "Star RT", pos: "RT", side: "offense", ovr: 97, priority: 1.7,
        slots: [{ n: 1, ovr: 75, title: "", key: "", tier: "" }],
        candidates: [secProtSilver, passProtGold],
      }),
      player({
        id: 3, name: "Star TE", pos: "TE", side: "offense", ovr: 95, priority: 1.5,
        slots: [{ n: 1, ovr: 75, title: "", key: "", tier: "" }],
        candidates: [secProtBronze, runProtBronze, midOutGold],
      }),
      player({
        id: 4, name: "Star C", pos: "C", side: "offense", ovr: 92, priority: 1.4,
        slots: [{ n: 1, ovr: 75, title: "", key: "", tier: "" }],
        candidates: [secProtBronze, passProtGold],
      }),
    ],
  }, BASE_CONTROLS);
  assert.equal(noPushToGold.players.find((r) => r.player.id === 2)!.slots[0].recommended?.key, "passprotector");
  assert.equal(noPushToGold.players.find((r) => r.player.id === 3)!.slots[0].recommended?.key, "midoutelite");
  assert.equal(noPushToGold.players.find((r) => r.player.id === 4)!.slots[0].recommended?.key, "passprotector", "Bronze Secure Protector does not displace Center's Gold Pass Protector");
  assert.ok(noPushToGold.limited[0].blockedReason?.includes("Outscored by Gold"));
});

test("does not triple-count partial overlap across mutually exclusive route zones (Gold Red Zone Threat beats Bronze Run Protector)", () => {
  const catchEff = [
    "Catching_CatchTiming_PerfectWindowTickMod",
    "Catching_ChanceBlockCatchTackleOutcome_Knockout",
    "Catching_ChanceBlockMpCatchOutcome_DropKnockout",
    "Catching_ChanceDisablePostCatchKnockouts",
    "Catching_ChanceSpCatch",
  ];
  const midIn = cand({
    key: "midinelite", title: "Mid In Elite", statScore: 86, leagueCount: 12,
    triggers: ["IsPassBetween9And21YardsFromLOS", "IsThrowTargetInsideNumbers"],
    effects: ["AIHint_Ability_MidInElite", ...catchEff],
    slotTiers: { 1: { tier: "Gold", borderline: false } },
  });
  const midOut = cand({
    key: "midoutelite", title: "Mid Out Elite", statScore: 100, leagueCount: 14,
    triggers: ["GetPlayerYardsPastLOS"],
    effects: ["AIHint_Ability_MidOutElite", ...catchEff],
    slotTiers: { 2: { tier: "Gold", borderline: false } },
  });
  const deepOut = cand({
    key: "deepoutelite", title: "Deep Out Elite", statScore: 20, leagueCount: 6,
    triggers: ["GetPlayerYardsPastLOS", "IsPass19+YardsFromLOS"],
    effects: ["AIHint_Ability_DeepOutElite", ...catchEff],
    slotTiers: { 3: { tier: "Gold", borderline: false } },
  });
  const rztGold = cand({
    key: "redzonethreat", title: "Red Zone Threat", statScore: 20, leagueCount: 6,
    triggers: ["HasMPCatchPositionalAdvantage", "IsInRedZone"],
    effects: [...catchEff, "Catching_ChanceMidAirOutcome_Catch", "Catching_ChanceMpCatchWin"],
    slotTiers: { 4: { tier: "Gold", borderline: false } },
  });
  const runProtBronze = cand({
    key: "runprotector", title: "Run Protector", statScore: 41, leagueCount: 15,
    triggers: ["IsRunPlay"],
    effects: ["Blocking_Run"],
    slotTiers: { 4: { tier: "Bronze", borderline: false } },
  });

  const rec = recommendTeamAbilities({
    slug: "test", teamAbbr: "NYJ", teamName: "New York Jets", seasonLabel: "2028 Week 10",
    hasRatings: true, rules: [], violations: [],
    players: [
      player({
        id: 1, name: "Kenyon Sadiq", pos: "TE", side: "offense", ovr: 97, priority: 1.61,
        slots: [
          { n: 1, ovr: 75, title: "", key: "", tier: "" },
          { n: 2, ovr: 80, title: "Mid Out Elite", key: "midoutelite", tier: "Gold" },
          { n: 3, ovr: 85, title: "Deep Out Elite", key: "deepoutelite", tier: "Gold" },
          { n: 4, ovr: 95, title: "Red Zone Threat", key: "redzonethreat", tier: "Gold" },
        ],
        candidates: [midIn, midOut, deepOut, rztGold, runProtBronze],
      }),
    ],
  }, BASE_CONTROLS);

  assert.equal(
    rec.players[0].slots.find((s) => s.slotN === 4)?.recommended?.key,
    "redzonethreat",
    "Gold Red Zone Threat beats Bronze Run Protector when paired with Mid In / Mid Out / Deep Out Elite",
  );
});

// ---------------- ability synergies ----------------

const DON_EFFECTS = ["BlockingDef_ChanceUpgradeDefWinToSuper_DefensiveMove", "BlockingDef_DefMoveStaminaScaler"];
const EC_EFFECTS = ["BlockingDef_DefMoveStaminaScaler"];
const IR_EFFECTS = ["BlockingDef_ChanceSheddingBlockRestoresStamina", "BlockingDef_RestoreFatigueOnShedWin"];

function tiersFor(tier: TierName, slots: number): CandidateAbility["slotTiers"] {
  return Object.fromEntries(Array.from({ length: slots }, (_, i) => [i + 1, { tier, borderline: false }]));
}

function slotsFor(n: number): RecommenderPlayer["slots"] {
  return Array.from({ length: n }, (_, i) => ({ n: i + 1, ovr: 70 + (i + 1) * 5, title: "", key: "", tier: "" }));
}

const DON_PC_RULES: LimitRuleInput[] = [
  { id: "lim-don", label: "Double Or Nothing", keys: ["doubleornothing"], max: 1, perSide: false },
  { id: "lim-pc", label: "Pass Committed", keys: ["passcommitted"], max: 1, perSide: false },
];

function planOf(players: RecommenderPlayer[], rules: LimitRuleInput[] = DON_PC_RULES): TeamAbilityPlanInput {
  return {
    slug: "test", teamAbbr: "CHI", teamName: "Chicago Bears", seasonLabel: "2028 Week 10",
    hasRatings: true, rules, violations: [], players,
  };
}

/** A 4-slot edge rusher with DoN (limited), Pass Committed (limited), Extra Credit, Instant Rebate and plain alternatives. */
function edgeWithPartners(partnerTier: TierName, altTier: TierName, nAlts: number): RecommenderPlayer {
  const cands = [
    cand({ key: "doubleornothing", title: "Double Or Nothing", limitRuleId: "lim-don", statScore: 70, effects: DON_EFFECTS, slotTiers: tiersFor("Bronze", 4) }),
    cand({ key: "passcommitted", title: "Pass Committed", limitRuleId: "lim-pc", statScore: 30, leagueCount: 6, effects: ["BlockingDef_PassCommitted"], slotTiers: tiersFor(partnerTier, 4) }),
    cand({ key: "extracredit", title: "Extra Credit", statScore: 30, leagueCount: 6, effects: EC_EFFECTS, slotTiers: tiersFor(partnerTier, 4) }),
    cand({ key: "instantrebate", title: "Instant Rebate", statScore: 25, leagueCount: 5, effects: IR_EFFECTS, slotTiers: tiersFor(partnerTier, 4) }),
    ...Array.from({ length: nAlts }, (_, i) =>
      cand({ key: `alt${i}`, title: `Alt ${i}`, statScore: 50, leagueCount: 12, effects: [`alt_effect_${i}`], slotTiers: tiersFor(altTier, 4) })),
  ];
  return player({ id: 1, name: "Edge One", pos: "LEDG", side: "defense", priority: 1.4, stamina: 80, slots: slotsFor(4), candidates: cands });
}

const keysOf = (rec: ReturnType<typeof recommendTeamAbilities>, id: number) =>
  rec.players.find((r) => r.player.id === id)!.slots.map((s) => s.recommended?.key);

test("synergy: an edge rusher gets Double Or Nothing, Extra Credit, Instant Rebate and Pass Committed together, but Gold alternatives still beat Bronze partners", () => {
  const paired = recommendTeamAbilities(planOf([edgeWithPartners("Silver", "Silver", 6)]), BASE_CONTROLS);
  const pairedKeys = keysOf(paired, 1);
  for (const k of ["doubleornothing", "extracredit", "instantrebate", "passcommitted"]) {
    assert.ok(pairedKeys.includes(k), `${k} is in the 4-slot stack: ${pairedKeys.join(", ")}`);
  }

  const tierWins = recommendTeamAbilities(planOf([edgeWithPartners("Bronze", "Gold", 6)]), BASE_CONTROLS);
  const tierKeys = keysOf(tierWins, 1);
  assert.ok(!tierKeys.includes("extracredit") && !tierKeys.includes("instantrebate"),
    `Bronze partners lose to clearly stronger Gold alternatives: ${tierKeys.join(", ")}`);
  assert.ok(tierKeys.filter((k) => k?.startsWith("alt")).length >= 2, "Gold alternatives fill the slots");
});

test("synergy: Double Or Nothing + Extra Credit is a pair, not a redundant overlap", () => {
  const don = cand({ key: "doubleornothing", title: "Double Or Nothing", limitRuleId: "lim-don", statScore: 70, effects: DON_EFFECTS });
  const ec = cand({ key: "extracredit", title: "Extra Credit", statScore: 30, effects: EC_EFFECTS });
  const rec = recommendTeamAbilities(
    planOf([player({ id: 1, name: "Edge One", pos: "LEDG", side: "defense", candidates: [don, ec] })]),
    BASE_CONTROLS,
  );
  assert.deepEqual(keysOf(rec, 1).sort(), ["doubleornothing", "extracredit"]);
  assert.deepEqual(rec.players[0].overlaps, [], "no overlap reported for Double Or Nothing + Extra Credit");

  // Control: two unrelated abilities that share an effect id are still reported.
  const a = cand({ key: "plaina", title: "Plain A", effects: ["Shared_Effect"] });
  const b = cand({ key: "plainb", title: "Plain B", effects: ["Shared_Effect"] });
  const control = recommendTeamAbilities(
    planOf([player({ id: 1, name: "Edge One", pos: "LEDG", side: "defense", candidates: [a, b] })]),
    BASE_CONTROLS,
  );
  assert.equal(control.players[0].overlaps.length, 1);
});

test("synergy: El Toro is avoided beside Double Or Nothing when a similar alternative exists", () => {
  const don = cand({ key: "doubleornothing", title: "Double Or Nothing", limitRuleId: "lim-don", statScore: 70, effects: DON_EFFECTS });
  const elToro = cand({ key: "eltoro", title: "El Toro", statScore: 62, leagueCount: 10, effects: ["BlockingDef_ChanceBullRushMaxPointsSuperWin"] });
  const alt = cand({ key: "swimclub", title: "Swim Club", statScore: 55, leagueCount: 10, effects: ["BlockingDef_Swim"] });
  const rules = [DON_PC_RULES[0]];

  const withDon = recommendTeamAbilities(
    planOf([player({ id: 1, name: "Edge One", pos: "LEDG", side: "defense", slots: slotsFor(2), candidates: [don, elToro, alt] })], rules),
    BASE_CONTROLS,
  );
  assert.deepEqual(keysOf(withDon, 1).sort(), ["doubleornothing", "swimclub"], "El Toro loses its slot next to Double Or Nothing");

  const withoutDon = recommendTeamAbilities(
    planOf([player({ id: 1, name: "Edge One", pos: "LEDG", side: "defense", slots: slotsFor(1), candidates: [elToro, alt] })], rules),
    BASE_CONTROLS,
  );
  assert.deepEqual(keysOf(withoutDon, 1), ["eltoro"], "El Toro is the better pick on its own");
});

test("synergy: low stamina raises the value of stamina relief", () => {
  assert.equal(staminaReliefFactor(null), 1);
  assert.equal(staminaReliefFactor(88), 1);
  assert.equal(staminaReliefFactor(40), 1.35);
  assert.equal(staminaReliefFactor(99), 0.75);
  assert.ok(staminaReliefFactor(70) > staminaReliefFactor(80));

  const don = cand({ key: "doubleornothing", title: "Double Or Nothing", limitRuleId: "lim-don", statScore: 70, effects: DON_EFFECTS, slotTiers: tiersFor("Silver", 2) });
  const ir = cand({ key: "instantrebate", title: "Instant Rebate", statScore: 20, leagueCount: 5, effects: IR_EFFECTS, slotTiers: tiersFor("Silver", 2) });
  const mk = (stamina: number | null, candidates: CandidateAbility[]) =>
    player({ id: 1, name: "Edge One", pos: "LEDG", side: "defense", stamina, slots: slotsFor(2), candidates });
  const score = (stamina: number | null, cands = [don, ir]) =>
    solvePlayerSlots(mk(stamina, cands), BASE_CONTROLS, new Map(), new Set(["doubleornothing"])).score;
  // What Instant Rebate adds next to Double Or Nothing
  const relief = (stamina: number | null) => score(stamina) - score(stamina, [don]);
  assert.ok(relief(60) > relief(null), "tires sooner -> more relief");
  assert.equal(score(88), score(null));
  assert.ok(relief(null) > relief(99), "high stamina -> less relief");
  assert.ok(score(60) < score(99), "but a low stamina rusher is never the better Double Or Nothing holder");

  // An alternative worth 22 more than Instant Rebate on its own: a 60 STA rusher takes Instant Rebate, a 99 STA rusher does not.
  const irBase = candidateSlotScore(mk(null, [don, ir]), 1, ir, BASE_CONTROLS);
  const alt = cand({ key: "swimclub", title: "Swim Club", statScore: 20 + 22 / 0.36, leagueCount: 5, effects: ["BlockingDef_Swim"], slotTiers: tiersFor("Silver", 2) });
  const altBase = candidateSlotScore(mk(null, [alt]), 1, alt, BASE_CONTROLS);
  assert.ok(Math.abs(altBase - irBase - 22) < 0.6, `alternative is about 22 above Instant Rebate (${altBase} vs ${irBase})`);
  const pick = (stamina: number) => solvePlayerSlots(mk(stamina, [don, ir, alt]), BASE_CONTROLS, new Map(), new Set(["doubleornothing"])).bySlot;
  assert.ok([...pick(60).values()].includes("instantrebate"), "low stamina keeps Instant Rebate");
  assert.ok([...pick(99).values()].includes("swimclub"), "high stamina prefers the alternative");
});

test("synergy: Pass Committed moves to the Double Or Nothing holder when equal players could hold either, keeping both deployed", () => {
  const mkCands = (donStat: number, pcStat: number) => [
    cand({ key: "doubleornothing", title: "Double Or Nothing", limitRuleId: "lim-don", statScore: donStat, effects: DON_EFFECTS, slotTiers: tiersFor("Silver", 3) }),
    cand({ key: "passcommitted", title: "Pass Committed", limitRuleId: "lim-pc", statScore: pcStat, effects: ["BlockingDef_PassCommitted"], slotTiers: tiersFor("Silver", 3) }),
    cand({ key: "swimclub", title: "Swim Club", statScore: 45, leagueCount: 15, effects: ["BlockingDef_Swim"], slotTiers: tiersFor("Silver", 3) }),
    cand({ key: "bullrush", title: "Bull Rush", statScore: 44, leagueCount: 15, effects: ["BlockingDef_Bull"], slotTiers: tiersFor("Silver", 3) }),
    cand({ key: "ripmove", title: "Rip Move", statScore: 43, leagueCount: 15, effects: ["BlockingDef_Rip"], slotTiers: tiersFor("Silver", 3) }),
    cand({ key: "spinmove", title: "Spin Move", statScore: 42, leagueCount: 15, effects: ["BlockingDef_Spin"], slotTiers: tiersFor("Silver", 3) }),
  ];
  // Player 1 is slightly better at Double Or Nothing, player 2 slightly better at Pass Committed,
  // so a one-ability-at-a-time pass splits them; the synergy is worth more than that small edge.
  const input = planOf([
    player({ id: 1, name: "Edge One", pos: "LEDG", side: "defense", priority: 1.3, slots: slotsFor(3), candidates: mkCands(80, 40) }),
    player({ id: 2, name: "Edge Two", pos: "REDG", side: "defense", priority: 1.3, slots: slotsFor(3), candidates: mkCands(66, 42) }),
  ]);
  const rec = recommendTeamAbilities(input, BASE_CONTROLS);
  const holders = (key: string) => rec.players.filter((r) => r.slots.some((s) => s.recommended?.key === key)).map((r) => r.player.id);
  assert.deepEqual(holders("doubleornothing"), [1], "Double Or Nothing deployed once");
  assert.deepEqual(holders("passcommitted"), [1], "Pass Committed deployed once, on the Double Or Nothing holder");
  const pcSlot = rec.players.find((r) => r.player.id === 1)!.slots.find((s) => s.recommended?.key === "passcommitted")!;
  assert.ok(pcSlot.recommended!.reasons.some((r) => r.startsWith("Pairs with Double Or Nothing")));
  assert.equal(rec.limited.reduce((a, l) => a + l.assigned.length, 0), 2, "both limited abilities stay deployed");
});

test("synergy: Fearless + Deadeye counts once per stack, and Roaming Deadeye is not a partner", () => {
  assert.equal(synergyRule("fearless", "roamingdeadeye"), undefined);
  const gold = (key: string) => ({ key, tier: "Gold" });
  const one = stackSynergies([gold("fearless"), gold("pocketdeadeye")], "QB", 1);
  const two = stackSynergies([gold("fearless"), gold("pocketdeadeye"), gold("insidedeadeye"), gold("longrangedeadeye")], "QB", 1);
  assert.equal(one.length, 1);
  assert.equal(two.length, 1, "three Deadeyes next to Fearless still count one pair");
  assert.equal(two[0].value, one[0].value);

  const titles: Record<string, string> = { fearless: "Fearless", pocketdeadeye: "Pocket Deadeye", insidedeadeye: "Inside Deadeye" };
  const cands = ["fearless", "pocketdeadeye", "insidedeadeye"].map((k, i) =>
    cand({ key: k, title: titles[k], statScore: 40, effects: [`fx_${i}`], slotTiers: tiersFor("Gold", 3) }));
  const rec = recommendTeamAbilities(
    planOf([player({ id: 1, name: "Passer One", pos: "QB", side: "offense", slots: slotsFor(3), candidates: cands })], []),
    BASE_CONTROLS,
  );
  const fearless = rec.players[0].slots.find((s) => s.recommended?.key === "fearless")!;
  assert.equal(fearless.recommended!.reasons.filter((r) => r.startsWith("Pairs with")).length, 1);
  const deadeyes = rec.players[0].slots.filter((s) => s.recommended?.key.endsWith("deadeye"));
  assert.equal(deadeyes.filter((s) => s.recommended!.reasons.some((r) => r.startsWith("Pairs with Fearless"))).length, 1);
});

test("synergy: tier scaling, Double Or Nothing + Extra Credit tiers, Relentless penalties and the pair table are consistent", () => {
  const val = (a: string, ta: string, b: string, tb: string, pos = "LEDG") =>
    stackSynergies([{ key: a, tier: ta }, { key: b, tier: tb }], pos, 1).reduce((s, x) => s + x.value, 0);
  // Double Or Nothing + Instant Rebate / B.O.G.O. keep their old flat values (B.O.G.O. only without Instant Rebate)
  assert.equal(val("doubleornothing", "Bronze", "instantrebate", "Bronze"), 22);
  assert.equal(val("doubleornothing", "Gold", "instantrebate", "Gold", "DT"), 34);
  assert.equal(val("doubleornothing", "Bronze", "bogo", "Bronze"), 8);
  assert.equal(val("doubleornothing", "Bronze", "bogo", "Bronze", "DT"), 12);
  const withIr = stackSynergies([{ key: "doubleornothing" }, { key: "instantrebate" }, { key: "bogo" }], "DT", 1);
  assert.deepEqual(withIr.map((s) => s.value), [34]);
  // Double Or Nothing + Extra Credit is worth more when Double Or Nothing is a lower tier
  assert.ok(val("doubleornothing", "Bronze", "extracredit", "Gold") > val("doubleornothing", "Silver", "extracredit", "Gold"));
  assert.ok(val("doubleornothing", "Silver", "extracredit", "Gold") > val("doubleornothing", "Gold", "extracredit", "Gold"));
  assert.ok(val("doubleornothing", "Gold", "extracredit", "Gold") > val("doubleornothing", "Gold", "extracredit", "Bronze"));
  // Other pairs use the lower tier of the two
  assert.ok(Math.abs(val("allday", "Gold", "toughnut", "Bronze") - 6 * 0.6) < 1e-9);
  assert.ok(Math.abs(val("allday", "Silver", "toughnut", "Gold") - 6 * 0.85) < 1e-9);
  // Penalties are never scaled
  assert.equal(val("eltoro", "Bronze", "doubleornothing", "Bronze"), -10);
  assert.equal(val("relentless", "Single", "extracredit", "Bronze"), -8);
  assert.equal(val("relentless", "Single", "bogo", "Gold"), -8);

  const seen = new Set<string>();
  for (const r of SYNERGY_RULES) {
    assert.notEqual(r.a, r.b);
    const k = [r.a, r.b].sort().join("|");
    assert.ok(!seen.has(k), `duplicate pair ${k}`);
    seen.add(k);
  }
});

test("synergy: a slot lists at most two pair reasons, strongest first, and the Discord reason surfaces them", () => {
  const rec = recommendTeamAbilities(planOf([edgeWithPartners("Silver", "Silver", 6)]), BASE_CONTROLS);
  const slots = rec.players[0].slots;
  const donSlot = slots.find((s) => s.recommended?.key === "doubleornothing")!;
  const pairReasons = donSlot.recommended!.reasons.filter((r) => r.startsWith("Pairs with"));
  assert.equal(pairReasons.length, 2, "Double Or Nothing has 3 partners but lists only 2");
  assert.ok(pairReasons[0].startsWith("Pairs with Instant Rebate"), "strongest pair first");
  const ecSlot = slots.find((s) => s.recommended?.key === "extracredit")!;
  assert.ok(ecSlot.recommended!.reasons.includes("Pairs with Double Or Nothing (cuts its extra stamina cost)"));
  const irSlot = slots.find((s) => s.recommended?.key === "instantrebate")!;
  assert.ok(irSlot.recommended!.reasons.includes("Pairs with Double Or Nothing (restores pass-rush stamina)"));
  // "Top league stat meta" is listed before the pair reason, but the pair reason is what the Discord line shows
  const reasons = ["Silver tier", "Top league stat meta", "Pairs with Double Or Nothing (cuts its extra stamina cost)", "Limited (roster 1/1)"];
  assert.equal(pickSlotReason({ ...ecSlot.recommended!, reasons }, "swap"), reasons[2]);
  assert.ok(pickSlotReason(ecSlot.recommended!, ecSlot.status).startsWith("Pairs with"));
});

// ---------------- solver exactness and speed ----------------

function mulberry32(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const SYNERGY_KEYS = [...new Set(SYNERGY_RULES.flatMap((r) => [r.a, r.b]))];
const TIER_CHOICES: TierName[] = ["Bronze", "Silver", "Gold"];

function randomPlayer(rng: () => number, nSlots: number, nCands: number, effectPool: number): RecommenderPlayer {
  const filler = Array.from({ length: 20 }, (_, i) => `filler${i}`);
  const pool = [...SYNERGY_KEYS, ...filler].map((k) => ({ k, r: rng() })).sort((a, b) => a.r - b.r).map((x) => x.k);
  const keys = pool.slice(0, nCands);
  const candidates = keys.map((key, i) => {
    const slotTiers: CandidateAbility["slotTiers"] = {};
    for (let n = 1; n <= nSlots; n++) slotTiers[n] = { tier: TIER_CHOICES[Math.floor(rng() * 3)], borderline: rng() < 0.1 };
    return cand({
      key, title: key, slotTiers, statScore: Math.floor(rng() * 90), leagueCount: Math.floor(rng() * 25),
      effects: [`fx_${Math.floor(rng() * effectPool)}`, ...(rng() < 0.2 ? [`fx_${Math.floor(rng() * effectPool)}`] : [])],
      triggers: [], kind: i % 9 === 8 ? "X-Factor" : "Superstar",
    });
  });
  const pos = ["DT", "LEDG", "QB", "CB"][Math.floor(rng() * 4)];
  return player({
    id: 1, name: "Random", pos, side: pos === "QB" ? "offense" : "defense", stamina: rng() < 0.3 ? null : 55 + Math.floor(rng() * 44),
    slots: slotsFor(nSlots), candidates,
  });
}

/**
 * Best full assignment by trying every one: most required limited abilities placed first, then highest
 * score (the same order the solver uses). `fixed` slots are kept as given.
 */
function bruteForceBest(
  p: RecommenderPlayer,
  fixed: Map<number, string> = new Map(),
  required: Set<string> = new Set(),
): number {
  const byKey = new Map(p.candidates.map((c) => [c.key, c]));
  const usable = p.candidates.filter((c) =>
    required.has(c.key) || (!c.limitRuleId && isAutoPickAllowed(c, p)));
  const items: { slotN: number; c: CandidateAbility; base: number }[] = [];
  const used = new Set<string>();
  for (const [slotN, key] of fixed) {
    const c = byKey.get(key)!;
    items.push({ slotN, c, base: candidateSlotScore(p, slotN, c, BASE_CONTROLS) });
    used.add(key);
  }
  const free = p.slots.map((s) => s.n).filter((n) => !fixed.has(n));
  let bestReq = -1;
  let best = -Infinity;
  const go = (i: number, reqPlaced: number) => {
    if (i === free.length) {
      const sc = scoreAbilityStack(p, items);
      if (reqPlaced > bestReq || (reqPlaced === bestReq && sc > best)) { bestReq = reqPlaced; best = sc; }
      return;
    }
    let any = false;
    for (const c of usable) {
      if (used.has(c.key) || !c.slotTiers[free[i]]) continue;
      any = true;
      used.add(c.key);
      items.push({ slotN: free[i], c, base: candidateSlotScore(p, free[i], c, BASE_CONTROLS) });
      go(i + 1, reqPlaced + (required.has(c.key) ? 1 : 0));
      items.pop();
      used.delete(c.key);
    }
    if (!any) go(i + 1, reqPlaced);
  };
  go(0, 0);
  return Math.round(best * 10) / 10;
}

test("solver: the pruned search finds the same optimum as trying every assignment (seeded random candidate sets)", () => {
  const rng = mulberry32(20271214);
  for (let trial = 0; trial < 120; trial++) {
    const nSlots = 2 + Math.floor(rng() * 3); // 2..4 free slots
    const cutoff = nSlots >= 4 ? 7 : 10;
    const nCands = nSlots + 2 + Math.floor(rng() * (cutoff - nSlots - 1)); // never more than the per-slot cutoff
    const p = randomPlayer(rng, nSlots, nCands, 3 + Math.floor(rng() * 12));
    const solved = solvePlayerSlots(p, BASE_CONTROLS, new Map(), new Set()).score;
    assert.equal(solved, bruteForceBest(p), `trial ${trial}: ${nSlots} slots, ${nCands} candidates, ${p.pos}`);
  }
});

test("solver: stays exact with a locked slot and a required limited ability (seeded random candidate sets)", () => {
  const rng = mulberry32(424242);
  for (let trial = 0; trial < 80; trial++) {
    const nSlots = 3 + Math.floor(rng() * 2); // 3..4
    const p = randomPlayer(rng, nSlots, nSlots + 3, 12);
    const don = p.candidates.find((c) => c.key === "doubleornothing");
    if (don) don.limitRuleId = "lim-don";
    const locked = p.candidates.find((c) => !c.limitRuleId && isAutoPickAllowed(c, p))!;
    const fixed = new Map<number, string>([[1, locked.key]]);
    const required = new Set<string>(don ? ["doubleornothing"] : []);
    const solved = solvePlayerSlots(p, BASE_CONTROLS, fixed, required);
    assert.equal(solved.bySlot.get(1), locked.key, "locked slot is kept");
    assert.equal(solved.score, bruteForceBest(p, fixed, required), `trial ${trial}`);
  }
});

test("solver: a realistic 20-player roster solves quickly with synergy pairs everywhere", () => {
  const rng = mulberry32(99);
  const limitedKeys = ["doubleornothing", "passcommitted", "edgethreat", "interiorthreat", "unpredictable"];
  const rules: LimitRuleInput[] = limitedKeys.map((k) => ({ id: `lim-${k}`, label: k, keys: [k], max: 1, perSide: false }));
  const players: RecommenderPlayer[] = [];
  for (let i = 1; i <= 20; i++) {
    const pos = i <= 4 ? "DT" : i <= 8 ? "LEDG" : i <= 12 ? "CB" : i <= 14 ? "QB" : "WR";
    const p = randomPlayer(rng, 3 + (i % 3), 26, 200);
    p.id = i;
    p.pos = pos;
    p.side = i <= 12 ? "defense" : "offense";
    p.starter = i % 4 !== 0;
    for (const c of p.candidates) if (limitedKeys.includes(c.key)) c.limitRuleId = `lim-${c.key}`;
    players.push(p);
  }
  const t0 = performance.now();
  const rec = recommendTeamAbilities(planOf(players, rules), BASE_CONTROLS);
  const ms = performance.now() - t0;
  assert.equal(rec.players.length, 20);
  assert.ok(ms < 3000, `20-player roster solved in ${ms.toFixed(0)} ms`);

  const dense = randomPlayer(rng, 5, 40, 200);
  for (const c of dense.candidates) c.limitRuleId = null;
  const t1 = performance.now();
  solvePlayerSlots(dense, BASE_CONTROLS, new Map(), new Set());
  assert.ok(performance.now() - t1 < 2000, "one dense 5-slot player solves quickly");
});

test("fatigue abilities are worth more to a rusher who loses an Awareness switch when tired", () => {
  // Matches the published points: 99 -> 84 half tired, 69 fully tired; 85 -> 61 fully tired
  assert.equal(Math.round(tiredAwareness(99, 0.5)), 84);
  assert.equal(Math.round(tiredAwareness(99, 1)), 69);
  assert.equal(Math.round(tiredAwareness(85, 1)), 61);

  assert.equal(staysSharpBonus("instantrebate", "Gold", "LEDG", 85), 3, "85 drops below 80 when half tired");
  assert.equal(staysSharpBonus("instantrebate", "Gold", "LEDG", 80), 6, "80 loses both switches");
  assert.equal(staysSharpBonus("instantrebate", "Gold", "LEDG", 96), 0, "96 keeps both");
  assert.equal(staysSharpBonus("instantrebate", "Gold", "LEDG", 65), 0, "65 never had either");
  assert.equal(staysSharpBonus("instantrebate", "Bronze", "LEDG", 80), 0, "Bronze restores stamina only");
  assert.equal(staysSharpBonus("extracredit", "Gold", "LEDG", 80), 0, "Extra Credit does not restore fatigue");
  assert.equal(staysSharpBonus("adrenalinerush", "Gold", "SAM", 80), 0, "linemen only");
  assert.equal(staysSharpBonus("instantrebate", "Gold", "LEDG", null), 0, "unknown Awareness changes nothing");

  const rebate = cand({ key: "instantrebate", title: "Instant Rebate" });
  const p = (awareness: number) => player({ id: 1, name: "Edge", pos: "LEDG", side: "defense", awareness, candidates: [rebate] });
  assert.equal(candidateSlotScore(p(80), 1, rebate, BASE_CONTROLS) - candidateSlotScore(p(96), 1, rebate, BASE_CONTROLS), 6);
});

test("Double Or Nothing goes to the rusher with more stamina, even when both can pair Instant Rebate", () => {
  const rules: LimitRuleInput[] = [{ id: "lim-don", label: "Double Or Nothing", keys: ["doubleornothing"], max: 1, perSide: false }];
  for (const tier of ["Bronze", "Silver", "Gold"] as TierName[]) {
    const slotTiers = { 1: { tier, borderline: false }, 2: { tier, borderline: false } };
    const don = cand({ key: "doubleornothing", title: "Double Or Nothing", limitRuleId: "lim-don", slotTiers });
    const rebate = cand({ key: "instantrebate", title: "Instant Rebate", slotTiers });
    const filler = cand({ key: "swimclub", title: "Swim Club", slotTiers });
    const dt = (id: number, stamina: number) =>
      player({ id, name: `DT ${id}`, pos: "DT", side: "defense", stamina, candidates: [don, rebate, filler] });

    const rec = recommendTeamAbilities({
      slug: "test", teamAbbr: "CHI", teamName: "Chicago Bears", seasonLabel: "2028 Week 10",
      hasRatings: true, rules, violations: [], players: [dt(1, 74), dt(2, 95)],
    }, BASE_CONTROLS);
    const holders = rec.players.filter((r) => r.slots.some((s) => s.recommended?.key === "doubleornothing"));
    assert.deepEqual(holders.map((r) => r.player.id), [2], `${tier}: the 95 stamina DT holds it`);

    const only = (locks: Record<string, string>, stamina = 74) => recommendTeamAbilities({
      slug: "test", teamAbbr: "CHI", teamName: "Chicago Bears", seasonLabel: "2028 Week 10",
      hasRatings: true, rules, violations: [], players: [dt(1, stamina)],
    }, { ...BASE_CONTROLS, locks });
    const donSlot = (r: ReturnType<typeof only>) => r.players[0].slots.find((s) => s.recommended?.key === "doubleornothing");
    const held = only({});
    assert.equal(donSlot(held), undefined, `${tier}: never automatic under 80 stamina`);
    assert.match(held.limited[0].blockedReason ?? "", /^Held back/);
    assert.equal(held.summary.limitedSlotBlocked, 0);
    assert.ok(donSlot(only({}, 80)), `${tier}: 80 stamina is enough`);
    const alone = donSlot(only({ [lockKey(1, 1)]: "doubleornothing" }))!;
    assert.match(pickSlotReason(alone.recommended!, alone.status), /^Rotate him: 74 Stamina/);
  }
  assert.ok(donStaminaAdjust("doubleornothing", "Bronze", 74) < donStaminaAdjust("doubleornothing", "Silver", 74));
  assert.equal(donStaminaAdjust("doubleornothing", "Bronze", null), 0);
  assert.equal(donStaminaAdjust("instantrebate", "Bronze", 74), 0);
});

test("slots: an equipped ability may stay in its slot even when the table only lists later slots", () => {
  const center = (titles: string[]): Player => ({
    id: 1, team: 1, first: "Test", last: "Center", pos: "C", age: 25, ovr: 96, dev: 2, jersey: 1, yearsPro: 3,
    college: "Test", height: 75, weight: 300, draft: { round: 1, pick: 1, year: 2025 }, ps: false, ir: false, injury: 0,
    contract: { length: 4, yearsLeft: 3, salary: 1, bonus: 1, capHit: 1, releasePenalty: 1, releaseSavings: 0 },
    abilities: [],
    ratings: RATING_KEYS.map(() => 80),
    slots: [75, 80, 85].map((ovr, i) => ({ ovr, locked: false, title: titles[i] ?? "", tier: titles[i] ? "Bronze" : "" })),
  });
  const linchpin = (p: Player) => eligibleAbilitySlots(p).find((e) => e.ability.key === "linchpin")?.slotTiers ?? {};
  // Equipped in slot 1: slot 1 is offered at the tier he has. Slot 2 still follows the table.
  assert.equal(linchpin(center(["Linchpin"]))[1]?.tier, "Bronze");
  assert.equal(linchpin(center(["Linchpin"]))[2], undefined);
  // Not equipped: the table's slots only.
  assert.equal(linchpin(center([]))[1], undefined);
});
