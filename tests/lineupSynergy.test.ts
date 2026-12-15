// Cross-player lineup link checks: the link table, the late lineup pass in recommendTeamAbilities, the solver's
// per-ability bonus, and lineupView. Synthetic players only. Run with `npm test`.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  candidateSlotScore, lockKey, lineupContextFromTeam, recommendTeamAbilities, recommendedLimitedKeys, scoreAbilityStack, solvePlayerSlots, solvePlayerWithLineup,
  isAutoPickAllowed, LINEUP_MAX_OWN_LOSS, lineupPicksFromRecs, exactStackScore,
  type CandidateAbility, type LimitRuleInput, type PlannerControls, type RecommenderPlayer, type TeamAbilityPlanInput, type TierName,
} from "../src/lib/league/abilityRecommender";
import {
  activeXfPlayers, evaluateLineup, LINEUP_CAP, LINEUP_KEYS, LINEUP_RULES, makeLineupBonus, type LineupPick, type LineupRule,
} from "../src/lib/league/lineupSynergy";
import { LINEUP_FILTERS, LINEUP_GROUP_POSITIONS, lineupView, type LineupFilter } from "../src/lib/league/lineupView";
import { DISCORD_POS_GROUPS } from "../src/lib/discord/posGroups";
import { playerStory, storyBaseline } from "../src/lib/league/abilityStory";
import abilityData from "../src/lib/league/abilities-data.json";

const CONTROLS: PlannerControls = { offenseScheme: "balanced", defenseScheme: "balanced", locks: {}, startersOnlyLimited: false };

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
function player(o: Partial<RecommenderPlayer> & { id: number; name: string; pos: string; side: "offense" | "defense" }): RecommenderPlayer {
  return {
    cohort: o.pos, ovr: 90, dev: 2, jersey: 1, age: 25, starter: true, priority: 1.2, statLine: null,
    slots: slotsFor(2), lockedOvrs: [], candidates: [], ...o,
  };
}
function planOf(players: RecommenderPlayer[], rules: LimitRuleInput[] = []): TeamAbilityPlanInput {
  return { slug: "test", teamAbbr: "CHI", teamName: "Chicago Bears", seasonLabel: "2028 Week 10", hasRatings: true, rules, violations: [], players };
}
const pick = (playerId: number, pos: string, key: string, o: Partial<LineupPick> = {}): LineupPick => ({
  playerId, pos, side: ["QB", "HB", "FB", "WR", "TE", "LT", "LG", "C", "RG", "RT"].includes(pos) ? "offense" : "defense",
  starter: true, key, tier: "Gold", ovr: 90, ...o,
});
const TIER_CHOICES: TierName[] = ["Bronze", "Silver", "Gold"];
const slotKeys = (rec: ReturnType<typeof recommendTeamAbilities>, id: number) =>
  rec.players.find((r) => r.player.id === id)!.slots.map((s) => s.recommended?.key ?? null);

// ---------------- the table ----------------

type DataAbility = { tiers?: { pos?: string[] }[]; effects?: string[]; triggers?: string[]; stops?: string[] };
const DATA = (abilityData as unknown as { abilities: Record<string, DataAbility> }).abilities;
/** Keys the recommender knows that abilities-data.json does not list. */
const NOT_IN_DATA = new Set(["edgethreatelite"]);

function ruleKeys(r: LineupRule): string[] {
  return [...(r.giverKeys ?? []), ...(r.receiverKeys ?? []), ...Object.keys(r.areas ?? {}), ...(r.giverKey ? [r.giverKey] : [])];
}

test("lineup table: every ability exists in the data and every rule cites ids that are really there", () => {
  for (const r of LINEUP_RULES) {
    const keys = ruleKeys(r).filter((k) => !NOT_IN_DATA.has(k));
    for (const k of keys) assert.ok(DATA[k], `${r.id}: ${k} is not in abilities-data.json`);
    const ids = new Set(keys.flatMap((k) => [...(DATA[k].effects ?? []), ...(DATA[k].triggers ?? []), ...(DATA[k].stops ?? [])]));
    for (const e of r.evidence) assert.ok(ids.has(e), `${r.id}: evidence ${e} is not on any of its abilities`);
    assert.ok(r.evidence.length > 0 && r.why.length > 0, `${r.id} needs evidence and a reason`);
    assert.ok(r.bonus >= 2 && r.bonus <= 10, `${r.id}: base bonus ${r.bonus} is outside the modest 2..10 range`);
  }
});

test("lineup table: rule positions are positions the abilities exist at", () => {
  for (const r of LINEUP_RULES) {
    const check = (keys: readonly string[] | undefined, allowed: readonly string[] | undefined) => {
      if (!keys || !allowed) return;
      for (const k of keys) {
        if (NOT_IN_DATA.has(k)) continue;
        const pos = new Set((DATA[k].tiers ?? []).flatMap((t) => t.pos ?? []));
        // X-Factor abilities list their positions per archetype tier; Single tiers carry them too
        assert.ok(allowed.some((a) => pos.has(a)), `${r.id}: ${k} exists at none of ${allowed.join("/")}`);
      }
    };
    check(r.giverKeys, r.giverPos);
    check(r.receiverKeys, r.receiverPos);
    check(Object.keys(r.areas ?? {}), r.areaPos);
  }
});

/** What one rule contributes (a Pocket Deadeye also feeds the other area rules, so test rules one at a time). */
const ruleTotal = (picks: LineupPick[], id: string) => evaluateLineup(picks).links.filter((l) => l.rule.id === id).reduce((a, l) => a + l.value, 0);

test("every support rule fires for its positions, for starters only, and never inside one player", () => {
  for (const r of LINEUP_RULES.filter((x) => x.kind === "support")) {
    const g = pick(1, r.giverPos![0], r.giverKeys![r.giverKeys!.length - 1]);
    const rc = pick(2, r.receiverPos![0], r.receiverKeys![0]);
    assert.equal(evaluateLineup([g, rc]).links.filter((l) => l.rule.id === r.id).length, 1, `${r.id} fires`);
    assert.equal(ruleTotal([g, rc], r.id), r.bonus, `${r.id}: Gold/Gold is the base bonus`);
    // tier scaling like the pair table
    assert.ok(ruleTotal([{ ...g, tier: "Bronze" }, rc], r.id) < r.bonus);
    // wrong position, bench, same player
    assert.equal(ruleTotal([g, { ...rc, pos: "K" }], r.id), 0, `${r.id}: wrong receiver position`);
    assert.equal(ruleTotal([{ ...g, pos: "K" }, rc], r.id), 0, `${r.id}: wrong giver position`);
    assert.equal(ruleTotal([{ ...g, starter: false }, rc], r.id), 0, `${r.id}: bench giver`);
    assert.equal(ruleTotal([g, { ...rc, starter: false }], r.id), 0, `${r.id}: bench receiver`);
    assert.equal(ruleTotal([g, { ...rc, playerId: 1 }], r.id), 0, `${r.id}: same player`);
  }
});

