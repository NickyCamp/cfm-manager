// Ability tiers the reference data can't produce (some abilities stop at Bronze, some don't list a position that
// holds them): EA's tier stays, on the site (abilityTiers.ts) and in the archetype calculator (archetypeCalc.ts).
import assert from "node:assert/strict";
import { test } from "node:test";
import abilityData from "../src/lib/league/abilities-data.json";
import arch from "../src/lib/league/archetypes.json";
import { correctAbilityTiers, withCorrectedAbilityTiers } from "../src/lib/league/abilityTiers";
import { abilityEligibility, archetypeScores, fastestPath, type CalcAbility, type CalcArch, type CalcHeld } from "../src/lib/league/archetypeCalc";
import { changeRows } from "../src/lib/league/playerChanges";
import type { LeagueData, Player } from "../src/lib/league/types";
import { player, ratings, TIERS_NEXT } from "./fixtures/playerChangesFixture";

const A = arch as unknown as CalcArch;
const abilities: CalcAbility[] = Object.entries((abilityData as unknown as { abilities: Record<string, Omit<CalcAbility, "key">> }).abilities)
  .map(([key, a]) => ({ key, ...a }));
const great = () => ratings(Object.fromEntries(["speedRating", "accelRating", "agilityRating", "changeOfDirectionRating", "catchRating", "cITRating",
  "specCatchRating", "routeRunShortRating", "routeRunMedRating", "routeRunDeepRating", "releaseRating", "awareRating", "jumpRating",
  "breakTackleRating", "jukeMoveRating", "spinMoveRating", "truckRating", "stiffArmRating", "carryRating", "bCVRating", "strengthRating"].map((k) => [k, 97])));

/** A player holding the given abilities (title, EA's tier) in slots unlocking at 75, 80, 85 and 95. */
const holding = (pos: string, held: [string, string][], over: Partial<Player> = {}) => {
  const slots = [75, 80, 85, 95].map((ovr, i) => ({ ovr, locked: false, title: held[i]?.[0] ?? "", tier: held[i]?.[1] ?? "" }));
  return player(1, { pos, ovr: 97, dev: 2, ratings: great(), slots, abilities: held.map(([title, tier]) => ({ title, tier })), ...over });
};
const tiers = (p: Player) => {
  correctAbilityTiers([p]);
  return [p.abilities.map((a) => a.tier), p.slots!.filter((s) => s.title).map((s) => s.tier)];
};
const both = (...t: string[]) => [t, t];

test("a tier above what the data has at his position is EA's to say", () => {
  assert.deepEqual(tiers(holding("WR", [["Grab-N-Go", "Gold"], ["Mid Elite", "Gold"], ["Deep Elite", "Silver"]])), both("Gold", "Gold", "Silver"));
  assert.deepEqual(tiers(holding("WR", [["Grab-N-Go", "Bronze"]])), both("Bronze"));
});

test("an ability with no entry at his position keeps EA's tier", () => {
  assert.deepEqual(tiers(holding("LEDG", [["Out My Way", "Gold"], ["Enforcer", "Silver"], ["Gift-Wrapped", "Gold"], ["Not In The Data", "Silver"]])),
    both("Gold", "Silver", "Gold", "Silver"));
});

test("a tier the data covers is still worked out from his ratings, up and down", () => {
  const te = (ea: string) => holding("TE", [["3rd Down Threat", ea]], { ratings: ratings({ cITRating: 88, releaseRating: 87 }) });
  assert.deepEqual(tiers(te("Gold")), both("Silver"));
  assert.deepEqual(tiers(te("Bronze")), both("Silver"));
});

test("X-Factor abilities are still X-Factor whatever EA says", () => {
  const p = holding("WR", [], { dev: 3, abilities: [{ title: "YAC 'Em Up", tier: "Bronze" }], slots: [{ ovr: 0, locked: false, title: "YAC 'Em Up", tier: "Gold" }] });
  assert.deepEqual(tiers(p), both("X-Factor"));
});

