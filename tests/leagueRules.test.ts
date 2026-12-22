// League rules documents (Nick, 2026-12-22): presets, reading a saved document, carrying over the older
// audit settings, the newer checks and the NCL position rules. auditExpected.json is what the audits found
// on the fixture league before the documents existed.
import { test } from "node:test";
import assert from "node:assert/strict";
import type { SupabaseClient } from "@supabase/supabase-js";
import { auditAbilities, auditGames, auditPlayers, describeRules, parsePositionRules, type AuditResult, type PlayerAuditExtras } from "../src/lib/league/audit";
import {
  auditRulesOf, DEFAULT_AUDIT_RULES, editorRules, OLD_DEFAULT_CHANGES, parseRules, presetRules, RULE_PRESETS, rulesFrom, rulesOf,
  toAuditRules, withAuditRules, type LeagueRules,
} from "../src/lib/league/rules";
import { hasLongSnapperMoves, longSnapperPlayers } from "../src/lib/league/longSnapper";
import { auditMessage, runAudit } from "../src/lib/discord/audit";
import { helpReply } from "../src/lib/discord/help";
import type { LeagueHistory, TxEvent, TxWeek } from "../src/lib/league/history";
import type { LeagueData, Player, StatLine } from "../src/lib/league/types";
import { RATING_KEYS } from "../src/lib/league/ratings";
import { auditHistory, auditLeague, makePlayer, makeTeam } from "./fixtures/auditLeague";
import expected from "./fixtures/auditExpected.json";

/** NCL with only the checks that existed before. */
function oldChecksOnly(): LeagueRules {
  const r = presetRules("ncl");
  r.games.playCall.on = false;
  r.roster.on = false;
  r.cap.on = false;
  return r;
}
const rules = (change: (r: LeagueRules) => void, base: LeagueRules = oldChecksOnly()) => { change(base); return base; };
const found = (r: AuditResult, rule: string) => r.findings.filter((f) => f.rule === rule);
const summary = (r: AuditResult) => r.findings.map((f) => `${f.severity} ${f.rule}`);

// ---------- nothing that was there before changed ----------

test("NCL finds exactly what the audits found before (abilities and games)", () => {
  const d = auditLeague();
  assert.deepEqual(auditAbilities(d, presetRules("ncl")), expected.abilities);
  assert.deepEqual(auditGames(d, oldChecksOnly()), expected.games);
  // the older shape, as the recommender holds it
  assert.deepEqual(auditAbilities(d, DEFAULT_AUDIT_RULES), expected.abilities);
  assert.deepEqual(auditGames(d, auditRulesOf(null)), expected.games);
  // with NCL's newer checks on, the earlier findings are all still there
  const now = auditGames(d, presetRules("ncl")).findings;
  assert.deepEqual(now.filter((f) => f.rule !== "Play-calling split"), expected.games.findings);
});

