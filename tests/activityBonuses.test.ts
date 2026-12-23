// Weekly bonuses (Admin -> Activity): which weeks earn a clean or Canadian bonus, the early advance flag and its schedule, that the
// bonuses don't stack, who is paid, and that nobody is paid twice. The real database adapter runs against the small in-memory client;
// UnbelievaBoat is a fake. No network, no database; every id and name is made up.
import { test } from "node:test";
import assert from "node:assert/strict";
import { NO_CURRENT } from "../src/lib/activityPayouts/api";
import { NOT_READY_BONUS, postBonuses } from "../src/lib/activityPayouts/bonusApi";
import { bonusAmountsOf, DEFAULT_AMOUNTS, parseAmounts, toSend, type BonusKind } from "../src/lib/activityPayouts/bonusRules";
import { oneAtATime, STUCK_MS } from "../src/lib/activityPayouts/rules";
import { nextSlot, parseSchedule, scheduleOf } from "../src/lib/activityPayouts/schedule";
import { earlyWeeks, keepSeason, noteAdvance, weekResults, type ActivityState } from "../src/lib/discord/activity";
import { bonusWorld as world, CLEAN, flagged, inSeason, MON_THU, scheduled, season, syncs, at, started, type Week } from "./fixtures/bonusWorld";
import type { LeagueData } from "../src/lib/league/types";
import { league, member, team } from "./fixtures/payoutWorld";

// ---------- which weeks ----------

test("no forced or simmed user game is a clean week, exactly one is a Canadian week, two or more is neither", async () => {
  const st = season({
    "1:0": [["played", CLEAN], ["played", { 3: ["Cara", "P"] }]],
    "1:1": [["played", CLEAN], ["forced", { 3: ["Cara", "M"] }]],
    "1:2": [["missed", { 1: ["Alpha", "M"] }], ["forced", { 2: ["Bravo", "P"] }]],
  });
  const x = world({ st, d: inSeason(3) });
  assert.deepEqual(await x.list(), [[0, "clean"], [1, "canadian"]]);
  const v = await x.view();
  assert.deepEqual(v.events.map((e) => [e.title, e.amount, e.payable]), [["Week 1", 2_500, true], ["Week 2", 1_000, true]]);
});

test("a force, a sim or a side an admin marked missed spoils a week; a disconnect or a CPU game doesn't", async () => {
  const one = (how: "forced" | "missed" | "disconnect" | "played", by: Week) => weekResults(season({ "1:0": [["played", CLEAN], [how, by]] }), 2027)[0];
  for (const how of ["forced", "missed"] as const) assert.deepEqual([one(how, { 3: ["Cara", "P"] }).spoiled, one(how, { 3: ["Cara", "P"] }).games], [1, 2]);
  assert.equal(one("played", { 3: ["Cara", "M"] }).spoiled, 1, "a commissioner's missed on one side");
  assert.equal(one("disconnect", { 3: ["Cara", "P"] }).spoiled, 0);
  assert.equal(one("disconnect", { 3: ["Cara", "M"] }).spoiled, 1, "an admin's missed counts as a sim on any game");
  const x = world({ st: season({ "1:0": [["played", CLEAN], ["disconnect", { 3: ["Cara", "P"] }]] }) });
  assert.deepEqual(await x.list(), [[0, "clean"]]);
  // CPU vs CPU: no user side, however it ended
  assert.deepEqual(one("forced", {}), { week: 0, games: 1, spoiled: 0, unknown: 0 });
  assert.deepEqual(weekResults(season({ "1:0": [["missed", {}]] }), 2027), []);
});

test("a week the tracker can't account for earns nothing yet", async () => {
  const x = world({ st: season({ "1:0": [["played", CLEAN], ["unknown", { 3: ["Cara", "M"] }]] }) });
  assert.deepEqual(await x.list(), []);
});

test("preseason and playoffs earn nothing", async () => {
  const x = world({ st: season({ "0:2": [["played", CLEAN]], "1:17": [["played", CLEAN]], "1:18": [["played", CLEAN]], "1:22": [["played", CLEAN]] }), d: league() });
  assert.deepEqual(await x.list(), [[17, "clean"]]);
  assert.equal((await x.pay(18, "clean", "alpha", 2_500)).status, 409);
  assert.equal(x.w.calls.length, 0);
});

