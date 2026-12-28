// The No Miss streak bonus (src/lib/activityPayouts/streak.ts): who gets it, across the past-seasons sheet, the seasons the tracker
// kept and every way a person can change between them; that it goes out in the one season payment, once; and that a streak that
// can't be told holds the line instead of paying a guess. A made-up league (fixtures/payoutWorld.ts); no network, no database.
import { test } from "node:test";
import assert from "node:assert/strict";
import { getPayouts, postPayouts } from "../src/lib/activityPayouts/api";
import { oneAtATime, parseStreak, streakBonus, streakCfgOf, toMark, type PayoutRow } from "../src/lib/activityPayouts/rules";
import { keepSeason, noteByes, type ActivityState, type SheetRow } from "../src/lib/discord/activity";
import type { LeagueData } from "../src/lib/league/types";
import { settingsOnNewTeamIds } from "../worker/renumber";
import { league, member, state, team, world } from "./fixtures/payoutWorld";

const ON = { activityStreakBonus: { on: true } };
const WEEKS = Array.from({ length: 18 }, (_, i) => i);
const ALL = (1 << 18) - 1;

/** One team's side of a season: its user, the weeks (0-based) he has a game (default: all 18), and those he missed. */
type Side = { u: string; weeks?: number[]; miss?: number[] };
/** A season the tracker counted, every week wrapped up. */
function counted(sides: Record<number, Side | Side[]>, season = 2027): ActivityState {
  return state(WEEKS.map((w) => {
    const rec: Record<number, [string, "P" | "M"]> = {};
    for (const [t, list] of Object.entries(sides)) {
      for (const s of [list].flat()) if ((s.weeks ?? WEEKS).includes(w)) rec[Number(t)] = [s.u, s.miss?.includes(w) ? "M" : "P"];
    }
    return rec;
  }), season);
}
/** The past-seasons sheet: column 0 is 2026 (Season 1). */
function withSheet(st: ActivityState, rows: SheetRow[], seasons = ["Season 1"]): ActivityState {
  st.seed = { seasons, gamesPerSeason: 17, rows };
  return st;
}
const row = (name: string, teamAbbr: string, misses: number[], more: Partial<SheetRow> = {}): SheetRow => ({ name, team: teamAbbr, ea: name, misses, ...more });
/** Both of the fixture's users clean in Season 1 (2026). */
const CLEAN_S1 = () => [row("Alpha", "AAA", [0]), row("Bravo", "BBB", [0])];
const clean2027 = () => counted({ 1: { u: "Alpha" }, 2: { u: "Bravo" } });
const base = (o: Parameters<typeof world>[0] = {}) => world({ settings: ON, st: withSheet(clean2027(), CLEAN_S1()), ...o });
const figures = (r: PayoutRow) => [r.streak, r.bonus, r.payout];
const UNKNOWN = /No Miss streak can't be worked out/;

/** What a run does when the league year moves on: the season is kept and the next one's games start. */
function roll(st: ActivityState, next: ActivityState, d: LeagueData = league({ year: next.season, stage: 1 })): ActivityState {
  noteByes(st, d); // a run in the new season must not replace the old season's byes
  assert.equal(keepSeason(st, d), true);
  return Object.assign(st, { season: next.season, start: next.start, games: next.games, wrapped: next.wrapped });
}

/** A schedule: each team in `byes` plays every week but its bye. */
function schedule(byes: Record<number, number>, over: Partial<LeagueData["season"]> = {}, teams?: ReturnType<typeof team>[]): LeagueData {
  const d = league(over, teams);
  d.games = Object.entries(byes).flatMap(([t, bye]) => WEEKS.filter((w) => w !== bye)
    .map((w) => ({ id: Number(t) * 1000 + w, stage: 1, week: w, home: Number(t), away: 99, hs: 1, as: 0, final: true, simmed: false, gotw: false })));
  return d;
}

// ---------- the rules ----------

