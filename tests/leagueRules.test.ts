// League rules documents (Nick, 2026-12-22): presets, reading a saved document, carrying over the older
// audit settings, the newer checks, the NCL position rules and admin approvals. auditExpected.json is what
// the audits found on the fixture league before the documents existed.
import { test } from "node:test";
import assert from "node:assert/strict";
import type { SupabaseClient } from "@supabase/supabase-js";
import { auditAbilities, auditGames, auditPlayers, describeRules, firstSignings, parsePositionRules, type AuditResult, type PlayerAuditExtras } from "../src/lib/league/audit";
import {
  APPROVAL_KEY, approvalKey, approvalsOf, auditRulesOf, DEFAULT_AUDIT_RULES, editorRules, parseRules, presetRules, RULE_PRESETS,
  rulesFrom, rulesOf, toAuditRules, unreadableRules, type LeagueRules, type RuleApprovals,
  checkRules, DEFAULT_RULES, rulesVersion, saveRules,
} from "../src/lib/league/rules";
import before_ from "./fixtures/savedRulesNclExpected.json";
import { SAVED_DOC, savedRules } from "./fixtures/savedRules";
import { hasLongSnapperMoves, longSnapperPlayers } from "../src/lib/league/longSnapper";
import { auditMessage, runAudit } from "../src/lib/discord/audit";
import { helpReply } from "../src/lib/discord/help";
import { diffLeague, type LeagueHistory, type TxEvent, type TxWeek } from "../src/lib/league/history";
import type { LeagueData, Player, StatLine } from "../src/lib/league/types";
import { RATING_KEYS } from "../src/lib/league/ratings";
import { auditHistory, auditLeague, auditOffseason, makePlayer, makeTeam } from "./fixtures/auditLeague";
import expected from "./fixtures/auditExpected.json";
import expectedPosts from "./fixtures/auditDiscordExpected.json";

/** NCL with its newer game, roster and cap checks off, to test one thing at a time. */
function quietNcl(): LeagueRules {
  const r = savedRules();
  r.games.playCall.on = false;
  r.roster.on = false;
  r.cap.on = false;
  r.padding.playerCaps.on = false;
  r.cuts.on = r.trades.on = r.signings.on = r.names.on = r.skillPoints.on = false;
  return r;
}
const rules = (change: (r: LeagueRules) => void, base: LeagueRules = quietNcl()) => { change(base); return base; };
const found = (r: AuditResult, rule: string) => r.findings.filter((f) => f.rule === rule);
const summary = (r: AuditResult) => r.findings.map((f) => `${f.severity} ${f.rule}`);

// ---------- a league with nothing saved behaves as before ----------

test("a league with no saved rules gets exactly the earlier audits (classic)", () => {
  const d = auditLeague(), h = auditHistory();
  for (const r of [rulesOf(null), rulesOf({}), rulesOf({ somethingElse: 1 })]) {
    assert.deepEqual(r, DEFAULT_RULES);
    assert.deepEqual(auditAbilities(d, r), expected.abilities);
    assert.deepEqual(auditGames(d, r), expected.games);
    assert.deepEqual(auditPlayers(d, h, r), expected.players);
  }
  // the older shape, as the recommender holds it
  assert.deepEqual(auditAbilities(d, DEFAULT_AUDIT_RULES), expected.abilities);
  assert.deepEqual(auditGames(d, auditRulesOf(null)), expected.games);
  assert.deepEqual(auditPlayers(d, h, DEFAULT_AUDIT_RULES), expected.players);
  // and through /audit, which adds nothing for such a league
  for (const kind of ["abilities", "games", "players"] as const) assert.deepEqual(runAudit(kind, d, h, {}), expected[kind]);
});

// auditDiscordExpected.json is what main's code posted for these, before the documents existed
test("/audit posts for a league with nothing saved are exactly as before", () => {
  const o = { url: (p = "") => `https://x.test/l/demo${p}`, footer: { text: "Demo" } };
  const off = auditOffseason();
  for (const settings of [null, {}, { somethingElse: 1 }]) {
    for (const kind of ["abilities", "games", "players"] as const) {
      const d = auditLeague();
      assert.deepEqual(auditMessage(kind, runAudit(kind, d, auditHistory(), settings), d, o), expectedPosts[kind]);
      assert.deepEqual(auditMessage(kind, runAudit(kind, d, auditHistory(), settings, 1), d, { ...o, team: "AAA" }), expectedPosts[`${kind}:team1`]);
    }
    assert.deepEqual(auditMessage("players", runAudit("players", off.d, off.h, settings), off.d, o), expectedPosts["players:offseason"]);
  }
});

test("classic has none of the newer checks", () => {
  const c = DEFAULT_RULES;
  assert.ok(!c.games.playCall.on && !c.roster.on && !c.cap.on && !c.abilities.teamCaps.on && !c.abilities.duplicates.on);
  assert.ok(!c.padding.blowout.on && !c.padding.playerCaps.on && !c.padding.lateLead.on);
  assert.ok(c.positions.eliteOnce && !c.positions.resignStage.eliteBlockedIfMovedEarlier && !c.positions.moveBack.on && !c.positions.longSnapper.on);
  assert.match(DEFAULT_AUDIT_RULES.positions.changes, /^CB -> S if AGE >= 30 and SPD <= 87$/m);
  assert.doesNotMatch(DEFAULT_AUDIT_RULES.positions.changes, /approval/);
  assert.equal(DEFAULT_AUDIT_RULES.positions.eliteOnce, true);
});

test("NCL keeps the earlier ability, catch and TD findings", () => {
  const d = auditLeague();
  assert.deepEqual(auditAbilities(d, savedRules()), expected.abilities);
  assert.deepEqual(auditGames(d, quietNcl()), expected.games);
  // with NCL's newer checks on, the earlier findings are all still there
  const now = auditGames(d, savedRules()).findings;
  assert.deepEqual(now.filter((f) => f.rule !== "Play-calling split"), expected.games.findings);
});

test("NCL position changes: no once-per-season SS/XF rule, the rest stand", () => {
  const r = auditPlayers(auditLeague(), auditHistory(), quietNcl());
  assert.deepEqual(r.findings.map((f) => f.rule), [
    "Position change not allowed", "Position change requirements", "Position change window", "Position change window",
  ]);
  assert.equal(r.checked, expected.players.checked);
  assert.deepEqual(r.notes, expected.players.notes);
});

// ---------- presets and reading documents ----------

test("every preset reads back as itself", () => {
  for (const [key, preset] of Object.entries(RULE_PRESETS)) {
    const p = parseRules(JSON.parse(JSON.stringify(preset)));
    assert.ok(p.ok, key);
    assert.deepEqual(p.rules, preset);
    for (const c of [parsePositionRules(preset.positions.changes)]) assert.deepEqual(c.errors, [], key);
  }
});

/** The saved document with what's filled in for the lopsided-game grace, which is newer than it. */
const WITH_GRACE = { ...SAVED_DOC, games: { ...SAVED_DOC.games, playCall: { ...SAVED_DOC.games.playCall, blowoutMargin: 14, blowoutShare: 0.9 } } };

test("a saved document from before templates reads and audits exactly as it did", () => {
  const n = savedRules();
  assert.equal(n.preset, "custom");
  // the document predates the automatic posts switch and the kneel chart, which are filled in off
  assert.deepEqual({ ...n, preset: "ncl" }, { ...WITH_GRACE, autoAudit: { on: false }, kneelChart: DEFAULT_RULES.kneelChart });
  assert.equal(DEFAULT_RULES.kneelChart.on, false);
  assert.deepEqual(rulesOf({ rules: structuredClone(SAVED_DOC) }), n);
  assert.equal(rulesFrom({ rules: SAVED_DOC }).note, undefined);
  const settings = { rules: structuredClone(SAVED_DOC) };
  const o = { url: (p = "") => `https://x.test/l/demo${p}`, footer: { text: "Demo" } };
  const before = before_ as unknown as Record<string, unknown>;
  const round = (x: unknown) => JSON.parse(JSON.stringify(x));
  for (const kind of ["abilities", "games", "players"] as const) {
    for (const team of [undefined, 1]) {
      const d = auditLeague();
      const r = runAudit(kind, d, auditHistory(), settings, team);
      assert.deepEqual(round({ result: r, post: auditMessage(kind, r, d, o) }), before[`${kind}${team ? ":team1" : ""}`], `${kind} ${team ?? ""}`);
    }
    assert.deepEqual(describeRules(n, kind), before[`${kind}:about`]);
  }
  const off = auditOffseason();
  const r = runAudit("players", off.d, off.h, settings);
  assert.deepEqual(round({ result: r, post: auditMessage("players", r, off.d, o) }), before["players:offseason"]);
});