test("a week that hasn't been wrapped up isn't listed or payable", async () => {
  const st = season({ "1:0": [["played", CLEAN]], "1:1": [["played", CLEAN]] });
  st.wrapped = ["1:0"];
  const x = world({ st });
  assert.deepEqual(await x.list(), [[0, "clean"]]);
  const r = await x.pay(1, "clean", "alpha", 2_500);
  assert.deepEqual([r.status, r.body.result], [409, "skipped"]);
  assert.equal(x.w.calls.length, 0);
});

test("a finished season's weeks are kept when the next one starts", async () => {
  const st = season({ "1:0": [["played", CLEAN]], "1:1": [["forced", { 1: ["Alpha", "M"] }]] });
  assert.equal(keepSeason(st, league({ year: 2028, stage: 0 })), true);
  Object.assign(st, { season: 2028, games: {}, wrapped: [] });
  assert.deepEqual(st.weekGames, { "2027": { "0": [1, 0, 0], "1": [1, 1, 0] } });
  const x = world({ st, d: league({ year: 2028, stage: 0, week: 0 }) });
  assert.deepEqual(await x.list(2027), [[0, "clean"], [1, "canadian"]]);
  assert.deepEqual(await x.list(), []);
});

test("the three amounts: defaults, the league's own, and what can't be used", async () => {
  assert.deepEqual(bonusAmountsOf({}), { clean: 2_500, canadian: 1_000, early: 10_000 });
  assert.deepEqual(bonusAmountsOf({ activityBonus: { clean: 3_000, canadian: -1 } }), { ...DEFAULT_AMOUNTS, clean: 3_000 });
  assert.equal(parseAmounts("1", "2", ""), null);
  const x = world();
  assert.equal((await x.post({ op: "rates", clean: "4000", canadian: "1500", early: "9000" })).status, 200);
  assert.equal((await x.event(0, "clean")).amount, 4_000);
  assert.equal((await x.post({ op: "rates", clean: "x", canadian: "1", early: "1" })).status, 400);
});

// ---------- the advance schedule ----------

const flags = (st: ActivityState) => earlyWeeks(st, 2027).map((e) => e.week);

test("the next scheduled advance, in Eastern time through a daylight saving change", () => {
  const next = (from: string) => new Date(nextSlot(MON_THU, Date.parse(from))).toISOString();
  assert.equal(next(at(6, 12)), "2027-09-07T01:00:00.000Z");
  assert.equal(next("2027-09-07T01:00:00.000Z"), "2027-09-10T01:00:00.000Z");
  assert.equal(next("2027-11-08T00:00:00.000Z"), "2027-11-09T02:00:00.000Z", "standard time after November 7");
  assert.deepEqual(parseSchedule([4, 1, 4], "21:00"), MON_THU);
  assert.equal(parseSchedule([], ""), null);
  for (const bad of [[[7], "21:00"], [[1], "25:00"], [[1], ""], ["1", "21:00"]]) assert.equal(parseSchedule(bad[0], bad[1]), undefined);
  assert.equal(scheduleOf({ activityAdvanceSchedule: { days: [1], time: "bad" } }), null);
});

test("an advance seen on an earlier Eastern date than scheduled is early, however few hours ahead", () => {
  // week 0 is due Thursday the 9th at 9 pm (01:00Z on the 10th)
  const early = syncs(season({}), [...started(), [0, at(8, 0)], [1, at(8, 3)]]);
  assert.deepEqual(earlyWeeks(early, 2027), [{ week: 0, at: at(8, 3), due: "2027-09-10T01:00:00.000Z", decision: null }]);
  assert.deepEqual(flags(syncs(season({}), [...started(), [0, at(9, 0)], [1, at(9, 3)]])), [0], "Wednesday 11 pm, 22 hours ahead");
  assert.deepEqual(flags(syncs(season({}), [...started(), [0, at(9, 3)], [1, at(9, 6)]])), [], "first seen Thursday 2 am: the day itself");
  assert.deepEqual(flags(syncs(season({}), [...started(), [0, at(9, 21)], [1, at(10, 3)]])), [], "on time");
});

test("an advance on a slot's own day uses it up, so the next week is measured against the one after", () => {
  // week 0 ends Thursday at 5 am, the day it was due; week 1 ends Sunday night, a day ahead of Monday
  for (const last of [at(9, 6), at(9, 3)]) {
    const st = syncs(season({}), [...started(), [0, last], [1, at(9, 9)], [1, at(13, 0)], [2, at(13, 3)]]);
    assert.deepEqual(earlyWeeks(st, 2027).map((e) => [e.week, e.due]), [[1, "2027-09-14T01:00:00.000Z"]], `last week 0 sync ${last}`);
  }
});

