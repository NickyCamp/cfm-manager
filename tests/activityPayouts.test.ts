// Activity payouts (admin panel, Activity tab): the formula, the season totals per user, when a season can be paid, that a payout is
// sent once at most, recording one paid by hand, and that the public reason never names the admin. The real database adapter runs against a small in-memory client with the table's unique keys; UnbelievaBoat is a fake.
// No network, no database; every id and name is made up.
import { test } from "node:test";
import assert from "node:assert/strict";
import { getPayouts, HAS_LEFT, MARKED_LEFT, NO_CURRENT, NOT_READY, postPayouts } from "../src/lib/activityPayouts/api";
import { confirmLeagueData } from "../src/lib/league/load";
import { storageObject } from "../src/lib/storageCache";
import { DEFAULT_RATES, oneAtATime, parseRates, payoutFor, payUsers, ratesOf, seasonState, STUCK_MS } from "../src/lib/activityPayouts/rules";
import { league, member, season2027, SLUG, state, team, world, LEAGUE } from "./fixtures/payoutWorld";
import { keepSeason, seasonUsers, seasonYears, unwrappedWeeks } from "../src/lib/discord/activity";
import type { LeagueData } from "../src/lib/league/types";

// ---------- the formula ----------

test("payout: 100,000 less 15,000 a miss, never below 0, with the league's own amounts when set", () => {
  assert.equal(payoutFor(0, DEFAULT_RATES), 100_000);
  assert.equal(payoutFor(3, DEFAULT_RATES), 55_000);
  assert.equal(payoutFor(6, DEFAULT_RATES), 10_000);
  for (const n of [7, 8, 20]) assert.equal(payoutFor(n, DEFAULT_RATES), 0);
  assert.equal(payoutFor(2, ratesOf({ activityPayout: { base: 50_000, perMiss: 5_000 } })), 40_000);
  assert.deepEqual(ratesOf({}), DEFAULT_RATES);
  assert.deepEqual(ratesOf({ activityPayout: { base: -1, perMiss: "x" } }), DEFAULT_RATES);
  assert.deepEqual(parseRates("80000", 0), { base: 80_000, perMiss: 0 });
  for (const bad of [["", "1"], ["1.5", "1"], [-1, 1], [1, 20_000_000], [null, 1]]) assert.equal(parseRates(bad[0], bad[1]), null);
});

test("edited amounts apply to what isn't paid yet", async () => {
  const { deps, row } = world();
  assert.equal((await row("Alpha")).payout, 55_000);
  const saved = await postPayouts(SLUG, { op: "rates", base: "200000", perMiss: "20000" }, deps);
  assert.equal(saved.status, 200);
  assert.equal((await row("Alpha")).payout, 140_000);
  assert.equal((await row("Bravo")).payout, 200_000);
});

// ---------- the season's users ----------

test("a user who switched teams has one row with all his misses", async () => {
  const users = seasonUsers(season2027(), league(), 2027);
  const alpha = users.find((u) => u.key === "alpha")!;
  assert.deepEqual([alpha.missed, alpha.played, alpha.teams.sort()], [3, 1, ["AAA", "CCC"]]);
  const r = await world().row("Alpha");
  assert.deepEqual([r.games, r.misses, r.payout, r.teams.sort()], [4, 3, 55_000, ["AAA", "CCC"]]);
});

test("two activity names with one Discord account are one user, paid one base", () => {
  const users = [{ key: "alpha", name: "Alpha", teams: ["AAA"], tags: ["alpha"], played: 5, missed: 1 }, { key: "alpha-pc", name: "Alpha PC", teams: ["BBB"], tags: ["alpha-pc"], played: 1, missed: 2 }];
  const out = payUsers(users, [{ ...member(1, "alpha"), tags: ["alpha", "alpha-pc"] }], new Set(["alpha"]));
  assert.equal(out.length, 1);
  assert.deepEqual([out[0].name, out[0].misses, out[0].played, out[0].teams], ["Alpha", 3, 6, ["AAA", "BBB"]]);
});

test("an earlier season comes from the saved totals", async () => {
  const st = state([{ 1: ["Alpha", "P"] }], 2028);
  st.history = { "2027": { alpha: [10, 2], gone: [3, 1] } };
  st.historyTeams = { "2027": { gone: ["CCC"] } };
  const d = league({ year: 2028, stage: 1 });
  assert.deepEqual(seasonYears(st, d), [2028, 2027]);
  const users = seasonUsers(st, d, 2027);
  assert.deepEqual(users.map((u) => [u.key, u.played, u.missed, u.teams]), [["alpha", 10, 2, ["AAA"]], ["gone", 3, 1, ["CCC"]]]);
  const { view } = world({ st, d });
  const v = await view(2027);
  assert.equal(v.payable, true);
  assert.equal(v.rows.find((r) => r.key === "gone")!.status, "left");
  assert.equal((await view()).season, 2028, "the current season is the one shown first");
});

// ---------- when a season can be paid ----------

test("a season can be paid once it's over and its misses are counted", () => {
  const at = (year: number, stage: number, unwrapped = 0, activitySeason = 2027) => seasonState({ season: 2027, now: { year, stage }, activitySeason, unwrapped }).payable;
  assert.equal(at(2027, 0), false);
  assert.equal(at(2027, 1), false);
  assert.equal(at(2027, 2), true);
  assert.equal(at(2027, 2, 1), false, "a wrap-up is still to run");
  assert.equal(at(2028, 0), false, "tracking hasn't rolled over");
  assert.equal(at(2028, 0, 0, 2028), true);
});

test("the current season, not over, is only a projection", async () => {
  const { view, pay, w } = world({ d: league({ stage: 1, week: 5 }) });
  const v = await view();
  assert.equal(v.payable, false);
  assert.ok(v.rows.every((r) => r.status === "projected" && !r.canPay));
  const r = await pay("alpha", 55_000);
  assert.equal(r.status, 409);
  assert.equal(w.calls.length, 0);
});

