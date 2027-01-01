// Ability tiers the published requirements can't produce (some abilities stop at Bronze, some don't list a position
// that holds them): EA's tier stays, on the site (abilityTiers.ts) and in the archetype calculator (archetypeCalc.ts).
// Some of them have estimated requirements, for planning only: they never change what a held ability shows.
import assert from "node:assert/strict";
import { test } from "node:test";
import estimates from "../scripts/abilities/input/estimates.json";
import abilityData from "../src/lib/league/abilities-data.json";
import arch from "../src/lib/league/archetypes.json";
import { eligibleAbilitySlots, findAbility, nextAboveHeld } from "../src/lib/league/abilities";
import { correctAbilityTiers, withCorrectedAbilityTiers } from "../src/lib/league/abilityTiers";
import { abilityEligibility, archetypeScores, fastestPath, heldStill, pickerTiers, type CalcAbility, type CalcArch, type CalcHeld } from "../src/lib/league/archetypeCalc";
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
/** great(), but his Spectacular Catch only reaches Deep Elite's estimated Silver (91; Gold wants 92). */
const silverDeep = () => great().map((v, i) => (i === RATING_KEYS.indexOf("specCatchRating") ? 91 : v));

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

test("a gap ability's tier changes only when EA's does", () => {
  const build = (ea: string, ratings = silverDeep()): LeagueData => ({ ...TIERS_NEXT, players: [holding("WR", [["Grab-N-Go", ea]], { ratings })] });
  // a later sync: changeRows compares nothing when both carry the same time
  const changes = (a: LeagueData, b: LeagueData) => changeRows(withCorrectedAbilityTiers(a), withCorrectedAbilityTiers({ ...b, pulledAt: "2027-12-29T01:30:00.000Z" })).flatMap((r) => r.abilities);
  assert.deepEqual(changes(build("Silver"), build("Gold")), [{ title: "Grab-N-Go", from: "Silver", to: "Gold" }]);
  // the ratings cross both estimated lines, EA's tier stays
  assert.deepEqual(changes(build("Silver", great().map((v) => v - 10)), build("Silver", great())), []);
  assert.deepEqual(changes(build("Silver"), build("Silver")), []);
});

// ---------- estimated requirements ----------

/** A receiver whose Catch In Traffic and Medium Route Running are what's given; Mid Elite's estimate wants 87/87 for Silver, 91/90 for Gold. */
const receiver = (ea: string, cit: number, med: number) => {
  const r = great();
  r[RATING_KEYS.indexOf("cITRating")] = cit;
  r[RATING_KEYS.indexOf("routeRunMedRating")] = med;
  return holding("WR", [["Mid Elite", ea]], { ratings: r });
};

test("an estimate doesn't change EA's held tier, up or down", () => {
  for (const ea of ["Bronze", "Silver", "Gold"]) {
    for (const n of [70, 88, 92]) assert.deepEqual(tiers(receiver(ea, n, n)), both(ea), `EA ${ea}, ratings at ${n}`);
  }
});

test("per-tier audit caps count EA's tier, not the estimate's", () => {
  const rules = rulesFrom({}).rules;
  rules.abilities.teamCaps = { ...rules.abilities.teamCaps, on: true, perTier: { Gold: 0, Silver: 0 } };
  const capped = (p: Player) => auditAbilities(withCorrectedAbilityTiers({ ...TIERS_NEXT, players: [p] }), rules)
    .findings.filter((f) => f.rule === "Ability tier cap").map((f) => f.text.match(/\*\*(\w+)\*\*/)![1]);
  assert.deepEqual(capped(receiver("Gold", 88, 88)), ["Gold"]);
  assert.deepEqual(capped(receiver("Silver", 92, 92)), ["Silver"]);
  assert.deepEqual(capped(receiver("Bronze", 92, 92)), []);
});

test("the recommender doesn't raise a held ability on an estimate, and still plans one he doesn't hold", () => {
  const midElite = (p: Player) => Object.values(eligibleAbilitySlots(p).find((e) => e.ability.key === "midelite")!.slotTiers).at(-1)!;
  const held = midElite(receiver("Bronze", 92, 92));
  assert.deepEqual([held.tier, held.estimated], ["Bronze", undefined]);
  // held at the very tier our estimate gives him: still not an estimate
  const same = midElite(receiver("Silver", 88, 88));
  assert.deepEqual([same.tier, same.estimated], ["Silver", undefined]);
  const open = midElite(holding("WR", []));
  assert.deepEqual([open.tier, open.estimated], ["Gold", true]);
});

