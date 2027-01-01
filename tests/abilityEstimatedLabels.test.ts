// The "estimated" label, from the league data to every recommender surface. Made-up players only.
import { test } from "node:test";
import assert from "node:assert/strict";
import { abilityRecModel } from "../src/lib/discord/abilityRec";
import { lineupRecModel } from "../src/lib/discord/lineupRec";
import { lockKey, recommendTeamAbilities, type PlannerControls } from "../src/lib/league/abilityRecommender";
import { buildTeamAbilityPlanInput } from "../src/lib/league/abilityRecommenderData";
import { playerStory } from "../src/lib/league/abilityStory";
import { DEFAULT_AUDIT_RULES } from "../src/lib/league/audit";
import type { LeagueData } from "../src/lib/league/types";
import { planTeamUpgrades } from "../src/lib/league/upgradePaths";
import { player, ratings, TIERS_NEXT } from "./fixtures/playerChangesFixture";

/** One player with one open slot, and a limit on the ability so it shows on the limited board. */
function run(pos: string, over: Record<string, number>, key: string, title: string, lock = true) {
  const slots = [{ ovr: 75, locked: false, title: "", tier: "" }];
  const p = player(1, { pos, ovr: 90, dev: 2, ratings: ratings(over), slots, abilities: [] });
  const d: LeagueData = { ...TIERS_NEXT, players: [p] };
  const rules = { ...DEFAULT_AUDIT_RULES, abilities: { ...DEFAULT_AUDIT_RULES.abilities, limited: title } };
  const input = buildTeamAbilityPlanInput(d, d.teams[0], "test", rules);
  const controls: PlannerControls = { offenseScheme: "balanced", defenseScheme: "balanced", locks: lock ? { [lockKey(p.id, 1)]: key } : {}, startersOnlyLimited: true };
  const team = recommendTeamAbilities(input, controls);
  const pr = team.players[0];
  const view = { d, p, slug: "test", rules, url: (x?: string) => x ?? "", footer: undefined };
  const card = abilityRecModel(view);
  assert.equal(card.kind, "full");
  return {
    rec: pr.slots[0].recommended!,
    upgrade: planTeamUpgrades(team, true, controls)[0],
    story: playerStory(pr, team, controls).boosts.map((b) => b.text).join(" | "),
    board: team.limited.find((l) => l.assigned.length)!.assigned[0],
    card: card.kind === "full" ? card : null!,
    chip: lineupRecModel({ ...view, team: d.teams[0], filter: "team" }).whole.rows[0].chips,
  };
}

test("an estimated tier is labelled on every recommender surface", () => {
  // B.O.G.O. Silver on the estimates, two Stamina short of the estimated Gold
  const r = run("LEDG", { finesseMovesRating: 89, powerMovesRating: 89, staminaRating: 88 }, "bogo", "B.O.G.O.");
  assert.deepEqual([r.rec.title, r.rec.tier, r.rec.estimated], ["B.O.G.O.", "Silver", true]);
  assert.match(r.rec.nextHint!, /^Gold \(estimated\) needs Stamina/);
  assert.equal(r.rec.nextUpgrade!.estimated, true);
  assert.equal(r.upgrade.storeTargets[0].unlocks[0].estimated, true);
  assert.match(r.story, /B\.O\.G\.O\. Gold \(estimated\)/);
  assert.equal(r.board.estimated, true);
  const row = r.card.rows[0].rec!;
  assert.deepEqual([row.title, row.estimated], ["B.O.G.O.", true]);
  assert.equal(r.card.upgrade!.store[0].unlock, "B.O.G.O. Gold (estimated)");
  assert.equal(r.chip.find((c) => c.title === "B.O.G.O.")!.estimated, true);
});

test("an estimated Gold isn't counted as a confirmed top tier", () => {
  const r = run("LEDG", { finesseMovesRating: 92, powerMovesRating: 92, staminaRating: 92 }, "bogo", "B.O.G.O.", false);
  assert.deepEqual([r.card.rows[0].rec!.title, r.card.rows[0].rec!.tier, r.card.rows[0].rec!.estimated], ["B.O.G.O.", "Gold", true]);
  assert.equal(r.card.upgrade?.allTop ?? false, false);
});

test("a published tier carries no estimate label", () => {
  // 3rd Down Threat Silver, one point short of Gold twice: both published
  const r = run("TE", { cITRating: 91, releaseRating: 89 }, "3rddownthreat", "3rd Down Threat");
  assert.deepEqual([r.rec.title, r.rec.tier, r.rec.estimated], ["3rd Down Threat", "Silver", undefined]);
  assert.match(r.rec.nextHint!, /^Gold needs /);
  assert.match(r.story, /3rd Down Threat Gold/);
  const shown = JSON.stringify([r.rec, r.upgrade, r.board, r.card.rows, r.card.boosts, r.card.upgrade, r.chip]) + r.story;
  assert.doesNotMatch(shown, /"estimated":true|\(estimated\)/);
});