test("late or missed syncs never invent an early advance", () => {
  // no sync between Monday and Thursday: week 0 really began Monday night, but was first seen Thursday afternoon
  assert.deepEqual(flags(syncs(season({}), [[-1, at(6, 21)], [0, at(9, 18)], [1, at(10, 3)]])), []);
  // the recording began in the middle of week 0, so that week has no start to measure from
  assert.deepEqual(flags(syncs(season({}), [[0, at(8, 0)], [1, at(8, 3)]])), []);
  // two advances between syncs: neither is measured
  assert.deepEqual(flags(syncs(season({}), [...started(), [2, at(7, 9)]])), []);
  // an old copy of the data doesn't move anything
  const st = syncs(season({}), [...started(), [1, at(8, 3)]]);
  const before = structuredClone(st.advances);
  syncs(st, [[0, at(7, 6)], [2, at(8, 3)]]);
  assert.deepEqual(st.advances, before);
});

test("after an outage an advance seen on a slot's day isn't taken to be that slot's", async () => {
  // no sync from Tuesday 2 am to Thursday 5 am, so week 1 may well have started days before
  const st = syncs(season({}), [...started(), [0, at(7, 6)], [1, at(9, 9)], [1, at(10, 0)], [2, at(10, 3)]]);
  assert.deepEqual(flags(st), []);
});

test("a flagged week's slot is used up, pending or confirmed; rejected, the next week is measured against it again", () => {
  // week 0 ends Tuesday, ahead of Thursday; week 1 then ends Thursday night: days ahead of Monday
  const run: [number, string][] = [...started(), [0, at(8, 0)], [1, at(8, 3)], [1, at(9, 21)], [2, at(10, 3)]];
  assert.deepEqual(flags(syncs(season({}), run)), [0, 1]);
  assert.deepEqual(flags(syncs(season({}, { earlyDecisions: { "2027:0": "confirmed" } }), run)), [0, 1]);
  assert.deepEqual(flags(syncs(season({}, { earlyDecisions: { "2027:0": "rejected" } }), run)), [0]);
  // rejected only after week 1 had already ended: the same answer
  const late = syncs(season({}), run);
  late.earlyDecisions = { "2027:0": "rejected" };
  assert.deepEqual(flags(late), [0]);
  // and a week 1 that really is a day ahead of that slot is still flagged against it
  const again = syncs(season({}, { earlyDecisions: { "2027:0": "rejected" } }), [...started(), [0, at(8, 0)], [1, at(8, 3)], [1, at(9, 0)], [2, at(9, 3)]]);
  assert.deepEqual(earlyWeeks(again, 2027).map((e) => [e.week, e.due]).slice(1), [[1, "2027-09-10T01:00:00.000Z"]]);
});

test("only this season's and last season's first sightings are kept", () => {
  const st = season({});
  let n = 0;
  for (const year of [2025, 2026, 2027, 2028]) {
    for (const week of [0, 1]) noteAdvance(st, { season: { year, stage: 1, week }, pulledAt: new Date(Date.UTC(2027, 0, 1, ++n)).toISOString() } as LeagueData, MON_THU);
  }
  assert.deepEqual(Object.keys(st.advances!.seen).sort(), ["2027:1:0", "2027:1:1", "2028:1:0", "2028:1:1"]);
});

test("with no schedule nothing is flagged, and noting advances changes nothing else", () => {
  const st = season({ "1:0": [["played", CLEAN]] });
  const before = structuredClone(st);
  syncs(st, [...started(), [1, at(7, 6)]], null);
  assert.deepEqual(flags(st), []);
  assert.equal(st.advances!.seen["2027:1:1"].at, at(7, 6), "still recorded");
  const { advances, ...rest } = st;
  assert.ok(advances);
  assert.deepEqual(rest, before);
});

// ---------- early advances, and no stacking ----------

const sent = (x: ReturnType<typeof world>) => x.w.calls.map((c) => [c.discordId, c.amount]);
const rowsOf = async (x: ReturnType<typeof world>, week = 0, kind: BonusKind = "clean") => Object.fromEntries((await x.event(week, kind)).rows.map((r) => [r.name, r.status]));
const answer = (x: ReturnType<typeof world>, decision: "confirmed" | "rejected") => x.post({ op: "early", season: 2027, week: 0, decision });