test("every estimated tier in the data comes from an unconfirmed line in estimates.json", () => {
  const unconfirmed = (estimates as unknown as { confirmed?: boolean }[]).filter((x) => !x.confirmed).length;
  assert.equal(abilities.flatMap((a) => a.tiers).filter((t) => t.estimated).length, 2 * unconfirmed);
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

test("the next tier shown for a held ability is the one above his", () => {
  const next = (p: Player, key = "midelite") => eligibleAbilitySlots(p).find((e) => e.ability.key === key)!.next;
  const line = (p: Player) => { const n = nextAboveHeld(p, findAbility("Mid Elite")!, p.abilities[0].tier); return n && [n.tier, n.estimated]; };
  // held Silver, only Bronze on our numbers: Gold is still the next one
  for (const [ea, n, want] of [["Silver", 70, ["Gold", true]], ["Bronze", 70, ["Silver", true]], ["Bronze", 88, ["Gold", true]], ["Silver", 92, null], ["Gold", 70, null]] as const) {
    const p = receiver(ea, n, n);
    assert.deepEqual(line(p), want, `EA ${ea}, ratings at ${n}`);
    const rec = next(p);
    assert.deepEqual(rec && [rec.tier, rec.estimated], want, `recommender: EA ${ea}, ratings at ${n}`);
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

test("unedited, the calculator shows a held ability at EA's tier, whatever the estimate says", () => {
  for (const [tier, n] of [["Gold", 88], ["Silver", 92], ["Bronze", 92], ["Gold", 70]] as const) {
    const own = input("WR", 97, but({ cITRating: n, routeRunMedRating: n }));
    const e = listed(own, [held("Mid Elite", tier, 75)]).get("midelite")!;
    assert.deepEqual([e.tier, e.estimated, e.unpublished], [tier, undefined, undefined], `EA ${tier}, ratings at ${n}`);
  }
  // and when our estimate says he doesn't even have Bronze
  const low = input("WR", 80, ratings());
  const res = abilityEligibility(abilities, low, 5, { held: [held("Mid Elite", "Gold", 75)], own: low, sameGroup: true });
  assert.equal(res.eligible.find((x) => x.ability.key === "midelite")!.tier, "Gold");
  assert.equal(res.near.some((n) => n.ability.key === "midelite"), false);
});

test("estimated tiers and next tiers are marked in the calculator", () => {
  // held Silver and short of our Silver: the line for the tier after his is still there
  const under = listed(input("WR", 97, but({ cITRating: 70 })), [held("Mid Elite", "Silver", 75)]).get("midelite")!;
  assert.deepEqual([under.tier, under.next?.tier, under.next?.estimated], ["Silver", "Gold", true]);
  // one he doesn't hold
  const open = listed(input("WR", 97, but({ cITRating: 88 })), []).get("midelite")!;
  assert.deepEqual([open.tier, open.estimated, open.next?.tier, open.next?.estimated], ["Silver", true, "Gold", true]);
});

test("edits move a held tier only past what he already met", () => {
  const own = input("WR", 97, but({ cITRating: 88, routeRunMedRating: 92 })), h = [held("Mid Elite", "Bronze", 75)];
  assert.equal(listed(input("WR", 97, but({ cITRating: 90, routeRunMedRating: 92 })), h, own).get("midelite")!.tier, "Bronze", "still only our Silver");
  const up = listed(input("WR", 97, but({ cITRating: 91, routeRunMedRating: 92 })), h, own).get("midelite")!;
  assert.deepEqual([up.tier, up.estimated], ["Gold", true]);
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

test("a published-only held ability he doesn't meet the requirements for isn't listed", () => {
  const h = [held("3rd Down Threat", "Gold", 75)];
  assert.equal(listed(input("TE", 75), h).has("3rddownthreat"), false);
  assert.equal(listed(input("TE", 90, ratings()), h).get("3rddownthreat")!.tier, "Bronze");
});

test("the same formulas with different requirements are read at the new position", () => {
  const own = input("LEDG", 97, ratings()), h = [held("B.O.G.O.", "Gold", 75)];
  assert.equal(listed(own, h).get("bogo")!.tier, "Gold");
  const other = listed(input("REDG", 97, ratings()), h, own, true).get("bogo")!;
  assert.deepEqual([other.tier, other.unpublished], ["Bronze", undefined]);
});

test("a held ability goes with its slot", () => {
  const xf = [held("YAC 'Em Up", "X-Factor", 0)];
  const own = input("LEDG", 97, great(), 3, [0, ...SLOTS]);
  assert.equal(listed(own, xf).get("yacemup")!.tier, "Single");
  assert.equal(listed(input("LEDG", 97, great(), 2, SLOTS), xf, own).has("yacemup"), false);
  const end = input("LEDG");
  assert.equal(listed(input("LEDG", 90), [held("Out My Way", "Gold", 95)], end).has("outmyway"), false);
});

test("edits can still take a held gap ability away, or down to what he still meets", () => {
  const own = input("WR"), h = [held("Grab-N-Go", "Gold", 75)];
  assert.equal(listed(input("WR", 97, ratings()), h, own).has("grabngo"), false, "under the Bronze requirement he met");
  assert.equal(listed(input("WR", 70), h, own).has("grabngo"), false, "no slot open");
  assert.equal(listed(input("WR", 97, great(), 1, []), h, own).has("grabngo"), false, "no slots at his dev trait");
  assert.equal(listed(input("QB"), h, own).has("grabngo"), false, "a position that can't have it");
  assert.equal(listed(input("WR", 80), [held("Grab-N-Go", "Gold", 95)], own).get("grabngo")!.tier, "Gold", "an earlier slot takes it");
  const down = listed(input("WR", 97, but({ agilityRating: 91 })), h, own).get("grabngo")!;
  assert.deepEqual([down.tier, down.estimated], ["Silver", true], "under an estimated Gold he met");
  const bottom = listed(input("WR", 97, but({ agilityRating: 80 })), h, own).get("grabngo")!;
  assert.deepEqual([bottom.tier, bottom.estimated], ["Bronze", true], "under an estimated Silver he met");
});

test("fastest path plans to an estimated tier and says it's estimated", () => {
  const res = path("midelite", "Gold", "WR", but({ cITRating: 88 }));
  assert.equal(res.ok && res.estimated, true);
  assert.equal(res.ok && res.ratings[RATING_KEYS.indexOf("cITRating")], 91);
  assert.equal(path("midelite", "Bronze", "WR").estimated, undefined);
});

test("fastest path to a tier he already holds says he has it", () => {
  const r = but({ cITRating: 70 });
  const to = (tier: "Silver" | "Gold", has: "Silver" | null) => fastestPath({ kind: "ability", key: "midelite", tier },
    { arch: A, pos: "WR", dev: 2, ratings: r, offset: 0, slots: SLOTS, abilities, labels: {}, has }, { cap: 99, locked: [] });
  const res = to("Silver", "Silver");
  assert.deepEqual(res.ok && [res.already, res.points, res.steps.length], [true, 0, 0]);
  assert.equal(to("Gold", "Silver").ok && (to("Gold", "Silver") as { points: number }).points > 0, true);
  assert.equal((to("Silver", null) as { points: number }).points > 0, true);
  // and one with no requirements at his position
  const bogo = fastestPath({ kind: "ability", key: "bogo", tier: "Gold" },
    { arch: A, pos: "REDG", dev: 2, ratings: ratings(), offset: 0, slots: SLOTS, abilities, labels: {}, has: "Gold" }, { cap: 99, locked: [] });
  assert.equal(bogo.ok && bogo.already, true);
});

test("he still holds a tier until an edit takes it away or down", () => {
  assert.equal(heldStill("Gold", "Gold", "Gold", true), "Gold");
  assert.equal(heldStill("Gold", "Silver", "Gold", true), null, "edited down");
  assert.equal(heldStill("Gold", undefined, "Gold", true), null, "edited away");
  assert.equal(heldStill("Silver", undefined, undefined, true), "Silver", "one our numbers never listed");
  assert.equal(heldStill("Gold", undefined, undefined, false), null, "another position");
  assert.equal(heldStill("X-Factor", "Single", "Single", true), "Single");
  assert.equal(heldStill(undefined, "Gold", undefined, true), null);
});

test("a tier with no requirements, published or estimated, stays disabled and has no path", () => {
  const bogo = abilities.find((a) => a.key === "bogo")!;
  const state = (pos: string) => pickerTiers(bogo, pos).map((t) => [t.tier, t.listed, t.estimated]);
  assert.deepEqual(state("REDG"), [["Bronze", true, false], ["Silver", false, false], ["Gold", false, false]]);
  assert.deepEqual(state("LEDG"), [["Bronze", true, false], ["Silver", true, true], ["Gold", true, true]]);
  assert.deepEqual(path("bogo", "Gold", "REDG"), { ok: false, reason: "Gold requirements aren't published for REDGs" });
});