test("Pocket Deadeye links to every receiver the area Deadeyes do, at no less value, and area Deadeyes beside it get half", () => {
  const AREA = ["insidedeadeye", "sidelinedeadeye", "longrangedeadeye", "loftingdeadeye", "redzonedeadeye", "nolookdeadeye"];
  const receivers = ["deepinelite", "midinelite", "shortinelite", "deepoutelite", "midoutelite", "shortoutelite", "deepelite", "midelite", "shortelite", "redzonethreat"];
  for (const area of AREA) {
    for (const rk of receivers) {
      const rc = pick(2, "WR", rk);
      const areaVal = evaluateLineup([pick(1, "QB", area), rc]).links.filter((l) => l.rule.id.startsWith("deadeye-")).reduce((a, l) => a + l.value, 0);
      const pocketVal = evaluateLineup([pick(1, "QB", "pocketdeadeye"), rc]).links.filter((l) => l.rule.id.startsWith("deadeye-")).reduce((a, l) => a + l.value, 0);
      assert.ok(pocketVal >= areaVal - 1e-9, `${area} -> ${rk}: pocket ${pocketVal} < area ${areaVal}`);
    }
  }
  // High Point needs a high-mechanic throw (Pocket stops on it), Dashing and Roaming work where Pocket cannot: no area links
  assert.ok(evaluateLineup([pick(1, "QB", "highpointdeadeye"), pick(2, "WR", "midinelite")]).total === 2, "High Point keeps its own near link");
  assert.equal(evaluateLineup([pick(1, "QB", "dashingdeadeye"), pick(2, "WR", "midinelite")]).total, 0);
  assert.equal(evaluateLineup([pick(1, "QB", "roamingdeadeye"), pick(2, "WR", "midinelite")]).total, 0);
  // an area Deadeye next to Pocket on the same QB counts half for receivers Pocket already helps
  const wr = pick(2, "WR", "midinelite");
  const alone = ruleTotal([pick(1, "QB", "insidedeadeye"), wr], "deadeye-inside");
  const both = evaluateLineup([pick(1, "QB", "pocketdeadeye"), pick(1, "QB", "insidedeadeye"), wr]).links.filter((l) => l.rule.id === "deadeye-inside");
  const pocketPart = both.filter((l) => l.giver.key === "pocketdeadeye").reduce((a, l) => a + l.value, 0);
  const areaPart = both.filter((l) => l.giver.key === "insidedeadeye").reduce((a, l) => a + l.value, 0);
  assert.equal(pocketPart, alone);
  assert.equal(areaPart, alone / 2);
});

test("one giver ability and one receiver ability count once: only the strongest Deadeye rule is kept", () => {
  const dn = pick(2, "WR", "deepoutelite");
  // Pocket -> Deep Out Elite fits sideline (4), long range (4) and lofting (3): one link of 4
  const pocket = evaluateLineup([pick(1, "QB", "pocketdeadeye"), dn]);
  assert.equal(pocket.links.length, 1);
  assert.equal(pocket.total, 4);
  // Pocket -> Short Elite fits only near (2); -> Mid In Elite fits inside (4) and near (2): inside wins
  assert.deepEqual(evaluateLineup([pick(1, "QB", "pocketdeadeye"), pick(2, "WR", "midinelite")]).links.map((l) => [l.rule.id, l.value]), [["deadeye-inside", 4]]);
  // different receiver abilities on the same WR are separate pairs and both count
  assert.equal(evaluateLineup([pick(1, "QB", "pocketdeadeye"), pick(2, "WR", "deepoutelite"), pick(2, "WR", "midinelite")]).links.length, 2);
  // a different giver ability is a separate pair too
  assert.equal(evaluateLineup([pick(1, "QB", "pocketdeadeye"), pick(1, "QB", "sidelinedeadeye"), dn]).links.length, 2);
  // half credit for the area Deadeye still holds when the kept rules differ (Pocket keeps sideline/long range tie, Long Range Deadeye keeps long range)
  const both = evaluateLineup([pick(1, "QB", "pocketdeadeye"), pick(1, "QB", "longrangedeadeye"), dn]);
  const pk = both.links.find((l) => l.giver.key === "pocketdeadeye")!;
  const lr = both.links.find((l) => l.giver.key === "longrangedeadeye")!;
  assert.notEqual(pk.rule.id, lr.rule.id, "kept rules differ");
  assert.equal(pk.value, 4);
  assert.equal(lr.value, 2);
});

test("links alone never replace Pocket Deadeye with a same-tier or lower area Deadeye (random receivers and tiers)", () => {
  const rng = mulberry32(5150);
  const AREA = ["insidedeadeye", "sidelinedeadeye", "longrangedeadeye", "loftingdeadeye", "redzonedeadeye", "nolookdeadeye", "highpointdeadeye"];
  const RECV = ["deepinelite", "midinelite", "shortinelite", "deepoutelite", "midoutelite", "shortoutelite", "deepelite", "midelite", "shortelite", "redzonethreat"];
  const OL = ["allday", "passprotector", "secureprotector", "edgeprotector"];
  let compared = 0;
  for (let trial = 0; trial < 300; trial++) {
    const others: LineupPick[] = [];
    for (let i = 0; i < 1 + Math.floor(rng() * 5); i++) others.push(pick(10 + i, ["WR", "TE", "HB"][Math.floor(rng() * 3)], RECV[Math.floor(rng() * RECV.length)], { tier: TIER_CHOICES[Math.floor(rng() * 3)] }));
    for (let i = 0; i < Math.floor(rng() * 4); i++) others.push(pick(30 + i, ["LT", "LG", "C", "RG", "RT"][i % 5], OL[Math.floor(rng() * OL.length)], { tier: TIER_CHOICES[Math.floor(rng() * 3)] }));
    const area = AREA[Math.floor(rng() * AREA.length)];
    if (area === "highpointdeadeye") continue; // not covered by Pocket (needs a high-mechanic throw)
    const tier = TIER_CHOICES[Math.floor(rng() * 3)];
    const ranks: Record<string, number> = { Bronze: 1, Silver: 2, Gold: 3 };
    const pocketTier = TIER_CHOICES.filter((t) => ranks[t] >= ranks[tier])[Math.floor(rng() * 1)] ?? tier;
    const withPocket = evaluateLineup([...others, pick(1, "QB", "pocketdeadeye", { tier: pocketTier })]).total;
    const withArea = evaluateLineup([...others, pick(1, "QB", area, { tier })]).total;
    assert.ok(withPocket >= withArea - 1e-9, `trial ${trial}: ${area}/${tier} beat Pocket/${pocketTier} by links (${withArea} vs ${withPocket})`);
    compared++;
  }
  assert.ok(compared > 200);
});

test("spread rules reward a new area and give nothing for a repeat of one", () => {
  const dr = (id: number, key: string, o: Partial<LineupPick> = {}) => pick(id, "CB", key, o);
  const one = evaluateLineup([dr(1, "deepzoneko")]);
  assert.equal(one.total, 0, "one area alone is no link");
  const two = evaluateLineup([dr(1, "deepzoneko"), dr(2, "flatzoneko")]);
  assert.equal(two.total, 3);
  // a second holder of the same depth (zone or man version) earns nothing extra
  const repeat = evaluateLineup([dr(1, "deepzoneko"), dr(2, "flatzoneko"), dr(3, "deeprouteko")]);
  assert.equal(repeat.total, two.total, "repeat of deep adds nothing");
  const repeatFlat = evaluateLineup([dr(1, "deepzoneko"), dr(2, "flatzoneko"), pick(4, "SS", "flatzoneko")]);
  assert.equal(repeatFlat.total, two.total, "repeat of flat adds nothing");
  // a new depth adds one link, not a pair with everyone
  const three = evaluateLineup([dr(1, "deepzoneko"), dr(2, "flatzoneko"), dr(3, "mediumrouteko")]);
  assert.equal(three.total, 6);
  const four = evaluateLineup([dr(1, "deepzoneko"), dr(2, "flatzoneko"), dr(3, "mediumrouteko"), dr(4, "shortrouteko")]);
  assert.equal(four.total, 9);
  // one player holding two areas links to nobody
  assert.equal(evaluateLineup([dr(1, "deepzoneko"), dr(1, "flatzoneko")]).total, 0);
  // inside / outside fronts and run directions
  assert.equal(evaluateLineup([pick(1, "DT", "interiorthreat"), pick(2, "LEDG", "edgethreat")]).total, 3);
  assert.equal(evaluateLineup([pick(1, "DT", "interiorthreat"), pick(2, "DT", "edgethreat")]).total, 3, "positions both rushers");
  assert.equal(evaluateLineup([pick(1, "DT", "insidestuff"), pick(2, "MIKE", "nooutsiders")]).total, 3);
  assert.equal(evaluateLineup([pick(1, "DT", "insidestuff"), pick(2, "K", "nooutsiders")]).total, 0);
  // Defensive Rally only reaches linemen
  assert.equal(evaluateLineup([pick(1, "DT", "defensiverally"), pick(2, "CB", "doubleornothing")]).total, 0);
});