test("a flagged week holds its bonus: one entry, nothing payable until the answer", async () => {
  const x = world({ st: flagged(), settings: scheduled });
  assert.deepEqual(await x.list(), [[0, "early"]]);
  const e = await x.event(0, "early");
  assert.deepEqual([e.early, e.held, e.payable, e.amount, e.rows.map((r) => toSend(r) > 0 || r.canMark)], ["check", "clean", false, 10_000, [false, false]]);
  for (const [kind, amount] of [["early", 10_000], ["clean", 2_500]] as const) {
    assert.equal((await x.pay(0, kind, "alpha", amount)).status, 409);
    assert.equal((await x.pay(0, kind, "alpha", amount, "mark")).status, 409);
  }
  assert.deepEqual([x.w.calls.length, x.w.rows.length], [0, 0]);
});

test("confirmed, only the early advance is owed", async () => {
  const x = world({ st: flagged(), settings: scheduled });
  assert.equal((await answer(x, "confirmed")).status, 200);
  assert.deepEqual(await x.list(), [[0, "early"]]);
  assert.equal((await x.pay(0, "early", "alpha", 10_000)).body.result, "paid");
  for (const kind of ["clean", "canadian"] as const) assert.equal((await x.pay(0, kind, "alpha", 2_500)).status, 409);
  assert.equal((await x.pay(0, "early", "alpha", 10_000)).status, 409);
  assert.deepEqual(sent(x), [["discord-1", 10_000]]);
  assert.match((await answer(x, "rejected")).body.error as string, /on record/);
  // and the answer stands with the schedule taken away
  assert.equal((await x.post({ op: "schedule", days: [], time: "" })).status, 200);
  assert.equal((await x.event(0, "early")).early, "confirmed");
});

test("rejected, the clean bonus is what's payable, and it can be confirmed after all", async () => {
  const x = world({ st: flagged(), settings: scheduled });
  await answer(x, "rejected");
  assert.deepEqual(await x.list(), [[0, "clean"]]);
  const e = await x.event(0, "clean");
  assert.deepEqual([e.early, e.payable, e.amount], ["rejected", true, 2_500]);
  assert.equal((await x.pay(0, "early", "alpha", 10_000)).status, 409);
  assert.equal((await x.pay(0, "clean", "alpha", 2_500)).body.result, "paid");
  assert.deepEqual(sent(x), [["discord-1", 2_500]]);
});

test("a rejected flag on a week that earned nothing else pays nothing", async () => {
  const st = flagged();
  st.games = season({ "1:0": [["forced", { 1: ["Alpha", "M"] }], ["forced", { 2: ["Bravo", "M"] }]] }).games;
  const x = world({ st, settings: scheduled });
  await answer(x, "rejected");
  const e = await x.event(0, "early");
  assert.deepEqual([e.early, e.payable], ["rejected", false]);
  assert.equal((await x.pay(0, "early", "alpha", 10_000)).status, 409);
});

test("a flag confirmed after the clean bonus was paid owes only the difference", async () => {
  const x = world({ settings: scheduled });
  await x.pay(0, "clean", "alpha", 2_500);
  x.w.st.advances = flagged().advances;
  // late flag: held until answered
  assert.deepEqual(await rowsOf(x, 0, "early"), { Alpha: "paid", Bravo: "unpaid" });
  assert.equal((await x.pay(0, "early", "alpha", 7_500)).status, 409);
  await answer(x, "confirmed");
  const row = (await x.event(0, "early")).rows.find((r) => r.name === "Alpha")!;
  assert.deepEqual([row.amount, row.difference, row.canPay, row.canPayDifference], [2_500, 7_500, false, true]);
  assert.match(row.note, /Paid as the clean week bonus\. Only the difference is owed/);
  assert.match((await x.pay(0, "early", "alpha", 10_000)).body.error as string, /changed to 7,500/);
  const both = await Promise.all([x.pay(0, "early", "alpha", 7_500), x.pay(0, "early", "alpha", 7_500)]);
  assert.deepEqual(both.map((r) => r.status).sort(), [200, 409]);
  assert.deepEqual(sent(x), [["discord-1", 2_500], ["discord-1", 7_500]]);
  assert.equal(x.w.rows.length, 1);
  assert.deepEqual([x.w.rows[0].amount, x.w.rows[0].kind, x.w.rows[0].status], [10_000, "early", "paid"]);
  const after = (await x.event(0, "early")).rows.find((r) => r.name === "Alpha")!;
  assert.deepEqual([after.amount, after.difference, toSend(after), after.canMark], [10_000, 0, 0, false]);
});