test("NCL position changes: the old once-per-season SS/XF finding is gone, the rest stand", () => {
  const r = auditPlayers(auditLeague(), auditHistory(), oldChecksOnly());
  assert.deepEqual(r.findings.map((f) => f.rule), [
    "Position change not allowed", "Position change requirements", "Position change window", "Position change window",
  ]);
  assert.ok(r.findings.some((f) => /changes close after Week 10 until the re-sign stage/.test(f.text)));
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

test("NCL is the old defaults plus play calling, roster and cap; padding and ability caps off", () => {
  const n = RULE_PRESETS.ncl;
  assert.deepEqual(n.games.catchGame, { on: true, catches: 10, share: 0.5 });
  assert.deepEqual(n.games.seasonCatch, { on: true, share: 0.4 });
  assert.deepEqual(n.games.tdSplit, { on: true, passShare: 0.8 });
  assert.deepEqual(n.games.playCall, { on: true, share: 0.8 });
  assert.deepEqual(n.roster, { on: true, size: 53 });
  assert.deepEqual(n.cap, { on: true, min: 0 });
  assert.ok(!n.padding.blowout.on && !n.padding.playerCaps.on && !n.padding.lateLead.on);
  assert.ok(!n.abilities.teamCaps.on && !n.abilities.duplicates.on);
  assert.deepEqual(n.sections.map((s) => s.title), ["Depth Chart/Formation Sub Rules", "Bulking Diet Plan", "Long Snapper School"]);
  assert.match(n.sections[0].body, /- RB\/TE at FB if 86 speed or lower/);
  assert.doesNotMatch(JSON.stringify(n.sections), /<#|\d{15,}/);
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

test("a setting a document doesn't have comes from the preset it names", () => {
  const p = parseRules({ preset: "strict", roster: { size: 55 } });
  assert.ok(p.ok);
  assert.equal(p.rules.roster.size, 55);
  assert.equal(p.rules.games.playCall.share, 0.75);
  assert.equal(p.rules.preset, "strict");
});

test("older audit settings carry over; new settings are NCL's", () => {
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
  assert.equal(r.positions.resignStage.eliteBlockedIfMovedEarlier, false);
  assert.deepEqual(r.games.catchGame, { on: true, catches: 12, share: 0.6 });
  assert.equal(r.games.tdSplit.passShare, 0.9);
  assert.equal(r.games.includePlayoffs, true);
  assert.deepEqual(r.roster, RULE_PRESETS.ncl.roster);
  assert.deepEqual(auditRulesOf({ audit }), audit);
});

test("a saved copy of the old default position rules gets today's NCL rules", () => {
  const audit = { ...DEFAULT_AUDIT_RULES, positions: { changes: OLD_DEFAULT_CHANGES, lastWeek: 10, eliteOnce: true } };
  assert.deepEqual(rulesOf({ audit }), RULE_PRESETS.ncl);
  assert.deepEqual(rulesOf({}), RULE_PRESETS.ncl);
  assert.deepEqual(rulesOf(null), RULE_PRESETS.ncl);
});

test("a saved document wins over the older settings", () => {
  const doc = rules((r) => { r.roster.size = 60; }, presetRules("relaxed"));
  assert.equal(rulesOf({ rules: doc, audit: { games: { gameCatches: 3 } } }).roster.size, 60);
});

test("a bad saved document falls back and says so, and never throws", () => {
  for (const bad of [5, "x", [], { games: { playCall: { share: -1 } } }]) {
    const { rules: r, note } = rulesFrom({ rules: bad, audit: { games: { gameCatches: 12 } } });
    assert.equal(r.games.catchGame.catches, 12);
    assert.match(note!, /saved rules couldn't be read .*earlier audit settings/);
  }
  assert.match(rulesFrom({ rules: 5 }).note!, /NCL preset/);
  assert.deepEqual(rulesOf({ rules: 5, audit: "junk" }), RULE_PRESETS.ncl);
  assert.deepEqual(rulesOf({ audit: { abilities: { banned: 4 }, games: null } }), RULE_PRESETS.ncl);
  const r = runAudit("abilities", auditLeague(), null, { rules: 5 });
  assert.match(r.notes[0], /couldn't be read/);
  assert.equal(r.findings.length, expected.abilities.findings.length);
});

test("the editor's save keeps what it doesn't edit, and a list that's off reads empty", () => {
  const cur = rules((r) => { r.abilities.banned.on = false; r.padding.blowout.on = true; }, presetRules("ncl"));
  assert.equal(toAuditRules(cur).abilities.banned, "");
  assert.match(editorRules(cur).abilities.banned, /Omaha/);
  const next = withAuditRules(cur, { ...editorRules(cur), games: { ...editorRules(cur).games, gameCatches: 9 } });
  assert.equal(next.games.catchGame.catches, 9);
  assert.equal(next.abilities.banned.on, false);
  assert.match(next.abilities.banned.text, /Omaha/);
  assert.equal(next.padding.blowout.on, true);
  assert.ok(parseRules(next).ok);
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
  assert.equal(found(auditGames(heavy, oldChecksOnly()), "Play-calling split").length, 0);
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
  on.padding.blowout.margin = 49;
  assert.equal(found(auditGames(oneGame([]), on), "Blowout margin").length, 0);
  assert.equal(found(auditGames(oneGame([]), oldChecksOnly()), "Blowout margin").length, 0);
});

test("per-player game caps", () => {
  const d = oneGame([{ g: 1, p: 1, t: 1, py: 500, ptd: 6 }, { g: 1, p: 2, t: 1, ry: 100, sk: 6 }]);
  const on = rules((r) => { r.padding.playerCaps = { on: true, caps: { passYds: 450, passTds: 6, rushYds: 250, sacks: 5 } }; });
  const r = found(auditGames(d, on), "Player game cap");
  assert.deepEqual(r.map((f) => f.players![0]), [1, 2]);
  assert.match(r[0].text, /500 passing yards in Wk 1 BBB @ AAA; limit 450/);
  assert.match(r[1].text, /6 sacks .* limit 5/);
  on.padding.playerCaps.caps = { passYds: 500 };
  assert.equal(found(auditGames(d, on), "Player game cap").length, 0);
  on.padding.playerCaps = { on: false, caps: { passYds: 1 } };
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

test("roster size: active players only, in the season", () => {
  const on = rules((r) => { r.roster.on = true; });
  assert.equal(found(auditPlayers(roster(53, 16), null, on), "Roster size").length, 0);
  assert.match(found(auditPlayers(roster(54), null, on), "Roster size")[0].text, /54 players on the active roster \(needs 53/);
  assert.equal(found(auditPlayers(roster(52, 3), null, on), "Roster size").length, 1);
  assert.equal(found(auditPlayers(roster(54), null, oldChecksOnly()), "Roster size").length, 0);
  const off = roster(70, 0, { season: { year: 2028, stage: 2, week: 1, title: "Free Agency", secsSinceAdvance: null } });
  const r = auditPlayers(off, null, on);
  assert.equal(found(r, "Roster size").length, 0);
  assert.ok(r.notes.some((n) => /only checked during the regular season/.test(n)));
});

test("cap space: under the minimum, and a team with no cap data is noted", () => {
  const on = rules((r) => { r.cap.on = true; });
  const d = { ...auditLeague(), teams: [makeTeam(1, "AAA", "user-one", -320_000), makeTeam(2, "BBB", "user-two", 0)] };
  d.teams.push({ ...makeTeam(3, "CCC", ""), cap: { room: 0, spent: 0, available: 0 } });
  const r = auditPlayers(d, null, on);
  assert.deepEqual(found(r, "Cap space").map((f) => [f.team, f.text]), [[1, "−$320K cap space (minimum $0)"]]);
  assert.ok(r.notes.some((n) => /Cap data missing for CCC/.test(n)));
  on.cap.min = 1_000_000;
  assert.equal(found(auditPlayers(d, null, on), "Cap space").length, 2);
  assert.equal(found(auditPlayers(d, null, oldChecksOnly()), "Cap space").length, 0);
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

test("an offseason step EA didn't name: a second SS/XF change is for an admin", () => {
  const unnamed = wk(2028, 2, 0, "Offseason");
  const d = league({ season: { ...offseason2028, title: "Offseason" } });
  const r = audit([move(1, "FS", "SS", wk(2028, 1, 2), { dev: 2 }), move(1, "SS", "FS", unnamed, { dev: 2 })], () => {}, d);
  assert.deepEqual(summary(r), ["review SS/XF re-sign change"]);
});

test("the windows: Week 11 is closed, the re-sign stage is open unless turned off", () => {
  assert.deepEqual(summary(audit([move(1, "FS", "SS", wk(2028, 1, 9))])), []);
  assert.deepEqual(summary(audit([move(1, "FS", "SS", wk(2028, 1, 10))])), ["violation Position change window"]);
  const d = league({ season: offseason2028 });
  assert.deepEqual(summary(audit([move(1, "FS", "SS", RESIGN)], () => {}, d)), []);
  const r = audit([move(1, "FS", "SS", RESIGN)], (x) => { x.positions.resignStage.on = false; }, d);
  assert.match(r.findings[0].text, /aren't allowed at the re-sign stage/);
  assert.deepEqual(audit([move(1, "FS", "SS", wk(2028, 1, 10))], (x) => { x.positions.on = false; }).findings, []);
});

test("CB to S: 30 or older passes, a slower player is for an admin, 90+ speed breaks it", () => {
  const cbS = (age: number, speed: number) => audit([move(1, "CB", "FS", wk(2028, 1, 1), { snap: { wt: 200, ht: 72, age, r: spd(speed) } })]);
  assert.deepEqual(cbS(30, 95).findings, []);
  const r = cbS(26, 85);
  assert.deepEqual(summary(r), ["review Position change to check"]);
  assert.match(r.findings[0].text, /CB to S: check SPD can never reach 90, with or without coaching boosts \(has AGE 26, SPD 85\)/);
  const no = cbS(26, 92);
  assert.deepEqual(summary(no), ["violation Position change requirements"]);
  assert.match(no.findings[0].text, /needs AGE >= 30 or SPD < 90, had AGE 26, SPD 92/);
});

test("rule lines can say or, and end with a review note", () => {
  const { rules: r, errors } = parsePositionRules("CB -> S if AGE >= 30 or SPD <= 87 and WT >= 200\nTE -> OL (review)");
  assert.deepEqual(errors, []);
  assert.deepEqual(r.map((x) => x.conds.length), [1, 2, 0]);
  assert.equal(r[2].review, "an admin has to check this change");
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
    assert.deepEqual(audit(events(kind), cbOnly, played(6)).findings, []); // this week's game came after
    assert.deepEqual(summary(audit(events(kind), cbOnly, played(4))), ["violation Position change not allowed"]);
  }
  assert.equal(audit(events("trade"), (r) => { cbOnly(r); r.positions.moveBack.newArrivalException = false; }).findings.length, 1);
  // moved by the team that has him now, then re-signed: no exception
  const own = [ev(1, "signed", wk(2028, 1, 0), { to: 1 }), move(1, "SS", "CB", wk(2028, 1, 2)), move(1, "CB", "SS", wk(2028, 1, 6))];
  assert.equal(audit(own, cbOnly).findings.length, 1);
  // one week of a past season could have been his team's bye
  const past = [move(1, "SS", "CB", wk(2026, 1, 2), { to: 2 }), ev(1, "trade", wk(2027, 1, 17), { from: 2, to: 1 }), move(1, "CB", "SS", wk(2027, 2, 0, "Free Agency"))];
  assert.deepEqual(summary(audit(past, cbOnly)), ["review Position change to check"]);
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

function fakeDb(tables: Record<string, { data?: unknown[]; error?: { message: string } }>): SupabaseClient {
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
    assert.deepEqual([...(await longSnapperPlayers(fakeDb({ store_uses: { data: [use("7", "applied")] }, redemption_uses: { error: { message: "no table" } } }), "lg"))!], [7]);
  } finally {
    console.error = log_;
  }
});

// ---------- what people read ----------

test("the NCL rules in words mention the windows and exceptions", () => {
  const text = describeRules(presetRules("ncl"), "players").join("\n");
  assert.match(text, /free agency through Week 10, and the re-sign stage/);
  assert.match(text, /can't change again at the re-sign stage/);
  assert.match(text, /Going back to an original position needs that change's requirements now.*traded for or signed can revert/);
  assert.match(text, /rookie TE or OL can move to LS with Long Snapper School/);
  assert.match(text, /CB -> S if SPD < 90 \(an admin checks\)/);
  assert.match(text, /Active roster of 53/);
  assert.match(text, /Cap space at least \$0/);
  assert.match(describeRules(presetRules("ncl"), "games").join("\n"), /neither pass plays \(attempts \+ sacks\) nor runs over 80%/);
  // the words follow the league's settings
  const other = describeRules(rules((r) => { r.positions.lastWeek = 6; r.positions.resignStage.on = false; r.positions.longSnapper.on = false; }, presetRules("ncl")), "players").join("\n");
  assert.match(other, /through Week 6, not the re-sign stage/);
  assert.doesNotMatch(other, /Long Snapper|can't change again/);
});

test("/audit shows review items as their own group, with the rules checked", () => {
  const d = league();
  const events = [move(2, "TE", "LS", wk(2028, 1, 1)), move(1, "CB", "WR", wk(2028, 1, 1))];
  const r = runAudit("players", d, log(...events), {}, 1, { longSnapper: new Set() });
  const msg = auditMessage("players", r, d, { url: (p = "") => `https://example.test${p}`, footer: { text: "x" } });
  const body = msg.embeds![0].description!;
  assert.match(body, /\*\*\d violations?\*\*.*1 to review/);
  const at = body.indexOf("To review (an admin decides)");
  assert.ok(at > body.indexOf("Position change not allowed"));
  assert.ok(body.indexOf("Long Snapper School: Player No2") > at);
  assert.match(body, /Rules checked/);
  assert.match(body, /free agency through Week 10, and the re-sign stage/);
  assert.ok(body.length <= 4096);
});

test("a long violation list doesn't push the review group out", () => {
  const d = league();
  const events = [move(2, "TE", "LS", wk(2028, 1, 1)), ...Array.from({ length: 80 }, (_, i) => move(1, "CB", "WR", wk(2028, 1, i % 9)))];
  const r = runAudit("players", d, log(...events), {}, 1, { longSnapper: new Set() });
  const body = auditMessage("players", r, d, { url: () => "https://example.test", footer: { text: "x" } }).embeds![0].description!;
  assert.match(body, /To review/);
  assert.match(body, /Long Snapper School: Player No2/);
  assert.match(body, /and \d+ more/);
  assert.ok(body.length <= 4096);
});

test("/help explains the audits without one league's numbers", () => {
  const text = helpReply({ topic: "audits" }).embeds![0].description!;
  assert.match(text, /Each league sets its own numbers/);
  assert.doesNotMatch(text, /10-catch|80\/20/);
});
