// Ability stack story checks: what works together, what to watch, and which small rating boosts change
// a stack. Synthetic players only. Run with `npm test`.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  lockKey, recommendTeamAbilities,
  type CandidateAbility, type LimitRuleInput, type PlannerControls, type RatingGap, type RecommenderPlayer,
  type TeamAbilityPlanInput, type TierName,
} from "../src/lib/league/abilityRecommender";
import {
  playerStory, storyAdditions, storyBoosts, storyMayHaveBoosts, storyWatch, storyWorks,
} from "../src/lib/league/abilityStory";
import { planTeamUpgrades } from "../src/lib/league/upgradePaths";

const CONTROLS: PlannerControls = { offenseScheme: "balanced", defenseScheme: "balanced", locks: {}, startersOnlyLimited: false };

const DON_EFFECTS = ["BlockingDef_ChanceUpgradeDefWinToSuper_DefensiveMove", "BlockingDef_DefMoveStaminaScaler"];
const EC_EFFECTS = ["BlockingDef_DefMoveStaminaScaler"];
const IR_EFFECTS = ["BlockingDef_ChanceSheddingBlockRestoresStamina", "BlockingDef_RestoreFatigueOnShedWin"];

const RULES: LimitRuleInput[] = [
  { id: "lim-don", label: "Double Or Nothing", keys: ["doubleornothing"], max: 1, perSide: false },
  { id: "lim-pc", label: "Pass Committed", keys: ["passcommitted"], max: 1, perSide: false },
  { id: "lim-et", label: "Edge Threat", keys: ["edgethreat"], max: 1, perSide: false },
];

function tiers(tier: TierName, slots: number): CandidateAbility["slotTiers"] {
  return Object.fromEntries(Array.from({ length: slots }, (_, i) => [i + 1, { tier, borderline: false }]));
}

function slotsFor(n: number): RecommenderPlayer["slots"] {
  return Array.from({ length: n }, (_, i) => ({ n: i + 1, ovr: 70 + (i + 1) * 5, title: "", key: "", tier: "" }));
}

function cand(o: Partial<CandidateAbility> & { key: string; title: string }): CandidateAbility {
  return {
    kind: "Superstar", ctUrl: null, slotTiers: tiers("Gold", 2), nextHint: null, triggers: [], effects: [`fx_${o.key}`],
    schemeTags: [], limitRuleId: null, statScore: 40, topLeaders: [], counterScore: 0, counters: [], leagueCount: 8,
    ...o,
  };
}

function gap(key: string, label: string, short: string, have: number, min: number): RatingGap {
  return { key, label, short, have, min, delta: min - have };
}

function lineman(o: Partial<RecommenderPlayer> & { id: number; candidates: CandidateAbility[] }): RecommenderPlayer {
  return {
    name: `Edge ${o.id}`, pos: "LEDG", cohort: "LEDG", side: "defense", ovr: 90, dev: 2, jersey: o.id, age: 25,
    starter: true, priority: 1.3, statLine: null, slots: slotsFor(2), lockedOvrs: [],
    ...o,
  };
}

function plan(players: RecommenderPlayer[]): TeamAbilityPlanInput {
  return { slug: "test", teamAbbr: "CHI", teamName: "Chicago Bears", seasonLabel: "2028 Week 10", hasRatings: true, rules: RULES, violations: [], players };
}

function run(players: RecommenderPlayer[], controls: PlannerControls = CONTROLS) {
  const team = recommendTeamAbilities(plan(players), controls);
  const get = (id: number) => team.players.find((r) => r.player.id === id)!;
  return { team, get, controls };
}

const don = (tier: TierName, slots: number, extra: Partial<CandidateAbility> = {}) =>
  cand({ key: "doubleornothing", title: "Double Or Nothing", limitRuleId: "lim-don", statScore: 70, effects: DON_EFFECTS, slotTiers: tiers(tier, slots), ...extra });
const rebate = (tier: TierName, slots: number, extra: Partial<CandidateAbility> = {}) =>
  cand({ key: "instantrebate", title: "Instant Rebate", statScore: 25, leagueCount: 5, effects: IR_EFFECTS, slotTiers: tiers(tier, slots), ...extra });
