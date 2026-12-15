// Tests for /playabilityrec: command schema, /help listing, and mobile-first embed builder.
import { test } from "node:test";
import assert from "node:assert/strict";
import { COMMANDS } from "../src/lib/discord/commands";
import { helpReply } from "../src/lib/discord/help";
import { tidy } from "../src/lib/discord/api";
import { ImageResponse } from "next/og";
import { abilityRecModel, abilityRecVersion, isSchemeChoice, parseSchemeChoice, playerAbilityRecEmbed, type AbilityRecFull } from "../src/lib/discord/abilityRec";
import { abilityRecLayout, abilityRecMetrics, abilityRecNode, MIN_TEXT, safeText } from "../src/lib/discord/abilityRecImage";
import { abilityRecImageUrl, abilityRecLinkKey, checkCardLink } from "../src/lib/discord/cardLink";
import { cardFonts } from "../src/lib/discord/cardImage";
import { woffMetrics, wrapCount } from "../src/lib/discord/fontMetrics";
import { playerStory } from "../src/lib/league/abilityStory";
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
const imageUrl = (v: string) => `https://example.test/img?v=${v}`;

/** The chart as PNG bytes, drawn the way the route draws it (without the player art, which comes from the network). */
async function drawChart(m: AbilityRecFull) {
  const layout = abilityRecLayout(await abilityRecMetrics(), m);
  const res = new ImageResponse(abilityRecNode(layout), { width: 1000, height: layout.height, fonts: await cardFonts() });
  return { png: Buffer.from(await res.arrayBuffer()), layout };
}
function assertPng(png: Buffer, height: number) {
  assert.equal(png.subarray(1, 4).toString("latin1"), "PNG", "starts with the PNG signature");
  assert.equal(png.readUInt32BE(16), 1000, "1000 px wide");
  assert.equal(png.readUInt32BE(20), height, "as tall as the layout worked out");
}
function full(m: ReturnType<typeof abilityRecModel>): AbilityRecFull {
  assert.equal(m.kind, "full");
  return m as AbilityRecFull;
}

