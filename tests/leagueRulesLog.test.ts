// NCL's full preset (Nick, 2026-12-22): the cap window, the stat limits against the CPU, the transaction-log
// rules (cuts, trades, signings, names; listed only in the week first seen) and the written sections.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { auditGames, auditPlayers, describeRules, type AuditResult, type PlayerAuditExtras } from "../src/lib/league/audit";
import { parseRules, presetRules, RULE_PRESETS, type LeagueRules } from "../src/lib/league/rules";
import { NCL_SECTIONS } from "../src/lib/league/nclSections";
import { hasRenames, rookieNamePlayers } from "../src/lib/league/longSnapper";
import type { SupabaseClient } from "@supabase/supabase-js";
import { appendEvents, diffNames, type LeagueHistory, type Rename, type TxEvent, type TxWeek } from "../src/lib/league/history";
import { auditMessage, runAudit } from "../src/lib/discord/audit";
import { mergeHistory, recordGameUsers } from "../src/lib/league/build";
import type { LeagueData, Player, StatLine } from "../src/lib/league/types";
import { makePlayer, makeTeam } from "./fixtures/auditLeague";

const found = (r: AuditResult, rule: string) => r.findings.filter((f) => f.rule === rule);
const rulesFound = (r: AuditResult) => r.findings.map((f) => f.rule);
const change = (f: (r: LeagueRules) => void = () => {}) => { const r = presetRules("ncl"); r.roster.on = false; r.cap.on = false; r.positions.on = false; f(r); return r; };

test("CPU limits: user or CPU is as it was when the game was played", () => {
  // BBB's user has left since game 2: it was still user against user
  const left = cpuGames();
  left.teams[1].user = "";
  assert.ok(auditGames(left, gameRules()).findings.every((f) => !/Wk 2/.test(f.text)));
  // CCC has a user now: game 1 was still against the CPU
  const joined = cpuGames();
  joined.teams[2].user = "user-three";
  const r = auditGames(joined, gameRules());
  assert.equal(r.findings.length, 5);
  assert.ok(r.findings.every((f) => f.severity === "violation" && f.team === 1));
  // and his stats in it are still those of a CPU team
  assert.ok(r.findings.every((f) => f.players?.[0] !== 4));
});

test("CPU limits: a game with no record is judged on current owners, for review only", () => {
  const r = auditGames(cpuGames({ recorded: false }), gameRules());
  assert.equal(r.findings.length, 5);
  for (const f of r.findings) {
    assert.equal(f.severity, "review");
    assert.match(f.text, /user\/CPU taken from current owners/);
  }
  // limits on every game don't depend on who was a user, so nothing changes there
  const all = auditGames(cpuGames({ recorded: false }), gameRules((x) => { x.padding.playerCaps.scope = "all"; }));
  assert.ok(all.findings.every((f) => f.severity === "violation" && !/current owners/.test(f.text)));
});

test("who had a user is recorded when a sync first sees a game played", () => {
  const at = (final: boolean, users: [string, string], had?: { home: boolean; away: boolean }) => {
    const d = league(W3);
    d.teams[0].user = users[0];
    d.teams[2].user = users[1];
    d.games = [{ id: 1, stage: 1, week: 0, home: 1, away: 3, hs: 7, as: 3, final, simmed: false, gotw: false, ...(had ? { hadUser: had } : {}) }];
    return d;
  };
  const seen = (prev: LeagueData | null, next: LeagueData) => {
    const data = mergeHistory(prev, next);
    recordGameUsers(prev, data);
    return data.games[0].hadUser;
  };
  const first = { home: true, away: false };
  assert.deepEqual(seen(at(false, ["user-one", ""]), at(true, ["user-one", ""])), first);
  // kept by later syncs, whoever runs the teams by then
  assert.deepEqual(seen(at(true, ["user-one", ""], first), at(true, ["", "user-three"])), first);
  // nothing to go on: not played yet, played before this was recorded, the first sync, or a new year's reused id
  assert.equal(seen(at(false, ["user-one", ""]), at(false, ["user-one", ""])), undefined);
  assert.equal(seen(at(true, ["user-one", ""]), at(true, ["user-one", ""])), undefined);
  assert.equal(seen(null, at(true, ["user-one", ""])), undefined);
  const lastYear = at(true, ["user-one", ""], first);
  lastYear.season = { ...lastYear.season, year: 2028 };
  assert.equal(seen(lastYear, at(true, ["user-one", ""])), undefined);
});

// ---------- the league and its log ----------

const wk = (year: number, stage: number, week: number): TxWeek =>
  ({ year, stage, week, title: stage === 2 ? "Offseason" : stage === 0 ? `Preseason Week ${week + 1}` : `Week ${week + 1}` });
const league = (now: TxWeek, players: Player[] = []): LeagueData => ({
  version: 1, builtAt: "2030-01-01T00:00:00Z", pulledAt: when(now), // the latest sync
  season: { ...now, secsSinceAdvance: null }, weeks: [],
  teams: [makeTeam(1, "AAA", "user-one"), makeTeam(2, "BBB", "user-two"), makeTeam(3, "CCC", "")],
  players, games: [], lines: [], teamGames: [],
});

