// Ability tiers the published requirements can't produce (some abilities stop at Bronze, some don't list a position
// that holds them): EA's tier stays, on the site (abilityTiers.ts) and in the archetype calculator (archetypeCalc.ts).
// Some of them have estimated requirements, which can raise EA's tier but never lower it.
import assert from "node:assert/strict";
import { test } from "node:test";
import estimates from "../scripts/abilities/input/estimates.json";
import abilityData from "../src/lib/league/abilities-data.json";
import arch from "../src/lib/league/archetypes.json";
import { correctAbilityTiers, withCorrectedAbilityTiers } from "../src/lib/league/abilityTiers";
import { abilityEligibility, archetypeScores, fastestPath, pickerTiers, type CalcAbility, type CalcArch, type CalcHeld } from "../src/lib/league/archetypeCalc";
import { auditAbilities } from "../src/lib/league/audit";
import { rulesFrom } from "../src/lib/league/rules";
import { changeRows } from "../src/lib/league/playerChanges";
import { RATING_KEYS } from "../src/lib/league/ratings";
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
/** great(), but his Spectacular Catch only reaches Deep Elite's estimated Silver (91; Gold wants 94). */
const silverDeep = () => great().map((v, i) => (i === RATING_KEYS.indexOf("specCatchRating") ? 92 : v));

test("a tier above what the data has at his position is EA's to say", () => {
  assert.deepEqual(tiers(holding("WR", [["Grab-N-Go", "Gold"], ["Mid Elite", "Gold"], ["Deep Elite", "Silver"]], { ratings: silverDeep() })), both("Gold", "Gold", "Silver"));
  assert.deepEqual(tiers(holding("REDG", [["B.O.G.O.", "Gold"]])), both("Gold"));
  assert.deepEqual(tiers(holding("REDG", [["B.O.G.O.", "Bronze"]])), both("Bronze"));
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
  const build = (): LeagueData => ({ ...TIERS_NEXT, players: [holding("WR", [["Grab-N-Go", "Gold"], ["Deep Elite", "Silver"]], { ratings: silverDeep() }), holding("LEDG", [["Out My Way", "Gold"]], { id: 2 })] });
  const prev = withCorrectedAbilityTiers(build()), next = withCorrectedAbilityTiers(build());
  assert.deepEqual(prev.players, next.players);
  assert.deepEqual(changeRows(prev, next), []);
  assert.deepEqual(next.players[0].abilities.map((a) => a.tier), ["Gold", "Silver"]);
});

// ---------- estimated requirements ----------

/** A receiver whose Catch In Traffic and Medium Route Running are what's given; Mid Elite's estimate wants 87/87 for Silver, 91/90 for Gold. */
const receiver = (ea: string, cit: number, med: number) => {
  const r = great();
  r[RATING_KEYS.indexOf("cITRating")] = cit;
  r[RATING_KEYS.indexOf("routeRunMedRating")] = med;
  return holding("WR", [["Mid Elite", ea]], { ratings: r });
};

test("an estimate raises EA's Bronze the way published requirements do", () => {
  assert.deepEqual(tiers(receiver("Bronze", 88, 88)), both("Silver"));
  assert.deepEqual(tiers(receiver("Bronze", 92, 92)), both("Gold"));
  assert.deepEqual(tiers(receiver("Silver", 92, 92)), both("Gold"));
});

test("an estimate never shows a held ability below EA's tier", () => {
  assert.deepEqual(tiers(receiver("Gold", 88, 88)), both("Gold"), "the estimate only says Silver");
  assert.deepEqual(tiers(receiver("Gold", 70, 70)), both("Gold"), "the published Bronze is all he meets");
  assert.deepEqual(tiers(receiver("Silver", 70, 70)), both("Silver"));
});

test("per-tier audit caps count the tier shown: EA's over a lower estimate, or an estimate's raise", () => {
  const rules = rulesFrom({}).rules;
  rules.abilities.teamCaps = { ...rules.abilities.teamCaps, on: true, perTier: { Gold: 0, Silver: 0 } };
  const capped = (p: Player) => auditAbilities(withCorrectedAbilityTiers({ ...TIERS_NEXT, players: [p] }), rules)
    .findings.filter((f) => f.rule === "Ability tier cap").map((f) => f.text.match(/\*\*(\w+)\*\*/)![1]);
  assert.deepEqual(capped(receiver("Gold", 88, 88)), ["Gold"]);
  assert.deepEqual(capped(receiver("Bronze", 88, 88)), ["Silver"]);
});

test("the data carries the estimates in estimates.json, marked (run scripts/abilities/estimates.py after editing it)", () => {
  for (const x of estimates as unknown as { ability: string; pos: string; silver: Record<string, number>; gold: Record<string, number>; confirmed?: boolean }[]) {
    const at = abilities.find((a) => a.title === x.ability)!.tiers.filter((t) => t.pos.includes(x.pos));
    const bronze = at.find((t) => t.tier === "Bronze")!;
    for (const [tier, mins] of [["Silver", x.silver], ["Gold", x.gold]] as const) {
      const t = at.find((y) => y.tier === tier)!;
      assert.deepEqual([t.pos, t.slots, t.reqs, Boolean(t.estimated)],
        [[x.pos], bronze.slots, [...bronze.reqs, ...Object.entries(mins).map(([k, v]) => ["rating", k, v])], !x.confirmed], `${x.ability} ${x.pos} ${tier}`);
    }
  }
});

// ---------- the archetype calculator ----------