const extraCredit = (tier: TierName, slots: number) =>
  cand({ key: "extracredit", title: "Extra Credit", statScore: 30, leagueCount: 6, effects: EC_EFFECTS, slotTiers: tiers(tier, slots) });
const passCommitted = (tier: TierName, slots: number) =>
  cand({ key: "passcommitted", title: "Pass Committed", limitRuleId: "lim-pc", statScore: 30, leagueCount: 6, effects: ["BlockingDef_PassCommitted"], slotTiers: tiers(tier, slots) });
const alts = (n: number, tier: TierName, slots: number) =>
  Array.from({ length: n }, (_, i) => cand({ key: `alt${i}`, title: `Alt ${i}`, statScore: 50, leagueCount: 12, effects: [`alt_effect_${i}`], slotTiers: tiers(tier, slots) }));

// ---------------- works ----------------

test("story works: one sentence per active pair, strongest first, at most 3, no pair twice", () => {
  const p = lineman({
    id: 1, stamina: 85, slots: slotsFor(4),
    candidates: [don("Silver", 4), rebate("Silver", 4), extraCredit("Silver", 4), passCommitted("Silver", 4), ...alts(6, "Silver", 4)],
  });
  const { get } = run([p]);
  const works = storyWorks(get(1));
  assert.equal(works.length, 3, "capped at 3");
  assert.equal(works[0], "Instant Rebate + Double Or Nothing: its sheds refund the extra stamina cost.");
  assert.equal(new Set(works).size, works.length);
  for (const w of works) assert.doesNotMatch(w, /—/, "no em dashes");

  // Each pair reads once, whichever ability the rule lists first.
  const two = lineman({ id: 2, stamina: 85, candidates: [don("Silver", 2), rebate("Silver", 2)] });
  const pair = storyWorks(run([two]).get(2));
  assert.deepEqual(pair, ["Instant Rebate + Double Or Nothing: its sheds refund the extra stamina cost."]);
});

test("story works: empty when nothing pairs", () => {
  const p = lineman({ id: 1, stamina: 90, candidates: alts(3, "Gold", 2) });
  assert.deepEqual(storyWorks(run([p]).get(1)), []);
});

// ---------------- watch ----------------

test("story watch (a): Double Or Nothing cost by tier, and a rotate note under 85 Stamina", () => {
  const mk = (tier: TierName, stamina: number) =>
    storyWatch(run([lineman({ id: 1, stamina, awareness: 96, candidates: [don(tier, 2), rebate(tier, 2)] })]).get(1));
  assert.deepEqual(mk("Bronze", 90), ["Double Or Nothing: each rush move costs 2x stamina at Bronze."]);
  assert.deepEqual(mk("Silver", 90), ["Double Or Nothing: each rush move costs 1.75x stamina at Silver."]);
  assert.deepEqual(mk("Gold", 90), ["Double Or Nothing: each rush move costs 1.5x stamina at Gold."]);
  const tired = mk("Silver", 82);
  assert.equal(tired.length, 1);
  assert.match(tired[0], /1\.75x stamina at Silver\. Rotate him: 82 Stamina tires fast with this\.$/);
});

