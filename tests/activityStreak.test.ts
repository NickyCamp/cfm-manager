// The No Miss streak bonus (src/lib/activityPayouts/streak.ts): who gets it, across the past-seasons sheet, the seasons the tracker
// kept and every way a person can change between them; that it goes out in the one season payment, once; and that a streak that
// can't be told leaves the bonus pending (never a guess, never holding the rest), to be topped up once it can. A made-up league (fixtures/payoutWorld.ts); no network, no database.
import { test } from "node:test";
import assert from "node:assert/strict";
import { getPayouts, HAS_LEFT, postPayouts } from "../src/lib/activityPayouts/api";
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
const STILL_PENDING = /No Miss bonus is still pending/;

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

type X = ReturnType<typeof world>;
const topUp = (x: X, key = "alpha", expect = 10_000, season = 2027) => postPayouts("tst", { op: "pay", season, key, kind: "bonus", expect }, x.deps);
/** Every way the site can ask for money for a paid line, none of which may send any. */
async function refusesAll(x: X, what: string) {
  const sent = x.w.calls.length;
  for (const [kind, expect] of [["pay", 110_000], ["pay", 100_000], ["difference", 10_000], ["difference", 30_000], ["bonus", 10_000], ["bonus", 30_000]] as const) {
    assert.equal((await postPayouts("tst", { op: "pay", season: 2027, key: "alpha", kind, expect }, x.deps)).status, 409, `${what}: ${kind} ${expect}`);
  }
  assert.equal(x.w.calls.length, sent, what);
}
/** A line paid while its streak couldn't be told (an unlinked sheet row), then settled by linking the row. */
async function paidPending(o: Parameters<typeof world>[0] = {}) {
  const st = withSheet(clean2027(), [row("Alpha", "AAA", [0], { ea: null }), row("Bravo", "BBB", [0])]);
  const x = base({ st, ...o });
  assert.equal((await x.pay("alpha", 100_000)).status, 200);
  return { ...x, settle: () => { x.w.st.seed!.rows[0].ea = "Alpha"; } };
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
  // no schedule in this league to say which week was a bye: the bonus is pending rather than guessed, the rest payable
  assert.deepEqual([r.canPay, r.bonus, r.payout], [true, 0, 100_000]);
  assert.match(r.bonusPending, /Week 1 of 2027/);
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
  assert.equal(alpha.bonusPending, "", "a recorded handoff: the old user is known to be someone else");
  assert.deepEqual([old.status, old.canPay], ["left", false]);
  assert.equal((await x.pay("alpha", 100_000)).status, 200);
  assert.equal((await x.pay("old", old.payout)).status, 409);
  assert.deepEqual(x.w.calls.map((c) => [c.discordId, c.amount]), [["discord-1", 100_000]]);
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
    assert.deepEqual([r.status, r.bonus, r.payout, r.difference, r.topUp, r.canPayDifference, r.canTopUp, r.canMark, r.canMarkTopUp], ["paid", 10_000, 110_000, 0, 0, false, false, false, false], what);
    await refusesAll(x, what);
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

test("paid with no bonus, then qualifying (a fixed game): topped up on its own, once", async () => {
  // EA showed Alpha's team as a CPU in Week 5: nothing was counted for him, so no full season
  const st = withSheet(clean2027(), CLEAN_S1());
  delete st.games["104"].by["1"];
  const x = base({ st, d: schedule({ 1: 8, 2: 9 }) });
  assert.match((await x.row("Alpha")).streakWhy, /Week 5/);
  await x.pay("alpha", 100_000);
  x.w.st.games["104"].by["1"] = { u: "Alpha", s: "P" }; // Admin → Activity → Fix one game
  const r = await x.row("Alpha");
  assert.deepEqual([r.status, r.bonus, r.payout, r.difference, r.topUp, r.canTopUp, r.canPay, r.canPayDifference], ["paid", 0, 100_000, 0, 10_000, true, false, false]);
  assert.equal(x.w.calls.length, 1, "nothing is sent on its own");
  assert.equal((await topUp(x)).status, 200);
  assert.equal((await topUp(x)).status, 409);
  assert.deepEqual(x.w.calls.map((c) => c.amount), [100_000, 10_000]);
  const after = await x.row("Alpha");
  assert.deepEqual([after.bonus, after.paid, after.payout, after.difference, after.topUp], [10_000, 110_000, 110_000, 0, 0]);
});

test("a corrected miss after payment: the base difference and the bonus are separate, in either order", async () => {
  // paid clean with the bonus, then a miss is added: shown as paid too much, nothing taken back
  const x = base();
  await x.pay("alpha", 110_000);
  x.w.st.games["100"].by["1"].s = "M";
  assert.deepEqual([(await x.row("Alpha")).payout, (await x.row("Alpha")).difference], [95_000, -15_000]);
  // paid with a miss (no bonus), then the miss is taken off: 15,000 base difference, and the 10,000 bonus by itself
  for (const order of [["difference", "bonus"], ["bonus", "difference"]] as const) {
    const y = base({ st: withSheet(counted({ 1: { u: "Alpha", miss: [0] }, 2: { u: "Bravo" } }), CLEAN_S1()) });
    await y.pay("alpha", 85_000);
    y.w.st.games["100"].by["1"].s = "P";
    const r = await y.row("Alpha");
    assert.deepEqual([r.difference, r.canPayDifference, r.topUp, r.canTopUp], [15_000, true, 10_000, true]);
    for (const kind of order) {
      const out = kind === "difference" ? await y.pay("alpha", 15_000, "difference") : await topUp(y);
      assert.equal(out.status, 200, `${order[0]} first: ${kind}`);
    }
    const after = await y.row("Alpha");
    assert.deepEqual([after.bonus, after.paid, after.payout, after.difference, after.topUp], [10_000, 110_000, 110_000, 0, 0], `${order[0]} first`);
    assert.equal(y.w.calls.length, 3);
  }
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
  for (const as of ["paid", "failed"] as const) {
    const x = base();
    x.w.answer = async () => ({ ok: false, id: 1, error: "The operation was aborted due to timeout" });
    await x.pay("alpha", 110_000);
    const stuck = await x.row("Alpha");
    assert.deepEqual([stuck.status, stuck.pending], ["paying", 110_000]);
    assert.equal((await x.pay("alpha", 110_000)).status, 409, "Pay while it's stuck");
    assert.equal((await topUp(x)).status, 409);
    assert.equal(x.w.calls.length, 1);
    if (as === "paid") x.w.st.seed!.rows[0].misses = [1]; // the streak changes while it waits: the pending amount is what was sent
    assert.equal((await postPayouts("tst", { op: "resolve", season: 2027, id: stuck.recordId, as }, x.deps)).status, 200);
    if (as === "paid") {
      const done = await x.row("Alpha");
      assert.deepEqual([done.status, done.paid, done.bonus, done.difference], ["paid", 110_000, 10_000, 0]);
      assert.equal(x.w.calls.length, 1);
    } else {
      x.w.answer = async () => ({ ok: true, id: 2 });
      assert.equal((await x.pay("alpha", 110_000)).status, 200);
      assert.equal((await x.pay("alpha", 110_000)).status, 409);
      assert.deepEqual(x.w.calls.map((c) => c.amount), [110_000, 110_000], "the failed try and one retry");
    }
  }
});

test("sent but not recorded: pressing Pay again sends nothing", async () => {
  const x = base();
  const db = x.deps.db;
  x.deps.db = { ...db, update: async (l, id, match, patch) => (patch.status === "paid" ? { ok: false, taken: false } : db.update(l, id, match, patch)) };
  const out = await x.pay("alpha", 110_000);
  assert.equal(out.body.result, "unsure");
  assert.match(String(out.body.error), /couldn't be recorded/);
  assert.equal((await x.row("Alpha")).status, "paying");
  assert.equal((await x.pay("alpha", 110_000)).status, 409);
  assert.equal(x.w.calls.length, 1);
});

// ---------- topping up a pending bonus ----------

test("pending, paid without it, settled, topped up: one send of exactly the bonus", async () => {
  const x = await paidPending();
  const before = await x.row("Alpha");
  assert.deepEqual([before.status, before.paid, before.bonus, before.topUp, before.canTopUp], ["paid", 100_000, 0, 0, false]);
  assert.match(before.bonusPending, /has no gamertag|relink the gamertag/);
  const early = await topUp(x);
  assert.equal(early.status, 409);
  assert.match(String(early.body.error), STILL_PENDING);
  x.settle();
  const due = await x.row("Alpha");
  assert.deepEqual([due.bonusPending, due.topUp, due.canTopUp, due.canPay, due.canPayDifference, due.canMark, due.difference], ["", 10_000, true, false, false, false, 0]);
  assert.equal((await topUp(x, "alpha", 25_000)).status, 409, "a stale figure");
  const both = await Promise.all([topUp(x), topUp(x)]);
  assert.deepEqual(both.map((r) => r.status).sort(), [200, 409]);
  assert.equal((await topUp(x)).status, 409);
  assert.deepEqual(x.w.calls.map((c) => c.amount), [100_000, 10_000]);
  assert.deepEqual(x.w.rows.map((p) => [p.status, p.amount, p.misses]), [["paid", 110_000, 0]]);
  const done = await x.row("Alpha");
  assert.deepEqual([done.bonus, done.paid, done.payout, done.topUp, done.difference], [10_000, 110_000, 110_000, 0, 0]);
});

test("a top-up refused or unanswered keeps what was paid, and goes through once", async () => {
  const x = await paidPending();
  x.settle();
  x.w.answer = async () => ({ ok: false, id: 8, error: "UnbelievaBoat 403: no access" });
  await topUp(x);
  let r = await x.row("Alpha");
  assert.deepEqual([r.status, r.paid, r.topUp, r.canTopUp], ["paid", 100_000, 10_000, true]);
  x.w.answer = async () => ({ ok: false, id: 9, error: "fetch failed" });
  await topUp(x);
  r = await x.row("Alpha");
  assert.deepEqual([r.status, r.paid, r.pending, r.canTopUp], ["paying", 100_000, 10_000, false]);
  assert.equal((await topUp(x)).status, 409);
  assert.equal((await postPayouts("tst", { op: "resolve", season: 2027, id: r.recordId, as: "paid" }, x.deps)).status, 200);
  r = await x.row("Alpha");
  assert.deepEqual([r.status, r.paid, r.bonus, r.topUp, r.difference], ["paid", 110_000, 10_000, 0, 0]);
  assert.equal(x.w.calls.length, 3, "the base, the refused try and the unanswered one");
});

test("no top-up while the base payment is still waiting", async () => {
  const x = base();
  x.w.answer = async () => ({ ok: false, id: 1, error: "fetch failed" });
  x.w.st.seed!.rows[0].ea = null;
  await x.pay("alpha", 100_000);
  x.w.st.seed!.rows[0].ea = "Alpha";
  const r = await x.row("Alpha");
  assert.deepEqual([r.status, r.topUp, r.canTopUp], ["paying", 0, false]);
  const out = await topUp(x);
  assert.equal(out.status, 409);
  assert.match(String(out.body.error), /already waiting/);
  assert.equal(x.w.calls.length, 1);
});

test("a top-up is only for someone still here, on the account that was paid; otherwise it can be recorded by hand, once", async () => {
  const gone = await paidPending();
  gone.settle();
  gone.w.d = league({}, [team(1, "AAA", "Someone"), team(2, "BBB", "Bravo")]);
  const left = await topUp(gone);
  assert.equal(left.status, 409);
  assert.equal(left.body.error, HAS_LEFT);
  assert.equal(gone.w.calls.length, 1);

  const other = await paidPending();
  other.settle();
  other.w.rows[0].discord_user_id = "discord-9";
  const r = await other.row("Alpha");
  assert.deepEqual([r.topUp, r.canTopUp, r.canMarkTopUp, r.canMark], [10_000, false, true, false]);
  assert.match(r.note, /send the streak bonus by hand/);
  assert.equal((await topUp(other)).status, 409);
  const byHand = () => postPayouts("tst", { op: "mark", season: 2027, key: "alpha", expect: 10_000, kind: "bonus" }, other.deps);
  assert.equal((await byHand()).status, 200);
  assert.equal((await byHand()).status, 409);
  assert.deepEqual(other.w.rows.map((p) => [p.amount, p.misses, p.paid_by]), [[110_000, 0, "Commish (bonus by hand)"]]);
  assert.equal(other.w.calls.length, 1);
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
  assert.deepEqual(off.rows.map((r) => [r.streak, r.bonus, r.payout, r.bonusPending]), [[null, 0, 100_000, ""], [null, 0, 100_000, ""]]);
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
test("a season with no week-by-week record leaves the bonus pending, and only where it changes it", async () => {
  const st = counted({ 1: { u: "Alpha" }, 2: { u: "Bravo", miss: [3] } });
  roll(st, counted({ 1: { u: "Alpha" }, 2: { u: "Bravo" } }, 2028));
  delete st.historyWeeks; // closed before weeks were kept
  const x = base({ st: withSheet(st, CLEAN_S1()), d: league({ year: 2028 }) });
  const alpha = await x.row("Alpha", 2028), bravo = await x.row("Bravo", 2028);
  assert.deepEqual([alpha.status, alpha.canPay, alpha.canMark, alpha.bonus, alpha.payout, alpha.streak], ["unpaid", true, true, 0, 100_000, null]);
  assert.match(alpha.bonusPending, /no week-by-week record of 2027/);
  // Bravo missed in 2027: certainly 1 in a row, whatever else
  assert.deepEqual([bravo.canPay, bravo.bonusPending, ...figures(bravo)], [true, "", 1, 0, 100_000]);
  // Pay all pays both their base; the answer says what wasn't in it
  const due = (await x.view(2028)).rows.filter((r) => r.canPay);
  const said: string[] = [];
  await oneAtATime(due, async (r) => { const b = (await x.pay(r.key, r.payout, "pay", 2028)).body as { result?: string; text?: string }; said.push(b.text || ""); return b; });
  assert.deepEqual(x.w.calls.map((c) => c.amount), [100_000, 100_000]);
  assert.equal(said.filter((t) => STILL_PENDING.test(t)).length, 1);
});

test("tracking that started after Week 1 can't tell a full season", async () => {
  const st = withSheet(clean2027(), CLEAN_S1());
  for (const w of [0, 1]) delete st.games[String(100 + w)];
  st.wrapped = st.wrapped.slice(2);
  st.start = "1:2";
  const r = await base({ st }).row("Alpha");
  assert.deepEqual([r.canPay, r.payout], [true, 100_000]);
  assert.match(r.bonusPending, /Week 1 of 2027 wasn't counted/);
});

test("a year with neither sheet nor tracking is pending; before the league's first data it just isn't counted", async () => {
  // the sheet covers 2026, tracking starts at 2028: 2027 is a hole
  const st = withSheet(counted({ 1: { u: "Alpha" }, 2: { u: "Bravo" } }, 2028), CLEAN_S1());
  const r = await base({ st, d: league({ year: 2028 }) }).row("Alpha", 2028);
  assert.match(r.bonusPending, /no activity on record for 2027/);
  // no sheet at all: the first tracked season is the first of the streak
  const none = base({ st: counted({ 1: { u: "Alpha" }, 2: { u: "Bravo" } }, 2028), d: league({ year: 2028 }) });
  assert.deepEqual(figures(await none.row("Alpha", 2028)), [1, 0, 100_000]);
});

test("a sheet that adds seasons together can't say which were No Miss", async () => {
  const st = withSheet(counted({ 1: { u: "Alpha" }, 2: { u: "Bravo" } }, 2028), CLEAN_S1(), ["Seasons 1-2"]);
  st.seed!.count = 2;
  assert.match((await base({ st, d: league({ year: 2028 }) }).row("Alpha", 2028)).bonusPending, /adds 2027 together with other seasons/);
});

test("a year both on the sheet and kept by the tracker goes by the tracker", async () => {
  for (const [sheetMisses, tracked, streak] of [[3, [] as number[], 3], [0, [4], 1]] as const) {
    const st = counted({ 1: { u: "Alpha", miss: [...tracked] }, 2: { u: "Bravo" } });
    roll(st, counted({ 1: { u: "Alpha" }, 2: { u: "Bravo" } }, 2028));
    const x = base({ st: withSheet(st, [row("Alpha", "AAA", [0, sheetMisses]), row("Bravo", "BBB", [0, 0])], ["Season 1", "Season 2"]), d: league({ year: 2028 }) });
    assert.equal((await x.row("Alpha", 2028)).streak, streak, `sheet ${sheetMisses} misses, tracker ${tracked.length}`);
  }
});

test("pending only when a length it could be pays differently, whatever order the amounts are in", async () => {
  // 2028 clean, 2027 and 2026 unknown-or-not: a sheet with no gamertag for Alpha's team, so 2 to 3 in a row for 2027 open
  const st = () => withSheet(counted({ 1: { u: "Alpha" }, 2: { u: "Bravo" } }, 2029), [row("Al", "AAA", [0, 0, 0], { ea: null }), row("Bravo", "BBB", [0, 0, 0])], ["Season 1", "Season 2", "Season 3"]);
  const with_ = (two: number, three: number, four: number) => base({ st: st(), d: league({ year: 2029 }), settings: { activityStreakBonus: { on: true, two, three, four } } });
  // 1 to 4 in a row: 0 is one of them, so pending unless every amount is 0
  assert.ok((await with_(10_000, 10_000, 10_000).row("Alpha", 2029)).bonusPending);
  assert.deepEqual([(await with_(0, 0, 0).row("Alpha", 2029)).bonusPending, (await with_(0, 0, 0).row("Alpha", 2029)).bonus], ["", 0]);
  // 2 to 4 in a row (Alpha tracked in 2028 and 2029): the ends agree, the middle doesn't
  const from2 = (two: number, three: number, four: number) => {
    const t = counted({ 1: { u: "Alpha" }, 2: { u: "Bravo" } }, 2028);
    roll(t, counted({ 1: { u: "Alpha" }, 2: { u: "Bravo" } }, 2029));
    withSheet(t, [row("Al", "AAA", [0, 0], { ea: null }), row("Bravo", "BBB", [0, 0])], ["Season 1", "Season 2"]);
    return base({ st: t, d: league({ year: 2029 }), settings: { activityStreakBonus: { on: true, two, three, four } } });
  };
  const odd = await from2(50_000, 25_000, 50_000).row("Alpha", 2029);
  assert.deepEqual([odd.bonus, Boolean(odd.bonusPending)], [0, true]);
  const flat = await from2(50_000, 50_000, 50_000).row("Alpha", 2029);
  assert.deepEqual([flat.bonus, flat.bonusPending], [50_000, ""]);
});

test("history that can't be read leaves every bonus pending, logs why, and the base is still paid", async (t) => {
  const logged = t.mock.method(console, "error", () => {});
  const st = withSheet(counted({ 1: { u: "Alpha", miss: [1] }, 2: { u: "Bravo" } }), CLEAN_S1());
  // a damaged record only the streak reads
  st.history = { "2026": { alpha: [17, 0], bravo: [17, 0] } };
  st.historyWeeks = { "2026": { counted: ALL, users: null as never } };
  const x = base({ st });
  for (const name of ["Alpha", "Bravo"]) {
    const r = await x.row(name);
    assert.deepEqual([r.canPay, r.bonus], [true, 0], name);
    // Alpha missed a game this season: certainly no bonus, so nothing is pending for him
    if (name === "Alpha") assert.equal(r.bonusPending, "");
    else assert.match(r.bonusPending, /the streak history couldn't be read/);
  }
  assert.equal((await x.pay("alpha", 85_000)).status, 200);
  const [message, detail] = logged.mock.calls.at(-1)!.arguments as [string, string];
  assert.match(message, /tst, 2027 season/);
  assert.match(detail, /TypeError[\s\S]*\n\s+at /);
});

// ---------- a bonus paid outside the site ----------

const bonusByHand = (x: X, expect: number, season = 2027, key = "alpha") => postPayouts("tst", { op: "mark", season, key, expect, kind: "bonus" }, x.deps);
/** A second paid record for Alpha's season, as two accounts paid apart and joined since would leave. */
function twoRecords(x: X, first: number, second: number) {
  x.w.rows[0].amount = first;
  x.w.rows.push({ ...structuredClone(x.w.rows[0]), id: "p9", user_key: "alpha-old", user_name: "Alpha-old", discord_user_id: "discord-7", amount: second });
}

test("a bonus owed across two records: shown, never sent, recorded once by hand on the first", async () => {
  for (const [first, second] of [[100_000, 100_000], [60_000, 30_000]]) { // the second pair: both short of a season's figure
    const x = await paidPending();
    twoRecords(x, first, second);
    x.settle();
    const r = await x.row("Alpha");
    assert.deepEqual([r.topUp, r.canTopUp, r.canMarkTopUp, r.canEnterBonus], [10_000, false, true, false], `${first} + ${second}`);
    assert.match(r.note, /Paid in two records/);
    assert.equal((await topUp(x)).status, 409);
    const both = await Promise.all([bonusByHand(x, 10_000), bonusByHand(x, 10_000)]);
    assert.deepEqual(both.map((b) => b.status).sort(), [200, 409]);
    assert.equal((await bonusByHand(x, 10_000)).status, 409);
    assert.deepEqual(x.w.rows.map((p) => p.amount), [first + 10_000, second]);
    const after = await x.row("Alpha");
    assert.deepEqual([after.bonus, after.topUp, after.canTopUp, after.canMarkTopUp, after.paid], [10_000, 0, false, false, first + second + 10_000]);
    x.w.settings = { activityStreakBonus: { on: true, two: 40_000 } };
    assert.equal((await x.row("Alpha")).topUp, 0, "an amount recorded from a known streak isn't reopened");
    assert.equal(x.w.calls.length, 1);
  }
});

/** Each way a paid line can be left with a bonus that can't be told. */
const PENDING: [string, RegExp, number, () => Promise<X>][] = [
  ["no week-by-week record", /no week-by-week record of 2027/, 2028, async () => {
    const st = counted({ 1: { u: "Alpha" }, 2: { u: "Bravo" } });
    roll(st, counted({ 1: { u: "Alpha" }, 2: { u: "Bravo" } }, 2028));
    delete st.historyWeeks;
    return base({ st: withSheet(st, CLEAN_S1()), d: league({ year: 2028 }) });
  }],
  ["a week never counted", /Week 1 of 2027 wasn't counted/, 2027, async () => {
    const st = withSheet(clean2027(), CLEAN_S1());
    delete st.games["100"];
    st.wrapped = st.wrapped.slice(1);
    st.start = "1:1";
    return base({ st });
  }],
  ["an unprovable name in a tracked year", /which account played under their name in 2027/, 2028, async () => {
    const st = clean2027();
    st.seed = { seasons: [], gamesPerSeason: 17, rows: [], teamNames: { AAA: "Lee" } };
    roll(st, counted({ 1: { u: "Alpha" }, 2: { u: "Bravo" } }, 2028), onAAA("Alpha", { year: 2028 }));
    st.historyTags = { "2027": { "name:lee": [] } };
    return base({ st, d: onAAA("Alpha", { year: 2028 }) });
  }],
  ["an unlinked sheet row", /isn't linked to their gamertag|has no gamertag|relink the gamertag/, 2027, async () =>
    base({ st: withSheet(clean2027(), [row("Alpha", "AAA", [0], { ea: null }), row("Bravo", "BBB", [0])]) })],
];

for (const [what, why, season, make] of PENDING) {
  test(`${what}: the tier amount paid outside is recorded once on the paid line`, async () => {
    const x = await make();
    const find = async () => (await x.view(season)).rows.find((r) => r.key === "alpha" || r.key === "name:lee")!;
    const before = await find();
    assert.match(before.bonusPending, why);
    assert.equal(before.canEnterBonus, false, "the season payout is recorded first");
    assert.equal((await bonusByHand(x, 10_000, season, before.key)).status, 409);
    assert.equal((await x.pay(before.key, before.payout, "pay", season)).status, 200);
    const paid = await find();
    assert.deepEqual([paid.canEnterBonus, paid.canTopUp, paid.canMarkTopUp], [true, false, false]);
    for (const wrong of [0, 5_000, 60_000, 100_000]) assert.equal((await bonusByHand(x, wrong, season, paid.key)).status, 400, String(wrong));
    const both = await Promise.all([bonusByHand(x, 25_000, season, paid.key), bonusByHand(x, 25_000, season, paid.key)]);
    assert.deepEqual(both.map((b) => b.status).sort(), [200, 409]);
    assert.equal((await bonusByHand(x, 10_000, season, paid.key)).status, 409);
    const after = await find();
    assert.deepEqual([after.bonus, after.paid, after.bonusPending, after.canEnterBonus, after.topUp], [25_000, 125_000, "", false, 0]);
    assert.equal(x.w.rows.length, 1);
    assert.equal(x.w.calls.length, 1);
  });
}

test("marked by hand, then the streak becomes known: nothing is sent, or only what's over", async () => {
  for (const [typed, two, owed] of [[10_000, 10_000, 0], [25_000, 10_000, 0], [10_000, 25_000, 15_000]]) {
    const x = await paidPending();
    assert.equal((await bonusByHand(x, typed)).status, 200);
    x.w.settings = { activityStreakBonus: { on: true, two } };
    x.settle();
    const r = await x.row("Alpha");
    assert.deepEqual([r.bonus, r.topUp, r.canTopUp], [typed, owed, owed > 0], `typed ${typed}, known ${two}`);
    assert.equal((await topUp(x, "alpha", two)).status, two === owed ? 200 : 409);
    if (owed) assert.equal((await topUp(x, "alpha", owed)).status, 200);
    assert.equal((await topUp(x, "alpha", owed || two)).status, 409);
    assert.equal((await bonusByHand(x, owed || two)).status, 409);
    assert.deepEqual(x.w.calls.map((c) => c.amount), owed ? [100_000, owed] : [100_000]);
    assert.equal((await x.row("Alpha")).paid, 100_000 + typed + owed);
  }
});

test("a recorded bonus stays recorded through a later base difference", async () => {
  const x = base({ st: withSheet(counted({ 1: { u: "Alpha" }, 2: { u: "Bravo" } }), [row("Alpha", "AAA", [0], { ea: null }), row("Bravo", "BBB", [0])]) });
  await x.pay("alpha", 100_000);
  assert.equal((await bonusByHand(x, 10_000)).status, 200);
  x.w.st.games["100"].by["1"].s = "M";
  assert.equal((await x.row("Alpha")).difference, -15_000);
  x.w.st.games["100"].by["1"].s = "P";
  x.w.rows[0].misses = 1;
  x.w.rows[0].amount = 95_000; // as if it had been paid while the miss still stood
  const r = await x.row("Alpha");
  assert.deepEqual([r.bonus, r.difference], [10_000, 15_000]);
  assert.equal((await x.pay("alpha", 15_000, "difference")).status, 200);
  x.w.st.seed!.rows[0].ea = "Alpha";
  const after = await x.row("Alpha");
  assert.deepEqual([after.bonus, after.paid, after.difference, after.topUp], [10_000, 110_000, 0, 0]);
});

test("with Tickets not set up a known bonus is recorded by hand instead", async () => {
  const x = await paidPending();
  x.settle();
  x.w.noWallet = true;
  const r = await x.row("Alpha");
  assert.deepEqual([r.canTopUp, r.canMarkTopUp], [false, true]);
  assert.equal((await bonusByHand(x, 10_000)).status, 200);
  assert.equal((await bonusByHand(x, 10_000)).status, 409);
  assert.equal(x.w.calls.length, 1);
});

test("a miss this season: the bonus is certainly nothing, never pending", async () => {
  // two accounts under one name and an earlier season that can't be told either, with a miss
  const shared = sharedName("Ay", "Bee");
  Object.assign(shared.seed!, { seasons: ["Season 1"], rows: [row("Lee", "AAA", [0], { ea: null })] });
  shared.games["100"].by["1"].s = "M";
  const lee = await base({ st: shared, d: onAAA("Bee"), members: [member(1, "bee"), member(2, "bravo")] }).row("Lee");
  assert.deepEqual([lee.bonus, lee.bonusPending, lee.canEnterBonus], [0, "", false]);
  // and on an unlinked sheet row that would otherwise leave it open
  const x = base({ st: withSheet(counted({ 1: { u: "Alpha", miss: [2] }, 2: { u: "Bravo" } }), [row("Alpha", "AAA", [0], { ea: null }), row("Bravo", "BBB", [0])]) });
  const r = await x.row("Alpha");
  assert.deepEqual([r.bonusPending, ...figures(r)], ["", 0, 0, 85_000]);
  assert.match(r.streakWhy, /1 miss in 2027/);
});

// ---------- the same name, another person ----------

/** Every AAA game counts as "Lee" (seed teamNames): `first` ran it Weeks 1-9 and `rest` from Week 10, with no user change recorded. */
function sharedName(first: string, rest: string) {
  const st = counted({ 1: [{ u: first, weeks: WEEKS.slice(0, 9) }, { u: rest, weeks: WEEKS.slice(9) }], 2: { u: "Bravo" } });
  st.seed = { seasons: [], gamesPerSeason: 17, rows: [], teamNames: { AAA: "Lee" } };
  return st;
}
const onAAA = (user: string, over: Partial<LeagueData["season"]> = {}) => league(over, [team(1, "AAA", user), team(2, "BBB", "Bravo")]);

test("two accounts under one name in a season: neither they nor a third gets its streak", async () => {
  for (const next of ["Bee", "Cee"]) {
    const st = sharedName("Ay", "Bee");
    roll(st, counted({ 1: { u: next }, 2: { u: "Bravo" } }, 2028), onAAA(next, { year: 2028, stage: 1 }));
    assert.deepEqual(st.historyTags!["2027"]["name:lee"], []);
    const x = base({ st, d: onAAA(next, { year: 2028 }), members: [member(1, next.toLowerCase()), member(2, "bravo")] });
    const r = await x.row("Lee", 2028);
    assert.deepEqual([r.bonus, r.canPay], [0, true], next);
    assert.match(r.bonusPending, /which account played under their name in 2027/);
  }
  // within the season being paid: no account to pay, and nothing assumed for a mark by hand
  const r = await base({ st: sharedName("Ay", "Bee"), d: onAAA("Bee"), members: [member(1, "bee"), member(2, "bravo")] }).row("Lee");
  assert.equal(r.bonus, 0);
});

test("a team name that passed to another account isn't taken for one person", async () => {
  const st = clean2027();
  st.seed = { seasons: [], gamesPerSeason: 17, rows: [], teamNames: { AAA: "Lee" } };
  roll(st, counted({ 1: { u: "Other" }, 2: { u: "Bravo" } }, 2028), onAAA("Alpha", { year: 2028 }));
  st.historyTags = { "2027": { "name:lee": ["alpha"] } };
  const x = base({ st, d: onAAA("Other", { year: 2028 }), members: [member(1, "other"), member(2, "bravo")] });
  assert.match((await x.row("Lee", 2028)).bonusPending, /which account played under their name in 2027/);
});

test("a sheet row under their name, unlinked or on another account, isn't taken as theirs", async () => {
  for (const ea of [null, "Ay"]) {
    const st = counted({ 1: { u: "Bee" }, 2: { u: "Bravo" } });
    st.seed = { seasons: ["Season 1"], gamesPerSeason: 17, rows: [row("Lee", "AAA", [0], { ea }), row("Bravo", "BBB", [0])], teamNames: { AAA: "Lee" } };
    if (ea) st.admin = { names: { ay: "Lee" } };
    const x = base({ st, d: onAAA("Bee"), members: [member(1, "bee"), member(2, "bravo")] });
    const r = await x.row("Lee");
    assert.equal(r.bonus, 0, String(ea));
    assert.match(r.bonusPending, /under their name for 2026 isn't linked to their gamertag/);
  }
});

// ---------- renamed, with no mark ----------

test("renamed since the sheet was loaded: pending until the row is relinked, unless it could never have counted", async () => {
  const st = withSheet(clean2027(), [row("Former", "AAA", [0]), row("Bravo", "BBB", [0])]);
  const x = base({ st });
  const r = await x.row("Alpha");
  assert.deepEqual([r.bonus, r.canPay], [0, true]);
  assert.match(r.bonusPending, /relink the gamertag under Admin → Activity → Past seasons/);
  x.w.st.seed!.rows[0].ea = "Alpha"; // the row's name is what they're listed under once it's theirs
  assert.deepEqual(figures(await x.row("Former")), [2, 10_000, 110_000]);
  // the old row had a miss: 0 bonus whoever it was
  const missed = base({ st: withSheet(clean2027(), [row("Former", "AAA", [2]), row("Bravo", "BBB", [0])]) });
  assert.deepEqual([(await missed.row("Alpha")).bonusPending, ...figures(await missed.row("Alpha"))], ["", 1, 0, 100_000]);
  // ticked Left on the sheet, linked or not: someone who is gone, so a newer user is simply new
  for (const ea of ["Former", null]) {
    const gone = base({ st: withSheet(clean2027(), [row("Former", "AAA", [0], { ea, left: true }), row("Bravo", "BBB", [0])]) });
    const n = await gone.row("Alpha");
    assert.deepEqual([n.bonusPending, ...figures(n)], ["", 1, 0, 100_000], String(ea));
  }
});

test("renamed in a season the tracker kept, between seasons", async () => {
  const st = counted({ 1: { u: "Former" }, 2: { u: "Bravo" } });
  roll(st, counted({ 1: { u: "Alpha" }, 2: { u: "Bravo" } }, 2028));
  const x = base({ st, d: league({ year: 2028 }) });
  assert.match((await x.row("Alpha", 2028)).bonusPending, /an old gamertag may be them in 2027: on the 2027 payouts, mark that row "Now plays as"/);
  // marked "Now plays as" on the old season's row
  x.w.d = league({ year: 2028 }, [team(1, "AAA", "Alpha"), team(2, "BBB", "Bravo")]);
  assert.equal((await postPayouts("tst", { op: "here", season: 2027, key: "former", on: true, tag: "alpha" }, x.deps)).status, 200);
  assert.deepEqual(figures(await x.row("Alpha", 2028)), [2, 10_000, 110_000]);
});

test("renamed after being paid: the mark goes on the paid row, sends nothing for that season, and settles the next streak", async () => {
  const members = [member(1, "former"), member(2, "bravo")];
  const sheet = [row("Former", "AAA", [0]), row("Bravo", "BBB", [0])];
  const user = (u: string) => [team(1, "AAA", u), team(2, "BBB", "Bravo")];
  const x = base({ st: withSheet(counted({ 1: { u: "Former" }, 2: { u: "Bravo" } }), sheet), d: league({}, user("Former")), members });
  assert.equal((await x.pay("former", 110_000)).status, 200);
  roll(x.w.st, counted({ 1: { u: "Alpha" }, 2: { u: "Bravo" } }, 2028), league({ year: 2028, stage: 1 }, user("Alpha")));
  x.w.d = league({ year: 2028 }, user("Alpha"));
  members[0] = member(1, "alpha"); // reconnecting overwrote the old gamertag
  assert.match((await x.row("Alpha", 2028)).bonusPending, /on the 2027 payouts, mark that row "Now plays as"/);
  assert.equal((await postPayouts("tst", { op: "here", season: 2027, key: "former", on: true, tag: "alpha" }, x.deps)).status, 200);
  assert.deepEqual(figures(await x.row("Alpha", 2028)), [3, 25_000, 125_000]);
  const paid = (await x.view(2027)).rows.find((r) => r.key === "former")!;
  assert.deepEqual([paid.status, paid.paid, paid.canPayDifference, paid.canTopUp], ["paid", 110_000, false, false]);
  assert.equal(x.w.calls.length, 1);
});

test("renamed mid-season with no mark: pending, not a part season; the mark settles it", async () => {
  const st = withSheet(counted({ 1: [{ u: "Former", weeks: WEEKS.slice(0, 6) }, { u: "Alpha", weeks: WEEKS.slice(6) }], 2: { u: "Bravo" } }), [row("Former", "AAA", [0]), row("Bravo", "BBB", [0])]);
  const x = base({ st, d: schedule({ 1: 8, 2: 9 }) });
  const r = await x.row("Alpha");
  assert.deepEqual([r.bonus, r.canPay], [0, true]);
  assert.match(r.bonusPending, /Now plays as/);
  assert.equal((await postPayouts("tst", { op: "here", season: 2027, key: "former", on: true, tag: "alpha" }, x.deps)).status, 200);
  const rows = (await x.view()).rows;
  assert.equal(rows.length, 2);
  assert.deepEqual(figures(rows.find((p) => p.name !== "Bravo")!), [2, 10_000, 110_000]);
});

test("moved teams since the sheet season", async () => {
  const moved = (user: string) => [team(1, "AAA", user), team(2, "BBB", "Bravo"), team(3, "CCC", "Alpha")];
  // the same gamertag on another team: matched by the account
  const same = base({ st: withSheet(counted({ 3: { u: "Alpha" }, 2: { u: "Bravo" } }), CLEAN_S1()), d: league({}, moved("")) });
  assert.deepEqual(figures(await same.row("Alpha")), [2, 10_000, 110_000]);
  // someone new on the team Alpha left: Alpha is still around, so that row isn't theirs
  const fresh = base({ st: withSheet(counted({ 1: { u: "New" }, 3: { u: "Alpha" }, 2: { u: "Bravo" } }), CLEAN_S1()), d: league({}, moved("New")), members: [member(1, "alpha"), member(2, "bravo"), member(3, "new")] });
  const n = await fresh.row("New");
  assert.deepEqual([n.bonusPending, ...figures(n)], ["", 1, 0, 100_000]);
  // renamed, and ran the old team for part of this season before moving: the old row on it may be them
  const both = base({
    st: withSheet(counted({ 1: { u: "Alpha", weeks: WEEKS.slice(0, 4) }, 3: { u: "Alpha", weeks: WEEKS.slice(4) }, 2: { u: "Bravo" } }), [row("Former", "AAA", [0]), row("Bravo", "BBB", [0])]),
    d: league({}, moved("")),
  });
  assert.match((await both.row("Alpha")).bonusPending, /relink the gamertag/);
});

test("an earlier season on two accounts adds up: 8 and 9 games are a full one, a miss on either isn't a No Miss one", async () => {
  const both = { ...member(1, "alpha"), tags: ["alpha", "alpha2"] };
  const sheet = (a: number[], b: number[]) => [
    row("Alpha", "AAA", [a[1]], { games: [a[0]] }), row("Alpha2", "CCC", [b[1]], { games: [b[0]] }), row("Bravo", "BBB", [0])];
  for (const [a, b, streak] of [[[8, 0], [9, 0], 2], [[8, 1], [9, 0], 1], [[8, 0], [9, 1], 1], [[8, 0], [8, 0], 1]] as const) {
    const x = base({ st: withSheet(clean2027(), sheet([...a], [...b])), members: [both, member(2, "bravo")] });
    assert.equal((await x.row("Alpha")).streak, streak, `sheet ${a} + ${b}`);
  }
  // the same in a season the tracker kept
  for (const [missA, missB, streak] of [[[], [], 2], [[2], [], 1], [[], [12], 1]] as number[][][]) {
    const st = counted({ 1: { u: "Alpha", weeks: WEEKS.slice(0, 9), miss: missA }, 3: { u: "Alpha2", weeks: WEEKS.slice(9), miss: missB }, 2: { u: "Bravo" } });
    roll(st, counted({ 1: { u: "Alpha" }, 2: { u: "Bravo" } }, 2028));
    const x = base({ st, d: league({ year: 2028 }), members: [both, member(2, "bravo")] });
    assert.equal((await x.row("Alpha", 2028)).streak, streak as unknown as number, `tracked ${missA} + ${missB}`);
  }
});

test("a pending bonus is named when a line is refused or marked, on an unlinked or left row too", async () => {
  const st = () => withSheet(clean2027(), [row("Alpha", "AAA", [0], { ea: null }), row("Bravo", "BBB", [0])]);
  const unlinked = base({ st: st(), members: [member(1, "alpha", false), member(2, "bravo")] });
  const refused = await unlinked.pay("alpha", 100_000);
  assert.match(String(refused.body.error), /linked Discord[\s\S]*still pending/);
  const marked = await unlinked.mark("alpha", 100_000);
  assert.equal(marked.status, 200);
  assert.match(String(marked.body.text), STILL_PENDING);
  const gone = base({ st: st(), d: league({}, [team(1, "AAA", "Someone"), team(2, "BBB", "Bravo")]) });
  const no = await gone.pay("alpha", 100_000);
  assert.ok(String(no.body.error).startsWith(HAS_LEFT));
  assert.match(String(no.body.error), STILL_PENDING);
  assert.match(String((await gone.mark("alpha", 100_000)).body.text), STILL_PENDING);
});

test("a streak save that fails says so; switched off, the bonus is gone from what isn't paid", async () => {
  const x = base();
  const save = (on: boolean) => postPayouts("tst", { op: "streak", on, two: "10000", three: "25000", four: "50000" }, x.deps);
  x.deps.saveStreak = async () => "Couldn't save that.";
  assert.deepEqual([(await save(false)).status, (await x.row("Alpha")).bonus], [500, 10_000]);
  x.deps.saveStreak = async (_l, cfg) => { x.w.settings = { activityStreakBonus: cfg }; return null; };
  assert.equal((await save(false)).status, 200);
  assert.deepEqual(figures(await x.row("Alpha")), [null, 0, 100_000]);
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
  const r = await x.row("Alpha", 2027);
  assert.match(r.bonusPending, /Week 7 of 2027/);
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

test("keeping the weeks fails at the rollover: the season is still kept, and its bonuses are pending", async (t) => {
  t.mock.method(console, "error", () => {});
  const st = clean2027();
  st.byes = { year: 2027, get teams(): Record<string, number> { throw new Error("damaged"); } };
  assert.equal(keepSeason(st, league({ year: 2028, stage: 1 })), true);
  assert.deepEqual(st.history!["2027"], { alpha: [18, 0], bravo: [18, 0] });
  assert.equal(st.historyWeeks, undefined);
});