test("Selfless helps each other ACTIVE X-Factor on its side, and only starters", () => {
  const xf = (id: number, key: string, value: number, o: Partial<LineupPick> = {}) => pick(id, "MIKE", key, { tier: "Single", xfValue: value, ...o });
  const base = [xf(1, "selfless", 100), xf(2, "shutdown", 90), xf(3, "zonehawk", 80)];
  assert.equal(evaluateLineup(base).total, 8, "two active teammates, 4 each");
  // the fourth-best X-Factor is not active, so it gets nothing and it cannot give
  const withFourth = [...base, xf(4, "universalcoverage", 70)];
  assert.equal(evaluateLineup(withFourth).total, 8);
  const lowSelfless = [xf(1, "selfless", 10), xf(2, "shutdown", 90), xf(3, "zonehawk", 80), xf(4, "universalcoverage", 70)];
  assert.equal(evaluateLineup(lowSelfless).total, 0, "an inactive Selfless does nothing");
  // offense X-Factors are not helped by a defender
  assert.equal(evaluateLineup([...base.slice(0, 1), pick(9, "QB", "dots", { tier: "Single", xfValue: 95 })]).total, 0);
  // a bench X-Factor still takes a top-3 place but gets no link
  const benchTop = [xf(1, "selfless", 100), xf(2, "shutdown", 90, { starter: false }), xf(3, "zonehawk", 80)];
  assert.equal(evaluateLineup(benchTop).total, 4);
});

test("Selfless credits the same players the Active X-Factor board shows (ties on value and on rating included)", () => {
  const rng = mulberry32(99);
  let checked = 0;
  for (let trial = 0; trial < 30; trial++) {
    const input = randomTeam(rng);
    // everyone is Dev 3 with a small set of ratings so ties on value and on overall happen
    const players = input.players.map((p) => ({ ...p, dev: 3 as const, ovr: 85 + Math.floor(rng() * 3), priority: 1.2 }));
    const rec = recommendTeamAbilities({ ...input, players }, CONTROLS);
    const active = activeXfPlayers(lineupPicksFromRecs(rec.players));
    const board = new Set(rec.players.filter((r) => r.xfActive).map((r) => r.player.id));
    assert.deepEqual([...active].sort((a, b) => a - b), [...board].sort((a, b) => a - b), `trial ${trial}`);
    checked += board.size;
  }
  assert.ok(checked >= 100);
});

test("the cap: five linemen cannot make one Deadeye worth more than the cap", () => {
  const qb = pick(1, "QB", "pocketdeadeye");
  const line = ["LT", "LG", "C", "RG", "RT"].map((pos, i) => pick(10 + i, pos, "passprotector"));
  const ev = evaluateLineup([qb, ...line]);
  assert.equal(ev.total, 4, `five 2-point pass-protection links collapse to the rule's cap of 4 (${ev.total})`);
  assert.ok(ev.total <= LINEUP_CAP);
  const collected = new Map<LineupPick, number>();
  for (const l of ev.links) {
    collected.set(l.giver, (collected.get(l.giver) ?? 0) + l.value);
    collected.set(l.receiver, (collected.get(l.receiver) ?? 0) + l.value);
  }
  for (const v of collected.values()) assert.ok(v <= LINEUP_CAP + 1e-9, `collected ${v} <= cap`);
  // many receivers for one Deadeye: the first Mid In Elite counts in full, the others half
  const insideDe = pick(1, "QB", "insidedeadeye");
  const one = evaluateLineup([insideDe, pick(2, "WR", "midinelite")]).total;
  const three = evaluateLineup([insideDe, pick(2, "WR", "midinelite"), pick(3, "WR", "midinelite"), pick(4, "TE", "midinelite")]).total;
  assert.equal(one, 4);
  assert.equal(three, LINEUP_CAP, "4 + 2 + 2 = 8");
  const five = evaluateLineup([insideDe, ...[2, 3, 4, 5, 6].map((id) => pick(id, "WR", "midinelite"))]).total;
  assert.ok(Math.abs(five - LINEUP_CAP) < 1e-9, "4 + 2 + 2 + 2 + 2 = 12 collapses to the overall cap");
  // with pass protection on top, the Deadeye still collects no more than the cap in total
  const loaded = evaluateLineup([insideDe, ...[2, 3, 4].map((id) => pick(id, "WR", "midinelite")), ...line]);
  const got = new Map<LineupPick, number>();
  for (const l of loaded.links) { got.set(l.giver, (got.get(l.giver) ?? 0) + l.value); got.set(l.receiver, (got.get(l.receiver) ?? 0) + l.value); }
  assert.ok((got.get(insideDe) ?? 0) <= LINEUP_CAP + 1e-9, "the Deadeye collects at most the cap from receivers and linemen together");
  // two abilities on the SAME receiving player are not reduced (a Deadeye needs a clean pocket for each)
  const twoDeadeyes = evaluateLineup([pick(1, "QB", "pocketdeadeye"), pick(1, "QB", "insidedeadeye"), pick(2, "LT", "passprotector")]).total;
  assert.equal(twoDeadeyes, 4);
});

test("the table keys line up with the recommender's relevant-key set", () => {
  for (const r of LINEUP_RULES) for (const k of ruleKeys(r)) assert.ok(LINEUP_KEYS.has(k), k);
});

// ---------------- the lineup pass in recommendTeamAbilities ----------------

/** A QB with one slot (his first Deadeye slightly ahead of Inside Deadeye on stat meta) and a WR who runs Mid In Elite. */
function deadeyeTeam(opts: { firstKey?: string; firstStat?: number; insideStat?: number; wrHasElite?: boolean; qbSlots?: number } = {}): TeamAbilityPlanInput {
  const slotN = opts.qbSlots ?? 1;
  const firstKey = opts.firstKey ?? "sidelinedeadeye";
  const first = cand({ key: firstKey, title: firstKey === "pocketdeadeye" ? "Pocket Deadeye" : "Sideline Deadeye", statScore: opts.firstStat ?? 50, slotTiers: tiers("Gold", slotN) });
  const inside = cand({ key: "insidedeadeye", title: "Inside Deadeye", statScore: opts.insideStat ?? 46, slotTiers: tiers("Gold", slotN) });
  const midIn = cand({ key: "midinelite", title: "Mid In Elite", statScore: 70, slotTiers: tiers("Gold", 1) });
  return planOf([
    player({ id: 1, name: "Test QB", pos: "QB", side: "offense", slots: slotsFor(slotN), candidates: [first, inside] }),
    player({ id: 2, name: "Test WR", pos: "WR", side: "offense", slots: slotsFor(1), candidates: opts.wrHasElite === false ? [] : [midIn] }),
  ]);
}