test("in the offseason, a week that hasn't been wrapped up holds payment back", async () => {
  const st = season2027();
  const d = league();
  d.games = [{ id: 200, stage: 1, week: 22, home: 1, away: 2, hs: 7, as: 3, final: true, simmed: false, gotw: false }];
  assert.deepEqual(unwrappedWeeks(st, d), ["1:22"]);
  const { pay, w } = world({ st, d });
  assert.equal((await pay("alpha", 55_000)).status, 409);
  assert.equal(w.calls.length, 0);
});

// ---------- paying once ----------

test("paying sends the Tickets and marks the row; a second click sends nothing", async () => {
  const { pay, row, w } = world();
  const r = await pay("alpha", 55_000);
  assert.deepEqual([r.status, r.body.result], [200, "paid"]);
  assert.deepEqual(w.calls.map((c) => [c.userId, c.discordId, c.amount, c.season]), [["user-1", "discord-1", 55_000, 2027]]);
  const paid = await row("Alpha");
  assert.deepEqual([paid.status, paid.paid, paid.paidBy, paid.canPay], ["paid", 55_000, "Commish", false]);
  assert.equal((await pay("alpha", 55_000)).status, 409);
  assert.equal(w.calls.length, 1);
});

test("two admins at once: one payment", async () => {
  const { pay, w } = world();
  const [a, b] = await Promise.all([pay("alpha", 55_000), pay("alpha", 55_000)]);
  assert.deepEqual([a.status, b.status].sort(), [200, 409]);
  assert.equal(w.calls.length, 1);
  assert.equal(w.rows.length, 1);
});

test("a refusal from UnbelievaBoat marks it failed; it can be tried again, once", async () => {
  const { pay, row, w } = world();
  w.answer = async () => ({ ok: false, id: 5, error: "UnbelievaBoat 404: Unknown user" });
  const r = await pay("alpha", 55_000);
  assert.equal(r.body.result, "failed");
  const failed = await row("Alpha");
  assert.deepEqual([failed.status, failed.paid, failed.canPay], ["failed", 0, true]);
  assert.match(failed.note, /404/);
  w.answer = async () => ({ ok: true, id: 6 });
  const again = await Promise.all([pay("alpha", 55_000), pay("alpha", 55_000)]);
  assert.deepEqual(again.map((x) => x.status).sort(), [200, 409]);
  assert.equal(w.calls.length, 2);
  assert.equal((await row("Alpha")).status, "paid");
});

test("no clear answer leaves it on 'paying': no second send until an admin marks it", async () => {
  for (const error of ["The operation was aborted due to timeout", "UnbelievaBoat 502: bad gateway"]) {
    const { pay, row, deps, w } = world();
    w.answer = async () => ({ ok: false, id: 5, error });
    assert.equal((await pay("alpha", 55_000)).body.result, "unsure");
    const stuck = await row("Alpha");
    assert.deepEqual([stuck.status, stuck.stuck, stuck.canPay, stuck.pending], ["paying", true, false, 55_000]);
    assert.match(stuck.note, /check UnbelievaBoat before retrying/);
    assert.equal((await pay("alpha", 55_000)).status, 409);
    assert.equal(w.calls.length, 1);
    const resolved = await postPayouts(SLUG, { op: "resolve", season: 2027, id: stuck.recordId, as: "paid" }, deps);
    assert.equal(resolved.status, 200);
    const done = await row("Alpha");
    assert.deepEqual([done.status, done.paid, done.paidBy], ["paid", 55_000, "Commish (marked)"]);
    assert.equal((await postPayouts(SLUG, { op: "resolve", season: 2027, id: stuck.recordId, as: "failed" }, deps)).status, 409);
  }
});

test("a payment still in flight can't be marked; an old claim with no answer can, and marked failed it can be sent again", async () => {
  const { row, deps, pay, w } = world();
  w.rows.push({ id: "p9", league_id: LEAGUE, season: 2027, user_key: "alpha", user_name: "Alpha", aliases: ["alpha"], discord_user_id: "discord-1", status: "paying", source: "ub", amount: 0, misses: 0,
    pending_amount: 55_000, pending_misses: 3, base: 100_000, per_miss: 15_000, claim: "t1", claimed_at: w.time.toISOString(), move_id: null, error: null, paid_at: null, paid_by: null });
  const fresh = await row("Alpha");
  assert.deepEqual([fresh.status, fresh.stuck], ["paying", false]);
  assert.equal((await postPayouts(SLUG, { op: "resolve", season: 2027, id: "p9", as: "failed" }, deps)).status, 409);
  w.time = new Date(w.time.getTime() + STUCK_MS + 1000);
  assert.equal((await row("Alpha")).stuck, true);
  assert.equal((await postPayouts(SLUG, { op: "resolve", season: 2027, id: "p9", as: "failed" }, deps)).status, 200);
  assert.equal((await row("Alpha")).status, "failed");
  assert.equal((await pay("alpha", 55_000)).status, 200);
  assert.equal(w.calls.length, 1);
});

// ---------- corrections after paying ----------

test("a correction after payment shows the difference, paid only when asked, once", async () => {
  const { pay, row, w } = world();
  await pay("alpha", 55_000);
  w.st.games["100"].by["1"].s = "P"; // an admin fixes one miss
  const r = await row("Alpha");
  assert.deepEqual([r.status, r.misses, r.payout, r.paid, r.difference, r.canPay, r.canPayDifference], ["paid", 2, 70_000, 55_000, 15_000, false, true]);
  assert.equal(w.calls.length, 1, "nothing is sent on its own");
  const both = await Promise.all([pay("alpha", 15_000, "difference"), pay("alpha", 15_000, "difference")]);
  assert.deepEqual(both.map((x) => x.status).sort(), [200, 409]);
  assert.deepEqual(w.calls.map((c) => c.amount), [55_000, 15_000]);
  const after = await row("Alpha");
  assert.deepEqual([after.paid, after.difference, after.canPayDifference], [70_000, 0, false]);
});