test("two identical builds have no tier differences, gap abilities included", () => {
  const build = (): LeagueData => ({ ...TIERS_NEXT, players: [holding("WR", [["Grab-N-Go", "Gold"], ["Deep Elite", "Silver"]]), holding("LEDG", [["Out My Way", "Gold"]], { id: 2 })] });
  const prev = withCorrectedAbilityTiers(build()), next = withCorrectedAbilityTiers(build());
  assert.deepEqual(prev.players, next.players);
  assert.deepEqual(changeRows(prev, next), []);
  assert.deepEqual(next.players[0].abilities.map((a) => a.tier), ["Gold", "Silver"]);
});

// ---------- the archetype calculator ----------

const SLOTS = [75, 80, 85, 95];
const input = (pos: string, ovr = 97, r = great(), dev = 2, slots = SLOTS) => ({ pos, ovr, dev, ratings: r, scores: archetypeScores(A, pos, r), slots, labels: {} });
const held = (title: string, tier: string, slot: number): CalcHeld => ({ key: title.toLowerCase().replace(/[^a-z0-9]/g, ""), title, tier, slot });
const listed = (now: ReturnType<typeof input>, h: CalcHeld[], own = now, sameGroup = now.pos === own.pos) =>
  new Map(abilityEligibility(abilities, now, 2, { held: h, own, sameGroup }).eligible.map((e) => [e.ability.key, e]));

test("the calculator lists a held gap ability at his tier, not the Bronze the data stops at", () => {
  const h = [held("Grab-N-Go", "Gold", 75), held("Deep Elite", "Silver", 95)];
  const list = listed(input("WR"), h);
  assert.equal(list.get("grabngo")!.tier, "Gold");
  assert.equal(list.get("deepelite")!.tier, "Silver");
  assert.deepEqual(list.get("grabngo")!.unpublished, { above: "Bronze" });
  assert.equal(abilityEligibility(abilities, input("WR")).eligible.find((e) => e.ability.key === "grabngo")!.tier, "Bronze");
  // and at his tier when our estimate says he doesn't even have Bronze
  const low = input("WR", 80, ratings());
  const res = abilityEligibility(abilities, low, 5, { held: h, own: low, sameGroup: true });
  assert.equal(res.eligible.find((e) => e.ability.key === "grabngo")!.tier, "Gold");
  assert.equal(res.near.some((n) => n.ability.key === "grabngo"), false);
});

test("the calculator lists a held ability at a position the data doesn't list", () => {
  const own = input("LEDG");
  const h = [held("Out My Way", "Gold", 75), held("Gift-Wrapped", "Silver", 80), held("Not In The Data", "Gold", 85)];
  const list = listed(own, h);
  assert.deepEqual(h.map((x) => list.get(x.key)!.tier), ["Gold", "Silver", "Gold"]);
  assert.deepEqual(list.get("outmyway")!.unpublished, { above: null });
  // the other edge reads the same
  assert.equal(listed(input("REDG"), h, own, true).get("outmyway")!.tier, "Gold");
});

test("edits can still take a held gap ability away", () => {
  const own = input("WR"), h = [held("Grab-N-Go", "Gold", 75)];
  assert.equal(listed(input("WR", 97, ratings()), h, own).has("grabngo"), false, "under the Bronze requirement he met");
  assert.equal(listed(input("WR", 70), h, own).has("grabngo"), false, "no slot open");
  assert.equal(listed(input("WR", 97, great(), 1, []), h, own).has("grabngo"), false, "no slots at his dev trait");
  assert.equal(listed(input("QB"), h, own).has("grabngo"), false, "a position that can't have it");
  assert.equal(listed(input("WR", 80), [held("Grab-N-Go", "Gold", 95)], own).get("grabngo")!.tier, "Gold", "an earlier slot takes it");
});

test("fastest path never claims a tier with no published requirements", () => {
  const res = fastestPath({ kind: "ability", key: "grabngo", tier: "Gold" },
    { arch: A, pos: "WR", dev: 2, ratings: great(), offset: 0, slots: SLOTS, abilities, labels: {} }, { cap: 99, locked: [] });
  assert.deepEqual(res, { ok: false, reason: "Gold requirements aren't published for WRs" });
});