test("lineup pass: a close call goes to the Deadeye whose area a teammate works in, and says so", () => {
  const without = recommendTeamAbilities(deadeyeTeam({ wrHasElite: false }), CONTROLS);
  assert.deepEqual(slotKeys(without, 1), ["sidelinedeadeye"], "no receiver: the stronger Sideline Deadeye stays");
  assert.equal(without.lineupLinks.length, 0);

  const rec = recommendTeamAbilities(deadeyeTeam(), CONTROLS);
  assert.deepEqual(slotKeys(rec, 1), ["insidedeadeye"], "Mid In Elite on the WR tips it to Inside Deadeye");
  assert.equal(rec.lineupLinks.length, 1);
  const link = rec.lineupLinks[0];
  assert.deepEqual({ giver: link.giver.playerId, key: link.giver.key, rk: link.receiverKey, receivers: link.receivers, value: link.value },
    { giver: 1, key: "insidedeadeye", rk: "midinelite", receivers: [2], value: 4 });
  assert.equal(link.giver.title, "Inside Deadeye");
  assert.equal(link.receiverTitle, "Mid In Elite");
  assert.equal(link.why, "both work between the numbers");
  assert.equal(rec.lineupTotal, 4);

  // one teammate reason on each side, and the pair reasons / limited tag are not displaced
  const qbReasons = rec.players.find((r) => r.player.id === 1)!.slots[0].recommended!.reasons;
  const wrReasons = rec.players.find((r) => r.player.id === 2)!.slots[0].recommended!.reasons;
  assert.equal(qbReasons.filter((x) => /^(Helps|Helped by|Works with)/.test(x)).length, 1);
  assert.ok(qbReasons.includes("Helps Test WR's Mid In Elite (both work between the numbers)"), qbReasons.join(" | "));
  assert.ok(wrReasons.includes("Helped by Test QB's Inside Deadeye (both work between the numbers)"), wrReasons.join(" | "));
});

test("lineup pass: Pocket Deadeye is never swapped for an area Deadeye by links, and it takes the credit", () => {
  const rec = recommendTeamAbilities(deadeyeTeam({ firstKey: "pocketdeadeye" }), CONTROLS);
  assert.deepEqual(slotKeys(rec, 1), ["pocketdeadeye"], "Pocket helps the same receivers, so Inside Deadeye gains nothing");
  // Pocket also fits the within-20-yards rule, but one giver ability and one receiver ability count once: the strongest
  assert.deepEqual(rec.lineupLinks.map((l) => [l.rule, l.giver.key, l.value]), [["deadeye-inside", "pocketdeadeye", 4]]);
  // a point ahead on its own: Pocket stays, since Inside Deadeye's link is worth no more than Pocket's
  const ahead = recommendTeamAbilities(deadeyeTeam({ firstKey: "pocketdeadeye", firstStat: 47, insideStat: 46 }), CONTROLS);
  assert.deepEqual(slotKeys(ahead, 1), ["pocketdeadeye"], "Pocket a point ahead stays");
  // and with two slots both are kept; the area Deadeye counts half for the receiver Pocket already helps
  const two = recommendTeamAbilities(deadeyeTeam({ firstKey: "pocketdeadeye", qbSlots: 2 }), CONTROLS);
  assert.deepEqual([...slotKeys(two, 1)].sort(), ["insidedeadeye", "pocketdeadeye"]);
  assert.equal(two.lineupTotal, 6, "Pocket 4, plus half of Inside's 4");
});

test("lineup pass: a QB who holds Pocket Deadeye on his own keeps it whatever his receivers run (random Deadeye sets)", () => {
  const rng = mulberry32(8675309);
  const DE = ["pocketdeadeye", "dashingdeadeye", "insidedeadeye", "sidelinedeadeye", "loftingdeadeye", "longrangedeadeye", "nolookdeadeye", "highpointdeadeye", "redzonedeadeye", "roamingdeadeye"];
  const TITLE: Record<string, string> = { pocketdeadeye: "Pocket Deadeye", dashingdeadeye: "Dashing Deadeye", insidedeadeye: "Inside Deadeye", sidelinedeadeye: "Sideline Deadeye", loftingdeadeye: "Lofting Deadeye", longrangedeadeye: "Long Range Deadeye", nolookdeadeye: "No-Look Deadeye", highpointdeadeye: "High Point Deadeye", redzonedeadeye: "Red Zone Deadeye", roamingdeadeye: "Roaming Deadeye" };
  const RECV = ["deepinelite", "midinelite", "shortinelite", "deepoutelite", "midoutelite", "shortoutelite", "deepelite", "midelite", "shortelite", "redzonethreat"];
  let kept = 0;
  for (let trial = 0; trial < 80; trial++) {
    const nSlots = 2 + Math.floor(rng() * 3);
    const qbCands = DE.map((key) => cand({ key, title: TITLE[key], statScore: Math.floor(rng() * 80), slotTiers: tiers(TIER_CHOICES[Math.floor(rng() * 3)], nSlots) }));
    const players = [player({ id: 1, name: "Test QB", pos: "QB", side: "offense", slots: slotsFor(nSlots), candidates: qbCands })];
    for (let i = 0; i < 2 + Math.floor(rng() * 4); i++) {
      const key = RECV[Math.floor(rng() * RECV.length)];
      players.push(player({ id: 10 + i, name: `WR${i}`, pos: ["WR", "TE"][i % 2], side: "offense", slots: slotsFor(1), candidates: [cand({ key, title: key, statScore: 80, slotTiers: tiers("Gold", 1) })] }));
    }
    for (let i = 0; i < 3; i++) {
      players.push(player({ id: 30 + i, name: `OL${i}`, pos: ["LT", "C", "RT"][i], side: "offense", slots: slotsFor(1), candidates: [cand({ key: "passprotector", title: "Pass Protector", statScore: 80, slotTiers: tiers("Gold", 1) })] }));
    }
    const solo = solvePlayerSlots(players[0], CONTROLS, new Map(), new Set());
    const rec = recommendTeamAbilities(planOf(players), CONTROLS);
    if ([...solo.bySlot.values()].includes("pocketdeadeye")) {
      kept++;
      assert.ok(slotKeys(rec, 1).includes("pocketdeadeye"), `trial ${trial}: links took Pocket Deadeye away (${[...solo.bySlot.values()]} -> ${slotKeys(rec, 1)})`);
    }
  }
  assert.ok(kept >= 20, `Pocket is in the solo stack often enough to test (${kept})`);
});

test("lineup pass: a link decides close options only (own loss cap) and a pin always wins", () => {
  // Pocket is 36 points better on stat meta, so the 4-point link must not flip it
  const far = recommendTeamAbilities(deadeyeTeam({ firstStat: 95, insideStat: 10 }), CONTROLS);
  assert.deepEqual(slotKeys(far, 1), ["sidelinedeadeye"]);
  assert.ok(LINEUP_MAX_OWN_LOSS >= 4, "the cap leaves room for a normal link");

  const pinned = recommendTeamAbilities(deadeyeTeam(), { ...CONTROLS, locks: { [lockKey(1, 1)]: "sidelinedeadeye" } });
  assert.deepEqual(slotKeys(pinned, 1), ["sidelinedeadeye"], "a pinned slot is never moved by a link");
  assert.equal(pinned.players.find((r) => r.player.id === 1)!.slots[0].locked, true);
});