test("streak: the highest tier reached only, 4 or more pays the 4 amount, off pays nothing", () => {
  const c = streakCfgOf(ON, "tst");
  assert.deepEqual([0, 1, 2, 3, 4, 5, 9].map((n) => streakBonus(n, c)), [0, 0, 10_000, 25_000, 50_000, 50_000, 50_000]);
  assert.equal(streakBonus(4, { ...c, on: false }), 0);
});

// a
test("two full No Miss seasons in a row: 10,000 on top of the second season's payout, in one payment", async () => {
  const x = base();
  const r = await x.row("Alpha");
  assert.deepEqual(figures(r), [2, 10_000, 110_000]);
  assert.equal((await x.pay("alpha", 100_000)).status, 409, "the figure without the bonus is stale");
  const paid = await x.pay("alpha", 110_000);
  assert.deepEqual([paid.status, paid.body.result], [200, "paid"]);
  assert.deepEqual(x.w.calls.map((c) => c.amount), [110_000], "one send, not two");
  assert.deepEqual(x.w.rows.map((p) => [p.amount, p.misses, p.base, p.per_miss]), [[110_000, 0, 100_000, 15_000]]);
  assert.deepEqual([...figures(await x.row("Alpha")), (await x.row("Alpha")).paid], [2, 10_000, 110_000, 110_000]);
});

// b
test("a miss in either season: no bonus", async () => {
  const x = base({ st: withSheet(counted({ 1: { u: "Alpha" }, 2: { u: "Bravo", miss: [4] } }), [row("Alpha", "AAA", [1]), row("Bravo", "BBB", [0])]) });
  assert.deepEqual(figures(await x.row("Alpha")), [1, 0, 100_000]);
  assert.match((await x.row("Alpha")).streakWhy, /1 miss in 2026/);
  assert.deepEqual(figures(await x.row("Bravo")), [0, 0, 85_000]);
});

test("a playoff miss spoils the season too", async () => {
  const st = withSheet(clean2027(), CLEAN_S1());
  st.games.po = { wk: "1:19", how: "forced", by: { 1: { u: "Alpha", s: "M" } } };
  st.wrapped.push("1:19");
  assert.deepEqual(figures(await base({ st }).row("Alpha")), [0, 0, 85_000]);
});

// c
test("a season joined partway doesn't count, and neither does one before joining", async () => {
  // Alpha: 12 of Season 1's games. Bravo: not on the sheet at all (joined at Season 2's start)
  const x = base({ st: withSheet(clean2027(), [row("Alpha", "AAA", [0], { games: [12] })]) });
  assert.deepEqual(figures(await x.row("Alpha")), [1, 0, 100_000]);
  assert.match((await x.row("Alpha")).streakWhy, /not a full season in 2026/);
  assert.deepEqual(figures(await x.row("Bravo")), [1, 0, 100_000]);
  assert.match((await x.row("Bravo")).streakWhy, /not in the league in 2026/);
  // and a season joined at Week 6, however clean, starts no streak
  const late = base({ st: withSheet(counted({ 1: { u: "Alpha", weeks: WEEKS.slice(5) }, 2: { u: "Bravo" } }), CLEAN_S1()) });
  const r = await late.row("Alpha");
  // no schedule in this league to say which week was a bye: the line is held rather than guessed
  assert.deepEqual([r.canPay, r.bonus], [false, 0]);
  assert.match(r.held, /Week 1 of 2027/);
  const known = base({ st: late.w.st, d: schedule({ 1: 9, 2: 9 }) });
  assert.deepEqual(figures(await known.row("Alpha")), [0, 0, 100_000]);
  assert.match((await known.row("Alpha")).streakWhy, /not a full season in 2027 \(no game counted in Week 1\)/);
});