test("a difference that fails keeps what was paid; one with no answer waits for an admin; it can be marked by hand", async () => {
  const x = world({ settings: scheduled });
  await x.pay(0, "clean", "alpha", 2_500);
  await x.pay(0, "clean", "bravo", 2_500);
  x.w.st.advances = flagged().advances;
  await answer(x, "confirmed");
  x.w.answer = async () => ({ ok: false, id: 1, error: "UnbelievaBoat 404: Unknown user" });
  assert.equal((await x.pay(0, "early", "alpha", 7_500)).body.result, "failed");
  assert.deepEqual([x.w.rows[0].status, x.w.rows[0].amount, x.w.rows[0].kind, x.w.rows[0].pending_kind], ["paid", 2_500, "clean", null]);
  x.w.answer = async () => ({ ok: false, id: 2, error: "fetch failed" });
  assert.equal((await x.pay(0, "early", "alpha", 7_500)).body.result, "unsure");
  assert.equal((await x.pay(0, "early", "alpha", 7_500)).status, 409);
  x.w.time = new Date(x.w.time.getTime() + STUCK_MS + 1);
  assert.equal((await x.post({ op: "resolve", season: 2027, id: x.w.rows[0].id, as: "paid" })).status, 200);
  assert.deepEqual([x.w.rows[0].amount, x.w.rows[0].kind], [10_000, "early"]);
  assert.equal((await x.pay(0, "early", "bravo", 7_500, "mark")).body.result, "paid");
  assert.deepEqual([x.w.rows[1].amount, x.w.rows[1].kind, x.w.calls.length], [10_000, "early", 4]);
});

test("a week recounted after it was paid never pays a second bonus in full, or loses the payment", async () => {
  const x = world();
  await x.pay(0, "clean", "alpha", 2_500);
  // a later /set: now exactly one game forced. A lower bonus owes nothing.
  x.w.st.games["100"].how = "forced";
  assert.deepEqual(await x.list(), [[0, "canadian"]]);
  assert.deepEqual(await rowsOf(x, 0, "canadian"), { Alpha: "paid", Bravo: "unpaid" });
  assert.equal((await x.pay(0, "canadian", "alpha", 1_000)).status, 409);
  // two forced: no bonus, but what was sent stays listed and nothing more can be
  x.w.st.games["101"] = { wk: "1:0", how: "forced", by: { "3": { u: "Cara", s: "M" } } };
  const e = await x.event(0, "clean");
  assert.deepEqual([e.qualifies, e.payable, e.rows.map((r) => [r.name, r.status, r.amount])], [false, false, [["Alpha", "paid", 2_500]]]);
  assert.equal(x.w.calls.length, 1);
});

test("a Canadian week recounted as clean owes the difference; a raised amount alone owes nothing", async () => {
  const x = world({ st: season({ "1:0": [["forced", { 1: ["Alpha", "M"] }]] }) });
  await x.pay(0, "canadian", "alpha", 1_000);
  await x.post({ op: "rates", clean: "2500", canadian: "5000", early: "10000" });
  assert.equal((await x.event(0, "canadian")).rows.find((r) => r.name === "Alpha")!.difference, 0);
  x.w.st.games["100"] = { wk: "1:0", how: "played", by: { "1": { u: "Alpha", s: "P" } } };
  assert.equal((await x.pay(0, "clean", "alpha", 1_500)).body.result, "paid");
  assert.deepEqual(sent(x), [["discord-1", 1_000], ["discord-1", 1_500]]);
});

test("the table's own keys refuse a second row for a user's week, whatever the bonus", async () => {
  const x = world();
  const row = { season: 2027, week: 0, kind: "clean", user_key: "alpha", user_name: "Alpha", aliases: [], discord_user_id: "discord-1", status: "paid", source: "ub", amount: 1, pending_amount: null, claim: null, claimed_at: null };
  assert.equal((await x.deps.db.insert("league-a", row)).ok, true);
  for (const kind of ["clean", "canadian", "early"]) assert.deepEqual(await x.deps.db.insert("league-a", { ...row, kind }), { ok: false, taken: true });
  assert.equal((await x.deps.db.insert("league-a", { ...row, week: 1 })).ok, true);
});

test("with the schedule removed an unanswered flag goes away", async () => {
  const x = world({ st: flagged() });
  assert.deepEqual(await x.list(), [[0, "clean"]]);
  assert.equal((await answer(x, "confirmed")).status, 409);
});

// ---------- rejecting against paying ----------