test("lineup pass: banned abilities (not candidates) never come back, and an equipped ability keeps its slot", () => {
  const team = deadeyeTeam({ qbSlots: 2 });
  const qb = team.players[0];
  // equipped in slot 2 already; the recommendation may keep it there
  qb.slots = [
    { n: 1, ovr: 75, title: "", key: "", tier: "" },
    { n: 2, ovr: 80, title: "Inside Deadeye", key: "insidedeadeye", tier: "Gold" },
  ];
  const rec = recommendTeamAbilities(team, CONTROLS);
  assert.equal(slotKeys(rec, 1)[1], "insidedeadeye", "Inside Deadeye stays in slot 2 where it is equipped");
  assert.deepEqual([...slotKeys(rec, 1)].sort(), ["insidedeadeye", "sidelinedeadeye"]);
  // a banned ability is simply absent from candidates: it can never be picked by a link
  qb.candidates = qb.candidates.filter((c) => c.key !== "insidedeadeye");
  const banned = recommendTeamAbilities(team, CONTROLS);
  assert.ok(!slotKeys(banned, 1).includes("insidedeadeye"));
});

const DON_RULE: LimitRuleInput[] = [{ id: "lim-don", label: "Double Or Nothing", keys: ["doubleornothing"], max: 1, perSide: false }];

/** DL1 can only spend his single slot on Double Or Nothing; DL2 and DL3 may take Defensive Rally. */
function rallyTeam(dl1Stamina: number): TeamAbilityPlanInput {
  const don = cand({ key: "doubleornothing", title: "Double Or Nothing", limitRuleId: "lim-don", statScore: 70, slotTiers: tiers("Gold", 1) });
  const rally = (slots: number) => cand({ key: "defensiverally", title: "Defensive Rally", statScore: 30, slotTiers: tiers("Gold", slots) });
  const filler = (slots: number) => cand({ key: "ripper", title: "Ripper", statScore: 35, slotTiers: tiers("Gold", slots) });
  return planOf([
    player({ id: 1, name: "DL One", pos: "DT", side: "defense", stamina: dl1Stamina, slots: slotsFor(1), candidates: [don, rally(1)] }),
    player({ id: 2, name: "DL Two", pos: "LEDG", side: "defense", stamina: 85, slots: slotsFor(2), candidates: [rally(2), filler(2)] }),
    player({ id: 3, name: "DL Three", pos: "REDG", side: "defense", stamina: 85, slots: slotsFor(2), candidates: [rally(2), filler(2)] }),
  ], DON_RULE);
}

test("lineup links: Defensive Rally on a teammate backs the Double Or Nothing holder; the 80 Stamina floor and 1 Rally rule hold", () => {
  const rec = recommendTeamAbilities(rallyTeam(90), CONTROLS);
  assert.deepEqual(slotKeys(rec, 1), ["doubleornothing"], "limited holder is untouched");
  const rallies = rec.players.filter((r) => r.slots.some((s) => s.recommended?.key === "defensiverally"));
  assert.equal(rallies.length, 1, "one Defensive Rally on the team");
  assert.notEqual(rallies[0].player.id, 1);
  const link = rec.lineupLinks.find((l) => l.rule === "rally-don")!;
  assert.ok(link, "rally-don is active");
  assert.equal(link.giver.playerId, rallies[0].player.id);
  assert.deepEqual(link.receivers, [1]);
  assert.equal(link.value, 6);
  const donReasons = rec.players.find((r) => r.player.id === 1)!.slots[0].recommended!.reasons;
  assert.ok(donReasons.some((x) => /^Helped by DL (Two|Three)'s Defensive Rally \(restores the line's stamina\)$/.test(x)), donReasons.join(" | "));
  // the teammate reason sits after any rotate warning / pair reasons and before the Limited tag, and there is only one
  const mateAt = donReasons.findIndex((x) => x.startsWith("Helped by"));
  assert.equal(donReasons.filter((x) => /^(Helps|Helped by|Works with)/.test(x)).length, 1);
  assert.ok(mateAt > donReasons.findIndex((x) => x.endsWith("tier")) && mateAt < donReasons.findIndex((x) => x.startsWith("Limited")), donReasons.join(" | "));

  // Under the stamina floor Double Or Nothing is not auto-picked at all, links or not
  const tired = recommendTeamAbilities(rallyTeam(70), CONTROLS);
  for (const r of tired.players) for (const s of r.slots) assert.notEqual(s.recommended?.key, "doubleornothing");
  assert.equal(tired.lineupLinks.filter((l) => l.rule === "rally-don").length, 0);
});

test("lineup pass: limited abilities stay with their holders and quotas hold", () => {
  const limRules: LimitRuleInput[] = [{ id: "lim-rz", label: "Red Zone Threat", keys: ["redzonethreat"], max: 1, perSide: false }];
  const rzt = (slots: number) => cand({ key: "redzonethreat", title: "Red Zone Threat", limitRuleId: "lim-rz", statScore: 60, slotTiers: tiers("Gold", slots) });
  const rzDe = cand({ key: "redzonedeadeye", title: "Red Zone Deadeye", statScore: 40, slotTiers: tiers("Gold", 1) });
  const pocket = cand({ key: "sidelinedeadeye", title: "Sideline Deadeye", statScore: 42, slotTiers: tiers("Gold", 1) });
  const team = planOf([
    player({ id: 1, name: "Test QB", pos: "QB", side: "offense", slots: slotsFor(1), candidates: [pocket, rzDe] }),
    player({ id: 2, name: "Test WR", pos: "WR", side: "offense", priority: 1.5, slots: slotsFor(1), candidates: [rzt(1)] }),
    player({ id: 3, name: "Test TE", pos: "TE", side: "offense", priority: 1.0, slots: slotsFor(1), candidates: [rzt(1)] }),
  ], limRules);
  const rec = recommendTeamAbilities(team, CONTROLS);
  const holders = rec.players.filter((r) => r.slots.some((s) => s.recommended?.key === "redzonethreat"));
  assert.equal(holders.length, 1, "1 Red Zone Threat on the roster");
  assert.equal(holders[0].player.id, 2, "the higher-priority starter keeps it");
  assert.deepEqual(slotKeys(rec, 1), ["redzonedeadeye"], "the QB takes the Deadeye for the Red Zone Threat holder");
  assert.equal(rec.lineupLinks[0].rule, "deadeye-redzone");
});

// ---------------- never worse, deterministic, matches brute force ----------------