test("a failed or unanswered difference keeps what was already paid", async () => {
  const { pay, row, deps, w } = world();
  await pay("alpha", 55_000);
  w.st.games["100"].by["1"].s = "P";
  w.answer = async () => ({ ok: false, id: 8, error: "UnbelievaBoat 403: no access" });
  await pay("alpha", 15_000, "difference");
  let r = await row("Alpha");
  assert.deepEqual([r.status, r.paid, r.difference, r.canPayDifference], ["paid", 55_000, 15_000, true]);
  w.answer = async () => ({ ok: false, id: 9, error: "fetch failed" });
  await pay("alpha", 15_000, "difference");
  r = await row("Alpha");
  assert.deepEqual([r.status, r.stuck, r.paid, r.pending, r.canPayDifference], ["paying", true, 55_000, 15_000, false]);
  await postPayouts(SLUG, { op: "resolve", season: 2027, id: r.recordId, as: "failed" }, deps);
  r = await row("Alpha");
  assert.deepEqual([r.status, r.paid, r.difference], ["paid", 55_000, 15_000]);
});

test("a difference Pay can't send (paid to another Discord account) can be marked paid by hand, once, and then shows nothing owed", async () => {
  const { pay, mark, row, w } = world();
  await pay("alpha", 55_000);
  w.st.games["100"].by["1"].s = "P";
  w.rows[0].discord_user_id = "discord-9"; // the season was paid to an account that isn't theirs now
  const r = await row("Alpha");
  assert.deepEqual([r.difference, r.canPayDifference, r.canMark], [15_000, false, true]);
  assert.equal((await mark("alpha", 55_000)).status, 409, "the figure to mark is the difference, not the season");
  const both = await Promise.all([mark("alpha", 15_000), mark("alpha", 15_000)]);
  assert.deepEqual(both.map((x) => x.status).sort(), [200, 409]);
  const after = await row("Alpha");
  assert.deepEqual([after.paid, after.difference, after.canMark], [70_000, 0, false]);
  assert.equal(w.calls.length, 1, "nothing more is sent");
});

test("fewer than paid is shown, never taken back; new amounts don't reopen a paid season", async () => {
  const { pay, row, deps, w } = world();
  await pay("alpha", 55_000);
  w.st.games["103"].by["3"].s = "M";
  assert.equal((await row("Alpha")).difference, -15_000);
  assert.equal((await pay("alpha", -15_000, "difference")).status, 409);
  w.st.games["103"].by["3"].s = "P";
  await postPayouts(SLUG, { op: "rates", base: 500_000, perMiss: 0 }, deps);
  const r = await row("Alpha");
  assert.deepEqual([r.payout, r.difference, r.canPayDifference], [55_000, 0, false]);
  assert.equal(w.calls.length, 1);
});

test("a rename after paying doesn't make the user look unpaid", async () => {
  const { pay, view, w } = world();
  await pay("alpha", 55_000);
  w.st.admin = { names: { alpha: "Al" } };
  const v = await view();
  const al = v.rows.filter((r) => r.name === "Al");
  assert.deepEqual(al.map((r) => [r.key, r.status, r.paid, r.canPay]), [["name:al", "paid", 55_000, false]]);
  assert.equal(v.rows.length, 2);
  assert.equal((await pay("name:al", 55_000)).status, 409);
  assert.equal(w.calls.length, 1);
});

test("a payment stays listed when its user drops off the activity", async () => {
  const { pay, view, w } = world();
  await pay("alpha", 55_000);
  for (const g of Object.values(w.st.games)) { delete g.by["1"]; delete g.by["3"]; }
  const gone = (await view()).rows.find((r) => r.name === "Alpha")!;
  assert.deepEqual([gone.key, gone.status, gone.paid, gone.canPay], ["", "paid", 55_000, false]);
});

// ---------- refusals ----------

test("no Discord link, a changed figure, or not the commissioner: nothing is sent", async () => {
  const { pay, row, deps, w } = world({ members: [member(1, "alpha"), member(2, "bravo", false)] });
  assert.equal((await row("Bravo")).status, "unlinked");
  assert.equal((await pay("bravo", 100_000)).status, 409);
  assert.equal((await pay("alpha", 100_000)).status, 409);
  w.admin = false;
  assert.equal((await pay("alpha", 55_000)).status, 403);
  assert.equal((await getPayouts(SLUG, null, deps)).status, 403);
  assert.equal(w.calls.length, 0);
});

test("before the migration the activity and payouts still show, and paying says the database isn't ready", async () => {
  const { view, pay, w } = world({ missing: true });
  const v = await view();
  assert.equal(v.blocked, NOT_READY);
  assert.deepEqual(v.rows.map((r) => [r.name, r.payout, r.status, r.canPay]), [["Alpha", 55_000, "unpaid", false], ["Bravo", 100_000, "unpaid", false]]);
  const r = await pay("alpha", 55_000);
  assert.deepEqual([r.status, r.body.error], [503, NOT_READY]);
  assert.equal(w.calls.length, 0);
});

test("records that can't be read are never shown as unpaid", async () => {
  const { view, pay, w } = world({ broken: true });
  assert.ok((await view()).rows.every((r) => r.status === "unknown" && !r.canPay));
  assert.equal((await pay("alpha", 55_000)).status, 503);
  assert.equal(w.calls.length, 0);
});

// ---------- paid by hand ----------

test("marking paid by hand records the computed payout, sends nothing, and can't then be paid", async () => {
  const { mark, pay, row, w } = world({ noWallet: true });
  const before = await row("Alpha");
  assert.deepEqual([before.canPay, before.canMark], [false, true], "no Tickets set up is no reason not to record it");
  const r = await mark("alpha", 55_000);
  assert.deepEqual([r.status, r.body.ok], [200, true]);
  assert.deepEqual(w.rows.map((x) => [x.status, x.source, x.amount, x.misses, x.paid_by, x.discord_user_id, x.move_id]), [["paid", "manual", 55_000, 3, "Commish", "discord-1", null]]);
  const after = await row("Alpha");
  assert.deepEqual([after.status, after.byHand, after.paid, after.paidBy, after.canMark, after.canPay], ["paid", true, 55_000, "Commish", false, false]);
  assert.equal((await mark("alpha", 55_000)).status, 409);
  w.noWallet = false;
  assert.equal((await pay("alpha", 55_000)).status, 409);
  assert.equal(w.calls.length, 0);
});