test("a bye week is not a gap", async () => {
  const st = withSheet(counted({ 1: { u: "Alpha", weeks: WEEKS.filter((w) => w !== 6) }, 2: { u: "Bravo", weeks: WEEKS.filter((w) => w !== 9) } }), CLEAN_S1());
  const x = base({ st, d: schedule({ 1: 6, 2: 9 }) });
  assert.deepEqual(figures(await x.row("Alpha")), [2, 10_000, 110_000]);
  assert.deepEqual(figures(await x.row("Bravo")), [2, 10_000, 110_000]);
});

// d
test("a team handed over mid-season: the new user's season isn't full, and the old user is gone", async () => {
  // Old ran AAA for Weeks 1-7, Alpha from Week 8
  const st = withSheet(counted({ 1: [{ u: "Old", weeks: WEEKS.slice(0, 7) }, { u: "Alpha", weeks: WEEKS.slice(7) }], 2: { u: "Bravo" } }), [row("Old", "AAA", [0]), row("Bravo", "BBB", [0])]);
  st.seed!.handoffs = [{ team: "AAA", year: 2027, week: 7, before: "Old" }];
  const x = base({ st, d: schedule({ 1: 8, 2: 9 }) });
  const alpha = await x.row("Alpha"), old = await x.row("Old");
  assert.deepEqual(figures(alpha), [0, 0, 100_000]);
  assert.match(alpha.streakWhy, /not a full season in 2027/);
  assert.deepEqual([old.status, old.canPay], ["left", false]);
  assert.equal(x.w.calls.length, 0);
});

// e
test("a gamertag change marked 'Now plays as' keeps the streak", async () => {
  // Season 1 and Season 2 under "Alpha"; renamed to "Neo" before being paid
  const x = base({ d: league({}, [team(1, "AAA", "Neo"), team(2, "BBB", "Bravo")]), members: [member(1, "neo"), member(2, "bravo")] });
  assert.deepEqual([(await x.row("Alpha")).status, (await x.row("Alpha")).canPay], ["left", false]);
  assert.equal((await postPayouts("tst", { op: "here", season: 2027, key: "alpha", on: true, tag: "neo" }, x.deps)).status, 200);
  const r = await x.row("Alpha");
  assert.deepEqual([...figures(r), r.canPay], [2, 10_000, 110_000, true]);
  // the next season runs under the new gamertag: the mark still joins the two
  roll(x.w.st, counted({ 1: { u: "Neo" }, 2: { u: "Bravo" } }, 2028));
  x.w.d = league({ year: 2028 }, [team(1, "AAA", "Neo"), team(2, "BBB", "Bravo")]);
  assert.deepEqual(figures(await x.row("Neo", 2028)), [3, 25_000, 125_000]);
});

test("two accounts under one Discord: seasons combine, clean only if every team that season was", async () => {
  const both = { ...member(1, "alpha"), tags: ["alpha", "alpha2"] };
  // Season 1 as alpha2 (the old account); this season half as Alpha, half as Alpha2 on another team
  const sides = (miss: number[]) => ({ 1: { u: "Alpha", weeks: WEEKS.slice(0, 9) }, 3: { u: "Alpha2", weeks: WEEKS.slice(9), miss }, 2: { u: "Bravo" } });
  const teams = [team(1, "AAA", "Alpha"), team(2, "BBB", "Bravo"), team(3, "CCC", "")];
  const sheet = [row("Alpha2", "CCC", [0]), row("Bravo", "BBB", [0])];
  const x = base({ st: withSheet(counted(sides([])), sheet), members: [both, member(2, "bravo")], d: league({}, teams) });
  const rows = (await x.view()).rows;
  assert.equal(rows.length, 2, "one line for both accounts");
  assert.deepEqual(figures(rows.find((r) => r.name !== "Bravo")!), [2, 10_000, 110_000]);
  const spoiled = base({ st: withSheet(counted(sides([12])), sheet), members: [both, member(2, "bravo")], d: league({}, teams) });
  assert.deepEqual(figures((await spoiled.view()).rows.find((r) => r.name !== "Bravo")!), [0, 0, 85_000]);
});