test("an early bonus row in any state stops Reject", async () => {
  for (const answered of [{ ok: false, id: 1, error: "UnbelievaBoat 404: Unknown user" }, { ok: false, id: 2, error: "fetch failed" }, { ok: true, id: 3 }]) {
    const x = world({ st: flagged(), settings: scheduled });
    await answer(x, "confirmed");
    x.w.answer = async () => answered;
    await x.pay(0, "early", "alpha", 10_000);
    const r = await answer(x, "rejected");
    assert.equal(r.status, 409, answered.error ?? "paid");
    assert.equal(x.w.st.earlyDecisions!["2027:0"], "confirmed");
  }
});

test("Reject is refused when the records can't be read", async () => {
  for (const broken of [{ broken: true }, { missing: true }]) {
    const x = world({ st: flagged(), settings: scheduled, ...broken });
    assert.equal((await answer(x, "rejected")).status, 503);
    assert.equal(x.w.st.earlyDecisions, undefined);
  }
});

test("a lock that couldn't be checked is not 'already paid': nothing is claimed or rejected, and it says so", async () => {
  const x = world({ st: flagged(), settings: scheduled });
  await answer(x, "confirmed");
  x.w.unchecked = true;
  for (const op of ["pay", "mark"] as const) {
    const r = await x.pay(0, "early", "alpha", 10_000, op);
    assert.deepEqual([r.status, r.body.result, r.body.error], [503, "error", "Couldn't check the lock. Try again."], op);
  }
  const no = await answer(x, "rejected");
  assert.deepEqual([no.status, no.body.error], [503, "Couldn't check the lock. Try again."]);
  assert.deepEqual([x.w.calls.length, x.w.rows.length, x.w.st.earlyDecisions!["2027:0"]], [0, 0, "confirmed"]);
});

test("a busy lock is not 'already paid' either", async () => {
  const x = world({ st: flagged(), settings: scheduled });
  await answer(x, "confirmed");
  x.w.held = true;
  const paid = await x.pay(0, "early", "alpha", 10_000);
  assert.deepEqual([paid.status, paid.body.result], [409, "busy"]);
  assert.match(paid.body.error as string, /^Busy: /);
  assert.match((await answer(x, "rejected")).body.error as string, /^Busy: /);
  assert.deepEqual([x.w.calls.length, x.w.rows.length], [0, 0]);
});

