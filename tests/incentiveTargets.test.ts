// EML incentives on the team Abilities tab: which rows close a player's rating gaps, what that costs, and that
// only EML leagues see any of it. Synthetic players only. Run with `npm test`.
import { test } from "node:test";
import assert from "node:assert/strict";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { AbilityRecommender } from "../src/components/league/AbilityRecommender";
import type { CandidateAbility, RatingGap, TeamAbilityPlanInput } from "../src/lib/league/abilityRecommender";
import { EML_INCENTIVES, isEmlSlug } from "../src/lib/league/emlIncentives";
import {
  describeAddition, describeMiss, describeRows, formatPoints, incentiveNotes, incentivesHelp, planIncentives, playerIncentives,
} from "../src/lib/league/incentiveTargets";
import { RATING_SHORT } from "../src/lib/league/ratings";
import type { PlayerUpgradePlan } from "../src/lib/league/upgradePaths";

(globalThis as { React?: unknown }).React = React;

const gap = (key: string, have: number, min: number): RatingGap => ({
  key, label: key, short: RATING_SHORT[key] ?? key, have, min, delta: Math.max(0, min - have),
});
const bought = (gaps: RatingGap[]) => planIncentives(gaps).rows.map((r) => [r.key, r.count]);
const notes = (gaps: RatingGap[]) => incentiveNotes(planIncentives(gaps));

test("one row covering several gaps is counted once, by its largest gap", () => {
  const p = planIncentives([gap("catchRating", 85, 88), gap("cITRating", 80, 81), gap("releaseRating", 78, 80)]);
  assert.deepEqual(p.rows.map((r) => [r.key, r.count, r.cost]), [["receiving", 3, 3]]);
  assert.equal(p.totalCost, 3);
  assert.deepEqual([p.unreachable, p.outOfReach], [[], []]);
});

test("the same rating asked by two abilities takes the larger one, and the smaller if the larger is out of reach", () => {
  assert.deepEqual(bought([gap("awareRating", 80, 82), gap("awareRating", 80, 84)]), [["mind", 4]]);
  const p = planIncentives([gap("awareRating", 80, 82), gap("awareRating", 80, 89)]);
  assert.deepEqual(p.rows.map((r) => [r.key, r.count]), [["mind", 2]]);
  assert.deepEqual(p.outOfReach.map(describeMiss), ["AWR +9 is past the +6 one player can buy"]);
});

test("Impact Blocking: the row that is cheaper for the whole set, not per rating", () => {
  // Alone it is cheaper in Blocking (0.5 a point); with a tackling gap, Contact already buys it.
  assert.deepEqual(bought([gap("impactBlockRating", 80, 83)]), [["blocking", 3]]);
  assert.deepEqual(bought([gap("impactBlockRating", 80, 83), gap("tackleRating", 80, 83)]), [["contact", 3]]);
  assert.deepEqual(bought([gap("impactBlockRating", 80, 83), gap("runBlockRating", 80, 83)]), [["blocking", 3]]);
  // Contact is needed for one point only: the other two Impact Blocking points are cheaper in Blocking.
  assert.deepEqual(bought([gap("impactBlockRating", 80, 83), gap("tackleRating", 80, 81)]), [["blocking", 2], ["contact", 1]]);
  // Past one row's player max, both rows together reach it.
  assert.deepEqual(bought([gap("impactBlockRating", 80, 88)]), [["blocking", 6], ["contact", 2]]);
});

test("a gap bigger than the player max is out of reach, not quoted as a plan", () => {
  const p = planIncentives([gap("catchRating", 80, 87)]);
  assert.deepEqual(p.rows, []);
  assert.equal(p.totalCost, 0);
  assert.deepEqual(p.outOfReach.map((m) => [m.key, m.reason, m.most]), [["catchRating", "player-max", 6]]);
  assert.deepEqual(notes([gap("catchRating", 80, 87)]), ["CTH +7 is past the +6 one player can buy"]);
});