test("story watch (b): a rusher who loses an Awareness switch when half tired, worded as an estimate", () => {
  const mk = (awareness: number | null, pos = "LEDG") =>
    storyWatch(run([lineman({ id: 1, pos, cohort: pos, awareness, stamina: 90, candidates: alts(2, "Gold", 2) })]).get(1));
  // 86 -> 74 half tired: keeps 70, loses 80
  const eighties = mk(86);
  assert.equal(eighties.length, 1);
  assert.match(eighties[0], /^Awareness 86 likely drops to about 74 when half tired, below 80\. He may stop considering the blocker's other side\.$/);
  // 76 -> 66: loses 70
  assert.match(mk(76)[0], /^Awareness 76 likely drops to about 66 when half tired, below 70\. He may stop trying more moves once his are used up\.$/);
  // 80 -> 69: loses both
  assert.match(mk(80)[0], /below 70\. He may stop considering the blocker's other side and trying more moves once his are used up\.$/);
  // Keeps both switches, never had one, unknown, or not a rusher
  assert.deepEqual(mk(96), []);
  assert.deepEqual(mk(65), []);
  assert.deepEqual(mk(null), []);
  assert.deepEqual(mk(86, "CB"), []);

  // A fatigue ability in the stack is named
  const withRebate = lineman({ id: 1, awareness: 86, stamina: 90, candidates: [rebate("Silver", 2), ...alts(1, "Bronze", 2)] });
  assert.match(storyWatch(run([withRebate]).get(1)).join(" "), /Instant Rebate helps here\./);
});

test("story watch (c): a conflicting pair in the recommended stack or in what is equipped now", () => {
  const elToro = cand({ key: "eltoro", title: "El Toro", statScore: 62, leagueCount: 10, effects: ["BlockingDef_ChanceBullRushMaxPointsSuperWin"] });
  const alt = cand({ key: "swimclub", title: "Swim Club", statScore: 55, leagueCount: 10, effects: ["BlockingDef_Swim"] });
  const base = { stamina: 90, awareness: 96, candidates: [don("Gold", 2), elToro, alt] };

  // Pinned together, so the recommended stack has the conflict
  const pinned = run([lineman({ id: 1, ...base })], { ...CONTROLS, locks: { [lockKey(1, 1)]: "doubleornothing", [lockKey(1, 2)]: "eltoro" } });
  const rec = storyWatch(pinned.get(1)).filter((w) => /work against each other/.test(w));
  assert.equal(rec.length, 1);
  assert.equal(rec[0], "Double Or Nothing + El Toro work against each other: it drains the full stamina bar El Toro needs.");

  // Equipped now but the recommendation avoids it
  const equipped = lineman({
    id: 1, ...base,
    slots: [
      { n: 1, ovr: 75, title: "Double Or Nothing", key: "doubleornothing", tier: "Gold" },
      { n: 2, ovr: 80, title: "El Toro", key: "eltoro", tier: "Gold" },
    ],
  });
  const now = storyWatch(run([equipped]).get(1)).filter((w) => /work against each other/.test(w));
  assert.equal(now.length, 1);
  assert.match(now[0], /^Equipped now, Double Or Nothing \+ El Toro work against each other: .*The recommended stack avoids this\.$/);

  // A banned equipped ability is on its way out, so it is not flagged
  const banned = lineman({
    id: 1, ...base,
    slots: [
      { n: 1, ovr: 75, title: "Double Or Nothing", key: "doubleornothing", tier: "Gold" },
      { n: 2, ovr: 80, title: "El Toro", key: "eltoro", tier: "Gold", banned: "banned by the league" },
    ],
  });
  assert.deepEqual(storyWatch(run([banned]).get(1)).filter((w) => /work against/.test(w)), []);
});

test("story watch (d): Pass Committed, and nothing when nothing applies; capped at 3", () => {
  const pc = lineman({ id: 1, stamina: 90, awareness: 96, candidates: [passCommitted("Gold", 2), ...alts(2, "Bronze", 2)] });
  assert.deepEqual(storyWatch(run([pc]).get(1)), ["Pass Committed: rush wins on a correct pass guess, but a wrong guess costs him losses."]);

  const none = lineman({ id: 2, stamina: 90, awareness: 96, candidates: alts(3, "Gold", 2) });
  assert.deepEqual(storyWatch(run([none]).get(2)), []);
  const empty = lineman({ id: 3, stamina: 90, candidates: [] });
  assert.deepEqual(playerStory(run([empty]).get(3), run([empty]).team, CONTROLS), { works: [], watch: [], boosts: [] });

  // Conflict + Double Or Nothing + Pass Committed + Awareness note: the last one is dropped
  const elToro = cand({ key: "eltoro", title: "El Toro", effects: ["BlockingDef_ChanceBullRushMaxPointsSuperWin"] });
  const crowded = lineman({
    id: 4, stamina: 82, awareness: 86, slots: slotsFor(3),
    candidates: [don("Silver", 3), elToro, passCommitted("Silver", 3)],
  });
  const watch = storyWatch(run([crowded], {
    ...CONTROLS, locks: { [lockKey(4, 1)]: "doubleornothing", [lockKey(4, 2)]: "eltoro", [lockKey(4, 3)]: "passcommitted" },
  }).get(4));
  assert.equal(watch.length, 3);
  assert.match(watch[0], /work against each other/);
  assert.match(watch[1], /^Double Or Nothing: each rush move costs/);
  assert.match(watch[2], /^Pass Committed:/);
});

// ---------------- boosts ----------------

/**
 * Edge rusher with two slots. Bravo (Silver) holds a slot next to Alpha (Gold). Xray is Bronze now and
 * would beat Bravo as Silver; Yankee is Bronze and still loses to Bravo as Silver.
 */
function boostPlayer(extra: Partial<RecommenderPlayer> = {}): RecommenderPlayer {
  const alpha = cand({ key: "alpha", title: "Alpha", statScore: 40, slotTiers: tiers("Gold", 2) });
  const bravo = cand({ key: "bravo", title: "Bravo", statScore: 40, slotTiers: tiers("Silver", 2) });
  const xray = cand({
    key: "xray", title: "Xray", statScore: 60, slotTiers: tiers("Bronze", 2),
    nextUpgrade: { tier: "Silver", missing: [gap("strengthRating", "Strength", "STR", 88, 90)] },
  });
  const yankee = cand({
    key: "yankee", title: "Yankee", statScore: 0, slotTiers: tiers("Bronze", 2),
    nextUpgrade: { tier: "Silver", missing: [gap("speedRating", "Speed", "SPD", 80, 81)] },
  });
  return lineman({ id: 1, stamina: 90, awareness: 96, candidates: [alpha, bravo, xray, yankee], ...extra });
}

test("story boosts: an ability that really enters the stack is reported with what it replaces; one that would not is left out", () => {
  const { get, team } = run([boostPlayer()]);
  const rec = get(1);
  assert.deepEqual(rec.slots.map((s) => s.recommended?.key).sort(), ["alpha", "bravo"]);

  const boosts = storyBoosts(rec, team, CONTROLS);
  assert.equal(boosts.length, 1, "only Xray changes the stack");
  assert.equal(boosts[0].text, "+2 Strength (to 90): Xray Silver (new, replaces Bravo)");
  assert.equal(boosts[0].totalDelta, 2);
  assert.deepEqual(boosts[0].abilities, [{ title: "Xray", tier: "Silver", isNew: true, replaces: ["Bravo"] }]);
  assert.deepEqual(boosts[0].gaps.map((g) => g.key), ["strengthRating"]);
  assert.ok(!boosts.some((b) => b.text.includes("Yankee")), "Yankee still loses to Bravo");
  assert.ok(storyMayHaveBoosts(rec, team, CONTROLS));
});

test("story boosts: tier-ups for abilities already in the stack, cheapest first, only real ratings within 5 points", () => {
  const alpha = cand({
    key: "alpha", title: "Alpha", statScore: 60, slotTiers: tiers("Silver", 2),
    nextUpgrade: { tier: "Gold", missing: [gap("awareRating", "Awareness", "AWR", 85, 88), gap("strengthRating", "Strength", "STR", 88, 90)] },
  });
  const bravo = cand({
    key: "bravo", title: "Bravo", statScore: 60, slotTiers: tiers("Silver", 2),
    nextUpgrade: { tier: "Gold", missing: [gap("powerMovesRating", "Power Moves", "PMV", 89, 90)] },
  });
  const far = cand({
    key: "far", title: "Far", statScore: 70, slotTiers: tiers("Bronze", 2),
    nextUpgrade: { tier: "Silver", missing: [gap("speedRating", "Speed", "SPD", 70, 77)] },
  });
  const ovr = cand({
    key: "ovrgated", title: "Ovr Gated", statScore: 70, slotTiers: tiers("Bronze", 2),
    nextUpgrade: { tier: "Silver", missing: [{ key: "OVR", label: "OVR", short: "OVR", min: 91, have: 90, delta: 1 }] },
  });
  const arch = cand({
    key: "archgated", title: "Arch Gated", statScore: 70, slotTiers: tiers("Bronze", 2),
    nextUpgrade: { tier: "Silver", missing: [{ key: "arch:Power Rusher", label: "Power Rusher", short: "Power Rusher", min: 85, have: 84, delta: 1 }] },
  });
  const { get, team } = run([lineman({ id: 1, stamina: 90, awareness: 85, candidates: [alpha, bravo, far, ovr, arch] })]);
  const boosts = storyBoosts(get(1), team, CONTROLS);
  assert.deepEqual(boosts.map((b) => b.text), [
    "+1 Power Moves (to 90): Bravo Gold",
    "+3 Awareness (to 88), +2 Strength (to 90): Alpha Gold",
  ]);
  assert.ok(boosts.every((b) => b.totalDelta <= 5));
  assert.ok(boosts.every((b) => b.abilities.every((a) => !a.isNew)));
});

test("story boosts: tips that need the same single rating are merged", () => {
  const p = lineman({
    id: 1, stamina: 82, awareness: 96, slots: slotsFor(2),
    candidates: [
      don("Bronze", 2, { nextUpgrade: { tier: "Silver", missing: [gap("staminaRating", "Stamina", "STA", 82, 85)] } }),
      rebate("Bronze", 2, { statScore: 60, leagueCount: 12, nextUpgrade: { tier: "Silver", missing: [gap("staminaRating", "Stamina", "STA", 82, 85)] } }),
    ],
  });
  const { get, team } = run([p]);
  assert.deepEqual(get(1).slots.map((s) => s.recommended?.key).sort(), ["doubleornothing", "instantrebate"]);
  const boosts = storyBoosts(get(1), team, CONTROLS);
  assert.equal(boosts.length, 1);
  assert.equal(boosts[0].text, "+3 Stamina (to 85): Double Or Nothing Silver, Instant Rebate Silver");
  assert.equal(boosts[0].abilities.length, 2);
  assert.equal(boosts[0].totalDelta, 3);
});

test("story boosts: a limited ability a teammate holds is never promised", () => {
  const edgeThreat = (nextUpgrade: CandidateAbility["nextUpgrade"]) =>
    cand({ key: "edgethreat", title: "Edge Threat", limitRuleId: "lim-et", statScore: 90, slotTiers: tiers("Silver", 2), nextUpgrade });
  const tierUp = { tier: "Gold" as TierName, missing: [gap("awareRating", "Awareness", "AWR", 85, 87)] };
  const holder = lineman({ id: 1, priority: 1.8, ovr: 96, stamina: 90, awareness: 85, candidates: [edgeThreat(tierUp), ...alts(2, "Silver", 2)] });
  const other = lineman({
    id: 2, priority: 1.0, ovr: 85, stamina: 90, awareness: 85,
    candidates: [edgeThreat(tierUp), ...alts(2, "Silver", 2)],
  });
  const { get, team } = run([holder, other]);
  assert.ok(get(1).slots.some((s) => s.recommended?.key === "edgethreat"), "player 1 holds Edge Threat");
  assert.ok(!get(2).slots.some((s) => s.recommended?.key === "edgethreat"), "player 2 does not");

  assert.ok(storyBoosts(get(1), team, CONTROLS).some((b) => b.text.includes("Edge Threat Gold")), "the holder's own tier-up is reported");
  assert.deepEqual(storyBoosts(get(2), team, CONTROLS), [], "a teammate's limited ability is not promised");
  assert.equal(storyMayHaveBoosts(get(2), team, CONTROLS), false);
});

test("story boosts: 75-79 Stamina Double Or Nothing tip when nobody else holds it, hedged unless the stack improves", () => {
  // Valuable Double Or Nothing with its partner: the simulation picks it
  const strong = lineman({
    id: 1, stamina: 78, awareness: 96, slots: slotsFor(2),
    candidates: [don("Bronze", 2), rebate("Silver", 2), ...alts(2, "Bronze", 2)],
  });
  const a = run([strong]);
  assert.ok(!a.get(1).slots.some((s) => s.recommended?.key === "doubleornothing"), "78 Stamina: not recommended");
  const tipA = storyBoosts(a.get(1), a.team, CONTROLS).find((b) => /Double Or Nothing/.test(b.text));
  assert.ok(tipA, "has a Double Or Nothing tip");
  assert.match(tipA.text, /^\+2 Stamina \(to 80\) makes him eligible for Double Or Nothing/);
  assert.doesNotMatch(tipA.text, /considered/);
  assert.equal(tipA.totalDelta, 2);
  assert.deepEqual(tipA.gaps.map((g) => [g.key, g.min, g.delta]), [["staminaRating", 80, 2]]);

  // Weak Double Or Nothing next to strong Gold alternatives: only "considered"
  const weak = lineman({
    id: 1, stamina: 78, awareness: 96, slots: slotsFor(2),
    candidates: [don("Bronze", 2, { statScore: 0, leagueCount: 1 }), ...alts(3, "Gold", 2)],
  });
  const b = run([weak]);
  const tipB = storyBoosts(b.get(1), b.team, CONTROLS).find((t) => /Double Or Nothing/.test(t.text));
  assert.ok(tipB);
  assert.equal(tipB.text, "+2 Stamina (to 80) makes him eligible to be considered for Double Or Nothing.");

  // 80+ Stamina and 74 and under: no tip. A teammate holding it: no tip.
  for (const stamina of [74, 80, 85]) {
    const p = lineman({ id: 1, stamina, awareness: 96, candidates: [don("Bronze", 2), rebate("Silver", 2), ...alts(2, "Bronze", 2)] });
    const r = run([p]);
    assert.ok(!storyBoosts(r.get(1), r.team, CONTROLS).some((t) => /eligible/.test(t.text)), `stamina ${stamina}: no eligibility tip`);
  }
  const holder = lineman({ id: 2, stamina: 95, awareness: 96, priority: 1.8, candidates: [don("Bronze", 2), rebate("Silver", 2)] });
  const both = run([lineman({ ...strong, id: 1 }), holder]);
  assert.ok(both.get(2).slots.some((s) => s.recommended?.key === "doubleornothing"));
  assert.ok(!storyBoosts(both.get(1), both.team, CONTROLS).some((t) => /Double Or Nothing/.test(t.text)), "a teammate holds it");
});

test("story boosts: pins are kept, inputs are not changed, and the planner lists additions as their own tips", () => {
  const p = boostPlayer();
  const before = JSON.stringify(p);
  const { get, team } = run([p]);
  storyBoosts(get(1), team, CONTROLS);
  assert.equal(JSON.stringify(p), before, "the player and its candidates are not mutated");

  // Pinning Alpha in slot 1 keeps it there; Xray still enters the free slot
  const pinned = run([boostPlayer()], { ...CONTROLS, locks: { [lockKey(1, 1)]: "alpha" } });
  const tips = storyBoosts(pinned.get(1), pinned.team, pinned.controls);
  assert.equal(tips.length, 1);
  assert.match(tips[0].text, /^\+2 Strength \(to 90\): Xray Silver \(new, replaces Bravo\)$/);

  const additions = storyAdditions(get(1), team, CONTROLS);
  assert.deepEqual(additions.map((a) => a.text), ["+2 Strength (to 90): Xray Silver (new, replaces Bravo)"]);

  const withControls = planTeamUpgrades(team, true, CONTROLS).find((u) => u.playerId === 1)!;
  assert.ok(withControls, "a player whose only tip is an addition still gets a plan");
  assert.equal(withControls.additions.length, 1);
  assert.equal(withControls.additions[0].route, "store");
  assert.equal(withControls.additions[0].gaps[0].via, "store");
  assert.equal(withControls.route, "store");

  const plain = planTeamUpgrades(team, true);
  assert.deepEqual(plain.find((u) => u.playerId === 1), undefined, "without controls the plan list is what it was");
  for (const u of planTeamUpgrades(team, false)) assert.deepEqual(u.additions, []);
});