test("Standard is the saved fixture's settings exactly, apart from its written sections and trade deadline", () => {
  // the fixture's Week 10 trade window is the NFL's own deadline, which the game enforces: the templates don't add one
  const settings = (x: LeagueRules | typeof SAVED_DOC) => ({ ...x, preset: "", sections: [], autoAudit: null, kneelChart: null, trades: { ...x.trades, window: null } });
  assert.deepEqual(settings(RULE_PRESETS.standard), settings(WITH_GRACE));
  // no template has an earlier deadline on: it is only an option
  for (const r of [DEFAULT_RULES, ...Object.values(RULE_PRESETS)]) assert.equal(r.trades.window.on, false);
});

test("the templates: Blank has every check off, Strict all but an earlier trade deadline with tighter numbers", () => {
  assert.deepEqual(Object.keys(RULE_PRESETS), ["blank", "basic", "standard", "strict"]);
  /** Every check's switch in a document, by where it is (autoAudit isn't a check). */
  const switches = (x: unknown, path = ""): [string, boolean][] => Object.entries(x as object).flatMap(([k, v]) => {
    if (k === "autoAudit") return [];
    const at = path ? `${path}.${k}` : k;
    if (typeof v === "boolean") return /^(include|positions\.moveBack\.requireRules)/.test(k) || at.endsWith("requireRules") ? [] : [[at, v] as [string, boolean]];
    return v && typeof v === "object" && !Array.isArray(v) && k !== "perTier" ? switches(v, at) : [];
  });
  const { blank, basic, standard, strict } = RULE_PRESETS;
  assert.deepEqual(switches(blank).filter(([, on]) => on), []);
  assert.deepEqual([blank.sections, blank.abilities.banned.text, blank.abilities.limited.text, blank.positions.changes, blank.padding.text, blank.skillPoints.limits], [[], "", "", "", "", []]);
  assert.deepEqual(switches(strict).filter(([, on]) => !on).map(([at]) => at), ["trades.window.on"]);
  assert.deepEqual(switches(standard).filter(([, on]) => !on).map(([at]) => at),
    ["abilities.teamCaps.on", "abilities.duplicates.on", "positions.eliteOnce", "padding.blowout.on", "padding.lateLead.on", "trades.window.on"]);
  // the templates with a mercy rule written show the kneel chart under it
  assert.deepEqual([blank, basic, standard, strict].map((r) => r.kneelChart.on), [false, true, true, true]);
  assert.deepEqual({ ...basic, sections: [], kneelChart: DEFAULT_RULES.kneelChart }, DEFAULT_RULES);
  assert.deepEqual(basic.sections, standard.sections);
  assert.deepEqual(basic.sections, strict.sections);
  assert.ok(strict.games.playCall.share < standard.games.playCall.share && strict.games.catchGame.catches < standard.games.catchGame.catches);
  assert.ok(strict.trades.seasonLimit.max < standard.trades.seasonLimit.max && strict.cuts.season.ovr < standard.cuts.season.ovr);
});

test("a custom league saved before a rule existed doesn't get it switched on", () => {
  const saved = structuredClone(presetRules("standard")) as unknown as Record<string, unknown>;
  saved.preset = "custom";
  for (const key of ["roster", "cuts", "trades", "signings", "names", "skillPoints"]) delete saved[key];
  const p = parseRules(saved);
  assert.ok(p.ok);
  for (const key of ["roster", "cuts", "trades", "signings", "names", "skillPoints"] as const) assert.equal(p.rules[key].on, false, key);
  assert.equal(p.rules.games.playCall.on, true); // what it did save stays
});

test("the saved fixture has every setting, so nothing in it is filled in", () => {
  const paths = (x: unknown, at = ""): string[] => (x && typeof x === "object" && !Array.isArray(x)
    ? Object.entries(x).flatMap(([k, v]) => paths(v, `${at}.${k}`)) : [at]);
  const have = new Set(paths(SAVED_DOC));
  // the stat limits are read as a whole list, so one left out is never filled
  // the automatic posts switch, the lopsided-game grace and the kneel chart are newer than the document: they are filled in
  assert.deepEqual(paths(DEFAULT_RULES).filter((k) => !have.has(k) && !/perTier|perSide|playerCaps\.caps\.|autoAudit|kneelChart|playCall\.blowout/.test(k)), []);
});