test("a gap above a rating's ceiling names the ceiling", () => {
  const p = planIncentives([gap("speedRating", 94, 96)]);
  assert.deepEqual(p.rows, []);
  assert.deepEqual(p.unreachable.map((m) => [m.reason, m.ceiling]), [["ceiling", 95]]);
  assert.deepEqual(notes([gap("speedRating", 94, 96)]), ["SPD 96 is above the 95 ceiling"]);
  assert.deepEqual(notes([gap("throwPowerRating", 95, 96)]), ["THP 96 is above the 95 ceiling"]);
  assert.deepEqual(bought([gap("speedRating", 94, 95)]), [["speed", 1]]);
  assert.deepEqual(bought([gap("awareRating", 97, 99)]), [["mind", 2]]);
});

test("a rating no row raises is unreachable", () => {
  const p = planIncentives([gap("longSnapRating", 40, 41), gap("awareRating", 89, 90)]);
  assert.deepEqual(p.rows.map((r) => r.key), ["mind"]);
  assert.deepEqual(p.unreachable.map(describeMiss), ["no incentive raises LS"]);
  assert.equal(p.calculator, false);
});

const slotGap: RatingGap = { key: "slot", label: "Ability slot 3", short: "Ability slot 3", have: null, min: 0, delta: 0 };

test("overall and archetype gaps go to the calculator: not priced, not unreachable", () => {
  const p = planIncentives([gap("OVR", 89, 90), gap("arch:Strong Arm", 80, 84), gap("arch:Improviser", 78, 80)]);
  assert.equal(p.calculator, true);
  assert.deepEqual([p.rows, p.totalCost, p.unreachable, p.outOfReach, incentiveNotes(p)], [[], 0, [], [], []]);
});

test("a slot gap produces no incentive note", () => {
  for (const g of [slotGap, { ...slotGap, label: "X-Factor slot", min: 1, delta: 1 }]) {
    const p = planIncentives([g]);
    assert.deepEqual([p.rows, p.unreachable, p.outOfReach, incentiveNotes(p), p.calculator], [[], [], [], [], false]);
  }
});

test("a rating that is not on file is not measured as a gap", () => {
  const p = planIncentives([{ key: "awareRating", short: "AWR", have: null, min: 85, delta: 85 }]);
  assert.deepEqual([p.rows, p.outOfReach], [[], []]);
  assert.deepEqual(p.unreachable.map(describeMiss), ["AWR has no rating on file"]);
});

test("Bulk is bought when it is the cheaper way to Strength, and says what it costs", () => {
  const p = planIncentives([gap("strengthRating", 80, 82)]);
  assert.deepEqual(p.rows.map((r) => [r.key, r.count, r.cost]), [["bulk", 1, 3]]);
  assert.deepEqual(incentiveNotes(p), [
    "Bulk costs 1 point of Speed (SPD −1), so he can lose a Speed requirement he meets today; also +10 lbs",
  ]);
  // Three points of Strength takes the Speed row too, which gives the Speed point back.
  assert.deepEqual(bought([gap("strengthRating", 80, 83)]), [["speed", 1], ["bulk", 1]]);
  assert.deepEqual(notes([gap("strengthRating", 80, 83)]), [
    "Bulk costs 1 point of Speed (SPD −1), which the rest of this plan gives back; also +10 lbs",
  ]);
  // With a Speed gap, Bulk would take the point back: only the Speed row helps.
  assert.deepEqual(bought([gap("strengthRating", 80, 81), gap("speedRating", 90, 91)]), [["speed", 1]]);
});

test("gaps that are each reachable but not together are reported, not quoted", () => {
  const p = planIncentives([gap("strengthRating", 80, 82), gap("speedRating", 90, 91)]);
  assert.equal(p.outOfReach.length, 1);
  assert.equal(p.outOfReach[0].reason, "conflict");
  assert.equal(p.rows.length, 1);
});