function mulberry32(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
/** Keys with a link role, minus the team-unique ones so each player's solo optimum is the pipeline's answer. */
const LINK_KEYS = [...LINEUP_KEYS].filter((k) => k !== "defensiverally" && k !== "selfless" && !NOT_IN_DATA.has(k));

function randomTeam(rng: () => number): TeamAbilityPlanInput {
  const spec: [string, "offense" | "defense", number][] = [
    ["QB", "offense", 1], ["WR", "offense", 3], ["TE", "offense", 1], ["HB", "offense", 1], ["LT", "offense", 1], ["LG", "offense", 1], ["C", "offense", 1],
    ["DT", "defense", 2], ["LEDG", "defense", 1], ["REDG", "defense", 1], ["MIKE", "defense", 1], ["CB", "defense", 2], ["FS", "defense", 1],
  ];
  const players: RecommenderPlayer[] = [];
  let id = 1;
  for (const [pos, side, n] of spec) {
    for (let i = 0; i < n; i++) {
      const nSlots = 2 + Math.floor(rng() * 3);
      const keys = [...LINK_KEYS, ...Array.from({ length: 12 }, (_, k) => `filler${k}`)]
        .map((k) => ({ k, r: rng() })).sort((a, b) => a.r - b.r).slice(0, 9).map((x) => x.k);
      players.push(player({
        id: id++, name: `P${id}`, pos, side, starter: rng() < 0.85, priority: 1 + rng() * 0.6, ovr: 80 + Math.floor(rng() * 19),
        stamina: 82 + Math.floor(rng() * 15), slots: slotsFor(nSlots),
        candidates: keys.map((key) => {
          const slotTiers: CandidateAbility["slotTiers"] = {};
          for (let s = 1; s <= nSlots; s++) slotTiers[s] = { tier: TIER_CHOICES[Math.floor(rng() * 3)], borderline: false };
          return cand({ key, title: key, slotTiers, statScore: Math.floor(rng() * 70), leagueCount: Math.floor(rng() * 20), effects: [`fx_${key}`] });
        }),
      }));
    }
  }
  return planOf(players);
}

test("lineup pass: the team total never falls, links only help, and the same input gives the same answer", () => {
  const rng = mulberry32(777);
  let teamsWithLinks = 0, teamsChanged = 0;
  for (let trial = 0; trial < 25; trial++) {
    const input = randomTeam(rng);
    const rec = recommendTeamAbilities(input, CONTROLS);
    // baseline: every player solved alone (what the pipeline hands the lineup pass when nothing is limited)
    const soloPicks: LineupPick[] = [];
    let soloTotal = 0;
    for (const p of input.players) {
      const solo = solvePlayerSlots(p, CONTROLS, new Map(), new Set());
      soloTotal += solo.score;
      const byKey = new Map(p.candidates.map((c) => [c.key, c]));
      for (const [sn, key] of solo.bySlot) soloPicks.push({ playerId: p.id, pos: p.pos, side: p.side, starter: p.starter, key, tier: byKey.get(key)!.slotTiers[sn].tier, ovr: p.ovr });
    }
    const soloLineup = evaluateLineup(soloPicks).total;
    const finalTotal = rec.players.reduce((a, r) => a + r.totalScore, 0) + rec.lineupTotal;
    assert.ok(finalTotal >= soloTotal + soloLineup - 0.2, `trial ${trial}: team total ${finalTotal} fell below ${soloTotal + soloLineup}`);
    // the reported total is the real value of the final picks
    assert.ok(Math.abs(evaluateLineup(lineupPicksFromRecs(rec.players)).total - rec.lineupTotal) < 0.06, `trial ${trial}: lineupTotal matches the picks`);
    // every reported link joins two starters on different players
    const byId = new Map(rec.players.map((r) => [r.player.id, r.player]));
    for (const l of rec.lineupLinks) {
      assert.ok(byId.get(l.giver.playerId)!.starter && l.receivers.every((id) => byId.get(id)!.starter && id !== l.giver.playerId));
      assert.ok(l.value > 0 && l.why.length > 0);
    }
    // deterministic
    assert.deepEqual(recommendTeamAbilities(input, CONTROLS), rec, `trial ${trial}: deterministic`);
    if (rec.lineupLinks.length) teamsWithLinks++;
    if (finalTotal > soloTotal + soloLineup + 0.05) teamsChanged++;
    // nobody has more abilities than slots, no repeats on one player
    for (const r of rec.players) {
      const keys = r.slots.map((s) => s.recommended?.key).filter(Boolean);
      assert.equal(new Set(keys).size, keys.length);
    }
  }
  assert.ok(teamsWithLinks >= 10, `links show up in random teams (${teamsWithLinks}/25)`);
  assert.ok(teamsChanged >= 1, "the pass improves at least one random team");
});

/** A deterministic bonus: tier scaled, in steps of 0.125 so sums are exact. */
function testBonus(key: string, tier: string | undefined): number {
  let h = 0;
  for (const ch of key) h = (h * 31 + ch.charCodeAt(0)) % 997;
  const scale = tier === "Gold" ? 1 : tier === "Silver" ? 0.5 : 0.25;
  return (h % 9) * 0.5 * scale + (key.startsWith("filler") && h % 2 ? -0.25 : 0);
}

function bruteForceWithBonus(
  p: RecommenderPlayer, bonus: (k: string, t: string | undefined) => number,
  fixed: Map<number, string> = new Map(), required: Set<string> = new Set(),
): number {
  const byKey = new Map(p.candidates.map((c) => [c.key, c]));
  const usable = p.candidates.filter((c) => required.has(c.key) || (!c.limitRuleId && isAutoPickAllowed(c, p)));
  const items: { slotN: number; c: CandidateAbility; base: number }[] = [];
  const used = new Set<string>();
  const baseOf = (n: number, c: CandidateAbility) => candidateSlotScore(p, n, c, CONTROLS) + bonus(c.key, c.slotTiers[n]?.tier);
  for (const [slotN, key] of fixed) {
    const c = byKey.get(key)!;
    items.push({ slotN, c, base: baseOf(slotN, c) });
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
      items.push({ slotN: free[i], c, base: baseOf(free[i], c) });
      go(i + 1, reqPlaced + (required.has(c.key) ? 1 : 0));
      items.pop();
      used.delete(c.key);
    }
    if (!any) go(i + 1, reqPlaced);
  };
  go(0, 0);
  return best;
}

test("solver: with a lineup bonus the pruned search still finds the optimum of every assignment (seeded random sets)", () => {
  const rng = mulberry32(31337);
  for (let trial = 0; trial < 90; trial++) {
    const nSlots = 2 + Math.floor(rng() * 3);
    const cutoff = nSlots >= 4 ? 7 : 10;
    const nCands = nSlots + 2 + Math.floor(rng() * (cutoff - nSlots - 1));
    const pool = ["doubleornothing", "instantrebate", "extracredit", "passcommitted", "eltoro", "relentless", "bogo", "fearless", "pocketdeadeye", "insidedeadeye",
      ...Array.from({ length: 14 }, (_, i) => `filler${i}`)];
    const keys = pool.map((k) => ({ k, r: rng() })).sort((a, b) => a.r - b.r).slice(0, nCands).map((x) => x.k);
    const p = player({
      id: 1, name: "Random", pos: ["DT", "LEDG", "QB"][Math.floor(rng() * 3)], side: "defense", stamina: 55 + Math.floor(rng() * 44), slots: slotsFor(nSlots),
      candidates: keys.map((key, i) => {
        const slotTiers: CandidateAbility["slotTiers"] = {};
        for (let n = 1; n <= nSlots; n++) slotTiers[n] = { tier: TIER_CHOICES[Math.floor(rng() * 3)], borderline: rng() < 0.1 };
        return cand({ key, title: key, slotTiers, statScore: Math.floor(rng() * 90), leagueCount: Math.floor(rng() * 25), effects: [`fx_${Math.floor(rng() * 8)}`], kind: i % 9 === 8 ? "X-Factor" : "Superstar" });
      }),
    });
    const withLocks = trial % 3 === 1;
    const fixed = new Map<number, string>();
    const required = new Set<string>();
    if (withLocks) {
      fixed.set(1, p.candidates.find((c) => !c.limitRuleId && isAutoPickAllowed(c, p))!.key);
      const don = p.candidates.find((c) => c.key === "doubleornothing");
      if (don) { don.limitRuleId = "lim-don"; required.add("doubleornothing"); }
    }
    const solved = solvePlayerSlots(p, CONTROLS, fixed, required, undefined, (k, t) => testBonus(k, t));
    const brute = bruteForceWithBonus(p, testBonus, fixed, required);
    assert.ok(Math.abs(solved.score + (solved.bonus ?? 0) - brute) < 0.051, `trial ${trial}: solver ${solved.score} + ${solved.bonus} vs brute ${brute}`);
    // without a bonus the answer is exactly the old one
    const plain = solvePlayerSlots(p, CONTROLS, fixed, required);
    assert.equal(plain.bonus, undefined);
  }
});

