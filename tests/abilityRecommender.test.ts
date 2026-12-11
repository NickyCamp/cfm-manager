// Ability stack recommender checks: run with `npm test` and in CI (.github/workflows/tests.yml).
// Pins down league ability rules (banned, conditional Bazooka, 1-per-roster limited, per-side
// Quick Jump / Acrobat, shared groups like Edge Threat / Edge Threat Elite), exact slot placement,
// ClutchTrait overlap penalties, user pin re-optimization, and top-3 active X-Factor selection.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  lockKey, recommendTeamAbilities,
  type CandidateAbility, type LimitRuleInput, type PlannerControls, type RecommenderPlayer, type TeamAbilityPlanInput,
} from "../src/lib/league/abilityRecommender";
import { planTeamUpgrades } from "../src/lib/league/upgradePaths";
import { buildTeamAbilityPlanInput } from "../src/lib/league/abilityRecommenderData";
import { mergeSeasonStats } from "../src/lib/league/seasonStats";
import { bannedReasonForPlayer, DEFAULT_AUDIT_RULES, parseAbilityRules } from "../src/lib/league/audit";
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

test("per-side limited rules: Quick Jump allows 1 on offense and 1 on defense, never 2 on defense", () => {
  const rules: LimitRuleInput[] = [
    { id: "lim-qj", label: "Quick Jump", keys: ["quickjump"], max: 1, perSide: true },
  ];
  const qj = cand({ key: "quickjump", title: "Quick Jump", limitRuleId: "lim-qj", statScore: 95 });
  const alt1 = cand({ key: "alt1", title: "Alt One", statScore: 30, effects: ["E1"] });
  const alt2 = cand({ key: "alt2", title: "Alt Two", statScore: 25, effects: ["E2"] });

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
  const unlimGold = cand({ key: "menace", title: "Menace", statScore: 90, slotTiers: { 1: { tier: "Gold", borderline: false } } });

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
  const filler = cand({ key: "menace", title: "Menace", statScore: 50, slotTiers: { 1: { tier: "Gold", borderline: false }, 2: { tier: "Gold", borderline: false }, 3: { tier: "Gold", borderline: false } } });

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

test("Persistent is never recommended (even at Gold) and Menace gets boosted knockout weight", () => {
  const persGold = cand({ key: "persistent", title: "Persistent", statScore: 95, leagueCount: 40, slotTiers: { 1: { tier: "Gold", borderline: false } } });
  const altBronze = cand({ key: "fearless", title: "Fearless", statScore: 15, leagueCount: 3, slotTiers: { 1: { tier: "Bronze", borderline: false } } });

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
    ],
  };

  const rec = recommendTeamAbilities(input, BASE_CONTROLS);
  assert.equal(rec.players.find((r) => r.player.id === 1)!.slots[0].recommended?.key, "fearless", "Gold Persistent is never recommended");
  const cbSlot = rec.players.find((r) => r.player.id === 2)!.slots[0].recommended!;
  assert.equal(cbSlot.key, "menace", "Menace beats comparable Silver filler due to knockout weight boost");
  assert.ok(cbSlot.reasons.includes("Forces catch-tackle knockouts"));
});

test("Interior Threat is only assigned to DTs, never LEDG or REDG", () => {
  const rules: LimitRuleInput[] = [
    { id: "lim-it", label: "Interior Threat", keys: ["interiorthreat"], max: 1, perSide: false },
  ];
  const itGold = cand({ key: "interiorthreat", title: "Interior Threat", limitRuleId: "lim-it", statScore: 90, slotTiers: { 3: { tier: "Gold", borderline: false } } });
  const itBronze = cand({ key: "interiorthreat", title: "Interior Threat", limitRuleId: "lim-it", statScore: 50, slotTiers: { 3: { tier: "Bronze", borderline: false } } });
  const unp = cand({ key: "unpredictable", title: "Unpredictable", statScore: 60, slotTiers: { 3: { tier: "Gold", borderline: false } } });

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
});

test("keeps existing abilities in their current slots instead of shuffling when swapping a single slot", () => {
  const rules: LimitRuleInput[] = [
    { id: "lim-no", label: "No Outsiders", keys: ["nooutsiders"], max: 1, perSide: false },
    { id: "lim-pc", label: "Pass Committed", keys: ["passcommitted"], max: 1, perSide: false },
    { id: "lim-et", label: "Edge Threat", keys: ["edgethreat"], max: 1, perSide: false },
    { id: "lim-qj", label: "Quick Jump", keys: ["quickjump"], max: 1, perSide: true },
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
  const all4Bronze = {
    1: { tier: "Bronze" as const, borderline: false },
    2: { tier: "Bronze" as const, borderline: false },
    3: { tier: "Bronze" as const, borderline: false },
    4: { tier: "Bronze" as const, borderline: false },
  };

  // Put No Outsiders first in candidates (simulating solver order that previously shuffled S4 -> S1)
  const fearmonger = cand({ key: "fearmonger", title: "Fearmonger", kind: "X-Factor", slotTiers: { 0: { tier: "Single", borderline: false } } });
  const noOutsiders = cand({ key: "nooutsiders", title: "No Outsiders", limitRuleId: "lim-no", statScore: 80, slotTiers: all4 });
  const passCommitted = cand({ key: "passcommitted", title: "Pass Committed", limitRuleId: "lim-pc", statScore: 75, slotTiers: all4Silver });
  const edgeThreat = cand({ key: "edgethreat", title: "Edge Threat", limitRuleId: "lim-et", statScore: 90, slotTiers: { 3: { tier: "Gold", borderline: false }, 4: { tier: "Gold", borderline: false } } });
  const quickJump = cand({ key: "quickjump", title: "Quick Jump", limitRuleId: "lim-qj", statScore: 55, slotTiers: all4Bronze });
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
        candidates: [fearmonger, noOutsiders, passCommitted, edgeThreat, quickJump, unpredictable],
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
      [2, "quickjump", "swap"],
      [3, "edgethreat", "keep"],
      [4, "nooutsiders", "keep"],
    ],
    "Quick Jump replaces Unpredictable directly in Slot 2 without moving Pass Committed, Edge Threat, or No Outsiders",
  );

  // Limited board bestSlotN should also point to the ability's current/recommended slot
  const noLim = rec.limited.find((l) => l.rule.id === "lim-no")!;
  assert.equal(noLim.eligiblePlayers[0].bestSlotN, 4, "No Outsiders bestSlotN stays on Slot 4");
  const qjLim = rec.limited.find((l) => l.rule.id === "lim-qj")!;
  assert.equal(qjLim.eligiblePlayers[0].bestSlotN, 2, "Quick Jump bestSlotN targets Slot 2");
});