test("the total adds up and formats without float noise", () => {
  const p = planIncentives([gap("awareRating", 80, 81), gap("kickAccRating", 80, 81), gap("catchRating", 80, 81)]);
  assert.deepEqual(p.rows.map((r) => [r.key, r.cost]), [["mind", 0.5], ["receiving", 1], ["kicking", 0.5]]);
  assert.equal(p.totalCost, 2);
  assert.equal(formatPoints(p.totalCost), "2 points");
  assert.equal(formatPoints(0.5 + 0.5 + 0.5 - 0.5), "1 point");
  assert.equal(formatPoints(4.5), "4.5 points");
  assert.equal(formatPoints(0.5), "0.5 points");
  assert.equal(describeRows(p).replace(/\u00a0/g, " "), "Mind × 1, Receiving × 1, Kicking × 1");
});

test("isEmlSlug keeps NCL out", () => {
  assert.equal(isEmlSlug("eml27"), true);
  assert.equal(isEmlSlug("eml28"), true);
  assert.equal(isEmlSlug("ncl"), false);
  assert.equal(isEmlSlug("ncl-eml"), false);
});

const ability = (gaps: RatingGap[], abilityTitle = "Ability") => ({ abilityTitle, totalDelta: gaps.reduce((a, g) => a + g.delta, 0), gaps });
const upgrade = (abilities: unknown, additions: unknown = []) =>
  ({ playerId: 7, abilities, additions }) as unknown as PlayerUpgradePlan;

const figures = (...abilities: ReturnType<typeof ability>[]) => playerIncentives(upgrade(abilities))!;
const priced = (f: ReturnType<typeof figures>) => [f.abilities!.rows.map((r) => [r.key, r.count]), f.abilities!.totalCost, f.leftOut];

test("an ability with a rating incentives can't deliver adds nothing to the price; the others are still priced", () => {
  const blocked = ability([gap("catchRating", 80, 87), gap("speedRating", 90, 91)], "Deep Out");
  const alone = figures(blocked);
  assert.deepEqual(priced(alone), [[], 0, ["Deep Out"]]);
  assert.deepEqual(incentiveNotes(alone.abilities!), ["CTH +7 is past the +6 one player can buy"]);
  assert.equal(incentivesHelp(alone), false);

  const both = figures(ability([gap("awareRating", 80, 82)], "Secure Tackler"), blocked);
  assert.deepEqual(priced(both), [[["mind", 2]], 1, ["Deep Out"]]);
  assert.deepEqual(both.abilities!.outOfReach.map((m) => m.key), ["catchRating"]);
});

test("two abilities that can't both be bought: the first is priced, the second is named with what clashes", () => {
  const strong = ability([gap("strengthRating", 80, 82)], "First"), fast = ability([gap("speedRating", 90, 91), gap("awareRating", 80, 82)], "Second");
  const f = figures(strong, fast);
  assert.deepEqual(priced(f), [[["bulk", 1]], 3, ["Second"]]);
  assert.deepEqual(f.abilities!.outOfReach.map(describeMiss), ["SPD +1 doesn't fit with his other gaps"]);
  // The other way round the Speed row is bought, and it is Strength that clashes.
  const g = figures(fast, strong);
  assert.deepEqual(priced(g), [[["speed", 1], ["mind", 2]], 6, ["First"]]);
  assert.deepEqual(g.abilities!.outOfReach.map(describeMiss), ["STR +2 doesn't fit with his other gaps"]);
});

test("an overall or archetype gap doesn't leave the rest of its ability unpriced", () => {
  const f = figures(ability([gap("OVR", 89, 90), gap("awareRating", 80, 82)]));
  assert.deepEqual(priced(f), [[["mind", 2]], 1, []]);
  assert.equal(f.abilities!.calculator, true);
});