test("a Pay and a mark at the same moment: only one happens", async () => {
  for (const markFirst of [true, false]) {
    const { mark, pay, w } = world();
    const both = await Promise.all(markFirst ? [mark("alpha", 55_000), pay("alpha", 55_000)] : [pay("alpha", 55_000), mark("alpha", 55_000)]);
    assert.deepEqual(both.map((x) => x.status).sort(), [200, 409]);
    assert.equal(w.rows.length, 1);
    assert.equal(w.calls.length, w.rows[0].source === "ub" ? 1 : 0);
  }
});

test("a failed payment can be marked by hand; a waiting one, a projected season and a missing table can't", async () => {
  const failed = world();
  failed.w.answer = async () => ({ ok: false, id: 5, error: "UnbelievaBoat 404: Unknown user" });
  await failed.pay("alpha", 55_000);
  const raced = await Promise.all([failed.mark("alpha", 55_000), failed.pay("alpha", 55_000)]);
  assert.deepEqual(raced.map((x) => x.status).sort(), [200, 409]);
  assert.equal(failed.w.rows.length, 1);

  const waiting = world();
  waiting.w.answer = async () => ({ ok: false, id: 5, error: "fetch failed" });
  await waiting.pay("alpha", 55_000);
  assert.equal((await waiting.row("Alpha")).canMark, false);
  assert.equal((await waiting.mark("alpha", 55_000)).status, 409);

  const projected = world({ d: league({ stage: 1, week: 5 }) });
  assert.equal((await projected.mark("alpha", 55_000)).status, 409);
  assert.equal(projected.w.rows.length, 0);

  const missing = world({ missing: true });
  assert.equal((await missing.row("Alpha")).canMark, false);
  assert.equal((await missing.mark("alpha", 55_000)).status, 503);

  const stranger = world();
  stranger.w.admin = false;
  assert.equal((await stranger.mark("alpha", 55_000)).status, 403);
  assert.equal(stranger.w.rows.length, 0);
});

test("a user with no Discord link can be marked, and stays paid once linked", async () => {
  const members = [member(1, "alpha"), member(2, "bravo", false)];
  const { mark, pay, row, w } = world({ members });
  assert.deepEqual([(await row("Bravo")).status, (await row("Bravo")).canMark], ["unlinked", true]);
  assert.equal((await mark("bravo", 100_000)).status, 200);
  assert.equal(w.rows[0].discord_user_id, null);
  members[1] = member(2, "bravo");
  const linked = await row("Bravo");
  assert.deepEqual([linked.status, linked.byHand, linked.canPay], ["paid", true, false]);
  assert.equal((await pay("bravo", 100_000)).status, 409);
  assert.equal(w.calls.length, 0);
});

// ---------- the public log ----------

test("what goes to the trade log and UnbelievaBoat never names the paying admin", async () => {
  const { pay, row, w } = world();
  await pay("alpha", 55_000);
  w.st.games["100"].by["1"].s = "P";
  await pay("alpha", 15_000, "difference");
  assert.deepEqual(w.calls.map((c) => c.reason), ["CFM Manager activity payout, 2027 season", "CFM Manager activity payout, 2027 season"]);
  assert.ok(!JSON.stringify(w.calls).includes("Commish"));
  assert.equal((await row("Alpha")).paidBy, "Commish", "the private record still has it");
});

// ---------- who is paid for a named user ----------

/** BBB's games count for "Lee" whatever EA account runs it (the seed's teamNames). */
const named = (users: string[], season = 2027) => {
  const st = state(users.map((u) => ({ 2: [u, "P"] as [string, "P"] })), season);
  st.seed = { seasons: [], gamesPerSeason: 17, rows: [], teamNames: { BBB: "Lee" } };
  return st;
};
const newOwner = (over: Partial<LeagueData["season"]> = {}) => league(over, [team(1, "AAA", "Alpha"), team(2, "BBB", "Newcomer")]);
const leeMembers = [member(1, "oldlee"), member(2, "newcomer")];

test("a team handed over in the offseason: the season belongs to who played it, never to who has the team now", async () => {
  const gone = world({ st: named(["OldLee", "OldLee"]), d: newOwner(), members: leeMembers });
  const lee = await gone.row("Lee");
  assert.deepEqual([lee.discordName, lee.status, lee.canPay], ["disc1", "left", false]);
  assert.equal((await gone.pay("name:lee", 100_000)).status, 409);
  assert.equal(gone.w.calls.length, 0, "neither the user who left nor the new one");
  // he took another team: still in the league
  const moved = world({ st: named(["OldLee", "OldLee"]), d: league({}, [team(2, "BBB", "Newcomer"), team(3, "CCC", "OldLee")]), members: leeMembers });
  assert.equal((await moved.pay("name:lee", 100_000)).status, 200);
  assert.deepEqual(moved.w.calls.map((c) => c.discordId), ["discord-1"]);
});

test("an earlier season never takes today's team owner: unknown is not linked, and can only be marked by hand", async () => {
  const st = named(["Newcomer"], 2028);
  st.history = { "2027": { "name:lee": [10, 1] } };
  const { row, pay, mark, w } = world({ st, d: newOwner({ year: 2028, stage: 1 }), members: leeMembers });
  const lee = await row("Lee", 2027);
  assert.deepEqual([lee.status, lee.whoUnknown, lee.discordName, lee.canPay, lee.canMark], ["unlinked", true, null, false, true]);
  assert.equal((await pay("name:lee", 85_000, "pay", 2027)).status, 409);
  assert.equal(w.calls.length, 0);
  assert.equal((await mark("name:lee", 85_000, 2027)).status, 200);
});