// f
test("left or marked left: the streak changes nothing about not being paid", async () => {
  const gone = base({ d: league({}, [team(1, "AAA", "Someone"), team(2, "BBB", "Bravo")]) });
  const r = await gone.row("Alpha");
  assert.deepEqual([r.status, r.canPay], ["left", false]);
  assert.equal((await gone.pay("alpha", 110_000)).status, 409);
  const marked = base();
  await postPayouts("tst", { op: "left", season: 2027, key: "alpha", on: true }, marked.deps);
  assert.equal((await marked.pay("alpha", 110_000)).status, 409);
  assert.equal(gone.w.calls.length + marked.w.calls.length, 0);
});

// g
test("three, four and five in a row: 25,000, then 50,000, never added together", async () => {
  const both = (season: number) => counted({ 1: { u: "Alpha" }, 2: { u: "Bravo" } }, season);
  const st = withSheet(both(2028), [row("Alpha", "AAA", [0, 0]), row("Bravo", "BBB", [1, 0])], ["Season 1", "Season 2"]);
  const x = base({ st, d: league({ year: 2028 }) });
  assert.deepEqual(figures(await x.row("Alpha", 2028)), [3, 25_000, 125_000]);
  assert.deepEqual(figures(await x.row("Bravo", 2028)), [2, 10_000, 110_000], "a miss two seasons back ends it");
  roll(st, both(2029));
  x.w.d = league({ year: 2029 });
  assert.deepEqual(figures(await x.row("Alpha", 2029)), [4, 50_000, 150_000]);
  assert.deepEqual(figures(await x.row("Alpha", 2028)), [3, 25_000, 125_000], "the earlier season's line stays its own");
  roll(st, both(2030));
  x.w.d = league({ year: 2030 });
  assert.deepEqual([(await x.row("Alpha", 2030)).bonus, (await x.row("Alpha", 2030)).payout], [50_000, 150_000]);
});

test("a season out of the league breaks the streak", async () => {
  const st = counted({ 1: { u: "Alpha" }, 2: { u: "Bravo" } });
  roll(st, counted({ 2: { u: "Bravo" } }, 2028));
  roll(st, counted({ 1: { u: "Alpha" }, 2: { u: "Bravo" } }, 2029));
  const x = base({ st: withSheet(st, CLEAN_S1()), d: league({ year: 2029 }) });
  assert.deepEqual(figures(await x.row("Alpha", 2029)), [1, 0, 100_000]);
  assert.match((await x.row("Alpha", 2029)).streakWhy, /not in the league in 2028/);
  assert.deepEqual(figures(await x.row("Bravo", 2029)), [4, 50_000, 150_000]);
});

// h
test("misses or the streak changing between the look and the Pay: the old figure is refused", async () => {
  const x = base();
  await x.view();
  x.w.st.games["103"].by["1"].s = "M"; // a late wrap-up
  assert.equal((await x.pay("alpha", 110_000)).status, 409);
  x.w.st.games["103"].by["1"].s = "P";
  x.w.st.seed!.rows[0].misses = [2]; // an admin corrects the past-seasons sheet
  assert.equal((await x.pay("alpha", 110_000)).status, 409);
  assert.equal(x.w.calls.length, 0);
  assert.equal((await x.pay("alpha", 100_000)).status, 200);
});

// i
test("Pay all and marking by hand, one user or the season, include the bonus", async () => {
  const x = base();
  const due = (await x.view()).rows.filter((r) => r.canPay);
  await oneAtATime(due, async (r) => (await x.pay(r.key, r.payout)).body as { result?: string });
  assert.deepEqual(x.w.calls.map((c) => c.amount), [110_000, 110_000]);
  const one = base();
  assert.equal((await one.mark("alpha", 100_000)).status, 409);
  assert.equal((await one.mark("alpha", 110_000)).status, 200);
  const rest = (await one.view()).rows.filter((r) => r.canMark);
  await oneAtATime(rest, async (r) => (await one.mark(r.key, toMark(r))).body as { result?: string });
  assert.deepEqual(one.w.rows.map((p) => [p.source, p.amount]), [["manual", 110_000], ["manual", 110_000]]);
  assert.equal(one.w.calls.length, 0);
});