test("a price that leaves an overall or archetype rating to get says which abilities still need one", () => {
  const both = figures(ability([gap("awareRating", 80, 82), gap("arch:Power Rusher", 85, 86)], "Edge Threat"));
  assert.deepEqual(priced(both), [[["mind", 2]], 1, []]);
  assert.deepEqual(both.ratingsOnly, ["Edge Threat"]);

  const ratings = ability([gap("catchRating", 80, 81)], "Deep Out");
  assert.deepEqual(figures(ratings).ratingsOnly, []);

  // Across abilities: only those with such a gap are named, one with no rating gap among them.
  const mixed = figures(
    ratings,
    ability([gap("awareRating", 80, 82), gap("OVR", 89, 90)], "Secure Tackler"),
    ability([gap("OVR", 89, 91)], "Strip Specialist"),
    ability([gap("catchRating", 80, 87), gap("OVR", 89, 90)], "Out Of Reach"),
  );
  assert.deepEqual(mixed.ratingsOnly, ["Secure Tackler", "Strip Specialist"]);
  assert.deepEqual(mixed.leftOut, ["Out Of Reach"]);

  // One ability on rating points alone, the other on an archetype rating alone: the price still doesn't cover both.
  const split = figures(ratings, ability([gap("arch:Power Rusher", 85, 86)], "Edge Threat"));
  assert.deepEqual(priced(split), [[["receiving", 1]], 1, []]);
  assert.deepEqual(split.ratingsOnly, ["Edge Threat"]);

  // No price at all: there is no figure to qualify.
  assert.deepEqual(figures(ability([gap("OVR", 89, 90)])).ratingsOnly, []);
});

test("a stack addition is priced only when every rating it needs can be bought", () => {
  const say = (gaps: RatingGap[]) => describeAddition(planIncentives(gaps))?.replace(/\u00a0/g, " ") ?? null;
  assert.equal(say([gap("awareRating", 80, 81), gap("speedRating", 90, 92)]), "Incentives can't get this: SPD +2 is past the +1 one player can buy");
  assert.equal(say([gap("speedRating", 90, 92)]), "Incentives can't get this: SPD +2 is past the +1 one player can buy");
  assert.equal(say([gap("speedRating", 95, 96)]), "Incentives can't get this: SPD 96 is above the 95 ceiling");
  assert.equal(say([gap("awareRating", 80, 81)]), "Incentives: Mind × 1 (0.5 points)");
  assert.equal(say([slotGap]), null);
  // ...and only a deliverable one puts him in the Incentives filter.
  const only = (gaps: RatingGap[]) => incentivesHelp(playerIncentives(upgrade([], [{ gaps }])));
  assert.equal(only([gap("awareRating", 80, 81), gap("speedRating", 90, 92)]), false);
  assert.equal(only([gap("awareRating", 80, 81)]), true);
});

test("a player's figures cover the Store line's abilities, and price each stack addition on its own", () => {
  const far = ability([gap("catchRating", 70, 85)]), near = ability([gap("awareRating", 80, 82)]);
  const p = playerIncentives(upgrade([near, far], [{ gaps: [gap("tackleRating", 80, 81)] }]))!;
  assert.equal(p.abilities!.totalCost, 1);
  assert.deepEqual(p.abilities!.outOfReach, []);
  assert.deepEqual(p.additions.map((a) => a.totalCost), [1]);
  assert.equal(incentivesHelp(p), true);
  assert.equal(incentivesHelp(playerIncentives(upgrade([]))), false);
});

test("figures that cannot be worked out give null instead of throwing", (t) => {
  t.mock.method(console, "error", () => {});
  assert.equal(playerIncentives(upgrade([{ totalDelta: 1 }, null])), null);
  assert.equal(incentivesHelp(null), true, "kept in the filter, where his line says it failed");
  assert.equal(incentivesHelp(undefined), false);
});

// ---------------- the Abilities tab ----------------