test("the rollover records who played as a named user, and that is who an earlier season pays", async () => {
  const st = named(["OldLee", "OldLee"]);
  assert.equal(keepSeason(st, newOwner({ year: 2028, stage: 0 })), true);
  assert.deepEqual(st.historyTags?.["2027"], { "name:lee": ["oldlee"] });
  assert.deepEqual(st.historyTeams?.["2027"], { "name:lee": ["BBB"] });
  Object.assign(st, { season: 2028, games: {}, wrapped: [] });
  const { row } = world({ st, d: newOwner({ year: 2028, stage: 0 }), members: leeMembers });
  assert.equal((await row("Lee", 2027)).discordName, "disc1");
});

test("two accounts behind one team name can't be told apart; a user change's own account can", () => {
  assert.deepEqual(seasonUsers(named(["OldLee", "Newcomer"]), newOwner(), 2027)[0].tags, []);
  const st = state([{ 2: ["NewAcct", "P"] }]);
  st.admin = { names: { newacct: "Sam" }, changes: [{ team: "BBB", year: 2027, week: 0, name: "Sam", before: "OldAcct", ea: "NewAcct", at: "a", by: "x" }] };
  assert.deepEqual(seasonUsers(st, newOwner(), 2027)[0].tags, ["newacct"]);
  // EA never showed the new user: the old user's account isn't taken for him
  st.admin = { changes: [{ team: "BBB", year: 2027, week: 0, name: "Sam", before: "OldAcct", ea: null, at: "a", by: "x" }] };
  st.games["100"].by["2"].u = "OldAcct";
  const sam = seasonUsers(st, newOwner(), 2027)[0];
  assert.deepEqual([sam.key, sam.tags], ["name:sam", []]);
});

// ---------- pay all ----------

test("pay all goes on past a user's own refusal and stops on what would stop everyone", async () => {
  const st = state([{ 1: ["Alpha", "P"], 2: ["Bravo", "M"], 3: ["Cara", "P"] }]);
  const d = league({}, [team(1, "AAA", "Alpha"), team(2, "BBB", "Bravo"), team(3, "CCC", "Cara")]);
  const members = [member(1, "alpha"), member(2, "bravo"), member(3, "cara")];
  const { view, pay, w } = world({ st, d, members });
  const due = (await view()).rows.filter((r) => r.canPay);
  // after the list was loaded: another admin paid Alpha, and Bravo's miss was fixed
  await pay("alpha", 100_000);
  w.st.games["100"].by["2"].s = "P";
  const results: (string | undefined)[] = [];
  const one = async (r: (typeof due)[number]) => {
    const a = await pay(r.key, r.payout);
    results.push(a.body.result as string);
    return a.body as { result?: string };
  };
  assert.equal(await oneAtATime(due, one), 0);
  assert.deepEqual(results, ["skipped", "skipped", "paid"]);
  assert.deepEqual(w.calls.map((c) => c.discordId), ["discord-1", "discord-3"]);
  w.admin = false;
  results.length = 0;
  assert.equal(await oneAtATime(due, one), 2);
  assert.deepEqual(results, [undefined]);
});

test("every refusal of one user's own payment says so", async () => {
  const { pay, w } = world({ members: [member(1, "alpha"), member(2, "bravo", false)] });
  for (const r of [await pay("nobody", 1), await pay("bravo", 100_000), await pay("alpha", 1)]) assert.equal(r.body.result, "skipped");
  assert.equal(w.calls.length, 0);
});

// ---------- two failed rows ----------

test("with two failed rows the one holding the current Discord account is retried and the other retired", async () => {
  const { pay, row, w } = world();
  const failed = (id: string, key: string, discord: string) => ({ id, league_id: LEAGUE, season: 2027, user_key: key, user_name: "Alpha", aliases: ["alpha"], discord_user_id: discord, status: "failed", source: "ub",
    amount: 0, misses: 0, pending_amount: null, pending_misses: null, base: 100_000, per_miss: 15_000, claim: null, claimed_at: null, move_id: null, error: "Not sent", paid_at: null, paid_by: null });
  w.rows.push(failed("p1", "alpha", "discord-9"), failed("p2", "name:al", "discord-1"));
  const both = await Promise.all([pay("alpha", 55_000), pay("alpha", 55_000)]);
  assert.deepEqual(both.map((x) => x.status).sort(), [200, 409]);
  assert.deepEqual(w.rows.map((r) => [r.id, r.status, r.discord_user_id]), [["p1", "superseded", "discord-9"], ["p2", "paid", "discord-1"]]);
  assert.equal(w.calls.length, 1);
  const alpha = await row("Alpha");
  assert.deepEqual([alpha.status, alpha.paid], ["paid", 55_000]);
});

// ---------- only users still in the league are paid ----------

/** Bravo's team has no user any more. */
const bravoGone = () => league({}, [team(1, "AAA", "Alpha"), team(2, "BBB", ""), team(3, "CCC", "")]);

test("someone who left isn't paid: the status says so, Pay refuses, and marking by hand still works", async () => {
  const { row, pay, mark, w } = world({ d: bravoGone() });
  const bravo = await row("Bravo");
  assert.deepEqual([bravo.status, bravo.left, bravo.payout, bravo.canPay, bravo.canPayDifference, bravo.canMark], ["left", true, 100_000, false, false, true]);
  const r = await pay("bravo", 100_000);
  assert.deepEqual([r.status, r.body.result, r.body.error], [409, "skipped", HAS_LEFT]);
  assert.deepEqual([w.calls.length, w.rows.length], [0, 0]);
  assert.equal((await mark("bravo", 100_000)).status, 200);
  const marked = await row("Bravo");
  assert.deepEqual([marked.status, marked.byHand, marked.paid], ["paid", true, 100_000]);
  assert.equal(w.calls.length, 0);
});