const SLOTS = [75, 80, 85, 95];
const input = (pos: string, ovr = 97, r = great(), dev = 2, slots = SLOTS) => ({ pos, ovr, dev, ratings: r, scores: archetypeScores(A, pos, r), slots, labels: {} });
const held = (title: string, tier: string, slot: number): CalcHeld => ({ key: title.toLowerCase().replace(/[^a-z0-9]/g, ""), title, tier, slot });
const listed = (now: ReturnType<typeof input>, h: CalcHeld[], own = now, sameGroup = now.pos === own.pos) =>
  new Map(abilityEligibility(abilities, now, 2, { held: h, own, sameGroup }).eligible.map((e) => [e.ability.key, e]));
/** great() with some ratings lowered. */
const but = (over: Record<string, number>) => great().map((v, i) => over[RATING_KEYS[i]] ?? v);
const path = (key: string, tier: "Bronze" | "Silver" | "Gold", pos: string, r = great()) =>
  fastestPath({ kind: "ability", key, tier }, { arch: A, pos, dev: 2, ratings: r, offset: 0, slots: SLOTS, abilities, labels: {} }, { cap: 99, locked: [] });

test("the calculator lists a held gap ability at his tier, not the lower one our numbers reach", () => {
  const own = input("WR", 97, but({ cITRating: 88, routeRunMedRating: 88 }));
  const h = [held("Mid Elite", "Gold", 75)];
  const e = listed(own, h).get("midelite")!;
  assert.equal(e.tier, "Gold");
  assert.deepEqual(e.unpublished, { above: "Bronze", underEstimate: true });
  assert.equal(abilityEligibility(abilities, own).eligible.find((x) => x.ability.key === "midelite")!.tier, "Silver");
  // and at his tier when our estimate says he doesn't even have Bronze
  const low = input("WR", 80, ratings());
  const res = abilityEligibility(abilities, low, 5, { held: h, own: low, sameGroup: true });
  assert.equal(res.eligible.find((x) => x.ability.key === "midelite")!.tier, "Gold");
  assert.equal(res.near.some((n) => n.ability.key === "midelite"), false);
});

test("estimated tiers and next tiers are marked in the calculator", () => {
  const silver = input("WR", 97, but({ cITRating: 88, routeRunMedRating: 88 }));
  const e = listed(silver, [held("Mid Elite", "Silver", 75)]).get("midelite")!;
  assert.deepEqual([e.tier, e.estimated, e.next?.tier, e.next?.estimated], ["Silver", true, "Gold", true]);
  // held above what he meets: the line for the tier after his is still there
  const under = listed(input("WR", 97, but({ cITRating: 70 })), [held("Mid Elite", "Silver", 75)]).get("midelite")!;
  assert.deepEqual([under.tier, under.next?.tier, under.next?.estimated], ["Silver", "Gold", true]);
  // and from Bronze, whose requirements are published
  const bronze = listed(input("WR", 97, but({ cITRating: 70 })), []).get("midelite")!;
  assert.deepEqual([bronze.tier, bronze.estimated, bronze.next?.tier, bronze.next?.estimated], ["Bronze", false, "Silver", true]);
});

test("the calculator lists a held ability at a position the data doesn't list", () => {
  const own = input("LEDG");
  const h = [held("Out My Way", "Gold", 75), held("Gift-Wrapped", "Silver", 80), held("Not In The Data", "Gold", 85)];
  const list = listed(own, h);
  assert.deepEqual(h.map((x) => list.get(x.key)!.tier), ["Gold", "Silver", "Gold"]);
  assert.deepEqual(list.get("outmyway")!.unpublished, { above: null, underEstimate: false });
  // the other edge reads the same
  assert.equal(listed(input("REDG"), h, own, true).get("outmyway")!.tier, "Gold");
});

test("edits can still take a held gap ability away, or down to what he still meets", () => {
  const own = input("WR"), h = [held("Grab-N-Go", "Gold", 75)];
  assert.equal(listed(input("WR", 97, ratings()), h, own).has("grabngo"), false, "under the Bronze requirement he met");
  assert.equal(listed(input("WR", 70), h, own).has("grabngo"), false, "no slot open");
  assert.equal(listed(input("WR", 97, great(), 1, []), h, own).has("grabngo"), false, "no slots at his dev trait");
  assert.equal(listed(input("QB"), h, own).has("grabngo"), false, "a position that can't have it");
  assert.equal(listed(input("WR", 80), [held("Grab-N-Go", "Gold", 95)], own).get("grabngo")!.tier, "Gold", "an earlier slot takes it");
  const down = listed(input("WR", 97, but({ cITRating: 92 })), h, own).get("grabngo")!;
  assert.deepEqual([down.tier, down.estimated], ["Silver", true], "under an estimated Gold he met");
});

test("fastest path plans to an estimated tier and says it's estimated", () => {
  const res = path("midelite", "Gold", "WR", but({ cITRating: 88 }));
  assert.equal(res.ok && res.estimated, true);
  assert.equal(res.ok && res.ratings[RATING_KEYS.indexOf("cITRating")], 91);
  assert.equal(path("midelite", "Bronze", "WR").estimated, undefined);
});

test("a tier with no requirements, published or estimated, stays disabled and has no path", () => {
  const bogo = abilities.find((a) => a.key === "bogo")!;
  const state = (pos: string) => pickerTiers(bogo, pos).map((t) => [t.tier, t.listed, t.estimated]);
  assert.deepEqual(state("REDG"), [["Bronze", true, false], ["Silver", false, false], ["Gold", false, false]]);
  assert.deepEqual(state("LEDG"), [["Bronze", true, false], ["Silver", true, true], ["Gold", true, true]]);
  assert.deepEqual(path("bogo", "Gold", "REDG"), { ok: false, reason: "Gold requirements aren't published for REDGs" });
});