/** A sync time in the order of the league weeks: minute `n` of the week. */
const when = (w: TxWeek, n = 0) => new Date(Date.UTC(w.year, 0, 1) + (w.stage * 100 + w.week) * 86_400_000 + n * 60_000).toISOString();
function ev(p: number, kind: TxEvent["kind"], w: TxWeek, over: Partial<TxEvent> = {}, n = 0): TxEvent {
  const at = when(w, n);
  return { id: `${at}:${kind}:${p}`, kind, at, wk: w, p, name: `Player No${p}`, pos: "WR", age: 26, ovr: 70, dev: 0, ...over };
}
const cut = (p: number, w: TxWeek, over: Partial<TxEvent> = {}, n = 0) => ev(p, "released", w, { from: 1, to: 0, before: [4, 3, 1, 1, 1], ...over }, n);
const sign = (p: number, w: TxWeek, to = 1, n = 0, from = 0) => ev(p, "signed", w, { from, to }, n);
const trade = (p: number, w: TxWeek, from: number, to: number, n = 0) => ev(p, "trade", w, { from, to }, n);
const log = (events: TxEvent[], renames?: Rename[]): LeagueHistory => ({ version: 1, trackedSince: "2028-01-01T00:00:00Z", events, ...(renames ? { renames } : {}) });
const audit = (now: TxWeek, events: TxEvent[], f?: (r: LeagueRules) => void, extras?: PlayerAuditExtras, teamId?: number) =>
  auditPlayers(league(now), log(events), change(f), teamId, extras);

const W3 = wk(2029, 1, 2), W4 = wk(2029, 1, 3), W10 = wk(2029, 1, 9), W11 = wk(2029, 1, 10);
const PRE1 = wk(2029, 0, 0), PRE2 = wk(2029, 0, 1), OFF = wk(2029, 2, 0);

// ---------- cuts ----------

test("cuts: the offseason and preseason limit is 85 OVR or SS/XF", () => {
  for (const now of [OFF, PRE2]) {
    const r = audit(now, [cut(10, now, { ovr: 85 }), cut(11, now, { ovr: 70, dev: 2 }), cut(12, now, { ovr: 84, dev: 1 })]);
    assert.deepEqual(r.findings.map((f) => [f.severity, f.rule, f.players![0], f.once]), [
      ["review", "Cut needs permission", 10, true], ["review", "Cut needs permission", 11, true],
    ]);
    assert.match(r.findings[0].text, /cut Player No10 \(WR, 85 OVR, Normal\).*85\+ OVR or a Superstar \/ X-Factor needs permission/);
  }
});