test("playabilityrec: registered in COMMANDS with player autocomplete and optional scheme", () => {
  const cmd = COMMANDS.find((c) => c.name === "playabilityrec") as
    | { name: string; options?: { name: string; required?: boolean; autocomplete?: boolean; choices?: unknown[] }[] }
    | undefined;
  assert.ok(cmd, "playabilityrec should be in COMMANDS");
  const pOpt = cmd.options?.find((o) => o.name === "player");
  assert.equal(pOpt?.required, false, "a team can be picked instead of a player");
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

test("playabilityrec: Normal/Star players get the short text reply with no image and no fields", () => {
  const star = makePlayer({ id: 10, first: "Rome", last: "Odunze", pos: "WR", ovr: 86, dev: 1 });
  const d = makeLeague([star]);
  const embed = playerAbilityRecEmbed({ d, p: star, slug: "ncl", url, footer, imageUrl });
  assert.match(embed.title || "", /Rome Odunze/);
  assert.match(embed.description || "", /Superstar.*X-Factor/i);
  assert.equal(embed.fields, undefined);
  assert.equal(embed.image, undefined, "nothing to draw");
  assert.equal(abilityRecModel({ d, p: star, slug: "ncl", url, footer }).kind, "short");
});

const CB_SLOTS = [
  { ovr: 0, locked: false, title: "Shutdown", tier: "X-Factor" },
  { ovr: 75, locked: false, title: "", tier: "" },
  { ovr: 80, locked: false, title: "Pick Artist", tier: "Bronze" },
  { ovr: 85, locked: false, title: "Persistent", tier: "Gold" },
  { ovr: 95, locked: true, title: "", tier: "" },
];
const cbPlayer = () => makePlayer({
  id: 20, first: "Jaylon", last: "Johnson", pos: "CB", ovr: 92, dev: 3,
  ratings: makeRatings({
    speedRating: 90, accelRating: 91, agilityRating: 90, changeOfDirectionRating: 89,
    manCoverRating: 93, zoneCoverRating: 90, pressRating: 88, playRecRating: 90, awareRating: 91,
  }),
  slots: CB_SLOTS,
});

test("playabilityrec: active SS/XF defender: the view model has the stack, locked slot and upgrade path; the embed is short with an image", () => {
  const cb = cbPlayer();
  const d = makeLeague([cb]);
  const m = full(abilityRecModel({ d, p: cb, slug: "ncl", scheme: "man", url, footer }));

  assert.equal(m.player.name, "Jaylon Johnson");
  assert.equal(m.appliedScheme, "Man");
  assert.deepEqual(m.xf, { rank: 1, active: true });
  assert.equal(m.standalone, false);
  // one row per unlocked slot, with the slot label and the OVR that unlocks it
  assert.deepEqual(m.rows.map((r) => [r.slotLabel, r.unlockOvr]), [["XF", null], ["S1", 75], ["S2", 80], ["S3", 85]]);
  assert.equal(m.rows[0].rec?.tier, "X-Factor");
  // Persistent should never be recommended
  assert.ok(m.rows.every((r) => r.rec?.title !== "Persistent"));
  // Locked slot at 95 OVR should be noted
  assert.deepEqual(m.lockedOvrs, [95]);
  // Next slot milestone (+3 OVR -> 95)
  assert.deepEqual(m.upgrade?.nextSlot, { ovrNeeded: 3, unlockOvr: 95, ovr: 92 });
  // each action is one of the words the chart shows
  for (const r of m.rows) assert.match(r.action, /^(Keep|Swap|Upgrade|Fill|Fix|None)$/);

  const embed = playerAbilityRecEmbed({ d, p: cb, slug: "ncl", scheme: "man", url, footer, imageUrl });
  assert.equal(embed.title, "Jaylon Johnson · Ability Stack");
  assert.equal(embed.url, "https://example.test/l/ncl/teams/chi?tab=abilities");
  assert.match(embed.description || "", /Scheme: \*\*Man\*\*/);
  assert.match(embed.description || "", /Active XF #1\/3/);
  assert.match(embed.image?.url || "", /^https:\/\/example\.test\/img\?v=/, "the embed carries the chart");
  assert.equal(embed.fields, undefined, "the old text fields are gone");
  assert.equal(embed.thumbnail, undefined);
  assert.ok((embed.description || "").split("\n").length <= 3, "at most three short lines");
  assert.ok(embed.footer?.text.startsWith(footer.text));

  // Discord embed limits check via tidy()
  const cleaned = tidy({ embeds: [embed] });
  assert.ok(JSON.stringify(cleaned.embeds![0]).length < 2000, "a short embed");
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
  const embed = playerAbilityRecEmbed({ d, p: fa, slug: "ncl", scheme: "zone", url, footer, imageUrl });

  assert.equal(embed.url, "https://example.test/l/ncl/players/30");
  assert.match(embed.description || "", /Free Agent/);
  assert.match(embed.description || "", /Evaluated standalone/i);
  assert.match(embed.description || "", /Zone is a defense scheme/i);
  assert.ok(!/Free Agent · Free Agent/.test(embed.description || ""), "the role isn't said twice");
  assert.ok(embed.image?.url);
  assert.equal(embed.fields, undefined);
  const m = full(abilityRecModel({ d, p: fa, slug: "ncl", scheme: "zone", url, footer }));
  assert.equal(m.standalone, true);
  assert.equal(m.appliedScheme, null, "a defense scheme is ignored for a running back");
  assert.deepEqual(m.rows.map((r) => [r.slotLabel, r.unlockOvr]), [["S1", 75], ["S2", 80]]);
});

const dtPlayer = () => makePlayer({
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

test("playabilityrec: a defensive lineman's view model carries the stack story: works, watch and boosts", () => {
  const dt = dtPlayer();
  const d = makeLeague([dt]);
  const m = full(abilityRecModel({ d, p: dt, slug: "ncl", url, footer }));
  assert.ok(m.works.includes("Instant Rebate + Double Or Nothing: its sheds refund the extra stamina cost."));
  assert.ok(m.watch.some((t) => t.startsWith("Double Or Nothing: each rush move costs 2x stamina at Bronze.")));
  assert.ok(m.watch.some((t) => /Awareness 86 likely drops to about 74/.test(t)));
  assert.deepEqual(m.boosts.find((b) => b.need === "+1 Stamina (to 85)"), { need: "+1 Stamina (to 85)", result: "Double Or Nothing Silver" });
  for (const t of [...m.works, ...m.watch, ...m.boosts.flatMap((b) => [b.need, b.result])]) assert.doesNotMatch(t, /—/, "no em dashes in the story");

  // The story is the same one the site shows
  const input = buildTeamAbilityPlanInput(d, d.teams[0], "ncl", DEFAULT_AUDIT_RULES);
  const controls = { offenseScheme: "balanced", defenseScheme: "balanced", locks: {}, startersOnlyLimited: true } as const;
  const rec = recommendTeamAbilities(input, controls);
  const story = playerStory(rec.players.find((x) => x.player.id === 40)!, rec, controls);
  assert.deepEqual(m.works, story.works);
  assert.deepEqual(m.watch, story.watch);
  assert.equal(m.boosts.length, story.boosts.length);
  story.boosts.forEach((b, i) => assert.ok(b.text.startsWith(m.boosts[i].need), `boost ${i} starts with its rating need`));
  // and so are the slots: the same recommended ability in each slot
  const pr = rec.players.find((x) => x.player.id === 40)!;
  assert.deepEqual(m.rows.map((r) => r.rec?.title ?? null), pr.slots.map((s) => s.recommended?.title ?? null));
  assert.equal(m.changes.count, pr.changeCount);
});

test("playabilityrec: signed chart links reject a changed player, scheme, league or expiry", (t) => {
  const before = process.env.EA_TOKEN_KEY;
  process.env.EA_TOKEN_KEY = "test-key-for-links";
  t.after(() => { if (before === undefined) delete process.env.EA_TOKEN_KEY; else process.env.EA_TOKEN_KEY = before; });
  const link = new URL(abilityRecImageUrl("https://example.test", "ncl", 40, "zone", "abc"));
  assert.equal(link.pathname, "/api/discord/abilityrec");
  const q = link.searchParams;
  const check = (slug: string, id: number, scheme: string, exp: number, s: string) => checkCardLink(slug, abilityRecLinkKey(id, scheme), exp, s);
  const exp = Number(q.get("e")), s = q.get("s") || "";
  assert.equal(q.get("p"), "40");
  assert.equal(q.get("m"), "zone");
  assert.ok(q.get("v"), "carries a version");
  assert.equal(check("ncl", 40, "zone", exp, s), true, "the link as handed out works");
  assert.equal(check("ncl", 41, "zone", exp, s), false, "another player");
  assert.equal(check("ncl", 40, "man", exp, s), false, "another scheme");
  assert.equal(check("ncl", 40, "balanced", exp, s), false, "dropping the scheme");
  assert.equal(check("eml", 40, "zone", exp, s), false, "another league");
  assert.equal(check("ncl", 40, "zone", exp + 86400, s), false, "a longer expiry");
  assert.equal(check("ncl", 40, "zone", exp, s.slice(0, -1) + (s.endsWith("A") ? "B" : "A")), false, "a changed signature");
  // a card link for the same player is not a chart link
  assert.equal(checkCardLink("ncl", "40", exp, s), false);
  assert.equal(isSchemeChoice("zone"), true);
  assert.equal(isSchemeChoice("Zone"), false);
  assert.equal(isSchemeChoice("bogus"), false);
});

test("playabilityrec: the picture's link version changes with the data, rules, meta sources and nicknames", () => {
  const dt = dtPlayer();
  const d = makeLeague([dt]);
  const base = abilityRecVersion({ d });
  assert.equal(abilityRecVersion({ d }), base, "stable for the same inputs");
  assert.equal(abilityRecVersion({ d, rules: DEFAULT_AUDIT_RULES }), base, "default rules are the same as none");
  assert.notEqual(abilityRecVersion({ d: { ...d, pulledAt: "2028-11-02T00:00:00Z" } }), base, "new sync");
  assert.notEqual(abilityRecVersion({ d, rules: { ...DEFAULT_AUDIT_RULES, abilities: { ...DEFAULT_AUDIT_RULES.abilities, banned: "Omaha" } } }), base, "new audit rules");
  assert.notEqual(abilityRecVersion({ d: makeLeague([{ ...dt, nick: "Big T" }]) }), base, "a nickname");
  const src = { slug: "ncl", label: "NCL", data: d };
  assert.notEqual(abilityRecVersion({ d, cycleSources: [src] }), base, "cycle sources");
  assert.notEqual(abilityRecVersion({ d, cycleSources: [{ ...src, pastSeasons: [{ year: 2027, lines: [], abilities: {}, names: {} } as never] }] }), abilityRecVersion({ d, cycleSources: [src] }), "an archived season");
});

test("playabilityrec: font metrics find the characters the card fonts lack and count wrapped lines", async () => {
  const m = await abilityRecMetrics();
  assert.equal(m[700].has("A"), true);
  assert.equal(m[700].has("→"), false, "no arrow glyph: use words");
  assert.equal(m[700].has("✅"), false, "no emoji");
  assert.equal(safeText(m, "A → B ✅ done"), "A to B done");
  const raw = woffMetrics(await import("node:fs").then((f) => f.readFileSync("assets/fonts/barlow-condensed-latin-700-normal.woff")));
  assert.ok(raw.width("Double Or Nothing", 30) > 150 && raw.width("Double Or Nothing", 30) < 260);
  assert.equal(wrapCount(raw, "one two three", 30, 1000), 1);
  assert.ok(wrapCount(raw, "word ".repeat(40), 30, 300) > 5, "long text wraps");
  assert.equal(wrapCount(raw, "supercalifragilisticexpialidocious", 30, 60) > 1, true, "a word wider than the line takes more lines");
});

test("playabilityrec: the chart draws to a PNG for a defender, a QB, a free agent and a long stack", async () => {
  // a defender with a story, a QB, a free agent
  const cb = cbPlayer();
  const qb = makePlayer({
    id: 50, first: "Quinn", last: "Passer", pos: "QB", ovr: 94, dev: 3,
    ratings: makeRatings({ throwPowerRating: 94, throwAccShortRating: 92, throwAccMidRating: 90, throwAccDeepRating: 88, awareRating: 91, throwUnderPressureRating: 85, playActionRating: 84 }),
    slots: [
      { ovr: 0, locked: false, title: "", tier: "" },
      { ovr: 70, locked: false, title: "", tier: "" },
      { ovr: 75, locked: false, title: "", tier: "" },
      { ovr: 80, locked: false, title: "", tier: "" },
      { ovr: 85, locked: false, title: "", tier: "" },
      { ovr: 90, locked: false, title: "", tier: "" },
    ],
  });
  const fa = makePlayer({
    id: 30, first: "Derrick", last: "Henry", pos: "HB", ovr: 91, dev: 2, team: 0,
    ratings: makeRatings({ speedRating: 91, accelRating: 90, strengthRating: 90, truckRating: 94, stiffArmRating: 95, breakTackleRating: 92, carryRating: 91, bCVRating: 90 }),
    slots: [{ ovr: 75, locked: false, title: "", tier: "" }, { ovr: 80, locked: false, title: "", tier: "" }],
  });
  const dt = dtPlayer();
  const d = makeLeague([cb, qb, fa, dt]);
  const models = [cb, qb, fa, dt].map((p) => full(abilityRecModel({ d, p, slug: "ncl", url, footer })));
  for (const m of models) {
    const { png, layout } = await drawChart(m);
    assertPng(png, layout.height);
    assert.ok(layout.height >= 300 && layout.height < 3000, `${m.player.pos} chart is ${layout.height} px tall`);
  }

  // a long stack: every panel full, long names, long lines. It has to get taller, not clip.
  const dtModel = models[3];
  const long = (n: number) => `Sentence ${n}: ` + "word ".repeat(45).trim() + ".";
  const maxed: AbilityRecFull = {
    ...dtModel,
    works: [long(1), long(2), long(3)],
    watch: [long(4), long(5), long(6)],
    boosts: [1, 2, 3].map((n) => ({ need: `+${n} Stamina (to ${80 + n}), +${n} Strength (to ${90 + n})`, result: long(n + 6) })),
    ruleIssues: [long(10), long(11)],
    overlaps: ["Alpha + Beta"],
    teammateHeld: [long(12), long(13)],
    upgrade: {
      allTop: false,
      madden: [{ name: "Long Archetype Name", covers: ["PMV", "FMV", "BSH"], helps: ["Double Or Nothing", "Instant Rebate"] }, { name: "Second Archetype", covers: ["TAK"], helps: [] }],
      store: [1, 2, 3].map((n) => ({ label: "Block Shedding", delta: n, have: 80, need: 80 + n, unlock: "Double Or Nothing Silver" })),
      nextSlot: { ovrNeeded: 3, unlockOvr: 95, ovr: 92 },
    },
  };
  const base = await drawChart(dtModel);
  const big = await drawChart(maxed);
  assertPng(big.png, big.layout.height);
  assert.ok(big.layout.height > base.layout.height + 600, "the long stack gets a taller picture");
  assert.ok(MIN_TEXT >= 24, "phone-readable text size");
});

test("playabilityrec: an ability he already has in another slot says Move, never Keep", () => {
  for (const order of [0, 1]) {
    const base = dtPlayer();
    const first = full(abilityRecModel({ d: makeLeague([base]), p: base, slug: "ncl", url, footer, imageUrl }));
    // Equip exactly what is recommended, as is and then with two slots switched.
    const picks = first.rows.filter((r) => r.slotN > 0 && r.rec).map((r) => ({ title: r.rec!.title, tier: r.rec!.tier }));
    assert.ok(picks.length >= 2);
    if (order) [picks[0], picks[1]] = [picks[1], picks[0]];
    let k = 0;
    const p = { ...base, slots: base.slots!.map((s) => (s.ovr === 0 || s.locked || k >= picks.length ? s : { ...s, ...picks[k++] })) };
    const m = full(abilityRecModel({ d: makeLeague([p]), p, slug: "ncl", url, footer, imageUrl }));
    for (const r of m.rows) if (r.action === "Keep") assert.equal(r.now?.title, r.rec?.title);
    const moved = m.rows.filter((r) => r.action === "Move");
    for (const r of moved) assert.notEqual(r.now?.title, r.rec?.title);
    if (order && moved.length) assert.match(m.changes.bits.join(), /slot move|tier up/);
  }
});

test("playabilityrec: the top-tier message never shows next to a Bronze or Silver pick", () => {
  for (const p of [cbPlayer(), dtPlayer()]) {
    const m = full(abilityRecModel({ d: makeLeague([p]), p, slug: "ncl", url, footer, imageUrl }));
    if (m.upgrade?.allTop) assert.ok(m.rows.every((r) => !r.rec || !/Bronze|Silver/.test(r.rec.tier)));
  }
});

test("help: every command's help embed fits Discord's limits (fields 1,024, values not clipped)", async () => {
  const { TIPS } = await import("../src/lib/discord/help");
  const { HELP_TOPICS } = await import("../src/lib/discord/helpTopics");
  for (const [name, tip] of Object.entries(TIPS)) assert.ok(tip.length <= 1024, `the ${name} tip is ${tip.length} characters, over 1,024`);
  assert.doesNotMatch(TIPS.playabilityrec, /—/);
  const embeds = [
    ...COMMANDS.map((c) => helpReply({ command: c.name }).embeds![0]),
    ...HELP_TOPICS.map(([key]) => helpReply({ topic: key }).embeds![0]),
    helpReply({}).embeds![0],
  ];
  assert.ok(embeds.length > 30);
  for (const e of embeds) {
    for (const f of e.fields ?? []) {
      assert.ok(f.value.length <= 1024, `${e.title}: field "${f.name}" is ${f.value.length} characters`);
      assert.ok(f.name.length <= 256 && f.value.length > 0);
    }
    assert.ok((e.fields?.length ?? 0) <= 25);
    assert.ok((e.description ?? "").length <= 4096);
    assert.ok((e.title ?? "").length <= 256);
  }
  // a tip is never clipped mid-sentence by the safety slice
  for (const c of COMMANDS) {
    const tip = TIPS[c.name];
    if (tip) assert.equal(helpReply({ command: c.name }).embeds![0].fields!.find((f) => f.name === "Tip")!.value, tip);
  }
});