// ---------------- lineupView ----------------

/** A small whole team: QB, 2 WR, TE (no slots), HB, 2 OL, 2 DL, 2 DB, a bench WR and a K. */
function viewPlayers(): RecommenderPlayer[] {
  const de = (key: string, title: string, stat: number) => cand({ key, title, statScore: stat, slotTiers: tiers("Gold", 2) });
  return [
    player({ id: 1, name: "QB", pos: "QB", side: "offense", slots: slotsFor(2), candidates: [de("insidedeadeye", "Inside Deadeye", 50), de("pocketdeadeye", "Pocket Deadeye", 40)] }),
    player({ id: 2, name: "WR1", pos: "WR", side: "offense", slots: slotsFor(2), candidates: [de("midinelite", "Mid In Elite", 60), de("deepoutelite", "Deep Out Elite", 30)] }),
    player({ id: 3, name: "WR2", pos: "WR", side: "offense", slots: slotsFor(2), candidates: [de("midinelite", "Mid In Elite", 60)] }),
    player({ id: 4, name: "TE", pos: "TE", side: "offense", slots: slotsFor(0), candidates: [de("midinelite", "Mid In Elite", 60)] }),
    player({ id: 5, name: "HB", pos: "HB", side: "offense", slots: slotsFor(2), candidates: [de("evasive", "Evasive", 50)] }),
    player({ id: 6, name: "LT", pos: "LT", side: "offense", slots: slotsFor(2), candidates: [de("passprotector", "Pass Protector", 50)] }),
    player({ id: 7, name: "RT", pos: "RT", side: "offense", slots: slotsFor(2), candidates: [de("passprotector", "Pass Protector", 50)] }),
    player({ id: 8, name: "DT", pos: "DT", side: "defense", slots: slotsFor(2), candidates: [de("defensiverally", "Defensive Rally", 30), de("insidestuff", "Inside Stuff", 40)] }),
    player({ id: 9, name: "EDGE", pos: "LEDG", side: "defense", slots: slotsFor(2), candidates: [de("eltoro", "El Toro", 50)] }),
    player({ id: 10, name: "CB", pos: "CB", side: "defense", slots: slotsFor(2), candidates: [de("deeprouteko", "Deep Route KO", 50)] }),
    player({ id: 11, name: "SS", pos: "SS", side: "defense", slots: slotsFor(2), candidates: [de("flatzoneko", "Flat Zone KO", 50), de("deepzoneko", "Deep Zone KO", 30)] }),
    player({ id: 12, name: "Bench WR", pos: "WR", side: "offense", starter: false, ovr: 70, slots: slotsFor(2), candidates: [de("midinelite", "Mid In Elite", 90)] }),
    player({ id: 13, name: "Kicker", pos: "K", side: "defense", slots: slotsFor(1), candidates: [] }),
  ];
}
const viewTeam = () => recommendTeamAbilities(planOf(viewPlayers()), CONTROLS);

test("lineupView: whole team, offense, defense and each position group", () => {
  const rec = viewTeam();
  const idsOf = (f: LineupFilter) => lineupView(rec, f).players.map((r) => r.player.id);

  // starters first, in lineup order
  assert.deepEqual(idsOf("offense"), [1, 5, 2, 3, 4, 6, 7, 12]);
  assert.deepEqual(idsOf("defense"), [9, 8, 10, 11, 13], "edge rushers before the tackle in LEDG, DT, REDG order");
  assert.deepEqual(idsOf("team"), [1, 5, 2, 3, 4, 6, 7, 9, 8, 10, 11, 13, 12], "team: starters in lineup order, then the bench");
  assert.deepEqual(idsOf("QB"), [1]);
  assert.deepEqual(idsOf("RB"), [5]);
  assert.deepEqual(idsOf("WR"), [2, 3, 12], "starting WRs before the bench WR");
  assert.deepEqual(idsOf("TE"), [4]);
  assert.deepEqual(idsOf("OL"), [6, 7]);
  assert.deepEqual(idsOf("DL"), [9, 8]);
  assert.deepEqual(idsOf("LB"), []);
  assert.deepEqual(idsOf("DB"), [10, 11]);

  // starters with no ability slots
  assert.deepEqual(lineupView(rec, "TE").noSlots.map((r) => r.player.id), [4]);
  assert.deepEqual(lineupView(rec, "team").noSlots.map((r) => r.player.id), [4]);
  assert.deepEqual(lineupView(rec, "QB").noSlots, []);

  // total changes
  for (const f of LINEUP_FILTERS) {
    const v = lineupView(rec, f);
    assert.equal(v.changes, v.players.reduce((a, r) => a + r.changeCount, 0), f);
    assert.ok(v.gaps.length <= 3, `${f}: at most 3 gaps`);
  }
  assert.equal(lineupView(rec, "team").changes, rec.summary.totalSlotChanges);
});

test("lineupView: links touching the filter, marked when they reach outside it", () => {
  const rec = viewTeam();
  const find = (v: ReturnType<typeof lineupView>, rule: string) => v.links.filter((l) => l.link.rule === rule);

  const team = lineupView(rec, "team");
  assert.equal(team.links.length, rec.lineupLinks.length);
  assert.ok(team.links.every((l) => !l.reachesOutside), "nothing reaches outside the whole team");

  const qb = lineupView(rec, "QB");
  const qbInside = find(qb, "deadeye-inside");
  assert.deepEqual(qbInside.map((l) => l.link.giver.key).sort(), ["insidedeadeye", "pocketdeadeye"], "Pocket and Inside Deadeye both help the Mid In Elites");
  assert.ok(qbInside.every((l) => l.reachesOutside), "the QB's Deadeyes help WRs and the TE");
  assert.ok(find(qb, "pass-pro-deadeye").every((l) => l.reachesOutside));
  assert.equal(find(qb, "rally-don").length, 0, "defensive links are not in the QB view");

  // the WR group sees the Deadeye link from its receiver side, still reaching outside (the giver is the QB)
  const wr = lineupView(rec, "WR");
  assert.ok(find(wr, "deadeye-inside").every((l) => l.reachesOutside));
  const off = lineupView(rec, "offense");
  assert.ok(find(off, "deadeye-inside").every((l) => !l.reachesOutside), "within offense nothing leaves");
  const def = lineupView(rec, "defense");
  assert.ok(def.links.every((l) => !["deadeye-inside", "pass-pro-deadeye"].includes(l.link.rule)));
  // a link wholly inside one group is not marked
  const ol = lineupView(rec, "OL");
  assert.ok(find(ol, "pass-pro-deadeye").every((l) => l.reachesOutside), "linemen help the QB, outside the OL");
});