test("cuts: Weeks 1-10 the limit is 80, after Week 10 every cut is listed", () => {
  const at = (w: TxWeek) => audit(w, [cut(10, w, { ovr: 80 }), cut(11, w, { ovr: 79 }), cut(12, w, { ovr: 60, dev: 3 })]).findings;
  assert.deepEqual(at(W10).map((f) => f.players![0]), [10, 12]);
  assert.match(at(W10)[0].text, /through Week 10, cutting a player at 80\+ OVR/);
  assert.deepEqual(at(W11).map((f) => f.players![0]), [10, 11, 12]);
  assert.match(at(W11)[1].text, /after Week 10 every cut needs permission/);
  assert.match(at(W11)[2].text, /can't be cut after Week 10/);
  assert.equal(at(wk(2029, 1, 20)).length, 3); // playoffs
});

test("cuts: only user teams, not an expired contract, and each part can be off", () => {
  const events = [cut(10, W3, { from: 3, ovr: 99 }), cut(11, W3, { ovr: 99, before: [4, 0, 1, 1, 1] }), cut(12, W3, { ovr: 99 })];
  assert.deepEqual(audit(W3, events).findings.map((f) => f.players![0]), [12]);
  assert.deepEqual(audit(W3, events, (r) => { r.cuts.season.on = false; }).findings, []);
  assert.deepEqual(audit(W3, events, (r) => { r.cuts.on = false; }).findings, []);
  assert.deepEqual(audit(W3, events, (r) => { r.cuts.season.ovr = 99; r.cuts.elite = false; }).findings.length, 1);
  assert.deepEqual(audit(W3, events, undefined, {}, 2).findings, []);
});

test("a log finding shows only in the week it was first seen, with an id that stays the same", () => {
  const events = [cut(10, W3, { ovr: 90 })];
  const first = audit(W3, events).findings;
  assert.equal(first.length, 1);
  assert.equal(first[0].id, `log:cut:${events[0].id}`);
  // a later sync of the same week, with more in the log
  assert.equal(audit(W3, [...events, sign(50, W3, 2, 5)]).findings[0].id, first[0].id);
  assert.deepEqual(audit(W4, events).findings, []);
  assert.deepEqual(audit(wk(2030, 1, 2), events).findings, []);
  // an imported move with no sync time is never "this week"
  assert.deepEqual(audit(W3, [{ ...events[0], at: null }]).findings, []);
});

test("the offseason's re-sign stage and free agency are kept apart", () => {
  const early = cut(10, OFF, { ovr: 90 }, 1);
  const opening = [cut(50, OFF, { from: 2 }, 2), sign(50, OFF, 3, 3)];
  assert.deepEqual(audit(OFF, [early]).findings.map((f) => f.players![0]), [10]);
  const late = cut(11, OFF, { ovr: 90 }, 4);
  assert.deepEqual(audit(OFF, [early, ...opening, late]).findings.map((f) => f.players![0]), [11]);
});

// ---------- trades ----------

test("trades: closed after Week 10, listed for each user team in it", () => {
  const events = [trade(10, W11, 1, 2), trade(11, W11, 2, 1)];
  const r = found(audit(W11, events), "Trade window");
  assert.deepEqual(r.map((f) => f.team).sort(), [1, 2]);
  assert.match(r.find((f) => f.team === 1)!.text, /traded with BBB in Week 11 \(sent Player No10 and got Player No11\)/);
  assert.equal(new Set(r.map((f) => f.id)).size, 2);
  for (const w of [W10, PRE1, OFF]) assert.deepEqual(audit(w, [trade(10, w, 1, 2)]).findings, []);
  assert.deepEqual(audit(wk(2029, 1, 12), events).findings, []);
  assert.deepEqual(audit(W11, events, (r2) => { r2.trades.window.on = false; }).findings, []);
});

test("trades: the sixth with a player in a season is over, picks-only trades don't count", () => {
  const five = [0, 1, 2, 3, 4].map((i) => trade(20 + i, wk(2029, 1, i), 1, 3));
  assert.deepEqual(found(audit(wk(2029, 1, 4), five), "Trades per season"), []);
  const sixth = [...five, trade(30, wk(2029, 1, 5), 3, 1)];
  const r = found(audit(wk(2029, 1, 5), sixth), "Trades per season");
  assert.equal(r.length, 1);
  assert.equal(r[0].team, 1);
  assert.match(r[0].text, /6th trade of the 2029 season, with CCC \(got Player No30\); limit 5/);
  assert.deepEqual(found(audit(wk(2029, 1, 6), sixth), "Trades per season"), []);
  // an imported deal with only picks in it
  const picks = ev(0, "trade", wk(2029, 1, 0), { from: 1, to: 3, deal: { teams: [1, 3], got: { "3": [{ pick: "2030 2nd" }], "1": [{ pick: "2030 3rd" }] } } }, 9);
  assert.equal(found(audit(wk(2029, 1, 4), [...five, picks]), "Trades per season").length, 0);
  // two players in one trade are one trade; last season's don't count
  const pair = [...five.slice(0, 4), trade(31, wk(2029, 1, 5), 1, 3), trade(32, wk(2029, 1, 5), 3, 1)];
  assert.equal(found(audit(wk(2029, 1, 5), pair), "Trades per season").length, 0);
  const old = [0, 1, 2, 3, 4].map((i) => trade(40 + i, wk(2028, 1, i), 1, 3));
  assert.equal(found(audit(wk(2029, 1, 5), [...old, trade(30, wk(2029, 1, 5), 3, 1)]), "Trades per season").length, 0);
});

/** The offseason right after the 2028 season (OFF is the one after 2029). */
const OFF28 = wk(2028, 2, 0);

test("trades: an offseason trade, re-sign stage included, counts toward the coming season", () => {
  const limit = (now: TxWeek, events: TxEvent[]) => found(audit(now, events), "Trades per season").filter((f) => f.team === 1);
  const five = [0, 1, 2, 3, 4].map((i) => trade(20 + i, wk(2028, 1, i), 1, 3));
  const early = trade(30, OFF28, 3, 1, 1); // no free-agent signing yet: the re-sign stage
  // five in 2028 and one after its Super Bowl isn't a sixth
  assert.deepEqual(limit(OFF28, [...five, early]), []);
  // it is the first of the 2029 season's five
  const next = [0, 1, 2, 3].map((i) => trade(40 + i, wk(2029, 1, i), 1, 3));
  assert.deepEqual(limit(wk(2029, 1, 3), [...five, early, ...next]), []);
  const sixth = limit(wk(2029, 1, 4), [...five, early, ...next, trade(44, wk(2029, 1, 4), 1, 3)]);
  assert.equal(sixth.length, 1);
  assert.match(sixth[0].text, /6th trade of the 2029 season/);
  // free agency in the same offseason is that same season
  const opening = [cut(50, OFF28, { from: 2 }, 2), sign(50, OFF28, 3, 3)];
  const later = [31, 32, 33, 34, 35].map((p, i) => trade(p, OFF28, 1, 3, 4 + i));
  const r = limit(OFF28, [early, ...opening, ...later]);
  assert.equal(r.length, 1);
  assert.match(r[0].text, /6th trade of the 2029 season, with CCC \(sent Player No35\)/);
});

test("trades: a trade seen at the re-sign stage isn't a trade window finding", () => {
  assert.deepEqual(audit(OFF28, [trade(10, OFF28, 1, 2)]).findings, []);
});

test("trades: a player traded for in the season just ended can be moved on after the Super Bowl", () => {
  const MOVED = "Traded-for player moved on";
  const got = trade(10, wk(2028, 1, 3), 2, 1);
  for (const gone of [trade(10, OFF28, 1, 3, 1), cut(10, OFF28, {}, 1)]) assert.deepEqual(found(audit(OFF28, [got, gone]), MOVED), []);
  // one traded for at the re-sign stage is the coming season's, through its regular season
  const early = trade(10, OFF28, 2, 1);
  const opening = [cut(50, OFF28, { from: 2 }, 1), sign(50, OFF28, 3, 2)];
  assert.equal(found(audit(OFF28, [early, ...opening, cut(10, OFF28, {}, 5)]), MOVED).length, 1);
  assert.equal(found(audit(W4, [early, trade(10, W4, 1, 3)]), MOVED).length, 1);
});

test("trades: no trading or cutting a player traded for that season", () => {
  const got = trade(10, W3, 2, 1);
  for (const gone of [trade(10, W4, 1, 3), cut(10, W4)]) {
    const r = found(audit(W4, [got, gone]), "Traded-for player moved on");
    assert.equal(r.length, 1);
    assert.match(r[0].text, /Player No10 \(WR\), who was traded for this season \(Week 3\)/);
    assert.deepEqual(found(audit(wk(2029, 1, 4), [got, gone]), "Traded-for player moved on"), []);
  }
  // signed, not traded for; or traded for last season
  assert.deepEqual(found(audit(W4, [sign(10, W3), cut(10, W4)]), "Traded-for player moved on"), []);
  assert.deepEqual(found(audit(W4, [trade(10, wk(2028, 1, 3), 2, 1), cut(10, W4)]), "Traded-for player moved on"), []);
  assert.deepEqual(found(audit(W4, [got, cut(10, W4)], (r) => { r.trades.noFlip.on = false; }), "Traded-for player moved on"), []);
});

/** AAA signs or trades for player 10 at `w`, after trading him to BBB in 2029 Week 3. */
const BACK = "Traded player back too soon";
const away = trade(10, W3, 1, 2);
const tradeBack = (w: TxWeek, between: TxEvent[] = [], extras?: PlayerAuditExtras, gave = away) =>
  found(audit(w, [gave, ...between, trade(10, w, 2, 1, 5)], undefined, extras), BACK);
/** The offseason's first free-agent signing: a player cut by BBB signs with CCC. */
const freeAgency = [cut(50, OFF, { from: 2 }, 1), sign(50, OFF, 3, 2)];

test("trades: no trading for a traded player until after the draft", () => {
  assert.equal(tradeBack(W4).length, 1);
  assert.match(tradeBack(W4)[0].text, /traded to get back Player No10 \(WR\), whom they traded away \(2029 Week 3\); not allowed until after the 2030 draft$/);
  assert.equal(tradeBack(OFF).length, 1); // offseason, no draft seen yet
  assert.equal(tradeBack(OFF, freeAgency).length, 1); // free agency doesn't lift a trade back
  assert.equal(tradeBack(OFF, [ev(99, "drafted", OFF, { to: 3 }, 1)]).length, 0);
  assert.equal(tradeBack(wk(2030, 0, 0)).length, 0);
  assert.equal(found(audit(W4, [away, trade(10, W4, 2, 3)]), BACK).length, 0);
  assert.equal(found(audit(W4, [away, trade(10, W4, 2, 1)], (r) => { r.trades.reacquire.on = false; }), BACK).length, 0);
});

test("trades: a future pick in the deal keeps the ban on until that draft", () => {
  const picks = { tradePicks: { [`${away.at}:1-2`]: { "1": ["2031 2nd round pick (via BBB)"] } } };
  const later = wk(2030, 1, 3);
  assert.equal(tradeBack(later).length, 0);
  assert.match(tradeBack(later, [], picks)[0].text, /not allowed until after the 2031 draft \(a pick for it was in that deal\)/);
  assert.equal(tradeBack(wk(2030, 2, 0), [], picks).length, 1);
  assert.equal(tradeBack(wk(2030, 2, 0), [ev(99, "drafted", wk(2030, 2, 0), { to: 3 }, 1)], picks).length, 0);
  assert.equal(tradeBack(wk(2031, 0, 0), [], picks).length, 0);
  // an imported deal carries its own picks
  const imported = trade(10, W3, 1, 2);
  imported.deal = { teams: [1, 2], got: { "1": [{ pick: "2031 1st" }], "2": [{ name: "Player No10" }] } };
  assert.equal(tradeBack(later, [], undefined, imported).length, 1);
});

test("trades: signing a traded-away player is only barred until offseason free agency", () => {
  const signs = (w: TxWeek, between: TxEvent[] = []) => found(audit(w, [away, ...between, sign(10, w, 1, 5)]), BACK);
  assert.match(signs(W4)[0].text, /signed Player No10 \(WR\), whom they traded away \(2029 Week 3\); not allowed until offseason free agency/);
  assert.equal(signs(OFF).length, 1); // the re-sign stage is still that season
  assert.equal(signs(OFF, freeAgency).length, 0);
  assert.equal(signs(wk(2030, 0, 0)).length, 0);
  assert.equal(found(audit(W4, [away, sign(10, W4, 3)]), BACK).length, 0);
});

test("trades: a player traded away at the re-sign stage can't be signed back that season", () => {
  const early = trade(10, OFF, 1, 2);
  const signs = (w: TxWeek, between: TxEvent[] = []) => found(audit(w, [early, ...between, sign(10, w, 1, 5)]), BACK);
  assert.equal(signs(OFF).length, 1);
  assert.equal(signs(OFF, freeAgency).length, 1);
  assert.equal(signs(wk(2030, 1, 3)).length, 1); // cut mid-season
  assert.equal(signs(wk(2030, 0, 0)).length, 1);
  // until that season's offseason free agency
  const next = wk(2030, 2, 0);
  assert.equal(signs(next, [...freeAgency, cut(51, next, { from: 2 }, 1), sign(51, next, 3, 2)]).length, 0);
});

test("trades: at most three 1st-round picks in one draft, from the recorded pick trades", () => {
  const now = W4;
  const move = (i: number, from: number, at = when(now, i)) => ({ id: `m${i}`, at, y: 2030, r: 1, from, to: 1, src: "manual" as const });
  const d = league(now);
  d.teams.push(makeTeam(4, "DDD", "user-four"));
  const run = (pickMoves: ReturnType<typeof move>[], season = now) =>
    found(auditPlayers({ ...d, season: { ...season, secsSinceAdvance: null } }, log([cut(50, W3, { from: 3 }), sign(51, now, 3, 9)]), change(), undefined, { pickMoves }), "1st-round pick limit");
  assert.deepEqual(run([move(1, 2), move(2, 3)]), []); // three: at the limit
  const r = run([move(1, 2), move(2, 3), move(3, 4)]);
  assert.equal(r.length, 1);
  assert.match(r[0].text, /holds 4 1st-round picks in the 2030 draft \(2030 1st, 2030 1st \(via BBB\), 2030 1st \(via CCC\), 2030 1st \(via DDD\)\); limit 3/);
  assert.equal(r[0].id, "log:firsts:2030:AAA");
  assert.equal(r[0].once, undefined);
  // a breach is listed for as long as it lasts, under the same id, whenever the picks were recorded
  assert.deepEqual(run([move(1, 2, when(W3, 1)), move(2, 3, when(W3, 1)), move(3, 4, when(W3, 0))]).map((f) => f.id), ["log:firsts:2030:AAA"]);
  // picks a synced trade carried (settings.tradePicks)
  const t = trade(10, now, 2, 1, 2);
  const tradePicks = { [`${t.at}:1-2`]: { "1": ["2030 1st round pick (via BBB)", "2030 1st round pick (via CCC)", "2030 1st round pick (via DDD)"] } };
  assert.equal(found(audit(now, [t], undefined, { tradePicks }), "1st-round pick limit").length, 0); // team 4 isn't in this league
  assert.equal(found(auditPlayers(d, log([t]), change(), undefined, { tradePicks }), "1st-round pick limit").length, 1);
  // picks typed into the trade after the week it happened in
  const later = { ...d, season: { ...W4, secsSinceAdvance: null }, pulledAt: when(W4) };
  const old = trade(10, W3, 2, 1, 2);
  const added = { [`${old.at}:1-2`]: tradePicks[`${t.at}:1-2`] };
  assert.equal(found(auditPlayers(later, log([old]), change(), undefined, { tradePicks: added }), "1st-round pick limit").length, 1);
});

// ---------- signings ----------

const RESIGNED = "Re-signed a cut player";

test("signings: re-signing a player whose contract ran out isn't re-signing a cut", () => {
  const expired = { before: [1, 0, 1, 1, 1] as TxEvent["before"] };
  for (const now of [OFF, W4]) {
    assert.deepEqual(found(audit(now, [cut(7, now, expired), sign(7, now, 1, 1)]), RESIGNED), []);
  }
  // a real cut before the deal ran out still counts
  assert.equal(found(audit(W4, [cut(7, W3), cut(7, W4, expired, 1), sign(7, W4, 1, 2)]), RESIGNED).length, 1);
});

test("signings: a player cut in the season can't come back that season", () => {
  const out = cut(10, W3);
  const r = found(audit(W4, [out, sign(10, W4)]), RESIGNED);
  assert.equal(r.length, 1);
  assert.equal(r[0].severity, "review");
  assert.match(r[0].text, /signed Player No10 \(WR\), whom they cut this season \(Week 3\)\. Allowed only under the injury exception/);
  assert.deepEqual(found(audit(W4, [out, sign(10, W4, 2)]), RESIGNED), []);
  assert.deepEqual(found(audit(wk(2030, 1, 3), [out, sign(10, wk(2030, 1, 3))]), RESIGNED), []);
  assert.deepEqual(found(audit(wk(2029, 1, 4), [out, sign(10, W4)]), RESIGNED), []);
  assert.deepEqual(found(audit(W4, [out, sign(10, W4)], (x) => { x.signings.resignCut.on = false; }), RESIGNED), []);
  // still that season at the re-sign stage, fair game from free agency
  assert.equal(found(audit(OFF, [out, sign(10, OFF, 1, 5)]), RESIGNED).length, 1);
  assert.equal(found(audit(OFF, [out, ...freeAgency, sign(10, OFF, 1, 5)]), RESIGNED).length, 0);
  const hurt = league(W4, [makePlayer(10, 1, "WR", [], { injury: 3 })]);
  assert.match(found(auditPlayers(hurt, log([out, sign(10, W4)]), change()), RESIGNED)[0].text, /he is injured now/);
});

test("signings: a player cut in the offseason can come back once the stage advances", () => {
  const early = cut(10, OFF, {}, 0);
  const same = found(audit(OFF, [early, sign(10, OFF, 1, 1)]), RESIGNED);
  assert.match(same[0].text, /cut in this same offseason stage; not allowed until the stage advances/);
  // cut at the re-sign stage, signed in free agency
  assert.deepEqual(found(audit(OFF, [early, ...freeAgency, sign(10, OFF, 1, 5)]), RESIGNED), []);
  // cut and signed both in free agency
  assert.equal(found(audit(OFF, [...freeAgency, cut(10, OFF, {}, 3), sign(10, OFF, 1, 5)]), RESIGNED).length, 1);
  // signed in the preseason
  assert.deepEqual(found(audit(wk(2030, 0, 0), [early, sign(10, wk(2030, 0, 0))]), RESIGNED), []);
});

test("signings: more than three Preseason Week 1 signings still on the roster after the week", () => {
  const RULE = "Preseason Week 1 signings";
  const four = [1, 2, 3, 4].map((i) => sign(60 + i, PRE1, 1, i));
  // the week itself only says when they're counted
  const during = audit(PRE1, four);
  assert.deepEqual(found(during, RULE), []);
  assert.ok(during.notes.some((n) => /counted once the week is over/.test(n)));
  assert.deepEqual(found(audit(PRE2, four.slice(0, 3)), RULE), []);
  const r = found(audit(PRE2, four), RULE);
  assert.equal(r.length, 1);
  assert.match(r[0].text, /4 free agents signed in Preseason Week 1 .*Player No61, Player No62, Player No63, Player No64\); limit 3/);
  assert.equal(r[0].id, "log:preseason:2029:AAA");
  // one cut in the week, or just before the advance (first seen by Week 2's first sync), doesn't count
  assert.deepEqual(found(audit(PRE2, [...four, cut(61, PRE1, {}, 9)]), RULE), []);
  assert.deepEqual(found(audit(PRE2, [...four, cut(61, PRE2, {}, 1)]), RULE), []);
  // cut later in Week 2, after the count
  assert.equal(found(audit(PRE2, [...four, sign(90, PRE2, 3, 1), cut(61, PRE2, {}, 2)]), RULE).length, 1);
  // a fifth signed to replace a cut one is still four
  assert.equal(found(audit(PRE2, [...four, sign(65, PRE1, 1, 6), cut(61, PRE1, {}, 9)]), RULE).length, 1);
  // off another team's practice squad isn't a free agent; Week 2 signings have no limit
  assert.deepEqual(found(audit(PRE2, [...four.slice(0, 3), sign(70, PRE1, 1, 9, 2)]), RULE), []);
  assert.deepEqual(found(audit(PRE2, [1, 2, 3, 4].map((i) => sign(60 + i, PRE2, 1, i))), RULE), []);
  assert.deepEqual(found(audit(wk(2029, 0, 2), four), RULE), []);
});