test("leaving after a failed payment, or during the season, shows the same", async () => {
  const x = world();
  x.w.answer = async () => ({ ok: false, id: 5, error: "UnbelievaBoat 404: Unknown user" });
  await x.pay("bravo", 100_000);
  x.w.d = bravoGone();
  const failed = await x.row("Bravo");
  assert.deepEqual([failed.status, failed.canPay, failed.canMark], ["left", false, true]);
  assert.equal((await x.pay("bravo", 100_000)).body.error, HAS_LEFT);
  assert.equal(x.w.calls.length, 1);

  const early = world({ d: league({ stage: 1, week: 5 }, [team(1, "AAA", "Alpha")]) });
  assert.deepEqual((await early.view()).rows.map((r) => [r.name, r.status, r.canMark]), [["Alpha", "projected", false], ["Bravo", "left", false]]);
});

test("Pay difference never goes to someone who has left since they were paid", async () => {
  const { pay, row, w } = world();
  await pay("alpha", 55_000);
  w.st.games["100"].by["1"].s = "P";
  w.d = league({}, [team(2, "BBB", "Bravo")]);
  const r = await row("Alpha");
  assert.deepEqual([r.status, r.left, r.difference, r.canPayDifference], ["paid", true, 15_000, false]);
  const again = await pay("alpha", 15_000, "difference");
  assert.deepEqual([again.body.result, again.body.error], ["skipped", HAS_LEFT]);
  assert.deepEqual(w.calls.map((c) => c.amount), [55_000]);
});

test("Pay all skips someone who left after the list was loaded and goes on to the next", async () => {
  const st = state([{ 1: ["Alpha", "P"], 2: ["Bravo", "P"], 3: ["Cara", "P"] }]);
  const all = [team(1, "AAA", "Alpha"), team(2, "BBB", "Bravo"), team(3, "CCC", "Cara")];
  const { view, pay, w } = world({ st, d: league({}, all), members: [member(1, "alpha"), member(2, "bravo"), member(3, "cara")] });
  const due = (await view()).rows.filter((r) => r.canPay);
  w.answer = async () => { w.d = league({}, [all[0], all[2]]); return { ok: true, id: 7 }; };
  const said: unknown[] = [];
  const left = await oneAtATime(due, async (r) => {
    const a = (await pay(r.key, r.payout)).body as { result?: string };
    said.push(a.result);
    return a;
  });
  assert.deepEqual([left, said], [0, ["paid", "skipped", "paid"]]);
  assert.deepEqual(w.calls.map((c) => c.discordId), ["discord-1", "discord-3"]);
});

test("someone who switched teams is paid on every miss, their old teams' included", async () => {
  const d = league({}, [team(1, "AAA", "Newbie"), team(2, "BBB", "ALPHA"), team(3, "CCC", "")]);
  const { row, pay, w } = world({ d });
  const alpha = await row("Alpha");
  assert.deepEqual([alpha.status, alpha.misses, alpha.payout, alpha.teams.sort()], ["unpaid", 3, 55_000, ["AAA", "CCC"]]);
  assert.equal((await pay("alpha", 55_000)).status, 200);
  assert.deepEqual(w.calls.map((c) => [c.discordId, c.amount]), [["discord-1", 55_000]]);
});

test("another gamertag connected under the same Discord account still counts as here", async () => {
  const members = [{ ...member(1, "alpha"), tags: ["alpha", "alpha-new"] }, member(2, "bravo")];
  const { row, pay } = world({ d: league({}, [team(1, "AAA", "Alpha-New")]), members });
  assert.equal((await row("Alpha")).status, "unpaid");
  assert.equal((await pay("alpha", 55_000)).status, 200);
  // and one connected by a second site user with the same Discord account
  const two = [member(1, "alpha"), { ...member(2, "alpha-alt"), discordId: "discord-1" }, member(3, "bravo")];
  assert.equal((await world({ d: league({}, [team(4, "DDD", "alpha-alt")]), members: two }).row("Alpha")).status, "unpaid");
});

/** Alpha moved from AAA to BBB in week 1 (3 misses over both). Later records on BBB name him as its old user (what the guess for a
 *  blank "old user" gives) and call it a CPU: both used to shut him out. */
const movedToBbb = (year: number) => {
  const st = state([
    { 1: ["Alpha", "M"], 2: ["Bravo", "P"] },
    { 1: ["Newbie", "P"], 2: ["Alpha", "M"] },
    { 2: ["Alpha", "M"] },
    { 2: ["Alpha", "P"] },
  ]);
  st.admin = {
    changes: [
      { team: "AAA", year: 2027, week: 1, name: "Newbie", before: "Alpha", ea: "Newbie", at: "a", by: "x" },
      { team: "BBB", year, week: 10, name: "Al", before: "Alpha", ea: null, at: "b", by: "x" },
    ],
    cpu: [{ team: "BBB", year, from: 10, at: "c", by: "x" }],
  };
  return st;
};
const movedTeams = [team(1, "AAA", "Newbie"), team(2, "BBB", "Alpha")];

test("moved from AAA to BBB in week 1: still here in season, in the offseason and the next year, whatever the admin records say", async () => {
  for (const [now, year] of [[{ stage: 1, week: 12 }, 2027], [{ stage: 2 }, 2027], [{ year: 2028, stage: 1, week: 12 }, 2028]] as const) {
    const st = movedToBbb(year);
    if (year === 2028) { st.history = { "2027": { alpha: [1, 3] } }; st.season = 2028; st.games = {}; st.wrapped = []; }
    const x = world({ st, d: league(now, movedTeams) });
    const alpha = (await x.view(2027)).rows.find((r) => r.discordName === "disc1")!;
    assert.deepEqual([alpha.left, alpha.misses], [false, 3], `${year} stage ${now.stage}`);
    if (now.stage === 1 && year === 2027) continue; // only a projection so far
    assert.equal((await x.pay(alpha.key, 55_000)).status, 200);
    assert.deepEqual(x.w.calls.map((c) => [c.discordId, c.amount]), [["discord-1", 55_000]]);
  }
});

