// Tests for /playabilityrec: command schema, /help listing, and mobile-first embed builder.
import { test } from "node:test";
import assert from "node:assert/strict";
import { COMMANDS } from "../src/lib/discord/commands";
import { helpReply } from "../src/lib/discord/help";
import { tidy } from "../src/lib/discord/api";
import { embedChars, fitField, parseSchemeChoice, playerAbilityRecEmbed, storyLines } from "../src/lib/discord/abilityRec";
import { playerStory, type PlayerStory } from "../src/lib/league/abilityStory";
import { recommendTeamAbilities } from "../src/lib/league/abilityRecommender";
import { buildTeamAbilityPlanInput } from "../src/lib/league/abilityRecommenderData";
import { DEFAULT_AUDIT_RULES } from "../src/lib/league/audit";
import { RATING_KEYS } from "../src/lib/league/ratings";
import type { LeagueData, Player, Team } from "../src/lib/league/types";

function makeTeam(id: number, abbr: string, city: string, name: string): Team {
  return {
    id, abbr, city, name, division: "NFC North", conference: "NFC", ovr: 88,
    rec: {
      w: 7, l: 1, t: 0, pct: 0.875,
      divW: 3, divL: 0, divT: 0,
      confW: 5, confL: 1, confT: 0,
      homeW: 4, homeL: 0, homeT: 0,
      awayW: 3, awayL: 1, awayT: 0,
      pf: 240, pa: 140, streak: 3, seed: 1, rank: 2,
    },
    ranks: { offYds: 4, defYds: 6, offPass: 3, offRush: 10, defPass: 5, defRush: 8 },
    cap: { room: 300_000_000, spent: 250_000_000, available: 50_000_000 },
    user: "Coach", primary: "#0b162a", secondary: "#c83803",
  };
}

function makeRatings(overrides: Record<string, number>): number[] {
  const arr = RATING_KEYS.map(() => 70);
  for (const [k, v] of Object.entries(overrides)) {
    const idx = RATING_KEYS.indexOf(k as never);
    if (idx >= 0) arr[idx] = v;
  }
  return arr;
}

function makePlayer(o: Partial<Player> & { id: number; first: string; last: string; pos: string; ovr: number; dev: 0 | 1 | 2 | 3 }): Player {
  return {
    team: 1, jersey: 1, age: 25, height: 73, weight: 205, yearsPro: 3, college: "State",
    draft: { round: 1, pick: 10, year: 2025 },
    contract: { yearsLeft: 3, length: 4, salary: 10_000_000, bonus: 10_000_000, capHit: 12_000_000, releasePenalty: 5_000_000, releaseSavings: 7_000_000 },
    abilities: [],
    slots: [],
    ps: false, ir: false, gone: false, injury: 0,
    ...o,
  };
}

function makeLeague(players: Player[]): LeagueData {
  return {
    version: 1,
    builtAt: "2028-11-01T00:00:00Z",
    pulledAt: "2028-11-01T00:00:00Z",
    season: { year: 2028, stage: 1, week: 8, title: "Week 9", secsSinceAdvance: null },
    weeks: [],
    teams: [makeTeam(1, "CHI", "Chicago", "Bears"), makeTeam(2, "CLE", "Cleveland", "Browns")],
    players,
    games: [],
    teamGames: [],
    lines: [],
  };
}

const url = (p = "") => `https://example.test/l/ncl${p}`;
const footer = { text: "NCL · 2028 Week 9" };

test("playabilityrec: registered in COMMANDS with player autocomplete and optional scheme", () => {
  const cmd = COMMANDS.find((c) => c.name === "playabilityrec") as
    | { name: string; options?: { name: string; required?: boolean; autocomplete?: boolean; choices?: unknown[] }[] }
    | undefined;
  assert.ok(cmd, "playabilityrec should be in COMMANDS");
  const pOpt = cmd.options?.find((o) => o.name === "player");
  assert.equal(pOpt?.required, true);
  assert.equal(pOpt?.autocomplete, true);
  const sOpt = cmd.options?.find((o) => o.name === "scheme");
  assert.equal(sOpt?.required, false);
  assert.ok((sOpt?.choices?.length ?? 0) >= 6);

  const help = helpReply({ command: "playabilityrec" });
  assert.equal(help.embeds?.[0]?.title, "/playabilityrec");
});