// ---------- names, skill points ----------

test("name changes are recorded between syncs and listed that week", () => {
  const born = "2000-01-01";
  const before = { ...league(W3, [makePlayer(1, 1, "QB", [], { born }), makePlayer(2, 1, "HB", [], { born })]), pulledAt: "a" };
  const after = { ...league(W3, [makePlayer(1, 1, "QB", [], { born, last: "Renamed" }), makePlayer(2, 1, "HB", [], { born: "1999-09-09", last: "SomeoneElse" })]), pulledAt: "b" };
  const renames = diffNames(before, after, when(W3));
  assert.deepEqual(renames, [{ id: `${when(W3)}:name:1`, at: when(W3), wk: W3, p: 1, from: "Player No1", to: "Player Renamed" }]);
  assert.deepEqual(diffNames(before, before, "x"), []);
  assert.deepEqual(diffNames(null, after, "x"), []);
  const h = log([], renames);
  assert.deepEqual(appendEvents(h, [cut(5, W3)]).renames, renames);
  const r = auditPlayers(after, h, change());
  assert.deepEqual(rulesFound(r), ["Name changed"]);
  assert.match(r.findings[0].text, /Player No1 is now Player Renamed \(QB\)/);
  assert.equal(r.findings[0].id, `log:${renames[0].id}`);
  assert.deepEqual(auditPlayers({ ...after, season: { ...W4, secsSinceAdvance: null } }, h, change()).findings, []);
  assert.deepEqual(auditPlayers(after, h, change((x) => { x.names.on = false; })).findings, []);
});