test("gamertags are compared whole, underscores and all, whatever the case", async () => {
  const st = state([{ 1: ["Al_Pha", "P"] }]);
  st.admin = { changes: [{ team: "AAA", year: 2027, week: 1, name: "Sam", before: "AlPha", ea: null, at: "a", by: "x" }] };
  const here = world({ st, d: league({}, [team(2, "BBB", "AL_PHA")]), members: [member(1, "al_pha")] });
  assert.equal((await here.view()).rows[0].left, false);
  const gone = world({ st, d: league({}, [team(2, "BBB", "AlPha")]), members: [member(1, "al_pha")] });
  assert.equal((await gone.view()).rows[0].left, true);
});

// ---------- the two marks ----------

/** Bravo now plays as Bravo_New. Connecting it overwrote his old gamertag, or (`kept`) it's still the only one connected. */
const renamed = (o: { kept?: boolean } = {}) => world({
  d: league({}, [team(1, "AAA", "Alpha"), team(2, "BBB", "Bravo_New")]),
  members: [member(1, "alpha"), { ...member(2, "bravo"), tags: [o.kept ? "bravo" : "bravo_new"] }],
});
type World = ReturnType<typeof world>;
const playsAs = (x: World, key: string, tag: string | null, season = 2027) => postPayouts(SLUG, { op: "here", season, key, on: tag != null, tag }, x.deps);
const markLeft = (x: World, key: string, on: boolean, season = 2027) => postPayouts(SLUG, { op: "left", season, key, on }, x.deps);

test("a renamed user who reconnected is paid through the new gamertag once the commissioner says who he plays as", async () => {
  const x = renamed();
  const before = await x.row("Bravo");
  assert.deepEqual([before.status, before.playsAs, before.canPay, before.discordName], ["left", null, false, null]);
  assert.match(String((await x.pay("bravo", 100_000)).body.error), /left, or renamed: check and mark/);
  assert.deepEqual((await x.view()).teamUsers, [{ name: "Alpha", team: "AAA" }, { name: "Bravo_New", team: "BBB" }]);
  assert.equal((await playsAs(x, "bravo", "Bravo_New")).body.ok, true);
  assert.deepEqual(x.w.st.stillHere, { "2027": { bravo: "bravo_new" } });
  const marked = await x.row("Bravo");
  assert.deepEqual([marked.status, marked.left, marked.playsAs, marked.canPay, marked.discordName], ["unpaid", false, "bravo_new", true, "disc2"]);
  assert.equal(x.w.rows.length, 0, "a mark records no payment");
  assert.equal((await x.pay("bravo", 100_000)).status, 200);
  assert.deepEqual(x.w.calls.map((c) => [c.discordId, c.amount]), [["discord-2", 100_000]]);
});

test("a marked user who leaves afterwards isn't paid, and the mark can be undone or pointed at another gamertag", async () => {
  const x = renamed({ kept: true });
  await playsAs(x, "bravo", "Bravo_New");
  assert.equal((await x.row("Bravo")).canPay, true);
  x.w.d = league({}, [team(1, "AAA", "Alpha"), team(2, "BBB", "Stranger")]);
  const gone = await x.row("Bravo");
  assert.deepEqual([gone.status, gone.playsAs, gone.canPay], ["left", "bravo_new", false]);
  assert.equal((await x.pay("bravo", 100_000)).status, 409);
  assert.equal(x.w.calls.length, 0);
  assert.equal((await playsAs(x, "bravo", null)).body.ok, true);
  assert.deepEqual([x.w.st.stillHere, (await x.row("Bravo")).playsAs], [undefined, null]);
  assert.equal((await playsAs(x, "bravo", null)).status, 409, "nothing to undo");
});

test("only a commissioner marks, only with a gamertag on a team, for one season, and never in place of unreadable data", async () => {
  const x = renamed();
  x.w.admin = false;
  assert.deepEqual([(await playsAs(x, "bravo", "Bravo_New")).status, (await markLeft(x, "alpha", true)).status], [403, 403]);
  assert.deepEqual([x.w.st.stillHere, x.w.st.leftLeague], [undefined, undefined]);
  x.w.admin = true;
  assert.equal((await playsAs(x, "bravo", "Nobody")).status, 409);
  assert.equal((await playsAs(x, "alpha", "Bravo_New")).status, 409, "already on a team");
  assert.equal((await playsAs(x, "nobody", "Bravo_New")).status, 409);
  x.w.st.history = { "2026": { bravo: [3, 0] } };
  await playsAs(x, "bravo", "Bravo_New");
  assert.deepEqual([(await x.row("bravo", 2026)).status, (await x.row("bravo", 2026)).playsAs], ["left", null]);
  x.w.stale = true;
  const stale = await x.row("Bravo");
  assert.deepEqual([stale.canPay, stale.playsAs, (await x.view()).teamUsers], [false, "bravo_new", []]);
  assert.equal((await playsAs(x, "alpha", "Bravo_New")).status, 503);
  assert.deepEqual([(await x.pay("bravo", 100_000)).status, x.w.calls.length], [503, 0]);
});

test("picking someone else's gamertag doesn't move the money while the old one is still linked", async () => {
  const x = renamed({ kept: true });
  await playsAs(x, "bravo", "Alpha");
  const r = await x.row("Bravo");
  assert.deepEqual([r.status, r.canPay], ["unlinked", false]);
  assert.match(r.note, /different Discord accounts/);
  assert.equal((await x.pay("bravo", 100_000)).status, 409);
});

test("a rename in the middle of a season: the two names become one user, paid once", async () => {
  const st = state([{ 1: ["Alpha", "P"], 2: ["Bravo", "M"] }, { 1: ["Alpha", "P"], 2: ["Bravo_New", "P"] }, { 2: ["Bravo_New", "P"] }]);
  const d = league({}, [team(1, "AAA", "Alpha"), team(2, "BBB", "Bravo_New")]);
  const x = world({ st, d, members: [member(1, "alpha"), { ...member(2, "bravo"), tags: ["bravo_new"] }] });
  assert.equal((await x.pay("bravo_new", 100_000)).status, 200);
  assert.equal((await playsAs(x, "bravo", "Bravo_New")).body.ok, true);
  const rows = (await x.view()).rows;
  assert.deepEqual(rows.map((r) => [r.key, r.status, r.misses, r.difference]), [["alpha", "unpaid", 0, 0], ["bravo_new", "paid", 1, -15_000]]);
  assert.equal(x.w.calls.length, 1);
});