test("playabilityrec: parseSchemeChoice normalizes valid and invalid inputs", () => {
  assert.equal(parseSchemeChoice("zone"), "zone");
  assert.equal(parseSchemeChoice("PASS"), "pass");
  assert.equal(parseSchemeChoice("unknown"), "balanced");
  assert.equal(parseSchemeChoice(undefined), "balanced");
});

test("playabilityrec: Normal/Star players return a clear explanation without crashing", () => {
  const star = makePlayer({ id: 10, first: "Rome", last: "Odunze", pos: "WR", ovr: 86, dev: 1 });
  const d = makeLeague([star]);
  const embed = playerAbilityRecEmbed({ d, p: star, slug: "ncl", url, footer });
  assert.match(embed.title || "", /Rome Odunze/);
  assert.match(embed.description || "", /Superstar.*X-Factor/i);
  assert.equal(embed.fields, undefined);
});

test("playabilityrec: active SS/XF defender produces mobile-sized stack, insights, and upgrade path", () => {
  const cb = makePlayer({
    id: 20, first: "Jaylon", last: "Johnson", pos: "CB", ovr: 92, dev: 3,
    ratings: makeRatings({
      speedRating: 90, accelRating: 91, agilityRating: 90, changeOfDirectionRating: 89,
      manCoverRating: 93, zoneCoverRating: 90, pressRating: 88, playRecRating: 90, awareRating: 91,
    }),
    slots: [
      { ovr: 0, locked: false, title: "Shutdown", tier: "X-Factor" },
      { ovr: 75, locked: false, title: "", tier: "" },
      { ovr: 80, locked: false, title: "Pick Artist", tier: "Bronze" },
      { ovr: 85, locked: false, title: "Persistent", tier: "Gold" },
      { ovr: 95, locked: true, title: "", tier: "" },
    ],
  });
  const d = makeLeague([cb]);
  const embed = playerAbilityRecEmbed({ d, p: cb, slug: "ncl", scheme: "man", url, footer });

  assert.equal(embed.title, "Jaylon Johnson · Ability Stack");
  assert.equal(embed.url, "https://example.test/l/ncl/teams/chi?tab=abilities");
  assert.match(embed.description || "", /Scheme: \*\*Man\*\*/);
  assert.match(embed.description || "", /Active XF #1\/3/);

  const stackField = embed.fields?.find((f) => f.name.includes("Recommended Stack"));
  assert.ok(stackField, "should include Recommended Stack field");
  assert.equal(stackField.inline, false);
  // Persistent should never be recommended
  assert.doesNotMatch(stackField.value, /\*\*Persistent\*\*/);
  // Locked slot at 95 OVR should be noted
  assert.match(stackField.value, /95 OVR/);

  // Upgrade Path field should include Madden XP / Store or Next Slot milestone (+3 OVR -> 95)
  const upField = embed.fields?.find((f) => f.name.includes("Upgrade Path"));
  assert.ok(upField, "should include Upgrade Path field");
  assert.match(upField.value, /95 OVR/);

  // Discord embed limits check via tidy()
  const cleaned = tidy({ embeds: [embed] });
  const serialized = JSON.stringify(cleaned.embeds![0]);
  assert.ok(serialized.length < 5500, `embed too large: ${serialized.length}`);
  for (const f of cleaned.embeds![0].fields || []) {
    assert.ok(f.value.length <= 1024, `field ${f.name} exceeded 1024 chars`);
  }
});

test("playabilityrec: Free Agent Superstar evaluates standalone and notes mismatching scheme", () => {
  const fa = makePlayer({
    id: 30, first: "Derrick", last: "Henry", pos: "HB", ovr: 91, dev: 2, team: 0,
    ratings: makeRatings({
      speedRating: 91, accelRating: 90, strengthRating: 90, truckRating: 94,
      stiffArmRating: 95, breakTackleRating: 92, carryRating: 91, bCVRating: 90,
    }),
    slots: [
      { ovr: 75, locked: false, title: "", tier: "" },
      { ovr: 80, locked: false, title: "", tier: "" },
    ],
  });
  const d = makeLeague([fa]);
  const embed = playerAbilityRecEmbed({ d, p: fa, slug: "ncl", scheme: "zone", url, footer });

  assert.equal(embed.url, "https://example.test/l/ncl/players/30");
  assert.match(embed.description || "", /Free Agent/);
  assert.match(embed.description || "", /Evaluated standalone/i);
  assert.match(embed.description || "", /Zone is a defense scheme/i);
  const stackField = embed.fields?.find((f) => f.name.includes("Recommended Stack"));
  assert.ok(stackField && stackField.value.includes("S1 (75)"));
});

test("playabilityrec: a defensive lineman gets a Stack Story field with works, watch and boosts that fit Discord's limits", () => {
  const dt = makePlayer({
    id: 40, first: "Test", last: "Tackle", pos: "DT", ovr: 95, dev: 3,
    ratings: makeRatings({
      speedRating: 80, accelRating: 82, strengthRating: 90, staminaRating: 84, awareRating: 86, powerMovesRating: 94, finesseMovesRating: 80,
      blockShedRating: 90, tackleRating: 88, hitPowerRating: 85, playRecRating: 86, pursuitRating: 85,
    }),
    slots: [
      { ovr: 0, locked: false, title: "", tier: "" },
      { ovr: 75, locked: false, title: "", tier: "" },
      { ovr: 80, locked: false, title: "", tier: "" },
      { ovr: 85, locked: false, title: "", tier: "" },
      { ovr: 95, locked: false, title: "", tier: "" },
    ],
  });
  const d = makeLeague([dt]);
  const embed = playerAbilityRecEmbed({ d, p: dt, slug: "ncl", url, footer });
  const field = embed.fields?.find((f) => f.name.includes("Stack Story"));
  assert.ok(field, "should include Stack Story field");
  assert.match(field.value, /\*\*Works together\*\*\n✅ Instant Rebate \+ Double Or Nothing: its sheds refund the extra stamina cost\./);
  assert.match(field.value, /\*\*Watch out\*\*\n⚠️ Double Or Nothing: each rush move costs 2x stamina at Bronze\./);
  assert.match(field.value, /Awareness 86 likely drops to about 74/);
  assert.match(field.value, /\*\*Small boosts\*\*\n⬆️ \+1 Stamina \(to 85\): Double Or Nothing Silver/);
  assert.doesNotMatch(field.value, /—/, "no em dashes in the story");

  // The story is the same one the site shows
  const input = buildTeamAbilityPlanInput(d, d.teams[0], "ncl", DEFAULT_AUDIT_RULES);
  const controls = { offenseScheme: "balanced", defenseScheme: "balanced", locks: {}, startersOnlyLimited: true } as const;
  const rec = recommendTeamAbilities(input, controls);
  const story = playerStory(rec.players.find((x) => x.player.id === 40)!, rec, controls);
  assert.equal(field.value, fitField(storyLines(story)));

  const cleaned = tidy({ embeds: [embed] }).embeds![0];
  for (const f of cleaned.fields || []) assert.ok(f.value.length <= 1024, `field ${f.name} exceeded 1024 chars`);
  assert.ok(embedChars(cleaned) <= 6000, `embed too large: ${embedChars(cleaned)}`);
  assert.equal(cleaned.fields?.find((f) => f.name.includes("Stack Story"))?.value, field.value, "nothing was cut by tidy()");
});

test("playabilityrec: a maxed-out story still fits one 1,024-character field and says how much is left on the site", () => {
  const longLine = (n: number) => `Sentence ${n}: ` + "word ".repeat(60);
  const maxed: PlayerStory = {
    works: [longLine(1), longLine(2), longLine(3)],
    watch: [longLine(4), longLine(5), longLine(6)],
    boosts: [1, 2, 3].map((n) => ({ text: longLine(n + 6), totalDelta: 5, gaps: [], abilities: [] })),
  };
  const lines = storyLines(maxed);
  assert.equal(lines.length, 12, "three headings plus nine lines");
  const value = fitField(lines);
  assert.ok(value.length <= 1024, `story field is ${value.length} chars`);
  assert.match(value, /more on site$/);
  assert.ok(value.startsWith("**Works together**"));

  // Empty groups leave no heading
  assert.deepEqual(storyLines({ works: [], watch: [], boosts: [] }), []);
  assert.deepEqual(storyLines({ works: ["A + B: c."], watch: [], boosts: [] }), ["**Works together**", "✅ A + B: c."]);
});