function input(slug: string, missing: RatingGap[] = [gap("finesseMovesRating", 88, 90)]): TeamAbilityPlanInput {
  const cand: CandidateAbility = {
    key: "edgethreat", title: "Edge Threat", kind: "Superstar", ctUrl: null,
    slotTiers: { 1: { tier: "Silver", borderline: false } }, nextHint: null, triggers: [], effects: ["fx"],
    schemeTags: [], limitRuleId: null, statScore: 40, topLeaders: [], counterScore: 0, counters: [], leagueCount: 8,
    nextUpgrade: { tier: "Gold", missing },
  };
  return {
    slug, teamAbbr: "CHI", teamName: "Chicago Bears", seasonLabel: "2028 Week 10", hasRatings: true, rules: [], violations: [],
    players: [{
      id: 1, name: "Edge One", pos: "LEDG", cohort: "LEDG", side: "defense", ovr: 90, dev: 2, jersey: 9, age: 25,
      starter: true, priority: 1, statLine: null, slots: [{ n: 1, ovr: 75, title: "", key: "", tier: "" }], lockedOvrs: [], candidates: [cand],
    }],
  };
}
const html = (slug: string, eml?: boolean, missing?: RatingGap[]) =>
  renderToStaticMarkup(React.createElement(AbilityRecommender, { input: input(slug, missing), ...(eml === undefined ? {} : { eml }) }));

test("an EML league gets the Incentives filter and line", () => {
  const out = html("eml27", isEmlSlug("eml27"));
  assert.match(out, />Incentives<\/button>/);
  assert.match(out, />Incentives:<\/span> <strong>Contact\u00a0×\u00a02<\/strong> <span class="small muted">· 2 points<\/span>/);
  assert.match(out, />How to upgrade<\/th>/); // short: table headers do not wrap, and a longer one widens the table on a phone
});

test("NCL shows no incentive button, line or figure", () => {
  const out = html("ncl", isEmlSlug("ncl"));
  assert.doesNotMatch(out, /incentive/i);
  assert.match(out, /How to upgrade \(Madden XP \/ Store\)<\/th>/);
  assert.equal(out, html("ncl"), "the same page as with no eml prop at all");
});