test("Left the league stops a user EA still lists, records nothing, and can be undone", async () => {
  const x = world();
  assert.equal((await x.row("Bravo")).canPay, true);
  assert.equal((await markLeft(x, "bravo", true)).body.ok, true);
  assert.deepEqual([x.w.st.leftLeague, x.w.rows.length], [{ "2027": ["bravo"] }, 0]);
  const gone = await x.row("Bravo");
  assert.deepEqual([gone.status, gone.left, gone.markedLeft, gone.canPay, gone.canMark], ["left", true, true, false, true]);
  const r = await x.pay("bravo", 100_000);
  assert.deepEqual([r.body.result, r.body.error], ["skipped", MARKED_LEFT]);
  assert.equal(x.w.calls.length, 0);
  assert.equal((await markLeft(x, "bravo", true)).status, 409);
  assert.equal((await playsAs(x, "bravo", "Bravo")).status, 409, "it wins: take it off first");
  assert.equal((await markLeft(x, "bravo", false)).body.ok, true);
  assert.deepEqual([x.w.st.leftLeague, (await x.row("Bravo")).canPay], [undefined, true]);
  assert.equal((await markLeft(x, "bravo", false)).status, 409);
});

test("Left the league wins over a gamertag mark, and holds back a difference", async () => {
  const x = renamed();
  await playsAs(x, "bravo", "Bravo_New");
  await markLeft(x, "bravo", true);
  assert.deepEqual([(await x.row("Bravo")).status, (await x.pay("bravo", 100_000)).status], ["left", 409]);

  const paid = world();
  await paid.pay("alpha", 55_000);
  paid.w.st.games["100"].by["1"].s = "P";
  await markLeft(paid, "alpha", true);
  const row = await paid.row("Alpha");
  assert.deepEqual([row.status, row.left, row.difference, row.canPayDifference], ["paid", true, 15_000, false]);
  assert.equal((await paid.pay("alpha", 15_000, "difference")).body.error, MARKED_LEFT);
  assert.deepEqual(paid.w.calls.map((c) => c.amount), [55_000]);
});

test("a Left the league mark made while Pay all runs is obeyed, and the rest are still paid", async () => {
  const st = state([{ 1: ["Alpha", "P"], 2: ["Bravo", "P"], 3: ["Cara", "P"] }]);
  const d = league({}, [team(1, "AAA", "Alpha"), team(2, "BBB", "Bravo"), team(3, "CCC", "Cara")]);
  const x = world({ st, d, members: [member(1, "alpha"), member(2, "bravo"), member(3, "cara")] });
  const due = (await x.view()).rows.filter((r) => r.canPay);
  x.w.answer = async () => { if (x.w.calls.length === 1) await markLeft(x, "bravo", true); return { ok: true, id: 7 }; };
  assert.equal(await oneAtATime(due, async (r) => (await x.pay(r.key, r.payout)).body as { result?: string }), 0);
  assert.deepEqual(x.w.calls.map((c) => c.discordId), ["discord-1", "discord-3"]);
});

test("when who runs the teams can't be read, nothing is paid and nobody is called gone", async () => {
  for (const break_ of [
    (w: ReturnType<typeof world>["w"]) => { w.stale = true; },
    (w: ReturnType<typeof world>["w"]) => { w.d = league({}, [team(1, "AAA", ""), team(2, "BBB", "")]); },
    (w: ReturnType<typeof world>["w"]) => { w.d = league({}, []); },
  ]) {
    const { view, pay, mark, w } = world();
    break_(w);
    const v = await view();
    assert.deepEqual([v.current, v.blocked], [false, NO_CURRENT]);
    assert.ok(v.rows.every((r) => r.status === "unpaid" && !r.left && !r.canPay && !r.canPayDifference));
    const r = await pay("alpha", 55_000);
    assert.deepEqual([r.status, r.body.error], [503, NO_CURRENT]);
    assert.deepEqual([w.calls.length, w.rows.length], [0, 0]);
    assert.equal((await mark("alpha", 55_000)).status, 200, "recording sends nothing");
  }
  const { deps, pay, mark, w } = world();
  w.noData = true;
  for (const r of [await getPayouts(SLUG, null, deps), await pay("alpha", 55_000), await mark("alpha", 55_000)]) assert.deepEqual([r.status, r.body.error], [503, NO_CURRENT]);
  assert.deepEqual([w.calls.length, w.rows.length], [0, 0]);
});

test("an old copy kept through a storage outage doesn't pass as current", async () => {
  const realFetch = globalThis.fetch, url = process.env.NEXT_PUBLIC_SUPABASE_URL, local = process.env.LOCAL_LEAGUE_DATA;
  process.env.NEXT_PUBLIC_SUPABASE_URL = "http://storage.test";
  delete process.env.LOCAL_LEAGUE_DATA;
  let down = false;
  globalThis.fetch = (async (_u: string | URL | Request, init?: RequestInit) => {
    if (down) throw new Error("storage is down");
    return new Response(init?.method === "HEAD" ? null : "{}", { status: 200, headers: { "last-modified": "Mon, 01 Mar 2027 00:00:00 GMT", "content-length": "2" } });
  }) as typeof fetch;
  try {
    assert.equal(await confirmLeagueData("confirm-test"), true);
    down = true;
    assert.equal(await confirmLeagueData("confirm-test"), false);
    assert.ok(await storageObject("league-data", "confirm-test/data.json.gz", { public: true }), "the site still reads the old copy");
  } finally {
    globalThis.fetch = realFetch;
    if (url === undefined) delete process.env.NEXT_PUBLIC_SUPABASE_URL; else process.env.NEXT_PUBLIC_SUPABASE_URL = url;
    if (local !== undefined) process.env.LOCAL_LEAGUE_DATA = local;
  }
});