test("lineupView: gaps appear only where the team could fill them", () => {
  const rec = viewTeam();
  // deep (CB) and flat (SS) are covered; nobody could take a medium or short ability, so none is invented
  assert.deepEqual(lineupView(rec, "defense").gaps, []);
  assert.deepEqual(lineupView(rec, "team").gaps, []);

  // The SS has one slot: Flat Zone KO takes it, the CB has no deep ability. Deep is open and the SS could take Deep Zone KO.
  const open = viewPlayers().map((p) => (p.id === 10 ? { ...p, candidates: [] } : p.id === 11 ? { ...p, slots: slotsFor(1) } : p));
  const noDeep = recommendTeamAbilities(planOf(open), CONTROLS);
  const gaps = lineupView(noDeep, "DB").gaps;
  assert.deepEqual(gaps.map((g) => g.id), ["coverage-deep"]);
  assert.equal(gaps[0].text, "Nobody covers deep: SS could take Deep Zone KO.");
  assert.deepEqual(lineupView(noDeep, "defense").gaps.map((g) => g.id), ["coverage-deep"]);
  assert.deepEqual(lineupView(noDeep, "QB").gaps, [], "a coverage gap is not shown on the QB view");
  assert.deepEqual(lineupView(noDeep, "WR").gaps, []);

  // The QB runs a Deadeye, the line picks a stronger filler, but a Pass Protector was available
  const filler = cand({ key: "ripper", title: "Ripper", statScore: 90, slotTiers: tiers("Gold", 1) });
  const bare = viewPlayers().map((p) => (p.pos === "LT" || p.pos === "RT"
    ? { ...p, slots: slotsFor(1), candidates: [...p.candidates, filler] } : p));
  const noPro = recommendTeamAbilities(planOf(bare), CONTROLS);
  const proGap = lineupView(noPro, "OL").gaps;
  assert.deepEqual(proGap.map((g) => g.id), ["passpro"]);
  assert.match(proGap[0].text, /no lineman holds pass protection: LT\/RT could take Pass Protector/);
  assert.deepEqual(lineupView(noPro, "DL").gaps, [], "DL view only shows line gaps");

  // Defensive Rally: the DT's only slot is pinned to something else, so nobody carries it, but he could
  const strong = cand({ key: "ripper", title: "Ripper", statScore: 95, slotTiers: tiers("Gold", 1) });
  const rallyPlayers = viewPlayers().map((p) => (p.id === 8 ? { ...p, slots: slotsFor(1), candidates: [...p.candidates, strong] } : p));
  const noRally = recommendTeamAbilities(planOf(rallyPlayers), { ...CONTROLS, locks: { [lockKey(8, 1)]: "ripper" } });
  assert.deepEqual(lineupView(noRally, "DL").gaps.map((g) => g.id), ["rally"]);
  assert.equal(lineupView(noRally, "DL").gaps[0].text, "No lineman holds Defensive Rally: DT could take it.");
  // (without the pin the Defensive Rally guarantee gives it to the DT)
  const guaranteed = recommendTeamAbilities(planOf(rallyPlayers), CONTROLS);
  assert.deepEqual(lineupView(guaranteed, "DL").gaps, []);
  // never more than 3
  assert.ok(lineupView(noRally, "team").gaps.length <= 3);
});

test("lineupView position groups match DISCORD_POS_GROUPS", () => {
  const discord = new Map(DISCORD_POS_GROUPS.map((g) => [g.name, g.positions]));
  for (const [group, positions] of Object.entries(LINEUP_GROUP_POSITIONS)) {
    const key = group === "RB" ? "RB" : group;
    assert.deepEqual([...positions], discord.get(key), group);
  }
});

// ---------------- the cap is against the plain solve, and the story's baseline is the recommendation ----------------

test("lineup pass: no starter ends more than LINEUP_MAX_OWN_LOSS below his plain stack, and the story's baseline is the recommended stack", () => {
  const rng = mulberry32(2468);
  let starters = 0, moved = 0;
  for (let trial = 0; trial < 40; trial++) {
    const input = randomTeam(rng);
    const rec = recommendTeamAbilities(input, CONTROLS);
    for (const r of rec.players) {
      const p = r.player;
      const recBySlot = new Map<number, string>();
      for (const s of r.slots) if (s.recommended) recBySlot.set(s.slotN, s.recommended.key);
      // cumulative cap against the plain (bonus-free) solve, on unrounded scores
      const plain = solvePlayerSlots(p, CONTROLS, new Map(), new Set());
      const plainExact = plain.exact ?? plain.score;
      const own = exactStackScore(p, CONTROLS, recBySlot);
      if (p.starter) {
        assert.ok(plainExact - own <= LINEUP_MAX_OWN_LOSS + 1e-9, `trial ${trial} ${p.pos}: own score fell ${plainExact - own} below plain`);
        starters++;
        if (![...recBySlot.values()].every((k) => [...plain.bySlot.values()].includes(k))) moved++;
        // the story measures boosts against exactly what is recommended
        const base = storyBaseline(r, rec, CONTROLS);
        assert.deepEqual([...base.keys].sort(), [...recBySlot.values()].sort(), `trial ${trial} ${p.pos}: story baseline equals the recommendation`);
      }
    }
  }
  assert.ok(starters > 200 && moved >= 1, `exercised ${starters} starters, ${moved} moved by links`);
});

// ---------------- abilityStory uses the same lineup bonuses ----------------

test("abilityStory re-solves with the recommender's lineup bonus, so a stack it re-solves is the stack recommended", () => {
  const team = deadeyeTeam();
  const rec = recommendTeamAbilities(team, CONTROLS);
  const qbRec = rec.players.find((r) => r.player.id === 1)!;
  const recKeys = new Set(qbRec.slots.map((s) => s.recommended?.key));
  const ctx = lineupContextFromTeam(qbRec.player, rec, CONTROLS);
  assert.ok(ctx, "a starter has a lineup context");
  // the context the recommender used reproduces the recommendation ...
  const again = solvePlayerWithLineup(qbRec.player, CONTROLS, new Map(), recommendedLimitedKeys(qbRec), undefined, ctx);
  assert.deepEqual(new Set(again.bySlot.values()), recKeys);
  assert.equal(again.bonus, 4, "its exact value to the lineup");
  // ... and without it the story would re-solve a different stack
  const plain = solvePlayerWithLineup(qbRec.player, CONTROLS, new Map(), recommendedLimitedKeys(qbRec), undefined, undefined);
  assert.deepEqual([...recKeys], ["insidedeadeye"]);
  assert.deepEqual([...plain.bySlot.values()], ["sidelinedeadeye"], "no lineup context: the stronger Sideline Deadeye");
  assert.ok(ctx!.bonus("insidedeadeye", "Gold", 1) > 0 && ctx!.bonus("sidelinedeadeye", "Gold", 1) === 0);
  // a bench player has no bonus at all
  const bench = { ...qbRec.player, starter: false };
  assert.equal(lineupContextFromTeam(bench, rec, CONTROLS), undefined);
  // the story runs on a team with links
  const story = playerStory(qbRec, rec, CONTROLS);
  assert.ok(Array.isArray(story.works) && Array.isArray(story.boosts));
  // makeLineupBonus: a giver ability's bonus is its marginal link value
  const others: LineupPick[] = [pick(2, "WR", "midinelite"), pick(3, "WR", "midinelite")];
  const fn = makeLineupBonus({ id: 1, pos: "QB", side: "offense", starter: true, ovr: 90 }, others)!;
  assert.equal(fn("insidedeadeye", "Gold", 1), 6, "4 for the first receiver, 2 for the second");
  assert.equal(fn("insidedeadeye", "Bronze", 1), 3.6, "tier scaled");
  assert.equal(fn("sidelinedeadeye", "Gold", 1), 0);
  assert.equal(fn("filler", "Gold", 1), 0);
});