test("a player whose only gaps are overall or archetype gets one calculator link and no unreachable line", () => {
  const out = html("eml27", true, [gap("OVR", 90, 92), gap("arch:Power Rusher", 85, 86)]);
  assert.equal(out.match(/Overall and archetype ratings: plan these in the/g)?.length, 1);
  assert.match(out, /href="\/l\/eml27\/archetypes\?player=1&amp;incentives=1">archetype calculator<\/a>/);
  assert.doesNotMatch(out, /no incentive raises|can&#x27;t close these/);
});

test("the tab: a slot gap adds no incentive line, a Long Snap gap is unreachable, Bulk says the Speed cost", () => {
  assert.doesNotMatch(html("eml27", true, [slotGap]), />Incentives:<\/span>|no incentive raises/);
  assert.match(html("eml27", true, [gap("longSnapRating", 40, 41)]), /no incentive raises LS/);
  assert.match(html("eml27", true, [gap("strengthRating", 80, 82)]), /Bulk costs 1 point of Speed \(SPD −1\), so he can lose a Speed requirement/);
});

test("NCL gets no calculator link for overall or archetype gaps", () => {
  const out = html("ncl", false, [gap("OVR", 90, 92), gap("arch:Power Rusher", 85, 86)]);
  assert.doesNotMatch(out, /incentive|\/archetypes/i);
});

/** Alpha and Bravo fill his two slots; Xray would replace one of them if he had these ratings. */
function additionHtml(missing: RatingGap[]) {
  const ab = (key: string, title: string, statScore: number, tier: "Bronze" | "Silver" | "Gold", nextUpgrade?: CandidateAbility["nextUpgrade"]): CandidateAbility => ({
    key, title, kind: "Superstar", ctUrl: null, slotTiers: { 1: { tier, borderline: false }, 2: { tier, borderline: false } },
    nextHint: null, triggers: [], effects: [`fx_${key}`], schemeTags: [], limitRuleId: null, statScore, topLeaders: [],
    counterScore: 0, counters: [], leagueCount: 8, nextUpgrade,
  });
  const base = input("eml27");
  base.players[0].slots = [{ n: 1, ovr: 75, title: "", key: "", tier: "" }, { n: 2, ovr: 80, title: "", key: "", tier: "" }];
  base.players[0].candidates = [
    ab("alpha", "Alpha", 40, "Gold"), ab("bravo", "Bravo", 40, "Silver"), ab("xray", "Xray", 60, "Bronze", { tier: "Silver", missing }),
  ];
  return renderToStaticMarkup(React.createElement(AbilityRecommender, { input: base, eml: true }));
}
const additionItem = (out: string) => out.match(/abrec-up-adds.*?<li>(.*?)<\/li>/)![1].replace(/\u00a0/g, " ");

test("the tab: a stack addition he can't get shows why and no price", () => {
  for (const missing of [[gap("awareRating", 80, 81), gap("speedRating", 80, 82)], [gap("speedRating", 80, 82)]]) {
    const item = additionItem(additionHtml(missing));
    assert.match(item, /Incentives can&#x27;t get this: SPD \+2 is past the \+1 one player can buy/);
    assert.doesNotMatch(item, /points?\)|Mind/);
  }
  assert.match(additionItem(additionHtml([gap("awareRating", 80, 81)])), /Incentives: Mind × 1 \(0\.5 points\)/);
});

test("the tab: figures that fail say so, and the rest of his advice still renders", (t) => {
  t.mock.method(console, "error", () => {});
  const row = EML_INCENTIVES[0], add = row.add;
  row.add = null as unknown as typeof add; // a broken table: every player's figures throw
  t.after(() => { row.add = add; });
  const out = html("eml27", true);
  assert.match(out, />Incentives:<\/span> <span class="small muted">couldn&#x27;t work these out<\/span>/);
  assert.match(out, />Madden XP:<\/span>/);
});

/** One player with an open slot per ability, each ability short of its next tier by the given gaps. */
function twoAbilityHtml(first: RatingGap[], second: RatingGap[]) {
  const base = input("eml27", first);
  const one = base.players[0].candidates[0];
  base.players[0].slots = [{ n: 1, ovr: 75, title: "", key: "", tier: "" }, { n: 2, ovr: 80, title: "", key: "", tier: "" }];
  const other: CandidateAbility = { ...one, key: "secure", title: "Secure Tackler", effects: ["fx2"], nextUpgrade: { tier: "Gold", missing: second } };
  base.players[0].candidates = [one, other]
    .map((c) => ({ ...c, slotTiers: { 1: { tier: "Silver" as const, borderline: false }, 2: { tier: "Silver" as const, borderline: false } } }));
  const out = renderToStaticMarkup(React.createElement(AbilityRecommender, { input: base, eml: true }));
  return out.match(/>Incentives:<\/span>.*?<\/div>(<div class="small muted">.*?<\/div>)?/)![0].replace(/\u00a0/g, " ");
}

test("the tab: a part price reads as rating gaps only and names the abilities that need more", () => {
  const tackle = [gap("tackleRating", 80, 81)];
  const part = twoAbilityHtml([gap("finesseMovesRating", 88, 90), gap("arch:Power Rusher", 85, 86)], tackle);
  assert.match(part, /· 2 points for rating gaps only<\/span>/);
  assert.match(part, /Also need an overall or archetype rating: Edge Threat</);

  const split = twoAbilityHtml(tackle, [gap("arch:Power Rusher", 85, 86)]);
  assert.match(split, /· 1 point for rating gaps only<\/span>/);
  assert.match(split, /Also need an overall or archetype rating: Secure Tackler</);

  const whole = twoAbilityHtml([gap("finesseMovesRating", 88, 90)], tackle);
  assert.match(whole, /· 2 points<\/span>/);
  assert.doesNotMatch(whole, /rating gaps only|Also need/);
});