test("the templates' written sections are generic, with their own titles", () => {
  const sections = RULE_PRESETS.standard.sections;
  assert.equal(new Set(sections.map((s) => s.title)).size, sections.length);
  assert.ok(sections.length <= 40 && sections.every((s) => s.title && s.body.trim()));
  assert.ok(sections.some((s) => s.title === "Store items"));
  assert.doesNotMatch(JSON.stringify(sections), /ncl|canadian|scott jackson|michael gray|\d{1,3},\d{3} tickets|mymadden|<#|<@/i);
  for (const r of Object.values(RULE_PRESETS)) assert.ok(checkRules(r).ok);
});

test("an id that isn't a template is custom; classic is Basic", () => {
  for (const [id, want] of [["ncl", "custom"], ["relaxed", "custom"], ["custom", "custom"], ["classic", "basic"], ["basic", "basic"], ["strict", "strict"]]) {
    const p = parseRules({ preset: id });
    assert.ok(p.ok && p.rules.preset === want, id);
  }
  // what's missing comes from the default for those, so no check is switched on by itself
  const filled = (doc: object) => { const p = parseRules(doc); assert.ok(p.ok); return { ...p.rules, preset: "" }; };
  for (const id of ["ncl", "relaxed", "custom", "classic"]) assert.deepEqual(filled({ preset: id }), { ...DEFAULT_RULES, preset: "" });
  assert.deepEqual(filled({}), { ...DEFAULT_RULES, preset: "" });
});

test("parseRules says what's wrong in plain English", () => {
  const bad = parseRules({
    games: { playCall: { on: "yes", share: 80 } },
    roster: { size: 52.5 },
    abilities: { teamCaps: { perTier: { Platinum: 1 } }, duplicates: { scope: "league" } },
    padding: { playerCaps: { caps: { tackles: 3 } } },
    sections: "none",
  });
  assert.ok(!bad.ok);
  const all = bad.errors.join("\n");
  assert.match(all, /Play-calling split: on should be on \(true\) or off \(false\), not "yes"/);
  assert.match(all, /Play-calling split: share should be a number from 0.5 to 1, not 80/);
  assert.match(all, /Roster size: players should be a whole number/);
  assert.match(all, /"Platinum" isn't a tier/);
  assert.match(all, /count per "team", "side" or "group", not "league"/);
  assert.match(all, /"tackles" isn't a stat/);
  assert.match(all, /Written sections should be a list/);
  assert.ok(!parseRules(null).ok);
  assert.ok(!parseRules([]).ok);
  assert.ok(!parseRules({ games: 4 }).ok);
});

test("a setting a document doesn't have comes from the default, whatever template it names", () => {
  // the league may have changed the template since: a rule added to it later mustn't switch itself on for them
  for (const preset of Object.keys(RULE_PRESETS)) {
    const p = parseRules({ preset, roster: { size: 55 } });
    assert.ok(p.ok);
    assert.deepEqual(p.rules, { ...DEFAULT_RULES, preset, roster: { on: false, size: 55 } }, preset);
  }
});

test("older audit settings carry over; the newer checks stay off", () => {
  const audit = {
    abilities: { banned: "Omaha", limited: "Acrobat max 2" },
    positions: { changes: "OL <-> OL", lastWeek: 8, eliteOnce: false },
    games: { gameCatches: 12, gameShare: 0.6, seasonShare: 0.5, passTdShare: 0.9, includeUnknown: false, includePlayoffs: true },
  };
  const r = rulesOf({ audit });
  assert.equal(r.preset, "custom");
  assert.deepEqual(r.abilities.banned, { on: true, text: "Omaha" });
  assert.equal(r.positions.changes, "OL <-> OL");
  assert.equal(r.positions.lastWeek, 8);
  assert.equal(r.positions.eliteOnce, false);
  assert.deepEqual(r.games.catchGame, { on: true, catches: 12, share: 0.6 });
  assert.equal(r.games.tdSplit.passShare, 0.9);
  assert.equal(r.games.includePlayoffs, true);
  assert.deepEqual(r.roster, DEFAULT_RULES.roster);
  assert.deepEqual(auditRulesOf({ audit }), audit);
});

test("a saved document wins over the older settings", () => {
  const doc = rules((r) => { r.roster.size = 60; }, presetRules("standard"));
  assert.equal(rulesOf({ rules: doc, audit: { games: { gameCatches: 3 } } }).roster.size, 60);
});

test("a bad saved document falls back and says so, and never throws", () => {
  for (const bad of [5, "x", [], { games: { playCall: { share: -1 } } }]) {
    const { rules: r, note } = rulesFrom({ rules: bad, audit: { games: { gameCatches: 12 } } });
    assert.equal(r.games.catchGame.catches, 12);
    assert.match(note!, /saved rules couldn't be read .*earlier audit settings/);
  }
  assert.match(rulesFrom({ rules: 5 }).note!, /default rules/);
  assert.deepEqual(rulesOf({ rules: 5, audit: "junk" }), DEFAULT_RULES);
  assert.deepEqual(rulesOf({ audit: { abilities: { banned: 4 }, games: null } }), DEFAULT_RULES);
  const r = runAudit("abilities", auditLeague(), null, { rules: 5 });
  assert.match(r.notes[0], /couldn't be read/);
  assert.equal(r.findings.length, expected.abilities.findings.length);
});

test("a list that's off reads empty for the recommender and keeps its text", () => {
  const cur = rules((r) => { r.abilities.banned.on = false; r.padding.blowout.on = true; }, savedRules());
  assert.equal(toAuditRules(cur).abilities.banned, "");
  assert.match(editorRules(cur).abilities.banned, /Omaha/);
  assert.equal(found(auditAbilities(auditLeague(), cur), "Banned ability").length, 0);
});

// ---------- the newer checks ----------

/** Two user teams and one played game. */
function oneGame(lines: StatLine[], over: Partial<LeagueData> = {}): LeagueData {
  return {
    ...auditLeague(),
    players: [makePlayer(1, 1, "QB"), makePlayer(2, 1, "HB"), makePlayer(3, 2, "QB")],
    games: [{ id: 1, stage: 1, week: 0, home: 1, away: 2, hs: 52, as: 3, final: true, simmed: false, gotw: false }],
    lines,
    ...over,
  };
}

test("play calling: over the share either way, sacks count as passes, sims don't count", () => {
  const on = rules((r) => { r.games.playCall.on = true; });
  const heavy = oneGame([{ g: 1, p: 1, t: 1, pa: 15, psk: 2 }, { g: 1, p: 2, t: 1, ra: 4 }, { g: 1, p: 3, t: 2, pa: 2, ra: 18 }]);
  const r = found(auditGames(heavy, on), "Play-calling split");
  assert.deepEqual(r.map((f) => f.team).sort(), [1, 2]);
  assert.match(r.find((f) => f.team === 1)!.text, /81% passing \(17 pass plays, 4 runs\) in Wk 1 BBB @ AAA; limit 80% either way/);
  assert.match(r.find((f) => f.team === 2)!.text, /90% running/);
  // exactly 80% is allowed
  const even = oneGame([{ g: 1, p: 1, t: 1, pa: 15, psk: 1 }, { g: 1, p: 2, t: 1, ra: 4 }]);
  assert.equal(found(auditGames(even, on), "Play-calling split").length, 0);
  assert.equal(found(auditGames(heavy, quietNcl()), "Play-calling split").length, 0);
  heavy.games[0].simmed = true;
  assert.equal(found(auditGames(heavy, on), "Play-calling split").length, 0);
});

test("blowout margin: the winner of a played game, only when it's on", () => {
  const on = rules((r) => { r.padding.blowout = { on: true, margin: 35 }; });
  const r = found(auditGames(oneGame([]), on), "Blowout margin");
  assert.equal(r.length, 1);
  assert.equal(r[0].team, 1);
  assert.match(r[0].text, /won Wk 1 BBB @ AAA by 49 \(52–3\); limit 35/);
  assert.equal(found(auditGames(oneGame([]), on, 2), "Blowout margin").length, 0);
  const cpu = oneGame([]);
  cpu.teams = [makeTeam(1, "AAA", ""), makeTeam(2, "BBB", "user-two")];
  assert.equal(found(auditGames(cpu, on), "Blowout margin").length, 0);
  on.padding.blowout.margin = 49;
  assert.equal(found(auditGames(oneGame([]), on), "Blowout margin").length, 0);
  assert.equal(found(auditGames(oneGame([]), quietNcl()), "Blowout margin").length, 0);
});

test("per-player game caps", () => {
  const d = oneGame([{ g: 1, p: 1, t: 1, py: 500, ptd: 6 }, { g: 1, p: 2, t: 1, ry: 100, sk: 6 }]);
  const on = rules((r) => { r.padding.playerCaps = { on: true, scope: "all", teamPoints: null, caps: { passYds: 450, passTds: 6, rushYds: 250, sacks: 5 } }; });
  const r = found(auditGames(d, on), "Player game cap");
  assert.deepEqual(r.map((f) => f.players![0]), [1, 2]);
  assert.match(r[0].text, /500 passing yards in Wk 1 BBB @ AAA; limit 450/);
  assert.match(r[1].text, /6 sacks .* limit 5/);
  on.padding.playerCaps.caps = { passYds: 500 };
  assert.equal(found(auditGames(d, on), "Player game cap").length, 0);
  on.padding.playerCaps = { on: false, scope: "all", teamPoints: 1, caps: { passYds: 1 } };
  assert.equal(found(auditGames(d, on), "Player game cap").length, 0);
});

test("late-lead aggression is only a note", () => {
  const on = rules((r) => { r.padding.lateLead.on = true; });
  assert.ok(auditGames(oneGame([]), on).notes.some((n) => /Late-lead aggression is turned on but isn't checked/.test(n)));
});

test("turning a game rule off stops it", () => {
  const d = auditLeague();
  const off = rules((r) => { r.games.catchGame.on = false; r.games.seasonCatch.on = false; r.games.tdSplit.on = false; });
  const r = auditGames(d, off);
  assert.deepEqual(r.findings, []);
  assert.ok(!r.notes.some((n) => /Season limits/.test(n)));
});

function roster(count: number, ps = 0, over: Partial<LeagueData> = {}): LeagueData {
  const players: Player[] = [];
  for (let i = 0; i < count + ps; i++) players.push(makePlayer(100 + i, 1, "WR", [], { ps: i >= count }));
  return { ...auditLeague(), teams: [makeTeam(1, "AAA", "user-one")], players, ...over };
}

test("roster size: under and over are violations, IR counts, practice squad doesn't", () => {
  const on = rules((r) => { r.roster.on = true; });
  assert.equal(found(auditPlayers(roster(53, 16), null, on), "Roster size").length, 0);
  assert.match(found(auditPlayers(roster(54), null, on), "Roster size")[0].text, /54 players on the active roster \(needs 53/);
  const under = found(auditPlayers(roster(52, 3), null, on), "Roster size");
  assert.equal(under.length, 1);
  assert.equal(under[0].severity, "violation");
  const ir = roster(53);
  ir.players[0].ir = true;
  ir.players[1].ir = true;
  assert.equal(found(auditPlayers(ir, null, on), "Roster size").length, 0);
  assert.equal(found(auditPlayers(roster(54), null, quietNcl()), "Roster size").length, 0);
  const off = roster(70, 0, { season: { year: 2028, stage: 2, week: 1, title: "Free Agency", secsSinceAdvance: null } });
  const r = auditPlayers(off, null, on);
  assert.equal(found(r, "Roster size").length, 0);
  assert.ok(r.notes.some((n) => /only checked during the regular season/.test(n)));
});

test("CPU teams aren't checked for roster size or cap space", () => {
  const on = rules((r) => { r.roster.on = true; r.cap.on = true; });
  const d = roster(40);
  d.teams = [makeTeam(1, "AAA", "", -5_000_000)]; // no user name: a CPU team
  assert.deepEqual(auditPlayers(d, null, on).findings, []);
  assert.deepEqual(auditPlayers(d, null, on, 1).findings, []);
  d.teams = [makeTeam(1, "AAA", "user-one", -5_000_000)];
  assert.deepEqual(auditPlayers(d, null, on).findings.map((f) => f.rule), ["Roster size", "Cap space"]);
});

test("cap space: under the minimum, and a team with no cap data is noted", () => {
  const on = rules((r) => { r.cap.on = true; });
  const d = { ...auditLeague(), teams: [makeTeam(1, "AAA", "user-one", -320_000), makeTeam(2, "BBB", "user-two", 0)] };
  d.teams.push({ ...makeTeam(3, "CCC", "user-three"), cap: { room: 0, spent: 0, available: 0 } });
  const r = auditPlayers(d, null, on);
  assert.deepEqual(found(r, "Cap space").map((f) => [f.team, f.text]), [[1, "−$320K cap space (minimum $0)"]]);
  assert.ok(r.notes.some((n) => /Cap data missing for CCC/.test(n)));
  on.cap.min = 1_000_000;
  assert.equal(found(auditPlayers(d, null, on), "Cap space").length, 2);
  assert.equal(found(auditPlayers(d, null, quietNcl()), "Cap space").length, 0);
});

function abilityLeague(): LeagueData {
  const x = (id: number, pos: string, titles: string[], over: Partial<Player> = {}) => makePlayer(id, 1, pos, titles, over);
  return { ...auditLeague(), players: [x(1, "WR", ["Slot-O-Matic", "Deep Elite"]), x(2, "WR", ["Slot-O-Matic"]), x(3, "TE", ["Slot-O-Matic"], { ps: true }), x(4, "CB", ["Slot-O-Matic"]), x(5, "QB", ["Dashing"], {})] };
}
const caps = (change: (a: LeagueRules["abilities"]) => void) => rules((r) => { change(r.abilities); });

test("team ability caps: in all, per tier and per side", () => {
  const d = abilityLeague();
  d.players[4].abilities[0].tier = "X-Factor";
  const all = auditAbilities(d, caps((a) => { a.teamCaps = { on: true, total: 5, perTier: { "X-Factor": 0, Gold: 5 }, perSide: { offense: 4, defense: 1 } }; }));
  assert.match(found(all, "Team ability cap")[0].text, /6 abilities on the roster \(limit 5/);
  assert.equal(found(all, "Ability tier cap").length, 1);
  assert.match(found(all, "Ability tier cap")[0].text, /1 \*\*X-Factor\*\* abilities \(limit 0\)/);
  assert.match(found(all, "Ability side cap")[0].text, /5 abilities on offense \(limit 4\)/);
  assert.equal(found(all, "Ability side cap").length, 1);
  const clean = auditAbilities(d, caps((a) => { a.teamCaps = { on: true, total: 6, perTier: { "X-Factor": 1 }, perSide: { offense: 5, defense: 1 } }; }));
  assert.deepEqual(clean.findings, []);
  const off = auditAbilities(d, caps((a) => { a.teamCaps = { on: false, total: 0, perTier: null, perSide: null }; }));
  assert.deepEqual(off.findings, []);
});

test("duplicate abilities: per team, side or position group", () => {
  const d = abilityLeague();
  const run = (scope: "team" | "side" | "group", max: number) => found(auditAbilities(d, caps((a) => { a.duplicates = { on: true, max, scope }; })), "Duplicate ability").map((f) => f.text);
  assert.match(run("team", 3)[0], /4× \*\*Slot-O-Matic\*\* \(limit 3\)/);
  assert.equal(run("team", 4).length, 0);
  assert.match(run("side", 2)[0], /3× \*\*Slot-O-Matic\*\* on offense/);
  assert.equal(run("side", 3).length, 0);
  assert.match(run("group", 1)[0], /2× \*\*Slot-O-Matic\*\* in the WR group/);
  assert.equal(run("group", 2).length, 0);
  assert.equal(found(auditAbilities(d, caps((a) => { a.duplicates = { on: false, max: 1, scope: "team" }; })), "Duplicate ability").length, 0);
});

test("an ability with its own limit line follows that line, not the duplicate limit", () => {
  const d = abilityLeague();
  const r = auditAbilities(d, caps((a) => { a.limited.text = "Slot-O-Matic max 4"; a.duplicates = { on: true, max: 1, scope: "team" }; }));
  assert.deepEqual(r.findings, []);
});

// ---------- position changes ----------

const wk = (year: number, stage: number, week: number, title = `Week ${week + 1}`): TxWeek => ({ year, stage, week, title });
const FA = wk(2027, 2, 1, "Free Agency");
const RESIGN = wk(2028, 2, 0, "Re-sign Players");
const offseason2028 = { year: 2028, stage: 2, week: 0, title: "Re-sign Players", secsSinceAdvance: null };
const spd = (n: number) => RATING_KEYS.map((k) => (k === "speedRating" ? n : 70));

let clock = 0;
function ev(p: number, kind: TxEvent["kind"], when: TxWeek, over: Partial<TxEvent> = {}): TxEvent {
  const at = new Date(Date.UTC(2028, 0, 1, 0, ++clock)).toISOString();
  return { id: `${at}:${kind}:${p}`, kind, at, wk: when, p, name: `Player No${p}`, pos: "CB", age: 26, ovr: 80, dev: 1, to: 1, ...over };
}
const move = (p: number, from: string, to: string, when: TxWeek, over: Partial<TxEvent> = {}) =>
  ev(p, "position", when, { move: [from, to], snap: { wt: 200, ht: 72, age: 26, r: spd(92) }, ...over });
const log = (...events: TxEvent[]): LeagueHistory => ({ version: 1, trackedSince: "2028-01-01T00:00:00Z", events });
const league = (over: Partial<LeagueData> = {}): LeagueData => ({ ...auditLeague(), games: [], players: [makePlayer(1, 1, "CB"), makePlayer(2, 1, "LS", [], { yearsPro: 0 })], ...over });
const audit = (events: TxEvent[], change: (r: LeagueRules) => void = () => {}, d = league(), extras?: PlayerAuditExtras) =>
  auditPlayers(d, log(...events), rules(change), undefined, extras);

test("SS/XF who moved between free agency and Week 10 can't move again at re-sign", () => {
  const d = league({ season: offseason2028 });
  const twice = (dev: number, first: TxWeek) => [move(1, "FS", "SS", first, { dev }), move(1, "SS", "FS", RESIGN, { dev })];
  const run = (events: TxEvent[], change?: (r: LeagueRules) => void) => audit(events, change, d);
  for (const first of [FA, wk(2028, 1, 9)]) {
    const r = run(twice(2, first));
    assert.deepEqual(summary(r), ["violation SS/XF re-sign change"]);
    assert.match(r.findings[0].text, /already moved FS → SS .* between free agency and Week 10, so he can't change again at the re-sign stage/);
  }
  assert.deepEqual(run(twice(1, FA)).findings, []); // Star: treated like anyone
  assert.deepEqual(run([move(1, "FS", "SS", RESIGN, { dev: 3 })]).findings, []); // first change of the season
  assert.deepEqual(run(twice(2, FA), (r) => { r.positions.resignStage.eliteBlockedIfMovedEarlier = false; }).findings, []);
  // twice in the season itself is fine now
  assert.deepEqual(audit([move(1, "FS", "SS", wk(2028, 1, 1), { dev: 3 }), move(1, "SS", "FS", wk(2028, 1, 4), { dev: 3 })]).findings, []);
});

// EA names every offseason step "Offseason": the re-sign stage lasts until the first free-agent signing.
const OFF = wk(2028, 2, 0, "Offseason");
const unnamed = () => league({ season: { ...offseason2028, title: "Offseason" } });
const [BEFORE, FIRST, LATER, LAST] = ["2029-01-01T00:00:00Z", "2029-02-01T00:00:00Z", "2029-03-01T00:00:00Z", "2029-04-01T00:00:00Z"];
const inSeason = () => move(1, "FS", "SS", wk(2028, 1, 2), { dev: 2 });
const again = (at: string) => move(1, "SS", "FS", OFF, { dev: 2, at });
const signing = (at: string, p = 50, from = 0, to = 3) => ev(p, "signed", OFF, { from, to, at });
const cut = (at: string, p = 50, from = 4, when = OFF) => ev(p, "released", when, { from, to: 0, at });
const seasonCut = (p = 50) => cut("2028-11-01T00:00:00Z", p, 4, wk(2028, 1, 9));
const otherSync = (at: string) => ev(99, "retired", OFF, { at });
const opened = (...events: TxEvent[]) => firstSignings(log(...events)).get(2028);

test("re-sign stage: an SS/XF who moved in the window can't move again before the first free-agent signing", () => {
  const run = (...events: TxEvent[]) => audit([inSeason(), ...events], () => {}, unnamed());
  for (const r of [run(again(FIRST)), run(again(FIRST), cut(FIRST), signing(LATER))]) {
    assert.deepEqual(summary(r), ["violation SS/XF re-sign change"]);
    assert.match(r.findings[0].text, /already moved FS → SS \(Week 3\)/);
  }
  // after it, free agency is underway and the move belongs to the next season
  assert.deepEqual(run(cut(BEFORE), signing(FIRST), again(LAST)).findings, []);
  // last year's signings say nothing about this offseason
  const last = wk(2027, 2, 0, "Offseason");
  const old = [cut("2028-01-01T00:00:00Z", 50, 4, last), ev(50, "signed", last, { from: 0, to: 3, at: "2028-02-01T00:00:00Z" })];
  assert.deepEqual(summary(run(...old, again(FIRST))), ["violation SS/XF re-sign change"]);
});

test("re-sign stage: only a player seen without a team in an earlier offseason sync ends it", () => {
  assert.equal(opened(cut(BEFORE), signing(FIRST)), FIRST);
  assert.equal(opened(ev(50, "expired", OFF, { from: 4, to: 0, at: BEFORE }), signing(FIRST)), FIRST);
  // cut in the season, and an offseason sync went by before anyone took him
  assert.equal(opened(seasonCut(), otherSync(BEFORE), signing(FIRST)), FIRST);
  // the offseason's first sync (Super Bowl week, CPU signings)
  assert.equal(opened(seasonCut(), signing(BEFORE)), undefined);
  assert.equal(opened(cut(BEFORE), signing(BEFORE)), undefined);
  // cut and signed again between the same two syncs: never seen without a team
  assert.equal(opened(otherSync(BEFORE), cut(FIRST), signing(FIRST)), undefined);
  // the later signing is the one that counts
  assert.equal(opened(seasonCut(51), signing(BEFORE, 51), cut(BEFORE), signing(FIRST)), FIRST);
});

test("re-sign stage: an unknown previous team, a practice squad or his own team doesn't end it", () => {
  // no release in the log: a practice squad player, or one who was never tracked
  assert.equal(opened(otherSync(BEFORE), signing(FIRST)), undefined);
  // off another team's practice squad, or promoted from his own
  assert.equal(opened(otherSync(BEFORE), signing(FIRST, 50, 2, 3), signing(FIRST, 61, 2, 2)), undefined);
  // back to the team that let him go
  assert.equal(opened(cut(BEFORE, 50, 3), signing(FIRST, 50, 0, 3)), undefined);
  // the release was used up by an earlier signing
  assert.equal(opened(cut(BEFORE, 50, 3), signing(FIRST, 50, 0, 3), signing(LATER, 50, 0, 5)), undefined);
  const rest = [ev(60, "extended", OFF, { to: 2, at: BEFORE }), ev(63, "trade", OFF, { from: 2, to: 3, at: FIRST })];
  const r = audit([inSeason(), ...rest, signing(FIRST), again(LAST)], () => {}, unnamed());
  assert.deepEqual(summary(r), ["violation SS/XF re-sign change"]);
});

test("re-sign stage: in the same sync as the first signing, only a move where it matters is for an admin", () => {
  const opening = [cut(BEFORE), signing(FIRST)];
  const r = audit([inSeason(), ...opening, again(FIRST)], () => {}, unnamed());
  assert.deepEqual(summary(r), ["review Re-sign stage or free agency"]);
  assert.match(r.findings[0].text, /can't be told which it was; he already moved FS → SS/);
  // anyone else's move is judged as usual
  assert.deepEqual(audit([...opening, move(1, "FS", "SS", OFF, { at: FIRST })], () => {}, unnamed()).findings, []);
  const bad = audit([...opening, move(1, "CB", "WR", OFF, { at: FIRST })], () => {}, unnamed());
  assert.deepEqual(summary(bad), ["violation Position change not allowed"]);
  const unbarred = audit([inSeason(), ...opening, again(FIRST)], (x) => { x.positions.resignStage.eliteBlockedIfMovedEarlier = false; }, unnamed());
  assert.deepEqual(unbarred.findings, []);
});

test("re-sign stage: with the rule off the offseason is one open stretch, as classic has it", () => {
  const events = [inSeason(), again(FIRST), cut(FIRST), signing(LATER)];
  assert.deepEqual(audit(events, (r) => { r.positions.resignStage.on = false; }, unnamed()).findings, []);
  assert.equal(DEFAULT_RULES.positions.resignStage.on, false);
  assert.deepEqual(auditPlayers(unnamed(), log(...events), DEFAULT_RULES).findings, []);
});

test("the windows: Week 11 is closed, the offseason is open", () => {
  assert.deepEqual(summary(audit([move(1, "FS", "SS", wk(2028, 1, 9))])), []);
  assert.deepEqual(summary(audit([move(1, "FS", "SS", wk(2028, 1, 10))])), ["violation Position change window"]);
  const d = league({ season: offseason2028 });
  assert.deepEqual(summary(audit([move(1, "FS", "SS", RESIGN)], () => {}, d)), []);
  assert.deepEqual(summary(audit([move(1, "FS", "SS", RESIGN)], (x) => { x.positions.resignStage.on = false; }, d)), []);
  assert.deepEqual(audit([move(1, "FS", "SS", wk(2028, 1, 10))], (x) => { x.positions.on = false; }).findings, []);
});

test("CB to S: 30 or older passes; under 30 waits for approval at any speed", () => {
  const cbS = (age: number, speed: number) => audit([move(1, "CB", "FS", wk(2028, 1, 1), { snap: { wt: 200, ht: 72, age, r: spd(speed) } })]);
  assert.deepEqual(cbS(30, 95).findings, []);
  for (const speed of [85, 95]) {
    const r = cbS(26, speed);
    assert.deepEqual(summary(r), ["approval Position change needs approval"]);
    assert.match(r.findings[0].text, new RegExp(`must be approved after submission \\(age 26, SPD ${speed}\\)`));
    assert.match(r.findings[0].approval!.key, /^1:CB->FS:2028\.1\.1\.\d+$/);
    assert.match(r.findings[0].approval!.key, APPROVAL_KEY);
  }
});

test("an approved move drops out and is listed; a rejected one is a violation", () => {
  const events = [move(1, "CB", "FS", wk(2028, 1, 1))];
  const key = approvalKey(events[0]);
  const answer = (status: "approved" | "rejected"): RuleApprovals => ({ [key]: { status, by: "user-id-1", at: "2028-10-01T00:00:00Z" } });
  const yes = audit(events, () => {}, league(), { approvals: answer("approved") });
  assert.deepEqual(yes.findings, []);
  assert.deepEqual(yes.approved, [{ team: 1, key, text: "Player No1 (CB → FS, 2028 Week 2)", by: "user-id-1" }]);
  // the words never carry who it was
  assert.ok(yes.notes.includes("Approved by an admin: Player No1 (CB → FS, 2028 Week 2)."));
  const no = audit(events, () => {}, league(), { approvals: answer("rejected") });
  assert.deepEqual(summary(no), ["violation Position change rejected"]);
  assert.match(no.findings[0].text, /rejected by an admin/);
  assert.doesNotMatch(JSON.stringify(no.findings), /user-id-1/);
  assert.deepEqual(no.findings[0].approval, { key, status: "rejected" });
});

test("each logged move needs its own decision, even the same one again", () => {
  const first = move(1, "CB", "FS", wk(2028, 1, 1)), later = move(1, "CB", "FS", wk(2028, 1, 5));
  const sameWeek = move(1, "CB", "FS", wk(2028, 1, 5));
  const events = [first, move(1, "FS", "CB", wk(2028, 1, 3)), later, move(1, "FS", "CB", wk(2028, 1, 5)), sameWeek];
  const keys = [first, later, sameWeek].map(approvalKey);
  assert.equal(new Set(keys).size, 3);
  const yes = { status: "approved" as const, by: "u1", at: "x" };
  const run = (approvals: RuleApprovals) => audit(events, () => {}, league(), { approvals });
  const one = run({ [keys[0]]: yes });
  assert.deepEqual(one.approved!.map((a) => a.key), [keys[0]]);
  assert.deepEqual(one.findings.filter((f) => f.severity === "approval").map((f) => f.approval!.key), [keys[1], keys[2]]);
  // undo is taking the one entry out again
  const all = run({ [keys[0]]: yes, [keys[1]]: yes, [keys[2]]: yes });
  assert.equal(all.approved!.length, 3);
  const undone = run({ [keys[0]]: yes, [keys[2]]: yes });
  assert.deepEqual(undone.findings.map((f) => f.approval?.key), [keys[1]]);
});

test("saved approvals: anything unreadable counts as still waiting", () => {
  const waiting = move(1, "CB", "FS", wk(2028, 1, 1));
  const key = approvalKey(waiting);
  const good = { status: "approved", by: "Admin", at: "x" };
  assert.deepEqual(approvalsOf({ ruleApprovals: { [key]: good, "junk": good, "1:CB->FS:2028": good, "2:CB->S:2028.1.1.5": { status: "maybe" }, "3:CB->S:2028.1.1.5": 4 } }), { [key]: good });
  for (const bad of [null, undefined, 5, "x", [good]]) assert.deepEqual(approvalsOf({ ruleApprovals: bad }), {});
  assert.deepEqual(approvalsOf(null), {});
  const h = log(waiting);
  const settings = (ruleApprovals: unknown) => ({ rules: savedRules(), ruleApprovals });
  const run = (s: Record<string, unknown>) => runAudit("players", league(), h, s).findings.filter((f) => /Position/.test(f.rule)).map((f) => f.severity);
  assert.deepEqual(run(settings("broken")), ["approval"]);
  assert.deepEqual(run(settings({ [key]: good })), []);
});

test("any league's rule line can need approval", () => {
  const events = [move(1, "WR", "TE", wk(2028, 1, 1))];
  for (const line of ["WR -> TE needs approval", "WR -> TE (needs approval)", "WR -> TE if AGE >= 25 (needs approval: ask the committee)"]) {
    const r = audit(events, (x) => { x.positions.changes = line; }, league(), {});
    assert.deepEqual(summary(r), ["approval Position change needs approval"], line);
    assert.match(r.findings[0].text, /committee/.test(line) ? /ask the committee/ : /must be approved/);
  }
  // the conditions still apply before approval does
  const r = audit(events, (x) => { x.positions.changes = "WR -> TE if AGE >= 30 (needs approval)"; });
  assert.deepEqual(summary(r), ["violation Position change requirements"]);
});

test("rule lines can say or, and end with needs approval", () => {
  const { rules: r, errors } = parsePositionRules("CB -> S if AGE >= 30 or SPD <= 87 and WT >= 200\nTE -> OL (needs approval)");
  assert.deepEqual(errors, []);
  assert.deepEqual(r.map((x) => x.conds.length), [1, 2, 0]);
  assert.equal(r[2].approval, "must be approved after submission");
  assert.equal(r[0].approval, undefined);
  // an unreadable side of an "or" must not become "always allowed"
  const bad = parsePositionRules("CB -> S if AGE >= 30 or fast");
  assert.equal(bad.errors.length, 1);
  assert.deepEqual(bad.rules.map((x) => x.conds.length), [1]);
});

test("K and P can't change either way", () => {
  assert.equal(audit([move(1, "K", "P", wk(2028, 1, 1)), move(2, "WR", "K", wk(2028, 1, 1))]).findings.length, 2);
});

const SlowS = { wt: 200, ht: 72, age: 26, r: spd(92) };

test("moving back needs the change's requirements now", () => {
  const events = () => [move(1, "SS", "CB", wk(2027, 1, 1), { snap: SlowS }), move(1, "CB", "SS", wk(2028, 1, 1), { snap: SlowS })];
  const run = (change?: (r: LeagueRules) => void) => audit(events(), (r) => { r.positions.changes = "S -> CB\nCB -> S if SPD < 90"; change?.(r); });
  const r = run();
  assert.deepEqual(summary(r), ["violation Position change requirements"]);
  assert.match(r.findings[0].text, /going back to his original position needs this change's requirements now/);
  assert.deepEqual(run((x) => { x.positions.moveBack.requireRules = false; }).findings, []);
});

test("just traded for or signed: he can revert before his new team plays", () => {
  const cbOnly = (r: LeagueRules) => { r.positions.changes = "S -> CB"; };
  const events = (kind: "trade" | "signed") => [
    move(1, "SS", "CB", wk(2028, 1, 2), { to: 2 }),
    ev(1, kind, wk(2028, 1, 4), { from: 2, to: 1 }),
    move(1, "CB", "SS", wk(2028, 1, 6)),
  ];
  const played = (week: number): LeagueData => league({ games: [{ id: 9, stage: 1, week, home: 1, away: 3, hs: 7, as: 3, final: true, simmed: false, gotw: false }] });
  for (const kind of ["trade", "signed"] as const) {
    assert.deepEqual(audit(events(kind), cbOnly).findings, []);
    assert.deepEqual(summary(audit(events(kind), cbOnly, played(5))), ["violation Position change not allowed"]); // a week in between
  }
  assert.equal(audit(events("trade"), (r) => { cbOnly(r); r.positions.moveBack.newArrivalException = false; }).findings.length, 1);
  // moved by the team that has him now, then re-signed: no exception
  const own = [ev(1, "signed", wk(2028, 1, 0), { to: 1 }), move(1, "SS", "CB", wk(2028, 1, 2)), move(1, "CB", "SS", wk(2028, 1, 6))];
  assert.equal(audit(own, cbOnly).findings.length, 1);
  // one week of a past season could have been his team's bye
  const past = [move(1, "SS", "CB", wk(2026, 1, 2), { to: 2 }), ev(1, "trade", wk(2027, 1, 17), { from: 2, to: 1 }), move(1, "CB", "SS", wk(2027, 2, 0, "Free Agency"))];
  assert.deepEqual(summary(audit(past, cbOnly)), ["review Position change to check"]);
});

test("reverting after a trade: a game in the arrival's or the revert's week is for an admin", () => {
  const cbOnly = (r: LeagueRules) => { r.positions.changes = "S -> CB"; };
  const events = (arrived: number, reverted: number) => [
    move(1, "SS", "CB", wk(2028, 1, 2), { to: 2 }),
    ev(1, "trade", wk(2028, 1, arrived), { from: 2, to: 1 }),
    move(1, "CB", "SS", wk(2028, 1, reverted)),
  ];
  const at = (week: number, game: number | null, final = true) => league({
    season: { year: 2028, stage: 1, week, title: `Week ${week + 1}`, secsSinceAdvance: null },
    games: game == null ? [] : [{ id: 9, stage: 1, week: game, home: 1, away: 3, hs: final ? 7 : 0, as: final ? 3 : 0, final, simmed: false, gotw: false }],
  });
  const run = (arrived: number, reverted: number, d: LeagueData) => summary(audit(events(arrived, reverted), cbOnly, d));
  const unsure = ["review Position change to check"];
  // same week: fine on a bye or before the game is played
  assert.deepEqual(run(4, 4, at(4, null)), []);
  assert.deepEqual(run(4, 4, at(4, 4, false)), []);
  assert.deepEqual(run(4, 4, at(4, 4)), unsure);
  // he may have arrived after that week's game
  assert.deepEqual(run(4, 6, at(6, 4)), unsure);
  // the revert week's game may have been played before the move was made
  assert.deepEqual(run(4, 6, at(7, 6)), unsure);
  assert.deepEqual(run(4, 6, at(6, 6, false)), []);
  // a week in between is certain
  assert.deepEqual(run(4, 6, at(6, 5)), ["violation Position change not allowed"]);
});

test("Long Snapper rookie is judged at the time of the move, offseason and re-sign included", () => {
  // years pro goes up in the offseason, before the league year rolls
  const season = (year: number, stage: number) => ({ year, stage, week: 0, title: stage === 2 ? "Offseason" : "Week 1", secsSinceAdvance: null });
  const rookieOk = (when: TxWeek, now: LeagueData["season"], yearsPro: number, yp?: number) => {
    const d = league({ season: now, players: [makePlayer(2, 1, "LS", [], { yearsPro })] });
    const snap = { wt: 250, ht: 76, age: 22, ...(yp != null ? { yp } : {}) };
    const r = audit([move(2, "TE", "LS", when, { snap })], () => {}, d, { longSnapper: new Set([2]) });
    if (r.findings.length) assert.deepEqual(summary(r), ["violation Position change not allowed"]);
    return !r.findings.length;
  };
  const resign = wk(2028, 2, 0, "Offseason"), week1 = wk(2028, 1, 0);
  // from the years pro logged with the move
  assert.ok(rookieOk(resign, season(2028, 2), 1, 1)); // this season's rookie, at the re-sign stage
  assert.ok(rookieOk(resign, season(2031, 1), 3, 1)); // still judged the same years later
  assert.ok(!rookieOk(resign, season(2028, 2), 2, 2));
  assert.ok(rookieOk(week1, season(2028, 1), 0, 0));
  assert.ok(!rookieOk(week1, season(2028, 1), 1, 1));
  // older log entries, from today's years pro
  assert.ok(rookieOk(resign, season(2028, 2), 1)); // seen during that offseason
  assert.ok(rookieOk(resign, season(2029, 1), 1)); // and the season after
  assert.ok(!rookieOk(resign, season(2028, 2), 2));
  assert.ok(!rookieOk(resign, season(2029, 1), 2));
  assert.ok(rookieOk(week1, season(2028, 2), 1)); // moved as a rookie, looked at after the season
  assert.ok(!rookieOk(week1, season(2028, 2), 2));
});

test("the log keeps a player's years pro with a position change", () => {
  const before = auditLeague(), after = auditLeague();
  const p = after.players[0];
  before.players[0].pos = "TE";
  p.yearsPro = 3;
  after.pulledAt = "2029-01-01T00:00:00Z";
  const seen = diffLeague(before, after, "2029-01-01T00:00:00Z").filter((e) => e.kind === "position");
  assert.equal(seen.length, 1);
  assert.equal(seen[0].snap!.yp, 3);
});

test("Long Snapper School: a rookie TE or OL to LS is allowed, or left for an admin", () => {
  const events = [move(2, "TE", "LS", wk(2028, 1, 12))];
  const ok = audit(events, () => {}, league(), { longSnapper: new Set([2]) });
  assert.deepEqual(ok.findings, []);
  assert.ok(ok.notes.some((n) => /^Allowed by Long Snapper School: Player No2 \(TE → LS/.test(n)));
  const none = audit(events, () => {}, league(), { longSnapper: new Set() });
  assert.deepEqual(summary(none), ["review Long Snapper School"]);
  assert.match(none.findings[0].text, /no Long Snapper School use found/);
  for (const extras of [{ longSnapper: null }, undefined]) {
    assert.match(audit(events, () => {}, league(), extras).findings[0].text, /store records couldn't be read/);
  }
  const vet = league({ players: [makePlayer(2, 1, "LS", [], { yearsPro: 4 })] });
  assert.ok(audit(events, () => {}, vet).findings.every((f) => f.severity === "violation"));
  assert.ok(audit(events, (r) => { r.positions.longSnapper.on = false; }).findings.some((f) => f.rule === "Position change not allowed"));
  assert.ok(hasLongSnapperMoves(log(...events)));
  assert.ok(!hasLongSnapperMoves(log(move(1, "CB", "FS", FA))));
});

function fakeDb(tables: Record<string, { data?: unknown[]; error?: { message: string; code?: string } }>): SupabaseClient {
  return {
    from(table: string) {
      const q = { select: () => q, eq: () => q, order: () => q, range: async () => ({ data: null, error: null, ...tables[table] }) };
      return q;
    },
  } as unknown as SupabaseClient;
}

test("reading Long Snapper uses: cancelled ones don't count, a failed read is null", async () => {
  const use = (id: string, status: string) => ({ status, details: { players: [{ id }] } });
  const db = fakeDb({ store_uses: { data: [use("7", "applied"), use("8", "cancelled"), { status: "applied", details: null }] }, redemption_uses: { data: [use("9", "pending")] } });
  assert.deepEqual([...(await longSnapperPlayers(db, "lg"))!], [7, 9]);
  const log_ = console.error;
  console.error = () => {};
  try {
    assert.equal(await longSnapperPlayers(fakeDb({ store_uses: { error: { message: "nope" } } }), "lg"), null);
    assert.deepEqual([...(await longSnapperPlayers(fakeDb({ store_uses: { data: [use("7", "applied")] }, redemption_uses: { error: { code: "PGRST205", message: "no table" } } }), "lg"))!], [7]);
  } finally {
    console.error = log_;
  }
});

// ---------- what people read ----------

test("the NCL rules in words mention the windows and exceptions", () => {
  const text = describeRules(savedRules(), "players").join("\n");
  assert.match(text, /free agency through Week 10, and the re-sign stage/);
  assert.match(text, /until the offseason's first free-agent signing/);
  assert.match(text, /can't change again at the re-sign stage/);
  assert.match(text, /Going back to an original position needs that change's requirements now.*traded for or signed can revert/);
  assert.match(text, /rookie TE or OL can move to LS with Long Snapper School/);
  assert.match(text, /CB -> S \(needs an admin's approval\)/);
  assert.match(text, /User teams: an active roster of 53 \(IR counts/);
  assert.match(text, /User teams: cap space at least \$0/);
  assert.doesNotMatch(text, /once per season/);
  assert.match(describeRules(presetRules("basic"), "players").join("\n"), /once per season/);
  assert.match(describeRules(savedRules(), "games").join("\n"), /neither pass plays \(attempts \+ sacks\) nor runs over 80%/);
  // the words follow the league's settings
  const other = describeRules(rules((r) => { r.positions.lastWeek = 6; r.positions.resignStage.on = false; r.positions.longSnapper.on = false; }, savedRules()), "players").join("\n");
  assert.match(other, /through Week 6, and the re-sign stage/);
  assert.doesNotMatch(other, /Long Snapper|can't change again/);
});

test("/audit shows review items as their own group, with the rules checked", () => {
  const d = league();
  const events = [move(2, "TE", "LS", wk(2028, 1, 1)), move(1, "CB", "WR", wk(2028, 1, 1))];
  const r = runAudit("players", d, log(...events), { rules: savedRules() }, 1, { longSnapper: new Set() });
  const msg = auditMessage("players", r, d, { url: (p = "") => `https://example.test${p}`, footer: { text: "x" } });
  const body = msg.embeds![0].description!;
  assert.match(body, /\*\*\d violations?\*\*.*1 to review/);
  const at = body.indexOf("To review (an admin checks)");
  assert.ok(at > body.indexOf("Position change not allowed"));
  assert.ok(body.indexOf("Long Snapper School: Player No2") > at);
  const [field] = msg.embeds![0].fields!;
  assert.equal(field.name, "Rules checked");
  assert.match(field.value, /free agency through Week 10, and the re-sign stage/);
  assert.ok(body.length <= 4096);
});

test("a long violation list doesn't push the review group out", () => {
  const d = league();
  const events = [move(2, "TE", "LS", wk(2028, 1, 1)), ...Array.from({ length: 80 }, (_, i) => move(1, "CB", "WR", wk(2028, 1, i % 9)))];
  const r = runAudit("players", d, log(...events), { rules: savedRules() }, 1, { longSnapper: new Set() });
  const body = auditMessage("players", r, d, { url: () => "https://example.test", footer: { text: "x" } }).embeds![0].description!;
  assert.match(body, /To review/);
  assert.match(body, /Long Snapper School: Player No2/);
  assert.match(body, /and \d+ more/);
  assert.ok(body.length <= 4096);
});

test("the rules checked take no room from the findings", () => {
  const d = league();
  const events = Array.from({ length: 80 }, (_, i) => move(1, "CB", "WR", wk(2028, 1, i % 9)));
  const o = { url: () => "https://example.test", footer: { text: "x" } };
  for (const kind of ["abilities", "games", "players"] as const) {
    const r = runAudit(kind, d, log(...events), { rules: presetRules("strict") });
    const posted = auditMessage(kind, r, d, o).embeds![0];
    const without = auditMessage(kind, { ...r, about: undefined }, d, o).embeds![0];
    assert.equal(posted.description, without.description);
    assert.ok(posted.description!.length <= 4096);
    assert.ok(posted.fields![0].value.length <= 1024);
    const total = posted.title!.length + posted.description!.length + posted.footer!.text.length
      + posted.fields!.reduce((n, f) => n + f.name.length + f.value.length, 0);
    assert.ok(total <= 6000);
  }
  // anything saved, the older editor's shape included, gets the block
  assert.ok(runAudit("players", d, null, { audit: {} }).about!.length);
});

test("saved rules that can't be read are only replaced when asked", () => {
  const broken = () => ({ rules: { preset: "ncl", positions: { lastWeek: "soon" } }, ruleApprovals: {}, other: 1 });
  assert.ok(unreadableRules(broken()));
  assert.ok(unreadableRules({ rules: "junk" }));
  for (const fine of [null, {}, { audit: {} }, { rules: savedRules() }, { rules: SAVED_DOC }]) assert.ok(!unreadableRules(fine));
  const s: Record<string, unknown> = broken();
  const refused = saveRules(s, presetRules("standard"), rulesVersion(s), false);
  assert.ok(!refused.ok && refused.code === "unreadable");
  assert.deepEqual(s, broken());
  assert.ok(saveRules(s, presetRules("standard"), rulesVersion(s), true).ok);
  assert.ok(!unreadableRules(s));
  assert.deepEqual(s.rules, presetRules("standard"));
  assert.equal(s.other, 1);
});

test("a save from an editor opened on other rules is refused and changes nothing", () => {
  const s: Record<string, unknown> = { rules: structuredClone(SAVED_DOC), other: 1 };
  const opened = rulesVersion(s);
  // jsonb gives the keys back in another order: that is still the same rules
  assert.equal(rulesVersion({ rules: Object.fromEntries(Object.entries(SAVED_DOC).reverse()) }), opened);
  // settings the rules aren't in don't count
  assert.equal(rulesVersion({ ...s, syncRequest: { at: 1 }, ruleApprovals: {} }), opened);
  const first = saveRules(s, presetRules("strict"), opened, false);
  assert.ok(first.ok && first.version !== opened && first.version === rulesVersion(s));
  assert.deepEqual(s.audit, toAuditRules(presetRules("strict")));
  const second = saveRules(s, presetRules("blank"), opened, false);
  assert.ok(!second.ok && second.code === "conflict");
  assert.deepEqual(s.rules, presetRules("strict"));
  for (const version of [undefined, "", 5]) assert.ok(!saveRules(s, presetRules("blank"), version, true).ok);
});

test("a save is checked like any read, and each written section needs its own title", () => {
  const s: Record<string, unknown> = {};
  const bad = saveRules(s, { ...presetRules("standard"), roster: { on: true, size: 0 } }, rulesVersion(s), false);
  assert.ok(!bad.ok && bad.code === "invalid" && /Roster size/.test(bad.errors.join()));
  for (const [sections, why] of [
    [[{ title: " ", body: "x" }], /section 1 needs a title/],
    [[{ title: "Trading", body: "" }, { title: "trading ", body: "" }], /Two written sections/],
    [Array.from({ length: 41 }, (_, i) => ({ title: `T${i}`, body: "" })), /at most 40/],
  ] as const) {
    const r = saveRules(s, { ...presetRules("blank"), sections }, rulesVersion(s), false);
    assert.ok(!r.ok && why.test(r.errors.join()), String(why));
  }
  assert.deepEqual(s, {});
  const ok = saveRules(s, { ...presetRules("blank"), sections: [{ title: "  Trading ", body: "text" }] }, rulesVersion(s), false);
  assert.ok(ok.ok && ok.rules.sections[0].title === "Trading");
  // only what the document has is kept
  const extra: Record<string, unknown> = {};
  assert.ok(saveRules(extra, { ...presetRules("basic"), junk: "x" }, rulesVersion(extra), false).ok);
  assert.ok(!("junk" in (extra.rules as object)));
});

test("the SS/XF bar can't be left on with the re-sign stage rules off", () => {
  const off = { preset: "ncl", positions: { resignStage: { on: false, eliteBlockedIfMovedEarlier: true } } };
  const parsed = parseRules(off);
  assert.ok(parsed.ok);
  assert.deepEqual(parsed.rules.positions.resignStage, { on: false, eliteBlockedIfMovedEarlier: false });
  assert.match(parsed.note!, /turned off too/);
  assert.ok(!unreadableRules({ rules: off }));
  assert.equal(rulesFrom({ rules: off }).note, parsed.note);
  assert.ok(runAudit("players", league(), null, { rules: off }).notes.includes(parsed.note!));
  // saving from the editor stores what applies, so the note goes away
  const s: Record<string, unknown> = { rules: off };
  assert.ok(saveRules(s, parsed.rules, rulesVersion(s), false).ok);
  assert.equal(rulesFrom(s).note, undefined);
  for (const preset of Object.values(RULE_PRESETS)) {
    const r = parseRules(preset);
    assert.ok(r.ok && !r.note);
  }
});

test("/audit groups moves that need approval", () => {
  const events = [move(1, "CB", "FS", wk(2028, 1, 1)), move(2, "TE", "LS", wk(2028, 1, 1)), move(1, "CB", "WR", wk(2028, 1, 2))];
  const r = runAudit("players", league(), log(...events), { rules: savedRules() }, 1, { longSnapper: new Set() });
  const body = auditMessage("players", r, league(), { url: () => "https://example.test", footer: { text: "x" } }).embeds![0].description!;
  assert.match(body, /1 to approve · 1 to review/);
  const approve = body.indexOf("Needs approval (an admin approves"), review = body.indexOf("To review (an admin checks)");
  assert.ok(body.indexOf("Position change not allowed") < approve && approve < review);
  assert.ok(body.indexOf("Position change needs approval: Player No1") > approve);
});

test("/help explains the audits without one league's numbers", () => {
  const text = helpReply({ topic: "audits" }).embeds![0].description!;
  assert.match(text, /Each league sets its own numbers/);
  assert.doesNotMatch(text, /10-catch|80\/20/);
});