test("name changes: a rookie with a Rookie Name use is allowed; without one it's for an admin", () => {
  const renames: Rename[] = [{ id: "r1", at: when(W3), wk: W3, p: 1, from: "Old Name", to: "New Name" }];
  const run = (yearsPro: number, rookieName?: Set<number> | null) =>
    auditPlayers(league(W3, [makePlayer(1, 1, "QB", [], { yearsPro })]), log([], renames), change(), undefined, { rookieName });
  const ok = run(0, new Set([1]));
  assert.deepEqual(ok.findings, []);
  assert.ok(ok.notes.includes("Allowed by Rookie Name: Old Name → New Name."));
  for (const [uses, why] of [[new Set([2]), /no Rookie Name use found for him/], [null, /store records couldn't be read/]] as const) {
    const r = run(0, uses);
    assert.deepEqual(r.findings.map((f) => [f.severity, f.rule]), [["review", "Name changed"]]);
    assert.match(r.findings[0].text, why);
  }
  // the item is only for rookies
  assert.match(run(3, new Set([1])).findings[0].text, /only for rookies/);
});

test("reading Rookie Name uses goes to its own item, and a failed read is null", async () => {
  const asked: string[] = [];
  const query = (result: { data?: unknown[]; error?: { message: string } }) => {
    const q = {
      select: () => q, order: () => q,
      eq: (column: string, value: string) => { if (column === "item_key") asked.push(value); return q; },
      range: async () => ({ data: result.data ?? null, error: result.error ?? null }),
    };
    return q;
  };
  const db = (result: Parameters<typeof query>[0]) => ({ from: () => query(result) }) as unknown as SupabaseClient;
  assert.deepEqual([...(await rookieNamePlayers(db({ data: [{ status: "applied", details: { players: [{ id: "7" }] } }] }), "lg"))!], [7]);
  assert.deepEqual(asked, ["rookie_name", "rookie_name"]); // store and redemption uses
  const error = console.error;
  console.error = () => {};
  try { assert.equal(await rookieNamePlayers(db({ error: { message: "nope" } }), "lg"), null); } finally { console.error = error; }
  assert.ok(hasRenames(log([], [{ id: "r", at: "a", wk: W3, p: 1, from: "a", to: "b" }])) && !hasRenames(log([])) && !hasRenames(null));
});

test("skill points are only a note until the data has them; no log is said, never a crash", () => {
  const r = audit(W3, []);
  assert.ok(r.notes.some((n) => /Unspent skill points aren't checked \(needs data\)/.test(n)));
  const none = auditPlayers(league(W3), null, change());
  assert.ok(none.notes.some((n) => /transaction log isn't available/.test(n)));
  assert.deepEqual(none.findings, []);
  // settings that aren't what they should be
  const junk = auditPlayers(league(W3), log([]), change(), undefined, { pickMoves: "x" as never, tradePicks: 4 as never });
  assert.deepEqual(junk.findings, []);
  // a log that can't be read costs only its own checks
  const broken = auditPlayers(league(W3), log([null as never]), change((x) => { x.cap.on = true; x.cap.min = 1e9; }));
  assert.equal(found(broken, "Cap space").length, 2);
  assert.ok(broken.notes.some((n) => /transaction log couldn't be read/.test(n)));
  // classic says nothing about any of it
  assert.ok(!auditPlayers(league(W3), log([]), presetRules("classic")).notes.some((n) => /skill|Cuts|transaction log/i.test(n)));
});

// ---------- cap window ----------

test("the cap window: from the first regular-season game until the offseason", () => {
  const over = (now: TxWeek, f: (r: LeagueRules) => void = () => {}) => {
    const d = league(now);
    d.teams = [makeTeam(1, "AAA", "user-one", -1_000_000)];
    return auditPlayers(d, null, change((r) => { r.cap.on = true; r.cuts.on = r.trades.on = r.signings.on = r.names.on = r.skillPoints.on = false; f(r); }));
  };
  assert.equal(over(wk(2029, 1, 0)).findings.length, 1);
  assert.equal(over(wk(2029, 1, 21)).findings.length, 1);
  for (const w of [PRE1, OFF]) {
    assert.deepEqual(over(w).findings, []);
    assert.ok(over(w).notes.some((n) => /from the first regular-season game until the offseason/.test(n)));
    assert.equal(over(w, (r) => { r.cap.window.from = "always"; }).findings.length, 1);
  }
  const bad = parseRules({ cap: { window: { from: "preseason", until: "never" } } });
  assert.ok(!bad.ok && bad.errors.length === 2);
});

// ---------- stat limits against the CPU ----------

/** AAA (user) plays CCC (CPU) in game 1 and BBB (user) in game 2. */
function cpuGames(over: { simmed?: boolean | null; hs?: number; recorded?: boolean } = {}): LeagueData {
  const d = league(W3, [makePlayer(1, 1, "QB"), makePlayer(2, 1, "HB"), makePlayer(3, 1, "WR"), makePlayer(4, 3, "QB")]);
  const simmed = over.simmed === undefined ? false : over.simmed;
  d.games = [
    { id: 1, stage: 1, week: 0, home: 1, away: 3, hs: over.hs ?? 56, as: 60, final: true, simmed, gotw: false },
    { id: 2, stage: 1, week: 1, home: 2, away: 1, hs: 3, as: 55, final: true, simmed: false, gotw: false },
  ];
  if (over.recorded !== false) {
    d.games[0].hadUser = { home: true, away: false };
    d.games[1].hadUser = { home: true, away: true };
  }
  const line = (g: number): StatLine[] => [
    { g, p: 1, t: 1, pa: 30, py: 406, ptd: 6, pint: 1, rtd: 5, ry: 10, ra: 20 },
    { g, p: 2, t: 1, ra: 10, ry: 205, rtd: 3, rc: 2, rcy: 20, rctd: 2 },
    { g, p: 3, t: 1, rc: 5, rcy: 206, rctd: 4 },
  ];
  d.lines = [...line(1), ...line(2), { g: 1, p: 4, t: 3, py: 600 }];
  return d;
}
const gameRules = (f: (r: LeagueRules) => void = () => {}) =>
  change((r) => { r.games.playCall.on = r.games.catchGame.on = r.games.seasonCatch.on = r.games.tdSplit.on = false; f(r); });

test("CPU limits: only a user's played game against the CPU", () => {
  const r = auditGames(cpuGames(), gameRules());
  assert.deepEqual(r.findings.map((f) => [f.severity, f.rule, f.players?.[0] ?? f.team]), [
    ["violation", "Player game cap", 1], ["violation", "Player game cap", 1], // 406 yards, 6 passing TDs (a QB's rushing TDs aren't capped)
    ["violation", "Player game cap", 2], // 5 total TDs; 205 rushing yards is allowed
    ["violation", "Player game cap", 3], // 206 receiving yards; 4 TDs is allowed
    ["violation", "Team points cap", 1],
  ]);
  assert.match(r.findings[2].text, /5 total TDs \(RB\/WR\/TE\) in Wk 1 CCC @ AAA|5 total TDs \(RB\/WR\/TE\) in Wk 1 .* vs the CPU; limit 4/);
  assert.match(r.findings[4].text, /scored 56 in .* vs the CPU; limit 49/);
  assert.ok(r.notes.some((n) => /against the CPU: 1 played game checked/.test(n)));
  for (const simmed of [true, null]) assert.deepEqual(auditGames(cpuGames({ simmed }), gameRules()).findings, []);
  assert.ok(auditGames(cpuGames({ simmed: null }), gameRules()).notes.some((n) => /1 left out because it isn't known/.test(n)));
  assert.equal(found(auditGames(cpuGames({ hs: 49 }), gameRules()), "Team points cap").length, 0);
});

test('CPU limits: scope "all" also checks user games', () => {
  const r = auditGames(cpuGames(), gameRules((x) => { x.padding.playerCaps.scope = "all"; }));
  assert.equal(found(r, "Player game cap").length, 8);
  assert.deepEqual(found(r, "Team points cap").map((f) => [f.team, f.text.includes("CPU")]), [[1, false], [1, false]]);
  assert.deepEqual(auditGames(cpuGames(), gameRules((x) => { x.padding.playerCaps.on = false; })).findings, []);
});

// ---------- words ----------

test("describeRules words the new rules from the settings, within Discord's field limit", () => {
  const ncl = presetRules("ncl");
  const games = describeRules(ncl, "games").join("\n");
  assert.match(games, /a user playing the CPU \(played games only\), at most: 405 passing yards, 205 receiving yards/);
  assert.match(games, /scores at most 49/);
  const players = describeRules(ncl, "players").join("\n");
  assert.match(players, /cap space at least .*from the first regular-season game until the offseason/);
  assert.match(players, /85\+ OVR or SS\/XF in the offseason and preseason; 80\+ OVR or SS\/XF through Week 10; anyone after Week 10/);
  assert.match(players, /from the start of free agency through Week 10; 5 a season/);
  assert.match(players, /at most 3 from Preseason Week 1 still on the roster after it/);
  assert.match(players, /No player name changes/);
  ncl.trades.seasonLimit.max = 7;
  assert.match(describeRules(ncl, "players").join("\n"), /7 a season/);
});

test("/audit shows all the rules checked, within Discord's limits", () => {
  // a long findings list too, so the description is near its limit
  const events = Array.from({ length: 80 }, (_, i) => cut(100 + i, W3, { ovr: 90 }, i));
  const d = league(W3);
  for (const kind of ["abilities", "games", "players"] as const) {
    const embed = auditMessage(kind, runAudit(kind, d, log(events), { rules: presetRules("ncl") }), d, { url: () => "https://example.test", footer: { text: "x" } }).embeds![0];
    const fields = embed.fields!;
    assert.ok(fields.every((f) => f.value.length <= 1024), kind);
    const total = [embed.title, embed.description, embed.footer?.text, ...fields.flatMap((f) => [f.name, f.value])].join("").length;
    assert.ok(total <= 6000, `${kind}: ${total}`);
    const shown = fields.map((f) => f.value).join("\n");
    if (kind === "players") assert.match(shown, /No player name changes[\s\S]*Unspent skill points/);
  }
});

test("/audit puts the one-time items in their own labelled group", () => {
  const d = league(W3);
  const r = runAudit("players", d, log([cut(10, W3, { ovr: 90 })]), { rules: presetRules("ncl") });
  const body = auditMessage("players", r, d, { url: () => "https://example.test", footer: { text: "x" } }).embeds![0].description!;
  assert.match(body, /1 to review/);
  assert.ok(body.indexOf("This week's transactions (listed once") < body.indexOf("Cut needs permission"));
  assert.doesNotMatch(body, /To review \(an admin checks\)/);
});

// ---------- the preset and its sections ----------

test("the NCL preset holds a section for every topic, with no nicknames", () => {
  assert.deepEqual(presetRules("ncl").sections, NCL_SECTIONS);
  assert.equal(NCL_SECTIONS.length, 29);
  assert.equal(new Set(NCL_SECTIONS.map((s) => s.title)).size, 29);
  const p = parseRules(JSON.parse(JSON.stringify(presetRules("ncl"))));
  assert.ok(p.ok && !p.note);
  const all = JSON.stringify(NCL_SECTIONS);
  assert.doesNotMatch(all, /<#|<@|\d{15,}|\(The [^)]*Rule\)|\b\w+ Rule\)/);
  assert.ok(NCL_SECTIONS.every((s) => s.body.trim() && s.body.length <= 8000));
  // every section has its rule text, not a placeholder
  assert.doesNotMatch(all, /to be added|^Covers |"Covers /i);
  const body = (title: string) => NCL_SECTIONS.find((s) => s.title === title)!.body;
  for (const [title, text] of [
    ["General Settings and Playbooks", /48 hour advance[\s\S]*Very Strong/], ["Switching and Swapping Teams", /only 1 switch/],
    ["Communication and Scheduling", /before 24 hours remain/], ["Streaming", /game-streams channel/], ["Disconnections", /Never hit Concede/],
    ["Offense Gameplay", /At most 3 no-huddle plays/], ["Offensive Play Calling", /10-yard line/], ["Defense", /Rush at least 3/],
    ["4th Down Rules", /1 freebie per game/], ["Chew Clock", /below 0:10/], ["Stat Padding and Breakouts", /unsim behaviour/],
    ["Cuts and Waivers", /without going through waivers[\s\S]*team logo/], ["Trading", /in any one draft[\s\S]*Conditional trades/], ["Punishments", /play an admin/],
    ["Special Teams", /1 fake field goal, PAT or punt/], ["Mercy Rule", /you must kneel/], ["Playing the CPU", /CPU command/],
    ["Roster and Salary Cap", /free agency stage 1 is skipped/], ["Cutting and Re-signing", /in-season injury/],
    ["Position Changes", /official depth chart/], ["Abilities", /with no cost or rules/], ["Scouts and Coordinators", /\+6 speed perk/],
    ["Skill Points", /sitting on upgrades/], ["Tickets", /Canadian clean week/],
  ] as const) assert.match(body(title), text, title);
});

test("relaxed and strict have none of the CPU limits or log rules", () => {
  for (const r of [RULE_PRESETS.relaxed, RULE_PRESETS.strict]) {
    assert.ok(!r.cuts.on && !r.trades.on && !r.signings.on && !r.names.on && !r.skillPoints.on);
    assert.equal(r.cap.window.from, "always");
    assert.equal(r.padding.playerCaps.scope, "all");
    assert.equal(r.padding.playerCaps.teamPoints, null);
  }
});

test("a saved NCL document from before these rules picks them up from its preset", () => {
  const p = parseRules({ preset: "ncl", cap: { on: true, min: 0 }, padding: { playerCaps: { on: false } } });
  assert.ok(p.ok);
  assert.ok(p.rules.cuts.on && p.rules.trades.on && p.rules.signings.on && p.rules.names.on);
  assert.equal(p.rules.cap.window.from, "regular");
  assert.equal(p.rules.padding.playerCaps.on, false);
  const bad = parseRules({ cuts: { season: { ovr: 200 } }, trades: { seasonLimit: { max: -1 } }, skillPoints: { limits: [{ week: 2 }] }, padding: { playerCaps: { scope: "cpu" } } });
  assert.ok(!bad.ok && bad.errors.length >= 4);
});

test("the NCL update script adds the new preset's parts and says whether it did", () => {
  const sql = readFileSync("supabase/scripts/update_ncl_rules_2.sql", "utf8").replace(/\r\n/g, "\n");
  assert.deepEqual(JSON.parse(sql.split("$new$")[1]), RULE_PRESETS.ncl);
  const old = JSON.parse(sql.split("$old$")[1]);
  assert.deepEqual(old.sections.map((s: { title: string }) => s.title), ["Depth Chart/Formation Sub Rules", "Bulking Diet Plan", "Long Snapper School"]);
  // the three earlier sections are still in the preset, word for word
  for (const s of old.sections) assert.deepEqual(NCL_SECTIONS.find((x) => x.title === s.title), s);
  assert.equal(old.playerCaps.on, false);
  assert.match(sql, /where slug = 'ncl'/);
  assert.match(sql, /'UPDATED: /);
  assert.match(sql, /'NOT UPDATED: /);
});