test("a paid line is never sent again when the streak, the amounts or the switch change later", async () => {
  const x = base();
  await x.pay("alpha", 110_000);
  const same = async (what: string) => {
    const r = await x.row("Alpha");
    assert.deepEqual([r.status, r.bonus, r.payout, r.difference, r.canPayDifference, r.canMark], ["paid", 10_000, 110_000, 0, false, false], what);
  };
  x.w.st.seed!.rows[0].misses = [3];
  await same("the sheet was corrected down");
  assert.match((await x.row("Alpha")).note, /Paid with a 10,000 streak bonus; the counts now give 0/);
  x.w.st.seed!.rows[0].misses = [0];
  x.w.settings = { activityStreakBonus: { on: true, two: 40_000 } };
  await same("the amount was raised");
  assert.match((await x.row("Alpha")).note, /now gives 40,000 \(paid with 10,000\): the difference isn't sent/);
  x.w.settings = { activityStreakBonus: { on: false } };
  await same("the bonus was turned off");
  assert.equal(x.w.calls.length, 1);
});

test("paid without a bonus, then qualifying: nothing more is sent for the streak", async () => {
  const x = base({ st: withSheet(clean2027(), [row("Alpha", "AAA", [1]), row("Bravo", "BBB", [0])]) });
  await x.pay("alpha", 100_000);
  x.w.st.seed!.rows[0].misses = [0];
  const r = await x.row("Alpha");
  assert.deepEqual([r.bonus, r.payout, r.difference, r.canPayDifference], [0, 100_000, 0, false]);
  assert.match(r.note, /now gives 10,000 \(paid with 0\)/);
});

test("a corrected miss after payment owes the base difference only; the paid bonus stays", async () => {
  // paid clean with the bonus, then a miss is added: shown as paid too much, nothing taken back
  const x = base();
  await x.pay("alpha", 110_000);
  x.w.st.games["100"].by["1"].s = "M";
  assert.deepEqual([(await x.row("Alpha")).payout, (await x.row("Alpha")).difference], [95_000, -15_000]);
  // paid with a miss (no bonus), then the miss is taken off: 15,000 owed, not 25,000
  const y = base({ st: withSheet(counted({ 1: { u: "Alpha", miss: [0] }, 2: { u: "Bravo" } }), CLEAN_S1()) });
  await y.pay("alpha", 85_000);
  y.w.st.games["100"].by["1"].s = "P";
  const r = await y.row("Alpha");
  assert.deepEqual([r.difference, r.canPayDifference], [15_000, true]);
  assert.equal((await y.pay("alpha", 15_000, "difference")).status, 200);
  const after = await y.row("Alpha");
  assert.deepEqual([after.bonus, after.paid, after.difference], [0, 100_000, 0]);
  assert.deepEqual(y.w.calls.map((c) => c.amount), [85_000, 15_000]);
});

test("a refused or unanswered send with a bonus: one amount, retried or marked, never doubled", async () => {
  for (const error of ["UnbelievaBoat 403: no access", "UnbelievaBoat 404: Unknown user"]) {
    const x = base();
    x.w.answer = async () => ({ ok: false, id: 1, error });
    await x.pay("alpha", 110_000);
    assert.equal((await x.row("Alpha")).status, "failed");
    x.w.answer = async () => ({ ok: true, id: 2 });
    await x.pay("alpha", 110_000);
    const r = await x.row("Alpha");
    assert.deepEqual([r.status, r.paid, r.bonus], ["paid", 110_000, 10_000]);
  }
  const x = base();
  x.w.answer = async () => ({ ok: false, id: 1, error: "The operation was aborted due to timeout" });
  await x.pay("alpha", 110_000);
  const stuck = await x.row("Alpha");
  assert.deepEqual([stuck.status, stuck.pending], ["paying", 110_000]);
  x.w.st.seed!.rows[0].misses = [1]; // the streak changes while it waits: the pending amount is what was sent
  assert.equal((await postPayouts("tst", { op: "resolve", season: 2027, id: stuck.recordId, as: "paid" }, x.deps)).status, 200);
  const done = await x.row("Alpha");
  assert.deepEqual([done.status, done.paid, done.bonus, done.difference], ["paid", 110_000, 10_000, 0]);
  assert.equal(x.w.calls.length, 1);
});

// j
test("the amounts are editable, 0 included; anything else is refused", async () => {
  const x = base();
  const save = (body: Record<string, unknown>) => postPayouts("tst", { op: "streak", on: true, two: "10000", three: "25000", four: "50000", ...body }, x.deps);
  assert.equal((await save({ two: "7000" })).status, 200);
  assert.deepEqual(figures(await x.row("Alpha")), [2, 7_000, 107_000]);
  assert.equal((await save({ two: 0 })).status, 200);
  assert.deepEqual(figures(await x.row("Alpha")), [2, 0, 100_000]);
  for (const bad of [{ two: "" }, { two: "1.5" }, { three: -1 }, { four: 20_000_000 }, { four: null }, { on: "yes" }]) {
    assert.equal((await save(bad)).status, 400, JSON.stringify(bad));
  }
  assert.equal(parseStreak(true, "1", "2", "x"), null);
  x.w.admin = false;
  assert.equal((await save({})).status, 403);
});

test("on for NCL unless turned off; off for other leagues unless turned on", async () => {
  assert.equal(streakCfgOf({}, "ncl").on, true);
  assert.equal(streakCfgOf({}, "eml27").on, false);
  assert.equal(streakCfgOf({ activityStreakBonus: { on: false } }, "ncl").on, false);
  assert.deepEqual(streakCfgOf({ activityStreakBonus: { two: -5, three: 1 } }, "tst"), { on: false, two: 10_000, three: 1, four: 50_000 });
  const x = base({ settings: {} });
  const off = await x.view();
  assert.equal(off.streak.on, false);
  assert.deepEqual(off.rows.map((r) => [r.streak, r.bonus, r.payout, r.held]), [[null, 0, 100_000, ""], [null, 0, 100_000, ""]]);
  const ncl = (await getPayouts("ncl", null, x.deps)).body as { streak: { on: boolean }; rows: PayoutRow[] };
  assert.deepEqual([ncl.streak.on, ncl.rows[0].bonus], [true, 10_000]);
});

// k
test("before the season is over the projected bonus shows, over the weeks wrapped up so far", async () => {
  const st = withSheet(clean2027(), CLEAN_S1());
  for (const w of WEEKS.slice(6)) delete st.games[String(100 + w)];
  st.wrapped = st.wrapped.slice(0, 6);
  const x = base({ st, d: league({ stage: 1, week: 6 }) });
  const r = await x.row("Alpha");
  assert.deepEqual([r.status, ...figures(r)], ["projected", 2, 10_000, 110_000]);
});

// l
test("a season with no week-by-week record holds the line, and only where it changes the bonus", async () => {
  const st = counted({ 1: { u: "Alpha" }, 2: { u: "Bravo", miss: [3] } });
  roll(st, counted({ 1: { u: "Alpha" }, 2: { u: "Bravo" } }, 2028));
  delete st.historyWeeks; // closed before weeks were kept
  const x = base({ st: withSheet(st, CLEAN_S1()), d: league({ year: 2028 }) });
  const alpha = await x.row("Alpha", 2028), bravo = await x.row("Bravo", 2028);
  assert.deepEqual([alpha.status, alpha.canPay, alpha.canMark, alpha.bonus, alpha.payout, alpha.streak], ["unpaid", false, false, 0, 100_000, null]);
  assert.match(alpha.held, /no week-by-week record of 2027/);
  // Bravo missed in 2027: certainly 1 in a row, whatever else
  assert.deepEqual([bravo.canPay, bravo.held, ...figures(bravo)], [true, "", 1, 0, 100_000]);
  const refused = await x.pay("alpha", 100_000, "pay", 2028);
  assert.equal(refused.body.result, "skipped");
  assert.match(String(refused.body.error), UNKNOWN);
  assert.match(String((await x.mark("alpha", 100_000, 2028)).body.error), UNKNOWN);
  // Pay all goes past the held line to the rest
  const due = (await x.view(2028)).rows.filter((r) => r.canPay);
  await oneAtATime(due, async (r) => (await x.pay(r.key, r.payout, "pay", 2028)).body as { result?: string });
  assert.deepEqual(x.w.calls.map((c) => c.discordId), ["discord-2"]);
  // turning the bonus off is the way to pay without it
  x.w.settings = { activityStreakBonus: { on: false } };
  assert.equal((await x.pay("alpha", 100_000, "pay", 2028)).status, 200);
});

test("tracking that started after Week 1 can't tell a full season", async () => {
  const st = withSheet(clean2027(), CLEAN_S1());
  for (const w of [0, 1]) delete st.games[String(100 + w)];
  st.wrapped = st.wrapped.slice(2);
  st.start = "1:2";
  const r = await base({ st }).row("Alpha");
  assert.equal(r.canPay, false);
  assert.match(r.held, /Week 1 of 2027 wasn't counted/);
});

test("a year with neither sheet nor tracking holds the line; before the league's first data it just isn't counted", async () => {
  // the sheet covers 2026, tracking starts at 2028: 2027 is a hole
  const st = withSheet(counted({ 1: { u: "Alpha" }, 2: { u: "Bravo" } }, 2028), CLEAN_S1());
  const r = await base({ st, d: league({ year: 2028 }) }).row("Alpha", 2028);
  assert.match(r.held, /no activity on record for 2027/);
  // no sheet at all: the first tracked season is the first of the streak
  const none = base({ st: counted({ 1: { u: "Alpha" }, 2: { u: "Bravo" } }, 2028), d: league({ year: 2028 }) });
  assert.deepEqual(figures(await none.row("Alpha", 2028)), [1, 0, 100_000]);
});

test("an unlinked sheet row on their team holds the line; linked, it counts", async () => {
  const st = withSheet(clean2027(), [row("Al", "AAA", [0], { ea: null }), row("Bravo", "BBB", [0])]);
  const x = base({ st });
  assert.match((await x.row("Alpha")).held, /the AAA row for 2026 on the past-seasons sheet has no gamertag/);
  st.seed!.rows[0].ea = "Alpha";
  assert.equal((await base({ st }).view()).rows[0].bonus, 10_000);
});

test("a team name that passed to another account isn't taken for one person", async () => {
  const st = clean2027();
  st.seed = { seasons: [], gamesPerSeason: 17, rows: [], teamNames: { AAA: "Lee" } };
  roll(st, counted({ 1: { u: "Other" }, 2: { u: "Bravo" } }, 2028), league({ year: 2028 }, [team(1, "AAA", "Alpha"), team(2, "BBB", "Bravo")]));
  st.historyTags = { "2027": { "name:lee": ["alpha"] } };
  const x = base({ st, d: league({ year: 2028 }, [team(1, "AAA", "Other"), team(2, "BBB", "Bravo")]), members: [member(1, "other"), member(2, "bravo")] });
  const r = await x.row("Lee", 2028);
  assert.equal(r.canPay, false);
  assert.match(r.held, /another account played under their name in 2027/);
});

test("history that can't be read costs the bonus only: a user with misses is still paid", async () => {
  const st = withSheet(counted({ 1: { u: "Alpha", miss: [1] }, 2: { u: "Bravo" } }), CLEAN_S1());
  // a damaged record only the streak reads
  st.history = { "2026": { alpha: [17, 0], bravo: [17, 0] } };
  st.historyWeeks = { "2026": { counted: ALL, users: null as never } };
  const x = base({ st });
  const alpha = await x.row("Alpha"), bravo = await x.row("Bravo");
  assert.deepEqual([alpha.canPay, ...figures(alpha)], [true, 0, 0, 85_000]);
  assert.equal(bravo.canPay, false);
  assert.match(bravo.held, /the streak history couldn't be read/);
  assert.equal((await x.pay("alpha", 85_000)).status, 200);
});

// ---------- the orders around a rollover ----------

test("sync, then the rollover: the byes noted in the season survive the new schedule", async () => {
  const st = counted({ 1: { u: "Alpha", weeks: WEEKS.filter((w) => w !== 6) }, 2: { u: "Bravo", weeks: WEEKS.filter((w) => w !== 9) } });
  noteByes(st, schedule({ 1: 6, 2: 9 }));
  const next = schedule({ 1: 3, 2: 4 }, { year: 2028, stage: 1 });
  noteByes(st, next);
  assert.deepEqual(st.byes, { year: 2027, teams: { 1: 1 << 6, 2: 1 << 9 } });
  roll(st, counted({ 1: { u: "Alpha" }, 2: { u: "Bravo" } }, 2028), next);
  assert.deepEqual(st.historyWeeks!["2027"], { counted: ALL, users: { alpha: [ALL, 0], bravo: [ALL, 0] } });
  const x = base({ st: withSheet(st, CLEAN_S1()), d: next });
  assert.deepEqual(figures(await x.row("Alpha", 2027)), [2, 10_000, 110_000]);
});

test("the rollover with no byes ever noted: the bye week is unknown, not a missed season", async () => {
  const st = counted({ 1: { u: "Alpha", weeks: WEEKS.filter((w) => w !== 6) }, 2: { u: "Bravo" } });
  roll(st, counted({ 1: { u: "Alpha" }, 2: { u: "Bravo" } }, 2028), schedule({ 1: 3, 2: 4 }, { year: 2028, stage: 1 }));
  const x = base({ st: withSheet(st, CLEAN_S1()), d: league({ year: 2028, stage: 1 }) });
  assert.match((await x.row("Alpha", 2027)).held, /Week 7 of 2027/);
  assert.equal((await x.row("Bravo", 2027)).bonus, 10_000);
});

test("a schedule that isn't whole gives no byes", () => {
  const st = clean2027();
  const d = schedule({ 1: 6 });
  d.games = d.games.slice(0, 10);
  noteByes(st, d);
  assert.equal(st.byes, undefined);
});

test("a side an admin set to 'doesn't count' doesn't cut the season short", async () => {
  const st = withSheet(clean2027(), CLEAN_S1());
  delete st.games["104"].by["1"];
  st.admin = { fixes: [{ game: "104", year: 2027, team: "AAA", s: "none", at: "t", by: "Commish" }] };
  assert.deepEqual(figures(await base({ st, d: schedule({ 1: 8, 2: 9 }) }).row("Alpha")), [2, 10_000, 110_000]);
  delete st.admin;
  assert.match((await base({ st, d: schedule({ 1: 8, 2: 9 }) }).row("Alpha")).streakWhy, /Week 5/);
});

test("an EA team renumbering moves the noted byes with the games", () => {
  const st = clean2027();
  st.byes = { year: 2027, teams: { 1: 64 } };
  const out = settingsOnNewTeamIds({ activity: st }, new Map([[1, 501]]))!;
  assert.deepEqual((out.activity as ActivityState).byes, { year: 2027, teams: { 501: 64 } });
});