test("a league that can't be read under the lock is an error, not an advance that isn't confirmed", async () => {
  for (const how of ["empty", "throws"] as const) {
    const x = world({ st: flagged(), settings: scheduled });
    await answer(x, "confirmed");
    x.deps.earlyLock = async (_l, _busy, fn) => {
      x.deps.league = async () => { if (how === "throws") throw new Error("timeout"); return { st: null, d: null, settings: {}, confirmed: false }; };
      return fn();
    };
    const paid = await x.pay(0, "early", "alpha", 10_000);
    assert.deepEqual([paid.status, paid.body.result], [503, "error"], how);
    assert.match(paid.body.error as string, /Couldn't check that early advance/, how);
    assert.deepEqual([x.w.calls.length, x.w.rows.length], [0, 0], how);
  }
});

test("a Reject and an early payment at the same moment: only one goes through", async () => {
  for (const rejectFirst of [false, true]) {
    const x = world({ st: flagged(), settings: scheduled });
    await answer(x, "confirmed");
    const pay = () => x.pay(0, "early", "alpha", 10_000);
    const reject = () => answer(x, "rejected");
    const [a, b] = await Promise.all(rejectFirst ? [reject(), pay()] : [pay(), reject()]);
    assert.equal([a.body.ok, b.body.ok].filter(Boolean).length, 1, `reject first: ${rejectFirst}`);
    const rejected = x.w.st.earlyDecisions!["2027:0"] === "rejected";
    assert.equal(x.w.calls.length, rejected ? 0 : 1);
  }
});

test("an early payment loaded before a Reject sends nothing after it", async () => {
  const x = world({ st: flagged(), settings: scheduled });
  await answer(x, "confirmed");
  // the decision flips between the page's read and the claim
  x.deps.adminName = async () => { x.w.st.earlyDecisions = { "2027:0": "rejected" }; return "Commish"; };
  for (const op of ["pay", "mark"] as const) {
    x.w.st.earlyDecisions = { "2027:0": "confirmed" };
    const r = await x.pay(0, "early", "alpha", 10_000, op);
    assert.equal(r.status, 409, op);
  }
  assert.deepEqual([x.w.calls.length, x.w.rows.length], [0, 0]);
});

// ---------- a renamed user ----------

const unlinked = (n: number, ...tags: string[]) => ({ userId: `user-${n}`, tags, discordId: null, discordName: "" });
const linked = (n: number, ...tags: string[]) => ({ userId: `user-${n}`, tags, discordId: `discord-${n}`, discordName: `disc${n}` });

test("paid by hand with no Discord link, then renamed: any gamertag they've had counts as already paid", async () => {
  const alone = () => season({ "1:0": [["played", { 1: ["Alpha", "P"] }]] });
  const renamed = inSeason(1, [team(1, "AAA", "Alpha"), team(2, "BBB", "Bravo2")]);
  const cases: [string, Partial<ActivityState>, ReturnType<typeof linked>][] = [
    ["both gamertags connected on the site", {}, linked(2, "bravo", "bravo2")],
    ["an earlier season's accounts", { history: { "2026": { "name:sam": [1, 0] } }, historyTags: { "2026": { "name:sam": ["bravo", "bravo2"] } } }, linked(2, "bravo2")],
    ["another season's now plays as", { stillHere: { "2026": { bravo: "bravo2" } } }, linked(2, "bravo2")],
  ];
  for (const [why, over, account] of cases) {
    const members = [member(1, "alpha"), unlinked(2, "bravo")];
    const x = world({ st: { ...alone(), ...over }, members });
    assert.equal((await x.pay(0, "clean", "bravo", 2_500, "mark")).body.result, "paid");
    x.w.d = renamed;
    members[1] = account;
    assert.deepEqual(await rowsOf(x), { Alpha: "unpaid", Bravo2: "paid" }, why);
    assert.equal((await x.pay(0, "clean", "bravo2", 2_500)).status, 409, why);
    assert.equal(x.w.calls.length, 0);
  }
});

// ---------- who is paid ----------

test("every user who runs a team now gets it, counted games or not; someone who left doesn't", async () => {
  // Bravo played the week and has since left; Cara joined after it
  const d = inSeason(1, [team(1, "AAA", "Alpha"), team(2, "BBB", "Cara"), team(3, "CCC", "")]);
  const x = world({ d, members: [member(1, "alpha"), member(2, "bravo"), member(3, "cara")] });
  assert.deepEqual(await rowsOf(x), { Alpha: "unpaid", Cara: "unpaid" });
  const r = await x.pay(0, "clean", "bravo", 2_500);
  assert.deepEqual([r.status, r.body.result], [409, "skipped"]);
  assert.equal(x.w.calls.length, 0);
});

test("the season payout's marks apply: now plays as, and left the league", async () => {
  // Bravo renamed to Bravo2 and hasn't reconnected: the mark finds the old account, and he's listed once
  const st = season({ "1:0": [["played", CLEAN]] }, { stillHere: { "2027": { bravo: "bravo2" } } });
  const d = inSeason(1, [team(1, "AAA", "Alpha"), team(2, "BBB", "Bravo2")]);
  const x = world({ st, d });
  assert.deepEqual(await rowsOf(x), { Alpha: "unpaid", Bravo: "unpaid" });
  assert.equal((await x.pay(0, "clean", "bravo", 2_500)).body.result, "paid");
  assert.deepEqual(x.w.calls.map((c) => c.discordId), ["discord-2"]);
  x.w.st.leftLeague = { "2027": ["alpha"] };
  assert.deepEqual(await rowsOf(x), { Bravo: "paid" });
  assert.equal((await x.pay(0, "clean", "alpha", 2_500)).status, 409);
});

test("when who runs the teams can't be read, nothing is paid", async () => {
  const x = world();
  x.w.stale = true;
  const v = await x.view();
  assert.deepEqual([v.blocked, v.events[0].rows], [NO_CURRENT, []]);
  assert.equal((await x.pay(0, "clean", "alpha", 2_500)).status, 503);
  assert.equal(x.w.calls.length, 0);
});

test("only the commissioner", async () => {
  const x = world();
  x.w.admin = false;
  assert.equal((await x.pay(0, "clean", "alpha", 2_500)).status, 403);
  assert.equal((await answer(x, "confirmed")).status, 403);
  assert.equal((await postBonuses("tst", { op: "schedule", days: [1], time: "21:00" }, x.deps)).status, 403);
  assert.equal(x.w.calls.length, 0);
});

// ---------- paying once ----------

test("a second click, two admins at once and a later mark send it once", async () => {
  const x = world();
  const both = await Promise.all([x.pay(0, "clean", "alpha", 2_500), x.pay(0, "clean", "alpha", 2_500)]);
  assert.deepEqual(both.map((r) => r.status).sort(), [200, 409]);
  assert.equal((await x.pay(0, "clean", "alpha", 2_500)).status, 409);
  assert.equal((await x.pay(0, "clean", "alpha", 2_500, "mark")).status, 409);
  assert.deepEqual([x.w.calls.length, x.w.rows.length], [1, 1]);
  assert.equal(x.w.calls[0].reason, "CFM Manager clean week bonus, 2027 Week 1");
  const row = (await x.event(0, "clean")).rows.find((r) => r.name === "Alpha")!;
  assert.deepEqual([row.status, row.amount, row.paidBy, row.canPay], ["paid", 2_500, "Commish", false]);
});

test("a refusal can be retried; no clear answer stays 'paying' until an admin marks it", async () => {
  const x = world();
  x.w.answer = async () => ({ ok: false, id: 1, error: "UnbelievaBoat 404: Unknown user" });
  assert.equal((await x.pay(0, "clean", "alpha", 2_500)).body.result, "failed");
  assert.deepEqual(await rowsOf(x), { Alpha: "failed", Bravo: "unpaid" });
  x.w.answer = async () => ({ ok: false, id: 2, error: "fetch failed" });
  assert.equal((await x.pay(0, "clean", "alpha", 2_500)).body.result, "unsure");
  assert.equal((await x.pay(0, "clean", "alpha", 2_500)).status, 409);
  assert.equal(x.w.calls.length, 2);
  x.w.time = new Date(x.w.time.getTime() + STUCK_MS + 1);
  const row = (await x.event(0, "clean")).rows.find((r) => r.name === "Alpha")!;
  assert.deepEqual([row.status, row.stuck, row.pending], ["paying", true, 2_500]);
  assert.equal((await x.post({ op: "resolve", season: 2027, id: row.recordId, as: "failed" })).status, 200);
  x.w.answer = async () => ({ ok: true, id: 3 });
  assert.equal((await x.pay(0, "clean", "alpha", 2_500)).body.result, "paid");
  assert.equal(x.w.rows.length, 1);
});

test("marking by hand sends nothing and works for a user with no Discord link", async () => {
  const x = world({ members: [member(1, "alpha")] });
  assert.deepEqual(await rowsOf(x), { Alpha: "unpaid", Bravo: "unlinked" });
  assert.equal((await x.pay(0, "clean", "bravo", 2_500)).status, 409);
  assert.equal((await x.pay(0, "clean", "bravo", 2_500, "mark")).body.result, "paid");
  assert.equal(x.w.calls.length, 0);
  assert.deepEqual(await rowsOf(x), { Alpha: "unpaid", Bravo: "paid" });
});

test("Pay all goes over every unpaid week once, past a user's own refusal", async () => {
  const x = world({ st: season({ "1:0": [["played", CLEAN]], "1:1": [["forced", { 1: ["Alpha", "M"] }]] }), d: inSeason(2) });
  const due = (await x.view()).events.flatMap((e) => e.rows.map((r) => ({ e, r })));
  await x.pay(0, "clean", "alpha", 2_500);
  assert.equal(await oneAtATime(due, async ({ e, r }) => (await x.pay(e.week, e.kind, r.key, toSend(r))).body as { result?: string }), 0);
  assert.deepEqual(sent(x), [["discord-1", 2_500], ["discord-2", 2_500], ["discord-1", 1_000], ["discord-2", 1_000]]);
});

test("before the migration what's owed is shown, and paying says the database isn't ready", async () => {
  const x = world({ missing: true });
  const v = await x.view();
  assert.deepEqual([v.blocked, v.events[0].rows.map((r) => [r.status, r.amount, r.canPay, r.canMark])], [NOT_READY_BONUS, [["unpaid", 2_500, false, false], ["unpaid", 2_500, false, false]]]);
  const r = await x.pay(0, "clean", "alpha", 2_500);
  assert.deepEqual([r.status, r.body.error], [503, NOT_READY_BONUS]);
  assert.equal(x.w.calls.length, 0);
  const broken = world({ broken: true });
  assert.ok((await broken.event(0, "clean")).rows.every((row) => row.status === "unknown" && !row.canPay && !row.canMark));
});

test("a changed figure sends nothing", async () => {
  const x = world();
  const r = await x.pay(0, "clean", "alpha", 2_000);
  assert.match(r.body.error as string, /changed to 2,500/);
  assert.equal(x.w.calls.length, 0);
});
