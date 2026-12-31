// Free misses (src/lib/activityPayouts/freeMisses.ts): prizes that each cancel a miss for the payout and the No Miss streak.
// Nothing is stored as used, so every order of the steps has to come out right: a grant added or removed, a miss counted, a count
// fixed, the season rolling over, a payout sent, a rename or someone leaving, and the cycle's final season being marked or cleared.
// The tracker's part runs on fixtures/discordWorld.ts (the real sync and Admin -> Activity actions), the money on
// fixtures/payoutWorld.ts. Every league, name and account is made up; no network, no database.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import React from "react";
import { onStoppedClock } from "./fixtures/stoppedClock";
import { discordWorld, type Answer, smallLeague, type Row } from "./fixtures/discordWorld";
import { LEAGUE, league, member, state, team, world } from "./fixtures/payoutWorld";
import { applyFreeMisses, freeLedger, grantsOf, releaseSpends, spendsOf, type FreeGrant, type FreeSpend } from "../src/lib/activityPayouts/freeMisses";
import { addSpend, ALREADY_USED, spendAdds, spendEffect, freeMissAck, freeMissCmd, freeMissTap, isFreeMissTap, NO_MISS_LEFT, NONE_HELD, SPEND_SHARED, SPEND_UNLINKED, SPEND_UNREAD, spendFreeMiss, type FreeMissEnv } from "../src/lib/discord/freeMiss";
import { COMMANDS } from "../src/lib/discord/commands";
import { helpReply } from "../src/lib/discord/help";
import { runCommand } from "../src/lib/discord/handlers";
import type { Member, PayoutRecord, PayUser } from "../src/lib/activityPayouts/rules";
import { depsForAdmin, FINAL_WHY, postPayouts, realDeps, SHEET_UNREAD } from "../src/lib/activityPayouts/api";
import { _test, chartFree, cycleEnd, finalSeasonChoices, FREE_UNREAD, SHEET_FREE_UNREAD, keepSeason, MEMBERS_MS, releaseIdle, SPENDS_UNREAD, markLeftLeague, markPlaysAs, safeFreeLedger, seasonList, syncActivity, readFree, sheetUsers, activityAfterForce, activityChannelsCmd, type ActivityState, type SheetRow } from "../src/lib/discord/activity";
import { activityAdminAction, activityAdminData, ENTRY_UNREAD, GRANT_PAID, PAID_UNCHECKED, UNDO_PAID } from "../src/lib/discord/activityAdmin";
import { payAllTap, postModel, type PayAllEnv, type PayAllTap } from "../src/lib/discord/activityPayoutChannel";
import { DEFAULT_RATES, freeUsed, remaining, inMarkAll, inPayAll, oneAtATime, offersPlaysAs, payoutRows, recordedBonus, settleSpends } from "../src/lib/activityPayouts/rules";
import { payoutDb } from "../src/lib/activityPayouts/db";
import { ActivityAdmin } from "../src/app/l/[slug]/admin/activity/ActivityAdmin";
import { MissesCell, MissesTotal, UsedNote } from "../src/components/league/ActivityPayouts";
import { activityChart, missPct, netMissed } from "../src/lib/discord/activityImage";
import { payoutChart } from "../src/lib/discord/activityPayoutImage";
import { renderToStaticMarkup } from "react-dom/server";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import { renderActivity } from "../src/lib/discord/activityImage";
import { renderPayouts } from "../src/lib/discord/activityPayoutImage";
import { forgetLeagueData } from "../src/lib/league/load";
import { PAYMENT_BUSY, paidSpends, payoutLock } from "../src/lib/activityPayouts/paidOn";
import { LOCK_UNREAD, withLeagueLock } from "../src/lib/discord/lock";
import type { LeagueData } from "../src/lib/league/types";

(globalThis as { React?: unknown }).React = React; // the pictures are .tsx

let made = 0;
const grant = (person: string, count: number, season: number, o: Partial<FreeGrant> = {}): FreeGrant =>
  ({ person, name: person, count, label: "Vibes Wheel", season, onward: true, at: `2027-01-01T00:00:${String(++made % 60).padStart(2, "0")}.000Z`, by: "Commish", ...o });
const only = (person: string, count: number, season: number) => grant(person, count, season, { onward: false, label: "Turkey Day" });

// ---------- the pure function ----------

const misses = (...pairs: [number, number][]) => pairs.map(([year, n]) => ({ year, misses: n }));
const figures = (r: ReturnType<typeof applyFreeMisses>) => [r.used, r.end, r.left];

test("free misses: held until the first miss, then oldest season first, never more than were missed", () => {
  const g = [grant("a", 3, 2028)];
  assert.deepEqual(figures(applyFreeMisses(g, [])), [{}, {}, 3], "no miss yet: held");
  assert.deepEqual(figures(applyFreeMisses(g, misses([2028, 0]))), [{}, {}, 3]);
  assert.deepEqual(figures(applyFreeMisses(g, misses([2028, 1]))), [{ 2028: 1 }, {}, 2]);
  assert.deepEqual(figures(applyFreeMisses(g, misses([2029, 5], [2028, 1]))), [{ 2028: 1, 2029: 2 }, {}, 0]);
  assert.deepEqual(figures(applyFreeMisses(g, misses([2028, 9]))), [{ 2028: 3 }, {}, 0]);
  assert.deepEqual(figures(applyFreeMisses([grant("a", 5, 2028)], misses([2028, 2]))), [{ 2028: 2 }, {}, 3], "never below 0 misses");
});

test("free misses: 'from season X on' leaves earlier seasons alone; a single season's grant is good nowhere else", () => {
  assert.deepEqual(figures(applyFreeMisses([grant("a", 1, 2028)], misses([2026, 2], [2027, 1]))), [{}, {}, 1]);
  assert.deepEqual(figures(applyFreeMisses([only("a", 2, 2027)], misses([2026, 1], [2027, 1], [2028, 4]))), [{ 2027: 1 }, {}, 1]);
  // the season's own grant goes first, so the one that can carry over does
  assert.deepEqual(figures(applyFreeMisses([grant("a", 1, 2027), only("a", 1, 2027)], misses([2027, 1], [2028, 1]))), [{ 2027: 1, 2028: 1 }, {}, 0]);
});

test("free misses: the oldest grant is used first", () => {
  const first = grant("a", 1, 2028, { at: "2027-01-01T00:00:00.000Z", label: "first" }), second = grant("a", 1, 2028, { at: "2027-02-01T00:00:00.000Z", label: "second" });
  assert.deepEqual(applyFreeMisses([second, first], misses([2028, 1])).grants.map((x) => [x.grant.label, x.left]), [["second", 1], ["first", 0]]);
});

test("cycle end: what's left clears open misses up to the final season, the most recent first, for the numbers only", () => {
  const g = [grant("a", 4, 2028)];
  const seasons = misses([2026, 2], [2027, 3], [2028, 0]);
  assert.deepEqual(figures(applyFreeMisses(g, seasons)), [{}, {}, 4], "not until the cycle is over");
  assert.deepEqual(figures(applyFreeMisses(g, seasons, 2028)), [{}, { 2027: 3, 2026: 1 }, 0]);
  assert.deepEqual(figures(applyFreeMisses([grant("a", 2, 2028)], seasons, 2028)), [{}, { 2027: 2 }, 0], "most recent first");
  // a single season's grant that never got used is left over too
  assert.deepEqual(figures(applyFreeMisses([only("a", 1, 2028)], seasons, 2028)), [{}, { 2027: 1 }, 0]);
  // only what's still open, and nothing past the final season
  assert.deepEqual(figures(applyFreeMisses([only("a", 1, 2027), grant("a", 9, 2028)], misses([2027, 3], [2029, 2]), 2028)), [{ 2027: 1, 2029: 2 }, { 2027: 2 }, 5]);
  // a later season's misses still open (a grant for another season alone can't have covered them) stay open
  assert.deepEqual(figures(applyFreeMisses([only("a", 3, 2027)], misses([2027, 1], [2029, 2]), 2028)), [{ 2027: 1 }, {}, 2]);
});

test("grants that can't be read throw, so none are half applied", () => {
  assert.deepEqual(grantsOf(undefined), []);
  const g = grant("a", 1, 2028);
  const off = [{ count: "2" }, { count: 1.5 }, { count: -1 }, { season: "2027" }, { person: 5 }, { at: undefined }, { at: "soon" }, { at: 7 }, { tags: "x" }, { tags: [1] }];
  assert.equal(grantsOf([g, { ...g, tags: ["x"] }]).length, 2);
  for (const bad of ["x", {}, [null], [{ person: "a" }], [grant("a", 0, 2028)], [grant("", 1, 2028)], [{ ...g, onward: "yes" }], ...off.map((o) => [{ ...g, ...o }])]) {
    assert.throws(() => grantsOf(bad), JSON.stringify(bad));
  }
});

test("the ledger: names a season shows together, or linked, are one person, and a free miss is used once between them", () => {
  const entries = [{ year: 2028, key: "old", tags: ["old"], misses: 1 }, { year: 2028, key: "new", tags: ["new"], misses: 1 }];
  const apart = freeLedger([grant("old", 2, 2028)], entries);
  assert.deepEqual([apart.freeFor(2028, ["old"]), apart.freeFor(2028, ["new"]), apart.grants[0].left], [1, 0, 1]);
  const one = freeLedger([grant("old", 1, 2028)], entries, [["old", "new"]]);
  assert.deepEqual([one.freeFor(2028, ["old"]), one.freeFor(2028, ["new"]), one.freeFor(2028, ["old", "new"]), one.grants[0].left], [0, 1, 1, 0]);
  // two grants under the two names still cover each miss once
  const two = freeLedger([grant("old", 2, 2028), grant("new", 2, 2028)], entries, [["old", "new"]]);
  assert.deepEqual([two.freeFor(2028, ["old", "new"]), two.grants.reduce((s, g) => s + g.left, 0)], [2, 2]);
  // an account behind a team's name
  const named = freeLedger([grant("acct", 1, 2028)], [{ year: 2028, key: "name:quill", tags: ["acct"], misses: 1 }]);
  assert.equal(named.freeFor(2028, ["name:quill"]), 1);
});

// ---------- who a grant belongs to ----------

const under = (year: number, key: string, tags: string[], n = 1) => ({ year, key, tags, misses: n });

test("a team's name passed to another account: the two are never one person, whichever way the grant is keyed", () => {
  const entries = [under(2027, "name:pat", ["first"]), under(2028, "name:pat", ["second"])];
  const to = (g: FreeGrant, links: Parameters<typeof freeLedger>[2] = []) => {
    const l = freeLedger([g], entries, links);
    return [l.freeFor(2027, ["name:pat"]), l.freeFor(2028, ["name:pat"])];
  };
  assert.deepEqual(to(grant("first", 5, 2027)), [1, 0], "to the first account");
  assert.deepEqual(to(grant("second", 5, 2027)), [0, 1], "to the second");
  // under the name: whoever had it in the grant's season, or the season nearest before it
  assert.deepEqual(to(grant("name:pat", 5, 2027)), [1, 0]);
  assert.deepEqual(to(grant("name:pat", 5, 2028)), [0, 1]);
  assert.deepEqual(to(grant("name:pat", 5, 2030)), [0, 0], "held by the second, from 2030 on");
  assert.deepEqual(to(grant("name:pat", 5, 2026)), [1, 0]);
  assert.deepEqual(to(grant("name:pat", 5, 2027, { tags: ["second"] })), [0, 1], "the account known at the grant wins");
  // a "Now plays as" mark against the name speaks for the season it was made on alone
  const marked = [under(2027, "name:pat", []), under(2028, "name:pat", []), under(2027, "first", ["first"], 0), under(2028, "second", ["second"], 0)];
  const l = freeLedger([grant("first", 5, 2027)], marked, [["name:pat", "first", 2027], ["name:pat", "second", 2028]]);
  assert.deepEqual([l.freeFor(2027, ["name:pat"]), l.freeFor(2028, ["name:pat"])], [1, 0]);
});

test("a season under a name whose account can't be told isn't the one other holder's", () => {
  const entries = [under(2027, "name:pat", ["acct"]), under(2028, "name:pat", []), under(2028, "acct", ["acct"], 0)];
  const l = freeLedger([grant("acct", 5, 2027)], entries);
  assert.deepEqual([l.freeFor(2027, ["name:pat"]), l.freeFor(2028, ["name:pat"])], [1, 0]);
  // a grant under the name for that season is for whoever was under it then
  const named = freeLedger([grant("name:pat", 5, 2028)], entries);
  assert.deepEqual([named.freeFor(2027, ["name:pat"]), named.freeFor(2028, ["name:pat"])], [0, 1]);
  // a name nobody's account is known for is one person, season to season
  const unknown = freeLedger([grant("name:pat", 5, 2027)], [under(2027, "name:pat", []), under(2028, "name:pat", [])]);
  assert.deepEqual([unknown.freeFor(2027, ["name:pat"]), unknown.freeFor(2028, ["name:pat"])], [1, 1]);
});

test("two accounts that played under a name in one season: it can't be told, so it isn't the earlier holder's", () => {
  const miss = (wk: string, u: string) => ({ wk, how: "missed" as const, by: { 1: { u, s: "M" as const } } });
  const st = { season: 2028, start: "1:0", wrapped: ["1:0", "1:1"], games: { 200: miss("1:0", "First"), 201: miss("1:1", "Second") },
    history: { "2027": { "name:pat": [1, 1] as [number, number] } }, historyTags: { "2027": { "name:pat": ["first"] } },
    admin: { names: { first: "Pat", second: "Pat" }, freeMisses: [grant("first", 5, 2027)] } } as unknown as ActivityState;
  const d = league({ year: 2028, stage: 1, week: 2 }, [team(1, "AAA", "Second")]);
  const free = () => { const l = safeFreeLedger(st, d, [], []).ledger!; return [l.freeFor(2027, ["name:pat"]), l.freeFor(2028, ["name:pat"])]; };
  assert.deepEqual(free(), [1, 0]);
  st.admin!.freeMisses = [grant("name:pat", 5, 2028)];
  assert.deepEqual(free(), [0, 2]);
});

test("one account under a name, and two accounts in one season's entry, are still one person", () => {
  const both = freeLedger([grant("old", 5, 2027)], [under(2027, "name:pat", ["old", "new"]), under(2028, "new", ["new"])]);
  assert.deepEqual([both.freeFor(2027, ["name:pat"]), both.freeFor(2028, ["new"])], [1, 1]);
});

test("unlinked members aren't one person for having no Discord account", async () => {
  for (const none of [null, ""]) {
    const members = [member(1, "old", false), member(2, "fresh", false)].map((m) => ({ ...m, discordId: none }));
    const x = renamed(members);
    const l = safeFreeLedger(x.w.st, x.w.d, members, []).ledger!;
    assert.deepEqual([l.freeFor(2027, ["old"]), l.freeFor(2027, ["fresh"]), l.grants[0].left], [1, 0, 1], String(none));
  }
});

test("a grant under a name stays theirs when the sheet's row is later linked to a gamertag, or renamed", () => {
  const sheet = (row: SheetRow) => ({ season: 2027, games: {}, wrapped: [], start: "1:0", seed: { seasons: ["Season 1"], gamesPerSeason: 17, rows: [row] } }) as unknown as ActivityState;
  const free = (st: ActivityState, g: FreeGrant, key: string) => {
    st.admin = { freeMisses: [g] };
    return safeFreeLedger(st, league(), [], []).ledger!.freeFor(2026, [key]);
  };
  const g = grant("name:rook", 1, 2026);
  assert.equal(free(sheet({ ...sheetRow("Rook", "AAA", [1]), ea: "" }), g, "name:rook"), 1);
  assert.equal(free(sheet({ ...sheetRow("Rook", "AAA", [1]), ea: "Rook99" }), g, "rook99"), 1, "linked afterwards");
  // renamed as well: only the account recorded with the grant still finds them
  const tagged = grant("name:rook", 1, 2026, { tags: ["rook99"] });
  assert.equal(free(sheet({ ...sheetRow("Rooke", "AAA", [1]), ea: "Rook99" }), tagged, "rook99"), 1, "linked and renamed");
  assert.equal(free(sheet({ ...sheetRow("Rooke", "AAA", [1]), ea: "Rook99" }), g, "rook99"), 0);
});

test("Admin -> Activity keeps the accounts known to be theirs on the grant, so a later name still finds them", async () => {
  const x = tracked({ admin: { names: { user3: "Rook" } } });
  await x.sync();
  await x.add("name:rook", 1);
  assert.deepEqual(x.st().admin!.freeMisses![0].tags, ["user3"]);
  assert.equal(x.ledger().freeFor(2027, ["name:rook"]), 1);
  x.st().admin!.names = { user3: "Rooke" };
  assert.equal(x.ledger().freeFor(2027, ["name:rooke"]), 1);
});

// ---------- a free miss a payment used stays with the season it paid ----------

/** 2027 is kept, where Old missed 1; 2028 is over, where New missed 1. Nothing links the two yet. */
function twoNames(grants: FreeGrant[] = [grant("new", 1, 2027)]) {
  const members = [member(1, "old"), member(2, "new")];
  const x = paying([], { st: state([{ 1: ["Old", "M"] }]), d: league({}, [team(1, "AAA", "Old")]), members });
  x.w.st.seed!.rows = [];
  assert.equal(keepSeason(x.w.st, x.w.d), true);
  Object.assign(x.w.st, { season: 2028, start: "1:0", games: { 200: { wk: "1:0", how: "played", by: { 1: { u: "New", s: "M" } } } }, wrapped: ["1:0"] });
  x.w.d = league({ year: 2028 }, [team(1, "AAA", "New")]);
  if (grants.length) x.give(...grants);
  const links = {
    mark: () => markPlaysAs(x.w.st, 2027, ["old"], "new"),
    discord: () => { members[1].tags = ["new", "old"]; members.splice(0, 1); },
  };
  const of = async (key: string, season: number) => (await x.view(season)).rows.find((r) => r.key === key)!;
  /** [free, difference] of the two rows. */
  const rows = async () => {
    const a = await of("old", 2027), b = await of("new", 2028);
    return [[a.free, a.difference], [b.free, b.difference]];
  };
  const payOld = async () => assert.equal((await x.mark("old", (await of("old", 2027)).payout, 2027)).status, 200);
  const payNew = async () => assert.equal((await x.pay("new", (await of("new", 2028)).payout, "pay", 2028)).status, 200);
  return { ...x, members, links, of, rows, payOld, payNew };
}

test("order: paid with a free miss, then the two names linked: it stays with the season it paid", async () => {
  for (const how of ["mark", "discord"] as const) {
    const unpaid = twoNames();
    assert.deepEqual(await unpaid.rows(), [[0, 0], [1, 0]], how);
    unpaid.links[how]();
    assert.equal((await unpaid.of("new", 2028)).free, 0, `${how}: not paid yet, so the earlier season has it`);
    const x = twoNames();
    await x.payOld();
    await x.payNew();
    x.links[how]();
    assert.deepEqual(await x.rows(), [[0, 0], [1, 0]], how);
    const ledger = safeFreeLedger(x.w.st, x.w.d, x.members, x.w.rows as never).ledger!;
    assert.deepEqual([ledger.freeFor(2027, ["old"]), ledger.freeFor(2028, ["new"]), ledger.grants[0].left], [0, 1, 0], `${how}: the charts too`);
  }
});

test("order: paid with a free miss, marked by hand or still waiting on UnbelievaBoat, then linked", async () => {
  const hand = twoNames();
  assert.equal((await hand.mark("new", (await hand.of("new", 2028)).payout, 2028)).status, 200);
  hand.links.mark();
  assert.equal((await hand.of("new", 2028)).free, 1, "by hand");
  assert.equal((await hand.of("old", 2027)).free, 0);
  const stuck = twoNames();
  stuck.w.answer = async () => { throw new Error("timed out"); };
  await stuck.pay("new", (await stuck.of("new", 2028)).payout, "pay", 2028);
  stuck.links.mark();
  assert.equal((await stuck.of("old", 2027)).free, 0, "it may have gone through");
});

test("order: paid, then granted, the difference sent or marked, then linked: it stays where the difference went", async () => {
  for (const by of ["send", "mark"] as const) {
    const x = twoNames([]);
    await x.payOld();
    await x.payNew();
    x.give(grant("new", 1, 2027));
    const owed = (await x.of("new", 2028)).difference;
    assert.ok(owed > 0);
    // a difference can be recorded by hand only where Pay can't send it
    if (by === "mark") markLeftLeague(x.w.st, 2028, ["new"], true);
    assert.equal((by === "send" ? await x.send("difference", owed, "new", 2028) : await x.mark("new", owed, 2028)).status, 200, by);
    markLeftLeague(x.w.st, 2028, ["new"], false);
    x.links.mark();
    assert.deepEqual(await x.rows(), [[0, 0], [1, 0]], by);
  }
});

test("order: a difference that was refused used nothing, so a later link moves the free miss freely", async () => {
  const x = twoNames([]);
  await x.payOld();
  await x.payNew();
  x.give(grant("new", 1, 2027));
  x.w.answer = async () => ({ ok: false, id: null, error: "UnbelievaBoat 400: no" });
  await x.send("difference", (await x.of("new", 2028)).difference, "new", 2028);
  x.links.mark();
  const [old, now] = await x.rows();
  assert.deepEqual([old[0], now], [1, [0, 0]]);
});

test("order: a free miss a paid season used comes back to it, and isn't sent twice, when the grant is removed and re-added", async () => {
  const x = twoNames();
  await x.payNew();
  x.take();
  x.give(grant("new", 1, 2027));
  x.links.mark();
  const b = await x.of("new", 2028);
  assert.deepEqual([b.free, b.difference], [1, 0]);
});

test("payment records that can't be read leave the free misses out with a note, on the charts too", async (t) => {
  t.mock.method(console, "error", () => {});
  const x = twoNames();
  assert.equal(safeFreeLedger(x.w.st, x.w.d, x.members, null).note, FREE_UNREAD);
  const read = async () => { throw new Error("down"); };
  assert.deepEqual(await chartFree("league-a", x.w.st, x.w.d, async () => x.members, 20, read), { ledger: null, note: FREE_UNREAD, unread: true });
});

test("a free miss reading that fails is read again without any, with the note: it never stops the figures", (t) => {
  t.mock.method(console, "error", () => {});
  const ledger = freeLedger([], []);
  const out = readFree({ ledger, note: "" }, (l) => { if (l) throw new Error("bad"); return "figures"; });
  assert.deepEqual(out, { ledger: null, note: FREE_UNREAD, value: "figures" });
  assert.deepEqual(readFree({ ledger, note: "" }, () => 1), { ledger, note: "", value: 1 });
});

test("someone no longer listed: their paid row still shows the games missed, with the free ones beside them", async () => {
  const x = paying([grant("alpha", 1, 2027)]);
  assert.equal((await x.pay("alpha", 70_000)).status, 200);
  for (const g of Object.values(x.w.st.games)) { delete g.by["1"]; delete g.by["3"]; }
  x.w.st.seed!.rows = [sheetRow("Bravo", "BBB", [0])];
  x.w.d = league({}, [team(2, "BBB", "Bravo")]);
  const gone = (await x.view()).rows.find((r) => r.name === "Alpha")!;
  assert.deepEqual([gone.key, ...money(gone)], ["", 3, 1, 70_000]);
});

// ---------- the tracker: the real sync and Admin -> Activity ----------

/** smallLeague, Week 2: Week 1's PIT (user3) v MIA (user4) game was never played, so both miss when it's wrapped up. */
function tracked(over: Partial<ActivityState> = {}, data: LeagueData = smallLeague()) {
  const w = discordWorld({ data });
  const ids = ["activity-tracker-week", "activity-tracker-season", "activity-tracker-cycle"].map((name) => w.discord.add({ name }));
  w.settings().activity = { lock: 2, categoryId: "cat", channelId: ids[0], seasonChannelId: ids[1], cycleChannelId: ids[2], totalsMessageId: "totals", season: 2027, start: "1:0", games: {}, wrapped: [], ...over } satisfies ActivityState;
  const st = () => w.settings().activity as ActivityState;
  let now = data;
  const use = (next: LeagueData) => {
    now = next;
    fs.writeFileSync(path.join(process.env.LOCAL_LEAGUE_DATA!, `${w.slug}.json`), JSON.stringify(next));
    forgetLeagueData(w.slug);
  };
  const act = async (b: Row) => {
    const r = await activityAdminAction(w.slug, "Commish", b);
    assert.equal(r.ok, true, r.text);
    return r.text;
  };
  const add = (person: string, count: number, season = 2027, onward = true) => act({ op: "free", person, count, label: "Vibes Wheel", season, onward });
  const remove = () => act({ op: "unfree", at: st().admin!.freeMisses![0].at });
  const fix = (s: "P" | "M" | "auto", t = "PIT") => act({ op: "fix", game: 2, team: t, s });
  const ledger = () => safeFreeLedger(st(), now, [], []).ledger!;
  /** [free in the season, still held] for a user with the one grant. */
  const of = (key = "user3", season = 2027) => [ledger().freeFor(season, [key]), ledger().grants[0]?.left ?? 0];
  return { ...w, st, use, act, add, remove, fix, ledger, of, data: () => now, sync: () => syncActivity(w.slug), channels: { week: ids[0], season: ids[1], cycle: ids[2] } };
}
/** The next season's first sync (nothing counted yet), then its Week 2, with Week 1's PIT v MIA game never played again. */
async function rollOver(x: ReturnType<typeof tracked>, year = 2028) {
  const base = smallLeague();
  x.use({ ...base, season: { ...base.season, year, week: 0, title: "Week 1" }, games: base.games.map((g) => ({ ...g, final: false, simmed: null })) });
  await x.sync();
  assert.equal(x.st().season, year);
}
async function nextWeek(x: ReturnType<typeof tracked>) {
  x.use({ ...smallLeague(), season: { ...x.data().season, week: 1, title: "Week 2" } });
  await x.sync();
}

/** Before Week 1 is over: nothing to wrap up, so nothing is missed yet. */
function beforeAnyMiss() {
  const x = tracked();
  x.use({ ...x.data(), season: { ...x.data().season, week: 0, title: "Week 1" }, games: x.data().games.map((g) => ({ ...g, final: false, simmed: null })) });
  return x;
}

test("order: grant, then the miss is counted: held, then used by the wrap-up", async () => {
  const x = beforeAnyMiss();
  await x.add("user3", 2);
  assert.deepEqual(x.of(), [0, 2], "held before any miss");
  x.use(smallLeague());
  await x.sync();
  assert.equal(x.st().games["2"].by["3"].s, "M");
  assert.deepEqual(x.of(), [1, 1]);
});

test("order: the miss is counted, then the grant: used at once", async () => {
  const x = tracked();
  await x.sync();
  await x.add("user3", 2);
  assert.deepEqual(x.of(), [1, 1]);
});

test("order: grant, miss, a fix to played (back to the inventory), then to missed again", async () => {
  const x = tracked();
  await x.sync();
  await x.add("user3", 1);
  assert.deepEqual(x.of(), [1, 0]);
  await x.fix("P");
  assert.deepEqual(x.of(), [0, 1]);
  await x.fix("M");
  assert.deepEqual(x.of(), [1, 0]);
  await x.fix("auto");
  assert.deepEqual(x.of(), [1, 0]);
});

test("order: miss, fixed to played, then the grant: held", async () => {
  const x = tracked();
  await x.sync();
  await x.fix("P");
  await x.add("user3", 1);
  assert.deepEqual(x.of(), [0, 1]);
});

test("order: grant removed after it was used, or before any miss: the miss counts", async () => {
  const x = tracked();
  await x.sync();
  await x.add("user3", 1);
  await x.remove();
  assert.deepEqual(x.st().admin!.freeMisses, []);
  assert.equal(safeFreeLedger(x.st(), x.data(), [], []).ledger, null);
  const y = beforeAnyMiss();
  await y.add("user3", 1);
  await y.remove();
  y.use(smallLeague());
  await y.sync();
  assert.equal(safeFreeLedger(y.st(), y.data(), [], []).ledger, null);
});

test("order: grant, miss, rollover: history keeps the use, and what's held covers next season's first miss", async () => {
  const x = tracked();
  await x.sync();
  await x.add("user3", 2);
  await rollOver(x);
  assert.deepEqual([x.of(), x.of("user3", 2028)], [[1, 1], [0, 1]]);
  await nextWeek(x);
  assert.deepEqual([x.of(), x.of("user3", 2028)], [[1, 0], [1, 0]]);
});

test("order: grant, a season with no miss, rollover, then a miss: it carried over", async () => {
  const x = tracked();
  await x.sync();
  await x.add("user1", 1);
  assert.deepEqual(x.of("user1"), [0, 1]);
  await rollOver(x);
  assert.deepEqual(x.of("user1"), [0, 1]);
  await nextWeek(x);
  // user1 played again
  assert.deepEqual(x.of("user1", 2028), [0, 1]);
  assert.deepEqual(x.of("user3", 2028), [0, 1], "nobody else's");
});

test("order: miss, rollover, then a grant for that past season only", async () => {
  const x = tracked();
  await x.sync();
  await rollOver(x);
  await nextWeek(x);
  await x.add("user3", 2, 2027, false);
  assert.deepEqual([x.of(), x.of("user3", 2028)], [[1, 1], [0, 1]]);
});

test("a playoff miss never uses one, this season or after the rollover", async () => {
  const x = tracked();
  await x.sync();
  await x.fix("P");
  const st = x.st();
  st.games.po = { wk: "1:19", how: "forced", by: { 3: { u: "user3", s: "M" } } };
  st.wrapped.push("1:19");
  x.row().settings_rev = Number(x.row().settings_rev) + 1; // edited behind the tracker's back: not its cached copy
  await x.add("user3", 2);
  assert.deepEqual(x.of(), [0, 2]);
  await rollOver(x);
  assert.deepEqual(x.st().historyPlayoffMisses, { 2027: { user3: 1 } });
  assert.deepEqual(x.of(), [0, 2]);
});

/** What a picture says, cell by cell. */
const words = (el: React.ReactElement) => renderToStaticMarkup(el).replace(/<[^>]+>/g, "|").replace(/\|+/g, "|");

test("charts: what's left after free misses, per team this season and per person over every season", async () => {
  const x = tracked();
  await x.sync();
  await x.add("user3", 2);
  const d = x.data(), st = x.st();
  const season = _test.seasonRows(d, st, x.ledger()).find((r) => r.teamAbbr === "PIT")!;
  assert.deepEqual([season.missed, season.free], [1, 1]);
  await rollOver(x);
  await nextWeek(x);
  const all = _test.cycleRows(x.data(), x.st(), x.ledger());
  const row = all.rows.find((r) => r.key === "user3")!;
  assert.deepEqual([row.missed, row.free, row.perSeason, row.freePer], [2, 2, [1, 1], [1, 1]]);
  assert.equal(_test.seasonRows(x.data(), x.st(), x.ledger()).find((r) => r.teamAbbr === "PIT")!.free, 1);
  assert.equal(_test.cycleRows(x.data(), x.st()).rows.find((r) => r.key === "user3")!.free, 0);
});

test("the season chart shows what's left, marked with an asterisk and explained; a row without a free miss isn't", () => {
  const rows = [{ user: "Ann", teamAbbr: "AAA", played: 17, missed: 1, free: 1 }, { user: "Bea", teamAbbr: "BBB", played: 16, missed: 2, free: 0 }];
  const said = words(activityChart({ title: "t", subtitle: "s", rows }, new Map()).node);
  assert.doesNotMatch(said, /\|Free\|/);
  // # user team miss% games played misses: the games and games played stay what they were
  assert.match(said, /\|Ann\|AAA\|0\.000\*\|18\|17\|0\*\|/);
  assert.match(said, /\|Bea\|BBB\|0\.111\|18\|16\|2\|/);
  assert.match(said, /\|\* a free miss was used\|/);
  assert.deepEqual([missPct(rows[0]), missPct(rows[1])], [0, 2 / 18]);
  const none = activityChart({ title: "t", subtitle: "s", rows: [rows[1]] }, new Map());
  assert.doesNotMatch(words(none.node), /\*|free miss/);
});

test("the all-seasons chart takes a free miss off its season's column too, and marks only that one", () => {
  const rows = [{ user: "Ann", teamAbbr: "AAA", played: 49, missed: 3, free: 2, seasons: 3, perSeason: [2, null, 1], freePer: [1, 0, 1] }];
  const said = words(activityChart({ title: "t", subtitle: "s", rows, seasonLabels: ["Season 3", "Season 2", "Season 1"] }, new Map()).node);
  assert.match(said, /\|0\.019\*\|52\|3\.0\|1\*\|1\*\|—\|0\*\|/);
});

test("free misses that couldn't be worked out leave the games missed, with no asterisk", async () => {
  const x = tracked();
  await x.sync();
  await x.add("user3", 2);
  const d = x.data(), st = x.st();
  for (const rows of [_test.seasonRows(d, st, null), _test.cycleRows(d, st, null).rows]) {
    const row = rows.find((r) => r.key === "user3")!;
    assert.deepEqual([row.missed, netMissed(row), row.free], [1, 1, 0]);
    const said = words(activityChart({ title: "t", subtitle: "s", rows }, new Map()).node);
    assert.doesNotMatch(said, /\*|free miss/);
  }
});

test("charts: a person's misses on another team take their free misses first, so a row never looks clearer than they are", () => {
  const d = smallLeague();
  d.teams[2].user = "";
  d.teams[3].user = "user3"; // missed on PIT, then moved to MIA and missed there too
  const games = { 2: { wk: "1:0", how: "missed", by: { 3: { u: "user3", s: "M" } } }, 3: { wk: "1:1", how: "missed", by: { 4: { u: "user3", s: "M" } } } };
  const shown = (n: number) => {
    const st = { season: 2027, start: "1:0", wrapped: ["1:0", "1:1"], games, admin: { freeMisses: [grant("user3", n, 2027)] } } as unknown as ActivityState;
    const row = _test.seasonRows(d, st, safeFreeLedger(st, d, [], []).ledger).find((r) => r.teamAbbr === "MIA")!;
    return [row.missed, row.free, netMissed(row)];
  };
  // one free miss leaves them one miss: the row's own
  assert.deepEqual(shown(1), [1, 0, 1]);
  assert.deepEqual(shown(2), [1, 1, 0]);
});

test("charts: one free miss is shown once across a person's teams", () => {
  const d = smallLeague();
  d.teams[3].user = "user3";
  const st = { season: 2027, start: "1:0", wrapped: ["1:0"], games: { 2: { wk: "1:0", how: "missed", by: { 3: { u: "user3", s: "M" }, 4: { u: "user3", s: "M" } } } }, admin: { freeMisses: [grant("user3", 1, 2027)] } } as unknown as ActivityState;
  const rows = _test.seasonRows(d, st, safeFreeLedger(st, d, [], []).ledger);
  assert.equal(rows.reduce((s, r) => s + (r.free ?? 0), 0), 1);
});

test("charts: a team's row never shows more free misses than the misses on it", () => {
  const d = smallLeague();
  d.teams[2].user = "";
  d.teams[3].user = "user3"; // user3 missed on PIT, then moved to MIA
  const st = { season: 2027, start: "1:0", wrapped: ["1:0"], games: { 2: { wk: "1:0", how: "missed", by: { 3: { u: "user3", s: "M" } } } }, admin: { freeMisses: [grant("user3", 1, 2027)] } } as unknown as ActivityState;
  const row = _test.seasonRows(d, st, safeFreeLedger(st, d, [], []).ledger).find((r) => r.teamAbbr === "MIA")!;
  assert.deepEqual([row.missed, row.free], [0, 0]);
});

test("Admin -> Activity: a grant is checked, listed with what it covered and what's held, and the charts are redrawn", async () => {
  const x = tracked();
  await x.sync();
  const bad: [Row, RegExp][] = [
    [{ person: "nobody", count: 1, label: "a", season: 2027 }, /Pick the user/],
    [{ person: "user3", count: 0, label: "a", season: 2027 }, /1–20/],
    [{ person: "user3", count: 21, label: "a", season: 2027 }, /1–20/],
    [{ person: "user3", count: 1, label: " ", season: 2027 }, /what they're for/],
    [{ person: "user3", count: 1, label: "a", season: 1999 }, /Pick the season/],
  ];
  for (const [input, why] of bad) {
    const r = await activityAdminAction(x.slug, "Commish", { op: "free", ...input, onward: true });
    assert.equal(r.ok, false);
    assert.match(r.text, why);
  }
  assert.equal(x.st().admin?.freeMisses, undefined);
  const before = x.discord.sent("POST", new RegExp(`${x.channels.season}/messages`)).length;
  assert.match(await x.add("user3", 3), /\*\*user3\*\* gets 3 free misses \(Vibes Wheel\) for Season 1 on\./);
  assert.equal(x.discord.sent("POST", new RegExp(`${x.channels.season}/messages`)).length, before + 1);
  const data = (await activityAdminData(x.slug))!;
  assert.deepEqual(data.free.grants.map((g) => [g.name, g.count, g.applies, g.used, g.left, g.by]), [["user3", 3, "Season 1 on", "1 in Season 1", 2, "Commish"]]);
  assert.deepEqual([data.free.note, data.free.final, data.free.people.length], ["", null, 4]);
  assert.equal((await activityAdminAction(x.slug, "Commish", { op: "unfree", at: "nothing" })).ok, false);
});

test("free misses that can't be read don't stop the tracker: the charts post with a note and none counted", async (t) => {
  t.mock.method(console, "error", () => {});
  const x = tracked({ admin: { freeMisses: [{ person: "user3" } as FreeGrant] } });
  assert.match(await x.sync(), /wrapped up/);
  for (const c of [x.channels.season, x.channels.cycle]) {
    assert.match(String(x.discord.sent("POST", new RegExp(`${c}/messages`))[0].body.content), new RegExp(FREE_UNREAD.replace(/'/g, ".")));
  }
  assert.equal((await activityAdminData(x.slug))!.free.note, FREE_UNREAD);
});

test("members that can't be read, or are too slow, leave the free misses out with a note", async (t) => {
  t.mock.method(console, "error", () => {});
  const st = { season: 2027, games: {}, wrapped: [], admin: { freeMisses: [grant("user3", 1, 2027)] } } as unknown as ActivityState;
  const d = smallLeague();
  for (const load of [async () => { throw new Error("down"); }, () => new Promise<never>(() => {})]) {
    assert.deepEqual(await chartFree("league-a", st, d, load, 20, async () => []), { ledger: null, note: FREE_UNREAD, unread: true });
  }
  assert.equal((await chartFree("league-a", st, d, async () => [], 20, async () => [])).note, "");
  // with nothing granted they aren't read at all
  assert.deepEqual(await chartFree("league-a", { ...st, admin: {} }, d, async () => { throw new Error("read"); }), { ledger: null, note: "" });
});

test("the season names: the sheet's two are 2026 and 2027, the tracker's first is Season 3", () => {
  const st = { season: 2028, games: {}, wrapped: [], seed: { seasons: ["Season 1", "Season 2"], gamesPerSeason: 17, rows: [] } } as unknown as ActivityState;
  const d = league({ year: 2028, stage: 1 });
  assert.deepEqual(seasonList(st), [{ year: 2026, label: "Season 1" }, { year: 2027, label: "Season 2" }, { year: 2028, label: "Season 3" }]);
  assert.deepEqual(finalSeasonChoices(st).slice(0, 3), [{ year: 2028, label: "Season 3" }, { year: 2029, label: "Season 4" }, { year: 2030, label: "Season 5" }]);
  // a column that adds seasons together can't be granted on, or used
  st.seed = { seasons: ["Seasons 1–2"], count: 2, gamesPerSeason: 34, rows: [{ name: "a", team: "AAA", ea: "a", misses: [3] }] };
  st.admin = { freeMisses: [grant("a", 1, 2026)] };
  assert.deepEqual(seasonList(st), [{ year: 2028, label: "Season 3" }]);
  assert.equal(safeFreeLedger(st, d, [], []).ledger!.grants[0].left, 1);
});

test("a sheet column for a season the tracker counted isn't counted twice", () => {
  const st = state([{ 1: ["Alpha", "M"] }]);
  st.seed = { seasons: ["Season 1", "Season 2"], gamesPerSeason: 17, rows: [{ name: "Alpha", team: "AAA", ea: "Alpha", misses: [0, 1] }] };
  st.admin = { freeMisses: [grant("alpha", 2, 2027)] };
  const l = safeFreeLedger(st, league(), [], []).ledger!;
  assert.deepEqual([l.freeFor(2027, ["alpha"]), l.grants[0].left], [1, 1]);
});

// ---------- the money ----------

const ON = { activityStreakBonus: { on: true } };
const sheetRow = (name: string, abbr: string, perSeason: number[]): SheetRow => ({ name, team: abbr, ea: name, misses: perSeason });
/** All 18 weeks of 2027 (a No Miss season needs every one counted): Alpha missed the first 3, Bravo none. */
const full2027 = () => state(Array.from({ length: 18 }, (_, w) => ({ 1: ["Alpha", w < 3 ? "M" : "P"] as [string, "P" | "M"], 2: ["Bravo", "P"] as [string, "P" | "M"] })));
/** 2027, over: Alpha missed 3 (regular season), Bravo none; both clean in the sheet's Season 1 (2026). */
function paying(grants: FreeGrant[] = [], o: Parameters<typeof world>[0] = {}) {
  const x = world({ settings: ON, st: full2027(), ...o });
  x.w.st.seed ??= { seasons: ["Season 1"], gamesPerSeason: 17, rows: [sheetRow("Alpha", "AAA", [0]), sheetRow("Bravo", "BBB", [0])] };
  if (grants.length) x.w.st.admin = { ...x.w.st.admin, freeMisses: grants };
  const give = (...g: FreeGrant[]) => { x.w.st.admin = { ...x.w.st.admin, freeMisses: [...(x.w.st.admin?.freeMisses ?? []), ...g] }; };
  const take = () => { x.w.st.admin = { ...x.w.st.admin, freeMisses: [] }; };
  const send = (kind: string, expect: number, key = "alpha", season = 2027) => postPayouts("tst", { op: "pay", season, key, kind, expect }, x.deps);
  const sent = () => x.w.calls.map((c) => c.amount);
  return { ...x, give, take, send, sent };
}
const money = (r: { misses: number; free: number; payout: number }) => [r.misses, r.free, r.payout];
/** Every way to ask for money again on a settled line, none of which may send any. */
async function refuses(x: ReturnType<typeof paying>, what: string) {
  const had = x.w.calls.length;
  for (const [kind, expect] of [["pay", 110_000], ["pay", 100_000], ["difference", 45_000], ["difference", 15_000], ["bonus", 10_000]] as const) {
    assert.equal((await x.send(kind, expect)).status, 409, `${what}: ${kind} ${expect}`);
  }
  assert.equal(x.w.calls.length, had, what);
}

test("order: grant, then the payout: the free misses come off what's paid and what the record keeps", async () => {
  const x = paying([grant("alpha", 1, 2027)]);
  assert.deepEqual(money(await x.row("Alpha")), [3, 1, 70_000]);
  assert.equal((await x.pay("alpha", 55_000)).status, 409);
  assert.equal((await x.pay("alpha", 70_000)).status, 200);
  assert.deepEqual(x.w.rows.map((r) => [r.amount, r.misses]), [[70_000, 2]]);
  const r = await x.row("Alpha");
  assert.deepEqual([...money(r), r.difference, r.topUp, r.bonus], [3, 1, 70_000, 0, 0, 0]);
  await refuses(x, "paid with a free miss");
});

test("a season cleared to 0 misses is a No Miss season for the streak", async () => {
  const x = paying([grant("alpha", 3, 2027)]);
  const r = await x.row("Alpha");
  assert.deepEqual([...money(r), r.streak, r.bonus], [3, 3, 110_000, 2, 10_000]);
  // two left uncovered is still a season with misses
  const y = paying([grant("alpha", 2, 2027)]);
  const s = await y.row("Alpha");
  assert.deepEqual([s.streak, s.bonus, s.payout], [0, 0, 85_000]);
  assert.match(s.streakWhy, /1 miss in 2027/);
});

test("a free miss on a sheet season counts for the streak there, and a playoff miss still breaks it", async () => {
  const x = paying([only("alpha", 1, 2026), grant("alpha", 3, 2027)]);
  x.w.st.seed!.rows[0].misses = [1];
  assert.deepEqual([(await x.row("Alpha")).streak, (await x.row("Alpha")).bonus], [2, 10_000]);
  x.w.st.games.po = { wk: "1:19", how: "forced", by: { 1: { u: "Alpha", s: "M" } } };
  x.w.st.wrapped.push("1:19");
  const r = await x.row("Alpha");
  assert.deepEqual([...money(r), r.streak], [4, 3, 85_000, 0]);
});

test("order: paid, then a grant: the difference and the bonus are each owed once, in either order", async () => {
  for (const order of [["difference", "bonus"], ["bonus", "difference"]] as const) {
    const x = paying();
    assert.equal((await x.pay("alpha", 55_000)).status, 200);
    x.give(grant("alpha", 3, 2027));
    const r = await x.row("Alpha");
    assert.deepEqual([r.difference, r.topUp, r.canPayDifference, r.canTopUp], [45_000, 10_000, true, true]);
    for (const kind of order) {
      const now = await x.row("Alpha");
      assert.equal((await x.send(kind, kind === "bonus" ? now.topUp : now.difference)).status, 200, `${order[0]} first: ${kind}`);
    }
    assert.deepEqual(x.sent(), order[0] === "bonus" ? [55_000, 10_000, 45_000] : [55_000, 45_000, 10_000]);
    const done = await x.row("Alpha");
    assert.deepEqual([done.paid, done.payout, done.difference, done.topUp], [110_000, 110_000, 0, 0]);
    await refuses(x, `${order[0]} first`);
  }
});

test("order: grant, paid, then the grant is removed: shown as paid too much, nothing sent", async () => {
  const x = paying([grant("alpha", 3, 2027)]);
  assert.equal((await x.pay("alpha", 110_000)).status, 200);
  x.take();
  const r = await x.row("Alpha");
  assert.deepEqual([r.free, r.payout, r.difference, r.streak, r.topUp], [0, 65_000, -45_000, 0, 0]);
  assert.match(r.note, /Paid with a 10,000 streak bonus; the counts now give 0/);
  await refuses(x, "grant removed");
});

test("order: grant, then removed after it cleared a season: the streak is worked out again", async () => {
  const x = paying([grant("alpha", 3, 2027)]);
  assert.equal((await x.row("Alpha")).streak, 2);
  x.take();
  const r = await x.row("Alpha");
  assert.deepEqual([r.streak, r.bonus, r.payout], [0, 0, 55_000]);
});

test("order: grant, paid, then a miss fixed to played: the free miss goes back and nothing more is owed", async () => {
  const x = paying([grant("alpha", 1, 2027)]);
  assert.equal((await x.pay("alpha", 70_000)).status, 200);
  x.w.st.games["100"].by["1"].s = "P";
  const r = await x.row("Alpha");
  assert.deepEqual([...money(r), r.difference], [2, 1, 85_000, 15_000], "a miss fewer to pay for, the free one covering another");
  x.w.st.games["101"].by["1"].s = "P";
  x.w.st.games["102"].by["1"].s = "P";
  const none = await x.row("Alpha");
  assert.deepEqual([none.misses, none.free, none.payout - none.bonus], [0, 0, 100_000]);
});

test("recorded by hand, and a difference recorded by hand, keep the net misses too", async () => {
  const x = paying([grant("alpha", 1, 2027)]);
  assert.equal((await x.mark("alpha", 70_000)).status, 200);
  assert.deepEqual([(await x.row("Alpha")).difference, x.w.rows[0].misses], [0, 2]);
  x.give(grant("alpha", 1, 2027));
  assert.deepEqual((await x.row("Alpha")).difference, 15_000);
  x.w.d = league({}, [team(1, "AAA", ""), team(2, "BBB", "Bravo")]); // left: a difference can only be recorded
  assert.equal((await x.mark("alpha", 15_000)).status, 200);
  const r = await x.row("Alpha");
  assert.deepEqual([r.paid, r.difference, x.w.rows[0].misses, x.sent().length], [85_000, 0, 1, 0]);
});

test("order: a payment with no clear answer, then a grant, then settled: only the difference is owed", async () => {
  for (const before of [false, true]) {
    const x = paying(before ? [grant("alpha", 1, 2027)] : []);
    const amount = before ? 70_000 : 55_000;
    x.w.answer = async () => ({ ok: false, id: 5, error: "The operation was aborted due to timeout" });
    await x.pay("alpha", amount);
    x.give(grant("alpha", 1, 2027));
    const stuck = await x.row("Alpha");
    assert.equal((await postPayouts("tst", { op: "resolve", season: 2027, id: stuck.recordId, as: "paid" }, x.deps)).status, 200);
    const r = await x.row("Alpha");
    assert.deepEqual([r.paid, r.difference, r.topUp], [amount, 15_000, 0]);
  }
});

test("order: the season rolls over, then a grant for it: the earlier season's row shows the difference", async () => {
  const x = paying();
  await x.pay("alpha", 55_000);
  assert.equal(keepSeason(x.w.st, x.w.d), true);
  Object.assign(x.w.st, { season: 2028, start: "1:0", games: {}, wrapped: [] });
  x.w.d = league({ year: 2028, stage: 1 });
  x.give(only("alpha", 1, 2027));
  const r = await x.row("Alpha", 2027);
  assert.deepEqual([...money(r), r.difference], [3, 1, 70_000, 15_000]);
  assert.equal((await x.send("difference", 15_000)).status, 200);
  assert.equal((await x.row("Alpha", 2027)).difference, 0);
});

/** Alpha was "Old" for Week 1 and "Fresh" after: one miss under each, and no site account linking them. */
function renamed(members = [member(1, "old", false)]) {
  const st = state([{ 1: ["Old", "M"] }, { 1: ["Fresh", "M"] }]);
  const x = world({ st, members, d: league({}, [team(1, "AAA", "Fresh")]) });
  x.w.st.admin = { freeMisses: [grant("old", 2, 2027)] };
  return x;
}

test("order: a rename marked 'now plays as' joins the two, and a free miss is never used twice", async () => {
  const x = renamed();
  assert.deepEqual([(await x.row("Old")).free, (await x.row("Fresh")).free], [1, 0], "not one person yet");
  markPlaysAs(x.w.st, 2027, ["old"], "fresh");
  assert.deepEqual([(await x.row("Old")).free, (await x.row("Fresh")).free], [1, 1]);
  x.w.st.admin!.freeMisses![0].count = 1;
  assert.equal((await x.row("Old")).free + (await x.row("Fresh")).free, 1);
});

test("two gamertags on one Discord account are one person for free misses", async () => {
  const members = [{ ...member(1, "old"), tags: ["old", "fresh"] }];
  const x = renamed(members);
  const rows = (await x.view()).rows;
  assert.deepEqual(rows.map((r) => [r.misses, r.free]), [[2, 2]]);
  // the charts keep a row per name, and what's held: the grant under one name covers the other's miss there too
  const ledger = safeFreeLedger(x.w.st, x.w.d, members, []).ledger!;
  assert.deepEqual([ledger.freeFor(2027, ["old"]), ledger.freeFor(2027, ["fresh"]), ledger.grants[0].left], [1, 1, 0]);
});

test("order: marked as left, then not: the grant stays and nothing is sent while they're out", async () => {
  const x = paying([grant("alpha", 1, 2027)]);
  markLeftLeague(x.w.st, 2027, ["alpha"], true);
  const gone = await x.row("Alpha");
  assert.deepEqual([gone.status, gone.free, gone.canPay], ["left", 1, false]);
  markLeftLeague(x.w.st, 2027, ["alpha"], false);
  assert.equal((await x.pay("alpha", 70_000)).status, 200);
});

test("grants that can't be read: the tab says so and counts none, and the difference is owed once they can", async (t) => {
  t.mock.method(console, "error", () => {});
  const x = paying();
  x.w.st.admin = { freeMisses: [{ person: "alpha" } as FreeGrant] };
  const v = await x.view();
  assert.equal(v.freeNote, FREE_UNREAD);
  assert.deepEqual(money(v.rows.find((r) => r.name === "Alpha")!), [3, 0, 55_000]);
  assert.match(postModel(v, { slug: "tst", leagueName: "Test" }).content, /Free misses couldn.t be worked out/);
  // the misses as they were, none marked
  const said = words(payoutChart(postModel(v, { slug: "tst", leagueName: "Test" }).picture, [], new Map()).node);
  assert.match(said, /\|Alpha\|AAA\|3\|/);
  assert.doesNotMatch(said, /\*|free miss/);
  assert.equal((await x.pay("alpha", 55_000)).status, 200);
  x.w.st.admin = { freeMisses: [grant("alpha", 1, 2027)] };
  const r = await x.row("Alpha");
  assert.deepEqual([r.difference, (await x.view()).freeNote], [15_000, ""]);
});

// ---------- the cycle's final season ----------

/** 2028 is under way; 2027 (Alpha missed 3, or none when `clean`; Bravo 0) is kept, and the sheet's 2026 has Alpha missing `s1`. */
function cycle(grants: FreeGrant[], s1 = 0, clean = false) {
  const x = paying([], { d: league({ year: 2028, stage: 1 }) });
  if (clean) for (const g of Object.values(x.w.st.games)) g.by["1"].s = "P";
  assert.equal(keepSeason(x.w.st, league()), true);
  Object.assign(x.w.st, { season: 2028, start: "1:0", games: { 200: { wk: "1:0", how: "played", by: { 1: { u: "Alpha", s: "P" }, 2: { u: "Bravo", s: "P" } } } }, wrapped: ["1:0"] });
  x.w.st.seed!.rows[0].misses = [s1];
  const all = (1 << 18) - 1;
  x.w.st.historyWeeks = { 2027: { counted: all, users: { alpha: [all, 0], bravo: [all, 0] } } };
  x.give(...grants);
  const final = (year: number | null) => { x.w.st.admin = { ...x.w.st.admin, finalSeason: year == null ? null : { year, at: "", by: "Commish" } }; };
  const end = () => { x.w.d = league({ year: 2028, stage: 2 }); };
  const held = () => safeFreeLedger(x.w.st, x.w.d, [], []).ledger!.grants.reduce((s, g) => s + g.left, 0);
  return { ...x, final, end, held };
}

test("cycle end: leftovers are applied once the marked season is over, whichever comes first, most recent season first", async () => {
  for (const order of ["mark first", "over first"]) {
    const x = cycle([grant("alpha", 4, 2028)], 2);
    if (order === "mark first") {
      x.final(2028);
      assert.deepEqual([cycleEnd(x.w.st, x.w.d), x.held()], [null, 4], "not over yet");
      x.end();
    } else {
      x.end();
      assert.deepEqual([cycleEnd(x.w.st, x.w.d), x.held()], [null, 4], "not marked yet");
      x.final(2028);
    }
    assert.equal(x.held(), 0, order);
    assert.deepEqual([(await x.row("Alpha", 2027)).endFree, _test.cycleRows(x.w.d, x.w.st, safeFreeLedger(x.w.st, x.w.d, [], []).ledger).rows.find((r) => r.key === "alpha")!.free], [3, 4], order);
  }
});

test("cycle end: the mark cleared, or moved to a later season, puts them back", async () => {
  const x = cycle([grant("alpha", 2, 2028)]);
  x.end();
  x.final(2028);
  assert.equal(x.held(), 0);
  x.final(2029);
  assert.equal(x.held(), 2);
  x.final(null);
  assert.deepEqual([x.held(), (await x.row("Alpha", 2027)).endFree], [2, 0]);
});

test("cycle end: a paid earlier season's row and money stay exactly as they were", async () => {
  const x = cycle([grant("alpha", 3, 2028)]);
  assert.equal((await x.send("pay", 55_000)).status, 200);
  const before = await x.row("Alpha", 2027);
  x.end();
  x.final(2028);
  const r = await x.row("Alpha", 2027);
  assert.deepEqual([r.endFree, r.free, r.payout, r.difference, r.topUp, r.bonus, r.canPay, r.canPayDifference, r.canTopUp, r.canMark, r.canMarkTopUp, r.canEnterBonus],
    [3, 0, before.payout, 0, 0, 0, false, false, false, false, false, false]);
  // cleared to 0 it shows a longer streak, and no bonus goes by that
  assert.deepEqual([r.streak, r.endStreak], [0, 2]);
  await refuses(x, "after the cycle");
});

test("cycle end: clearing an earlier miss never raises a later season's bonus, only the count shown", async () => {
  const x = cycle([grant("alpha", 1, 2028)], 1, true);
  assert.equal((await x.send("pay", 100_000)).status, 200);
  x.end();
  x.final(2028);
  const r = await x.row("Alpha", 2027);
  assert.deepEqual([r.streak, r.endStreak, r.bonus, r.payout, r.topUp, r.canTopUp, r.difference], [1, 2, 0, 100_000, 0, false, 0]);
  await refuses(x, "a longer streak after the cycle");
});

test("cycle end: an unpaid earlier season still pays what it did", async () => {
  const x = cycle([grant("alpha", 3, 2028)]);
  x.end();
  x.final(2028);
  const r = await x.row("Alpha", 2027);
  assert.deepEqual([...money(r), r.endFree, r.bonus, r.canPay], [3, 0, 55_000, 3, 0, true]);
  assert.equal((await x.send("pay", 55_000)).status, 200);
  assert.deepEqual(x.w.rows.map((p) => [p.amount, p.misses]), [[55_000, 3]]);
});

test("the final season has no payout: numbers only, nothing to pay or record, and it says why", async () => {
  const x = cycle([grant("alpha", 1, 2028)]);
  x.final(2028);
  for (const over of [false, true]) {
    if (over) x.end();
    const v = await x.view(2028);
    assert.deepEqual([v.final, v.payable, v.why], [true, false, FINAL_WHY]);
    for (const r of v.rows) {
      assert.deepEqual([r.status, r.payout, r.bonus, r.canPay, r.canPayDifference, r.canTopUp, r.canMark, r.canMarkTopUp, r.canEnterBonus, r.bonusPending],
        ["final", 0, 0, false, false, false, false, false, false, ""], r.name);
    }
    for (const kind of ["pay", "difference", "bonus"]) {
      const out = await x.send(kind, 100_000, "alpha", 2028);
      assert.deepEqual([out.status, out.body.error], [409, FINAL_WHY], kind);
    }
    assert.equal((await x.mark("alpha", 100_000, 2028)).status, 409);
    const post = postModel(v, { slug: "tst", leagueName: "Test" });
    assert.match(post.content, /^\*\*2028 activity payouts · No payout\*\*/);
    assert.deepEqual([post.components, post.picture.noPayout], [[], true]);
    const png = Buffer.from(await (await renderPayouts(post.picture, [])).arrayBuffer());
    assert.deepEqual([...png.subarray(0, 4)], [0x89, 0x50, 0x4e, 0x47]);
  }
  assert.equal(x.w.calls.length, 0);
  assert.equal((await x.view(2027)).final, false);
});

test("Admin -> Activity: the final season is marked and cleared, and the charts are redrawn once when it ends", async () => {
  const x = tracked();
  await x.sync();
  // every week wrapped up first, so only the cycle ending can redraw the charts below
  x.use({ ...x.data(), season: { ...x.data().season, week: 2, title: "Week 3" } });
  await x.sync();
  assert.deepEqual(x.st().wrapped, ["1:0", "1:1"]);
  await x.add("user1", 1);
  assert.match(await x.act({ op: "final", season: 2027 }), /\*\*Season 1\*\* \(2027\) is marked as the cycle's final season/);
  assert.equal(x.st().admin!.finalSeason!.year, 2027);
  assert.equal((await activityAdminData(x.slug))!.free.final!.label, "Season 1");
  const posts = () => x.discord.sent("POST", new RegExp(`${x.channels.cycle}/messages`)).length;
  const before = posts();
  await x.sync();
  assert.equal(posts(), before, "not over yet");
  // the season ends with nothing left to wrap up
  const wraps = x.st().wrapped.length;
  x.use({ ...x.data(), season: { ...x.data().season, stage: 2, week: 1, title: "Offseason" } });
  await x.sync();
  const after = posts();
  assert.equal(after > before, true);
  assert.equal(x.st().cycleEndDrawn, 2027);
  assert.equal(x.st().wrapped.length, wraps);
  await x.sync();
  assert.equal(posts(), after, "once");
  assert.match(await x.act({ op: "final", season: "" }), /No season is marked/);
  assert.equal(x.st().admin!.finalSeason, undefined);
  assert.equal(x.st().cycleEndDrawn, undefined);
  for (const season of ["", 1999]) assert.equal((await activityAdminAction(x.slug, "Commish", { op: "final", season })).ok, false);
});

test("the redraw at the end of the cycle is tried again until both charts go up", async (t) => {
  t.mock.method(console, "error", () => {});
  for (const how of ["refused", "timeout"]) {
    const x = tracked();
    await x.sync();
    x.use({ ...x.data(), season: { ...x.data().season, week: 2, title: "Week 3" } });
    await x.sync();
    await x.add("user1", 1);
    await x.act({ op: "final", season: 2027 });
    const path = new RegExp(`${x.channels.cycle}/messages$`);
    x.discord.on = (m, p) => (m === "POST" && path.test(p) ? (how === "timeout" ? "throw" : new Response("{}", { status: 403 })) : undefined);
    x.use({ ...x.data(), season: { ...x.data().season, stage: 2, week: 1, title: "Offseason" } });
    await x.sync();
    assert.equal(x.st().cycleEndDrawn, undefined, how);
    x.discord.on = undefined;
    const before = x.discord.sent("POST", path).length;
    await x.sync();
    assert.deepEqual([x.discord.sent("POST", path).length, x.st().cycleEndDrawn], [before + 1, 2027], how);
    await x.sync();
    assert.equal(x.discord.sent("POST", path).length, before + 1, "once it's up, not again");
  }
});

test("a payout row never takes off more free misses than were missed, whatever it's handed", () => {
  const u = { key: "a", keys: ["a"], tags: ["a"], name: "A", teams: ["AAA"], played: 10, misses: 1, free: 3, endFree: 3, account: null, unlinked: "", here: "yes" as const, playsAs: [], markedLeft: false };
  const [r] = payoutRows({ users: [u], records: [], rates: DEFAULT_RATES, payable: true, now: 0 });
  assert.deepEqual([r.free, r.endFree, r.payout], [1, 0, DEFAULT_RATES.base]);
});

test("the pictures: the payout post shows the misses left, marked and explained, and both pictures draw", async () => {
  const x = paying();
  const said = (p: ReturnType<typeof postModel>["picture"]) => words(payoutChart(p, [], new Map()).node);
  const before = postModel(await x.view(), { slug: "tst", leagueName: "Test" }).picture;
  assert.doesNotMatch(said(before), /\*|free miss|\|Free\|/);
  x.give(grant("alpha", 1, 2027));
  const post = postModel(await x.view(), { slug: "tst", leagueName: "Test" });
  assert.deepEqual(post.picture.rows.map((r) => [r.name, r.misses, r.used]), [["Bravo", 0, undefined], ["Alpha", 2, true]]);
  assert.match(said(post.picture), /\|Bravo\|BBB\|0\|/);
  assert.match(said(post.picture), /\|Alpha\|AAA\|2\*\|/);
  assert.match(said(post.picture), /\|\* a free miss was used\|/);
  assert.doesNotMatch(said(post.picture), /\|Free\|/);
  const drawn = [
    await (await renderPayouts(post.picture, [])).arrayBuffer(),
    await renderActivity({ title: "t", subtitle: "s", rows: [{ user: "A", teamAbbr: "AAA", played: 1, missed: 2, free: 1 }, { user: "B", teamAbbr: "BBB", played: 3, missed: 0 }] }),
  ];
  for (const png of drawn) assert.deepEqual([...Buffer.from(png as ArrayBuffer).subarray(0, 4)], [0x89, 0x50, 0x4e, 0x47]);
});

test("a chart without its free misses is posted once at the cycle's end, with the note, and an admin edit draws it again", async (t) => {
  t.mock.method(console, "error", () => {});
  const offseason = smallLeague();
  offseason.season = { ...offseason.season, stage: 2 };
  const x = tracked({ wrapped: ["1:0", "1:1"], admin: { freeMisses: [{ person: "user1" } as FreeGrant], finalSeason: { year: 2027, at: "", by: "Commish" } } }, offseason);
  const path = new RegExp(`${x.channels.cycle}/messages$`);
  await x.sync();
  assert.equal(x.st().cycleEndDrawn, 2027);
  assert.match(String(x.discord.sent("POST", path)[0].body.content), /Free misses couldn.t be worked out/);
  await x.sync();
  await x.sync();
  assert.equal(x.discord.sent("POST", path).length, 1, "not at every update from then on");
  x.st().admin!.freeMisses = [grant("user1", 1, 2027)];
  x.row().settings_rev = Number(x.row().settings_rev) + 1;
  await x.act({ op: "final", season: 2027 });
  assert.equal(x.discord.sent("POST", path).length, 2);
  assert.doesNotMatch(String(x.discord.sent("POST", path)[1].body.content), /Free misses/);
});

/** Week 1 wrapped, a grant held, 2027 marked the final season, and the league now in its offseason: not yet synced. */
async function atTheEnd(count = 1) {
  const x = tracked();
  await x.sync();
  await x.add("user1", count);
  await x.act({ op: "final", season: 2027 });
  x.use({ ...x.data(), season: { ...x.data().season, stage: 2, week: 1, title: "Offseason" } });
  const path = (c: string) => new RegExp(`${c}/messages$`);
  const posts = (c = x.channels.cycle) => x.discord.sent("POST", path(c)).length;
  /** Every post to `c` is refused until `ok`. */
  const refuse = (c = x.channels.cycle) => { x.discord.on = (m, p) => (m === "POST" && path(c).test(p) ? new Response("{}", { status: 403 }) : undefined); };
  const ok = () => { x.discord.on = undefined; };
  return { ...x, path, posts, refuse, ok };
}

test("cycle end waits for the final season's last week to be wrapped up", async () => {
  const x = await atTheEnd();
  assert.deepEqual([cycleEnd(x.st(), x.data()), x.ledger().last], [null, null], "the last week's misses aren't counted yet");
  const before = x.posts();
  await x.sync();
  assert.deepEqual(x.st().wrapped, ["1:0", "1:1"]);
  assert.deepEqual([cycleEnd(x.st(), x.data()), x.ledger().last, x.st().cycleEndDrawn], [2027, 2027, 2027]);
  assert.ok(x.posts() > before);
});

test("the league rolling past the final season: not over until the tracker has closed it", async () => {
  const x = tracked();
  await x.sync();
  await x.add("user1", 1);
  await x.act({ op: "final", season: 2027 });
  const base = smallLeague();
  x.use({ ...base, season: { ...base.season, year: 2028, week: 0, title: "Week 1" }, games: base.games.map((g) => ({ ...g, final: false, simmed: null })) });
  assert.equal(cycleEnd(x.st(), x.data()), null, "the tracker is still on 2027");
  await x.sync();
  assert.deepEqual([x.st().season, cycleEnd(x.st(), x.data()), x.st().cycleEndDrawn], [2028, 2027, 2027]);
  // and marked for a season the tracker hasn't reached, however far on the league is
  const late = { ...x.data(), season: { ...x.data().season, year: 2029 } };
  assert.equal(cycleEnd({ ...x.st(), season: 2027, admin: { finalSeason: { year: 2028, at: "", by: "" } } }, late), null);
});

test("the games and wrap-ups are saved before any chart is drawn, and a chart that never answers doesn't hold the run", { timeout: 90_000 }, async (t) => {
  t.mock.method(console, "error", () => {});
  const x = await atTheEnd();
  let savedFirst: unknown = null;
  oldCharts(x, (m, p) => {
    if (m !== "POST" || !x.path(x.channels.cycle).test(p)) return undefined;
    savedFirst = [...x.st().wrapped];
    return "hang";
  });
  // 8 s of the route's 18: it gives up with time to spare
  const out = await onStoppedClock(t, 8_000, () => savedFirst !== null, () => syncActivity(x.slug, { endsAt: Date.now() + 18_000 }));
  assert.deepEqual(savedFirst, ["1:0", "1:1"]);
  assert.match(out, /End-of-cycle activity charts couldn't be posted: it ran out of time \(the channel may be left empty\); a \/sync or an admin edit tries again/);
  assert.deepEqual([x.st().cycleEndDrawn, x.st().cycleEndPost!.done], [undefined, ["season"]]);
});

test("a chart whose clearing outlasts the time isn't posted afterwards", async (t) => {
  t.mock.method(console, "error", () => {});
  const x = await atTheEnd();
  const real = globalThis.fetch;
  let read = false, answer = () => {}, answered = () => {};
  const held = new Promise<void>((r) => { answer = r; });
  const late = new Promise<void>((r) => { answered = r; });
  globalThis.fetch = (async (input: string, init?: RequestInit) => {
    if ((init?.method ?? "GET") !== "GET" || !String(input).includes(`/channels/${x.channels.season}/messages`)) return real(input, init);
    read = true;
    await held;
    answered();
    return real(input, init);
  }) as typeof fetch;
  const before = x.posts(x.channels.season);
  // the time runs out while the channel is being cleared, not before
  const out = await onStoppedClock(t, 4_000, () => read, () => syncActivity(x.slug, { endsAt: Date.now() + 14_000 }));
  assert.match(out, /the channel may be left empty/);
  answer();
  await late;
  await new Promise((r) => setTimeout(r, 300));
  globalThis.fetch = real;
  assert.equal(x.posts(x.channels.season), before);
});

test("a long rate limit on clearing a chart's channel isn't waited out", { timeout: 90_000 }, async (t) => {
  t.mock.method(console, "error", () => {});
  const x = await atTheEnd();
  x.discord.on = (m, p) => (m === "GET" && x.path(x.channels.season).test(p) ? new Response(JSON.stringify({ retry_after: 600 }), { status: 429 }) : undefined);
  const before = x.posts(x.channels.season);
  // no time passes on a stopped clock, so a sync that waited the limit out would never finish
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
  await x.sync();
  t.mock.timers.reset();
  assert.equal(x.posts(x.channels.season), before + 1);
});

test("a chart that can't be posted is reported, tried again alone, and given up after five syncs", async (t) => {
  t.mock.method(console, "error", () => {});
  const x = await atTheEnd();
  x.refuse();
  const season = x.posts(x.channels.season);
  const note = /End-of-cycle activity charts couldn't be posted: The bot can't post in that channel\..*; a \/sync or an admin edit tries again/;
  assert.match(String(await x.sync()), note);
  assert.deepEqual(x.st().cycleEndPost, { year: 2027, done: ["season"], tries: 1 });
  assert.equal(x.posts(x.channels.season), season + 1);
  for (let tries = 2; tries < 5; tries++) assert.match(String(await x.sync()), note);
  assert.match(String(await x.sync()), /it stopped after 5 syncs/);
  assert.deepEqual([x.st().cycleEndDrawn, x.st().cycleEndPost], [2027, undefined]);
  assert.equal(x.posts(x.channels.season), season + 1, "the chart that went up isn't posted again");
  const cycle = x.posts();
  assert.equal(await x.sync(), "Activity: nothing new.");
  assert.equal(x.posts(), cycle);
});

test("admin edits don't use up the chart's tries, and one that fails after the charts were up is tried again", async (t) => {
  t.mock.method(console, "error", () => {});
  const x = await atTheEnd();
  x.refuse();
  await x.sync();
  for (let n = 0; n < 7; n++) assert.match(await x.act({ op: "final", season: 2027 }), /couldn't be posted/);
  assert.equal(x.st().cycleEndPost!.tries, 0);
  x.ok();
  await x.sync();
  assert.equal(x.st().cycleEndDrawn, 2027);
  // a grant added after the end: the redraw fails for one chart, and the next sync posts that one
  x.refuse();
  assert.match(await x.add("user2", 1), /couldn't be posted/);
  assert.equal(x.st().cycleEndDrawn, undefined);
  x.ok();
  const season = x.posts(x.channels.season), cycle = x.posts();
  await x.sync();
  assert.deepEqual([x.posts(x.channels.season) - season, x.posts() - cycle, x.st().cycleEndDrawn], [0, 1, 2027]);
});

test("the mark that the end's charts are up can fail to save without failing the update", async (t) => {
  t.mock.method(console, "error", () => {});
  const x = await atTheEnd();
  x.failSave((next) => (next.activity as ActivityState).cycleEndDrawn != null);
  assert.match(String(await x.sync()), /wrapped up/);
  assert.deepEqual([x.st().wrapped, x.st().cycleEndDrawn], [["1:0", "1:1"], undefined]);
});

test("cycle end: a final season marked before the one being played clears nothing later", async () => {
  const x = cycle([grant("alpha", 9, 2028)], 2);
  x.final(2027);
  assert.equal(cycleEnd(x.w.st, x.w.d), 2027);
  // 2028 is still being played, and a miss in it is used as it comes, not at the end
  x.w.st.games[200].by["1"].s = "M";
  const a = await x.row("Alpha", 2028), b = await x.row("Alpha", 2027);
  // 2027's three and the sheet's two are cleared at the end
  assert.deepEqual([a.free, a.endFree, b.endFree, x.held()], [1, 0, 3, 9 - 1 - 3 - 2]);
});

test("cycle end: a paid season marked final, then cleared: nothing is owed and nothing is sent", async () => {
  for (const grants of [[], [grant("alpha", 1, 2027)]]) {
    const x = paying(grants);
    await x.pay("alpha", grants.length ? 70_000 : 55_000);
    const amounts = async () => { const r = await x.row("Alpha"); return [r.payout, r.paid, r.difference, r.topUp]; };
    const before = await amounts();
    assert.deepEqual(before.slice(2), [0, 0]);
    x.w.st.admin = { ...x.w.st.admin, finalSeason: { year: 2027, at: "", by: "Commish" } };
    assert.deepEqual(await amounts(), [before[1], before[1], 0, 0]);
    await refuses(x, "final");
    x.w.st.admin = { ...x.w.st.admin, finalSeason: null };
    assert.deepEqual(await amounts(), before);
    await refuses(x, "cleared");
  }
});

test("cycle end: a grant added or removed, or a miss fixed, afterwards moves only the numbers", async () => {
  const x = cycle([grant("alpha", 1, 2028)]);
  assert.equal((await x.pay("alpha", 55_000)).status, 200);
  x.final(2028);
  x.end();
  const look = async () => { const r = await x.row("Alpha", 2027); return [r.endFree, r.payout, r.paid, r.difference, r.topUp]; };
  const paid = [55_000, 55_000, 0, 0];
  assert.deepEqual(await look(), [1, ...paid]);
  x.give(grant("alpha", 1, 2028));
  assert.deepEqual(await look(), [2, ...paid]);
  x.w.st.historyWeeks = undefined;
  x.w.st.history!["2027"].alpha = [3, 1];
  // the two misses taken off are owed like any correction; the one cleared at the end adds nothing to it
  assert.deepEqual(await look(), [1, 85_000, 55_000, 30_000, 0]);
  x.take();
  assert.equal((await x.row("Alpha", 2027)).endFree, 0);
  assert.equal((await x.row("Alpha", 2027)).paid, 55_000);
  assert.deepEqual(x.sent(), [55_000]);
});

// ---------- playoff weeks ----------

/** Alpha misses the last regular season week (index 17) and the first playoff week, and plays the next playoff week. */
function playoffs() {
  const st = state([{ 1: ["Alpha", "M"] }, { 1: ["Alpha", "M"] }, { 1: ["Alpha", "P"] }]);
  Object.values(st.games).forEach((g, i) => { g.wk = `1:${17 + i}`; });
  st.wrapped = ["1:17", "1:18", "1:19"];
  st.admin = { freeMisses: [grant("alpha", 5, 2027)] };
  const d = league({}, [team(1, "AAA", "Alpha")]);
  const free = () => safeFreeLedger(st, d, [], []).ledger!.freeFor(2027, ["alpha"]);
  return { st, d, free };
}

test("playoff weeks start after week index 17, and a playoff game that was played takes nothing off", () => {
  const x = playoffs();
  assert.equal(x.free(), 1, "the miss at 1:17 uses one, the one at 1:18 doesn't");
  assert.equal(keepSeason(x.st, x.d), true);
  Object.assign(x.st, { season: 2028, games: {}, wrapped: [] });
  x.d.season.year = 2028;
  assert.deepEqual(x.st.historyPlayoffMisses, { "2027": { alpha: 1 } });
  assert.equal(x.free(), 1, "after the rollover");
});

test("playoff misses that can't be worked out at the rollover don't stop the season being kept", (t) => {
  const log = t.mock.method(console, "error", () => {});
  const x = playoffs();
  const rec = Object.values(x.st.games)[1], by = rec.by;
  Object.defineProperty(rec, "by", { enumerable: true, get: () => { if (new Error().stack!.includes("playoffMisses")) throw new Error("bad record"); return by; } });
  assert.equal(keepSeason(x.st, x.d), true);
  assert.deepEqual([x.st.history!["2027"].alpha, x.st.historyPlayoffMisses], [[1, 2], undefined]);
  assert.match(String(log.mock.calls[0].arguments[0]), /playoff misses weren't kept/);
});

// ---------- Admin -> Activity: more of it ----------

const listed = async (x: ReturnType<typeof tracked>) => (await activityAdminData(x.slug))!.free.grants;

test("two grants are both listed, and removing one leaves the other as it was", async () => {
  const x = tracked();
  await x.sync();
  await x.add("user3", 1);
  await x.add("user4", 2);
  const [first, second] = x.st().admin!.freeMisses!;
  assert.deepEqual((await listed(x)).map((g) => [g.name, g.count]), [["user3", 1], ["user4", 2]]);
  const kept = structuredClone(second);
  await x.act({ op: "unfree", at: first.at });
  assert.deepEqual(x.st().admin!.freeMisses, [kept]);
});

test("someone who has just joined, with no games yet, can be granted one: held, then used on their first miss", async () => {
  const x = tracked();
  await x.sync();
  x.use({ ...x.data(), teams: x.data().teams.map((t) => (t.id === 1 ? { ...t, user: "joiner" } : t)) });
  assert.ok((await activityAdminData(x.slug))!.free.people.some((p) => p.key === "joiner"));
  await x.add("joiner", 1);
  assert.deepEqual(x.of("joiner"), [0, 1]);
  x.use({ ...x.data(), season: { ...x.data().season, week: 2, title: "Week 3" } });
  await x.sync();
  assert.deepEqual(x.of("joiner"), [1, 0]);
});

test("a gamertag with an underscore is granted under its own key", async () => {
  const data = smallLeague();
  data.teams[3].user = "a_b";
  const x = tracked({}, data);
  await x.sync();
  await x.add("a_b", 1);
  assert.equal(x.st().admin!.freeMisses![0].person, "a_b");
  assert.deepEqual(x.of("a_b"), [1, 0]);
});

test("a saved entry that can't be read is listed, stops new grants with a clear message, and can be removed from the site", async (t) => {
  t.mock.method(console, "error", () => {});
  const good = grant("user3", 1, 2027);
  const x = tracked({ admin: { freeMisses: [null, { person: "user3" }, good] as unknown as FreeGrant[] } });
  await x.sync();
  assert.deepEqual((await listed(x)).map((g) => [g.at, Boolean(g.bad)]), [["bad:0", true], ["bad:1", true], [good.at, false]]);
  const add = { op: "free", person: "user3", count: 1, label: "Vibes Wheel", season: 2027, onward: true };
  const refused = await activityAdminAction(x.slug, "Commish", add);
  assert.deepEqual([refused.ok, x.st().admin!.freeMisses!.length], [false, 3]);
  assert.match(refused.text, /can't be read, so nothing was added/);
  // a place in the list only ever removes an entry that can't be read
  for (const at of ["bad:2", "bad:9", undefined]) assert.equal((await activityAdminAction(x.slug, "Commish", { op: "unfree", at })).ok, false, String(at));
  assert.match(await x.act({ op: "unfree", at: "bad:0" }), /Removed an unreadable/);
  await x.act({ op: "unfree", at: "bad:0" });
  assert.deepEqual(x.st().admin!.freeMisses, [good]);
  await x.act(add);
  assert.equal(x.st().admin!.freeMisses!.length, 2);
  // and when what's saved isn't a list at all
  x.st().admin!.freeMisses = "gone wrong" as unknown as FreeGrant[];
  x.row().settings_rev = Number(x.row().settings_rev) + 1;
  assert.deepEqual((await listed(x)).map((g) => g.at), ["bad:0"]);
  await x.act({ op: "unfree", at: "bad:0" });
  assert.deepEqual(x.st().admin!.freeMisses, []);
});

test("a grant made under a gamertag still applies once that account is given a name", async () => {
  const x = tracked();
  await x.sync();
  await x.add("user3", 1);
  x.st().admin!.names = { user3: "Rook" };
  assert.equal(x.ledger().freeFor(2027, ["name:rook"]), 1);
});

// ---------- more orders of the money steps ----------

test("order: paid, marked as left, then granted: the difference shows and nothing is sent", async () => {
  const x = paying();
  await x.pay("alpha", 55_000);
  markLeftLeague(x.w.st, 2027, ["alpha"], true);
  x.give(grant("alpha", 1, 2027));
  const r = await x.row("Alpha");
  assert.deepEqual([r.status, r.free, r.difference, r.canPayDifference], ["paid", 1, 15_000, false]);
  assert.equal((await x.send("difference", 15_000)).status, 409);
  assert.deepEqual(x.sent(), [55_000]);
});

test("order: a send UnbelievaBoat refused, then a grant, then the retry: the same row takes the new amount and misses", async () => {
  const x = paying();
  x.w.answer = async () => ({ ok: false, id: null, error: "UnbelievaBoat 400: no" });
  await x.pay("alpha", 55_000);
  assert.deepEqual(x.w.rows.map((r) => [r.status, r.amount]), [["failed", 0]]);
  x.give(grant("alpha", 1, 2027));
  x.w.answer = async () => ({ ok: true, id: 8 });
  assert.equal((await x.pay("alpha", 70_000)).status, 200);
  assert.deepEqual(x.w.rows.map((r) => [r.status, r.amount, r.misses, freeUsed(r as never, Number(r.misses))]), [["paid", 70_000, 2, 1]]);
});

test("order: paid, granted, the difference sent, the grant removed and re-added: it isn't sent again", async () => {
  const x = paying();
  await x.pay("alpha", 55_000);
  x.give(grant("alpha", 1, 2027));
  assert.equal((await x.send("difference", 15_000)).status, 200);
  x.take();
  assert.equal((await x.row("Alpha")).difference, -15_000);
  await refuses(x, "removed");
  x.give(grant("alpha", 1, 2027));
  assert.equal((await x.row("Alpha")).difference, 0);
  await refuses(x, "re-added");
  assert.deepEqual(x.sent(), [55_000, 15_000]);
});

// ---------- the site's screens ----------

const inSite = (node: React.ReactElement) => renderToStaticMarkup(React.createElement(AppRouterContext.Provider, { value: { refresh() {} } as never }, node));

test("Admin -> Activity offers 'that season only' for seasons whose playoffs are done, not the one in progress", async () => {
  const x = tracked({ history: { "2026": { user3: [1, 1] } } });
  await x.sync();
  const look = async () => {
    const data = (await activityAdminData(x.slug))!;
    const html = inSite(React.createElement(ActivityAdmin, { slug: x.slug, data }));
    return { flags: data.free.seasons.map((s) => [s.year, s.over]), only: [...html.matchAll(/value="only:(\d+)"/g)].map((m) => m[1]), on: [...html.matchAll(/value="on:(\d+)"/g)].map((m) => m[1]) };
  };
  assert.deepEqual(await look(), { flags: [[2026, true], [2027, false]], only: ["2026"], on: ["2027", "2026"] });
  x.use({ ...x.data(), season: { ...x.data().season, stage: 2, week: 1, title: "Offseason" } });
  assert.deepEqual((await look()).only, ["2027", "2026"]);
});

test("Admin -> Activity: a missed game count a free miss already came off is marked and explained, and held ones stay listed", async (t) => {
  t.mock.method(console, "error", () => {});
  const x = await inventory({ sheetMisses: 2, count: 3 });
  const look = async () => {
    const data = (await activityAdminData(x.slug))!;
    return inSite(React.createElement(ActivityAdmin, { slug: x.slug, data })).replace(/<!-- -->/g, "");
  };
  const before = await look();
  assert.match(before, /Season 1 \(2026\) · 2 missed/);
  assert.doesNotMatch(before, /a free miss was used|missed with a Free column|beside them/);
  assert.match(before, /Held now: user3 2</);
  await x.use(2026, "r1");
  const after = await look();
  assert.match(after, /Season 1 \(2026\) · 1\* missed/);
  assert.match(after, />\* a free miss was used</);
  assert.match(after, /Held now: user3 1</);
  assert.match(after, /show the misses left after free misses/);
  // nothing can be worked out: no counts to mark
  x.st().admin!.freeMisses = [{ person: "user3" } as FreeGrant];
  x.row().settings_rev = Number(x.row().settings_rev) + 1;
  const unread = await look();
  assert.match(unread, /Free misses couldn(&#x27;|')t be worked out/);
  assert.doesNotMatch(unread, /\* missed|a free miss was used/);
});

test("a final season's row for someone on no team still offers 'Now plays as'", async () => {
  const x = paying([], { d: league({}, [team(2, "BBB", "Bravo")]) });
  x.w.st.admin = { finalSeason: { year: 2027, at: "", by: "Commish" } };
  const view = await x.view();
  const r = view.rows.find((row) => row.name === "Alpha")!;
  assert.deepEqual([r.status, r.left, offersPlaysAs(r, { final: view.final, streakOn: view.streak.on })], ["final", true, true]);
  assert.equal(offersPlaysAs(view.rows.find((row) => row.name === "Bravo")!, { final: true, streakOn: true }), false);
  // outside the final season the rule is as it was
  const is = (status: "left" | "paid" | "unpaid", difference: number, streakOn = false, markedLeft = false) => offersPlaysAs({ status, left: true, markedLeft, difference }, { final: false, streakOn });
  assert.deepEqual([is("left", 0), is("paid", 0), is("paid", 1), is("paid", 0, true), is("unpaid", 0, true), is("left", 0, false, true)], [true, false, true, true, false, false]);
  assert.match(fs.readFileSync("src/components/league/ActivityPayouts.tsx", "utf8"), /\{offersPlaysAs\(r, \{ final: view\.final, streakOn: view\.streak\.on \}\) &&/);
});

test("order: paid with free misses, then a streak bonus sent or marked after the miss was fixed: the record keeps what it used", async () => {
  for (const by of ["send", "mark"] as const) {
    const x = paying([grant("alpha", 3, 2027)], { settings: {} });
    await x.pay("alpha", 100_000);
    x.w.settings = { ...x.w.settings, ...ON };
    // every miss turns out to have been played: the same nothing is left to pay for, and no free miss is used now
    for (const g of Object.values(x.w.st.games)) if (g.by["1"]) g.by["1"] = { ...g.by["1"], s: "P" };
    const due = (await x.row("Alpha")).topUp;
    assert.ok(due > 0);
    if (by === "mark") x.w.noWallet = true;
    const r = by === "send" ? await x.send("bonus", due) : await postPayouts("tst", { op: "mark", kind: "bonus", season: 2027, key: "alpha", expect: due }, x.deps);
    assert.equal(r.status, 200, `${by}: ${String(r.body.error)}`);
    assert.equal(freeUsed(x.w.rows[0] as never, Number(x.w.rows[0].misses)), 3, by);
  }
});

test("after /set the tracker is saved before its charts are drawn", async () => {
  const x = tracked();
  await x.sync();
  x.use({ ...x.data(), games: x.data().games.map((g) => (g.id === 2 ? { ...g, final: true, simmed: false, as: 3, hs: 7 } : g)) });
  let saved = "";
  x.discord.on = (m, p) => {
    if (m === "POST" && p === `/channels/${x.channels.cycle}/messages`) saved = x.st().games["2"].how;
    return undefined;
  };
  assert.equal(await activityAfterForce(x.slug, 2), " Activity tracker updated.");
  assert.equal(saved, "played");
});

test("a redraw of every chart forgets which had gone up, so one that fails now is tried again", async (t) => {
  t.mock.method(console, "error", () => {});
  const x = await atTheEnd();
  x.refuse();
  await x.sync();
  assert.deepEqual(x.st().cycleEndPost!.done, ["season"]);
  x.refuse(x.channels.season);
  await x.act({ op: "final", season: 2027 });
  assert.deepEqual([x.st().cycleEndDrawn, x.st().cycleEndPost!.done], [undefined, ["cycle"]]);
});

test("order: a refused first send used nothing, though its row carries what it would have, so a link moves the free miss", async () => {
  const x = twoNames();
  x.w.answer = async () => ({ ok: false, id: null, error: "UnbelievaBoat 400: no" });
  await x.pay("new", (await x.of("new", 2028)).payout, "pay", 2028);
  assert.deepEqual(x.w.rows.map((r) => [r.status, r.amount]), [["failed", 0]]);
  x.links.mark();
  assert.equal((await x.of("old", 2027)).free, 1);
});

test("a payment's free miss follows the account it was sent to, when nothing else on the record still matches", () => {
  const x = twoNames();
  const paid = { season: 2028, status: "paid", amount: 1, misses: 0, user_key: "gone", aliases: ["gone", "free:0:1"], discord_user_id: "discord-2" } as never;
  x.links.mark();
  const ledger = safeFreeLedger(x.w.st, x.w.d, x.members, [paid]).ledger!;
  assert.deepEqual([ledger.freeFor(2027, ["old"]), ledger.freeFor(2028, ["new"])], [0, 1]);
});

test("a paid season they're no longer listed in keeps the free miss it used", () => {
  const r = applyFreeMisses([grant("a", 1, 2027)], misses([2028, 1]), null, { 2029: 1 });
  assert.deepEqual([r.used, r.left], [{ 2029: 1 }, 0]);
});

// ---------- which free miss a payment keeps ----------

test("a paid season keeps the grants least use to earlier seasons", () => {
  const g = [grant("a", 1, 2027), grant("a", 1, 2028)];
  const seasons = misses([2027, 1], [2028, 1]);
  for (const paid of [{ 2028: 1 }, { 2027: 1 }, { 2027: 1, 2028: 1 }] as Record<number, number>[]) {
    assert.deepEqual(applyFreeMisses(g, seasons, null, paid).used, { 2027: 1, 2028: 1 }, JSON.stringify(paid));
  }
  // that season's own grant before any that could serve another season
  assert.deepEqual(applyFreeMisses([only("a", 1, 2028), grant("a", 1, 2028)], misses([2028, 1], [2029, 1]), null, { 2028: 1 }).used, { 2028: 1, 2029: 1 });
});

/** Alpha missed once in 2027 (kept) and once in 2028 (over), with a grant from each season on. */
function twoSeasons() {
  const x = paying([], { settings: {}, st: state([{ 1: ["Alpha", "M"] }]), d: league({}, [team(1, "AAA", "Alpha")]) });
  x.w.st.seed!.rows = [];
  assert.equal(keepSeason(x.w.st, x.w.d), true);
  Object.assign(x.w.st, { season: 2028, start: "1:0", games: { 200: { wk: "1:0", how: "played", by: { 1: { u: "Alpha", s: "M" } } } }, wrapped: ["1:0"] });
  x.w.d = league({ year: 2028 }, [team(1, "AAA", "Alpha")]);
  x.give(grant("alpha", 1, 2027), grant("alpha", 1, 2028));
  return x;
}

test("order: two seasons with a grant each, paid in either order: both keep a free miss and are paid in full", async () => {
  for (const order of [[2028, 2027], [2027, 2028]]) {
    const x = twoSeasons();
    for (const season of order) assert.equal((await x.pay("alpha", DEFAULT_RATES.base, "pay", season)).status, 200, `${order}: ${season}`);
    for (const season of order) {
      const r = (await x.view(season)).rows.find((row) => row.key === "alpha")!;
      assert.deepEqual([r.free, r.paid, r.difference], [1, DEFAULT_RATES.base, 0], `${order}: ${season}`);
    }
  }
});

// ---------- reads that fail or run out of time ----------

/** Every read of `table` from now on is never answered. */
function hang(x: ReturnType<typeof tracked>, table: string) {
  const client = x.db.client as unknown as { from: (t: string) => unknown };
  const from = client.from;
  const never: object = new Proxy({}, { get: (_t, k) => (k === "then" ? () => {} : () => never) });
  let reached = false;
  client.from = (t) => { if (t !== table) return from(t); reached = true; return never; };
  return () => reached;
}
const failReads = (x: ReturnType<typeof tracked>) => { x.db.hooks.fail = (op) => (op.table === "activity_payouts" ? { message: "timeout" } : null); };
const UNREAD_NOTE = /End-of-cycle activity charts went up without the free misses: Free misses couldn.t be worked out just now, so none are counted; a \/sync or an admin edit tries again/;

test("the end of the cycle isn't done while the payments can't be read: said, tried again, and given up after five syncs", async (t) => {
  t.mock.method(console, "error", () => {});
  const x = await atTheEnd();
  failReads(x);
  assert.match(String(await x.sync()), UNREAD_NOTE);
  assert.deepEqual([x.st().cycleEndDrawn, x.st().cycleEndPost], [undefined, { year: 2027, done: [], tries: 1 }]);
  x.db.hooks.fail = undefined;
  await x.sync();
  assert.equal(x.st().cycleEndDrawn, 2027);
  assert.doesNotMatch(String(x.discord.sent("POST", x.path(x.channels.cycle)).at(-1)!.body.content), /Free misses/);

  const y = await atTheEnd();
  failReads(y);
  for (let tries = 1; tries < 5; tries++) assert.match(String(await y.sync()), UNREAD_NOTE);
  assert.match(String(await y.sync()), /went up without the free misses.*it stopped after 5 syncs/);
  assert.equal(y.st().cycleEndDrawn, 2027);
});

test("a wrap-up's charts that go up without the free misses, or don't go up, are said", async (t) => {
  t.mock.method(console, "error", () => {});
  const x = beforeAnyMiss();
  await x.sync();
  await x.add("user3", 1);
  failReads(x);
  assert.match(String(await x.act({ op: "free", person: "user4", count: 1, label: "x", season: 2027, onward: true })),
    /Activity charts went up without the free misses: Free misses couldn.t be worked out/);
  x.db.hooks.fail = undefined;
  x.discord.on = (m, p) => (m === "POST" && p === `/channels/${x.channels.cycle}/messages` ? new Response("{}", { status: 403 }) : undefined);
  const note = /Activity charts couldn't be posted: The bot can't post in that channel\..*; the next advance or an admin edit draws them again\./;
  assert.match(await x.act({ op: "final", season: 2027 }), note);
  x.use({ ...smallLeague(), season: { ...x.data().season, week: 1, title: "Week 2" } });
  assert.match(String(await x.sync()), note);
});

test("running out of time after a chart's channel was cleared is said", async (t) => {
  t.mock.method(console, "error", () => {});
  const x = tracked();
  let posting = false;
  oldCharts(x, (m, p) => {
    if (m !== "POST" || p !== `/channels/${x.channels.season}/messages`) return undefined;
    posting = true;
    return "hang";
  });
  const out = await onStoppedClock(t, 8_000, () => posting, () => syncActivity(x.slug, { endsAt: Date.now() + 18_000 }));
  assert.match(out, /Activity charts couldn't be posted: it ran out of time \(the channel may be left empty\)/);
});

test("/set after the cycle's end: a chart that doesn't go up is said, and left for the syncs", async (t) => {
  t.mock.method(console, "error", () => {});
  const x = await atTheEnd();
  await x.sync();
  assert.equal(x.st().cycleEndDrawn, 2027);
  // a league with a wallet and the payout post switched on, so the redraw after /set can be seen
  const token = process.env.UNBELIEVABOAT_TOKEN;
  process.env.UNBELIEVABOAT_TOKEN = "test";
  t.after(() => { if (token === undefined) delete process.env.UNBELIEVABOAT_TOKEN; else process.env.UNBELIEVABOAT_TOKEN = token; });
  Object.assign(x.settings(), { activityPayoutPosting: true, tickets: { enabled: false, field: "cash", mode: "prize" } });
  x.row().settings_rev = Number(x.row().settings_rev) + 1;
  x.use({ ...x.data(), games: x.data().games.map((g) => (g.id === 2 ? { ...g, final: true, simmed: false, as: 3, hs: 7 } : g)) });
  x.refuse();
  const listed = () => x.discord.sent("GET", /^\/guilds\/[^/]+\/channels$/).length;
  const before = listed();
  assert.match(await activityAfterForce(x.slug, 2), /^ Activity tracker updated\. End-of-cycle activity charts couldn't be posted: .*; a \/sync or an admin edit tries again\.$/);
  assert.ok(listed() > before, "the payout post is still redrawn");
  assert.deepEqual([x.st().cycleEndDrawn, x.st().cycleEndPost], [undefined, { year: 2027, done: ["season"], tries: 0 }]);
  x.ok();
  const season = x.posts(x.channels.season), cycle = x.posts();
  await x.sync();
  assert.deepEqual([x.posts(x.channels.season) - season, x.posts() - cycle, x.st().cycleEndDrawn], [0, 1, 2027]);
});

test("with no time left the members and payments aren't read", async (t) => {
  t.mock.method(console, "error", () => {});
  let reads = 0;
  const st = { season: 2027, games: {}, wrapped: [], admin: { freeMisses: [grant("user3", 1, 2027)] } } as unknown as ActivityState;
  const read = async () => { reads++; return []; };
  for (const ms of [0, -5]) assert.deepEqual(await chartFree("league-a", st, smallLeague(), read, ms, read), { ledger: null, note: FREE_UNREAD, unread: true });
  assert.equal(reads, 0);
});

test("payments that are slow to read get only the time the route has left", { timeout: 90_000 }, async (t) => {
  t.mock.method(console, "error", () => {});
  const x = beforeAnyMiss();
  await x.sync();
  await x.add("user3", 1);
  const asked = hang(x, "activity_payouts");
  x.use({ ...smallLeague(), season: { ...x.data().season, week: 1, title: "Week 2" } });
  // 12 s less the 10 s the route keeps back to answer in
  const out = await onStoppedClock(t, 2_000, asked, () => syncActivity(x.slug, { endsAt: Date.now() + 12_000 }));
  assert.match(out, /Activity charts couldn't be posted: there was no time left/);
  assert.doesNotMatch(out, /went up without/, "nothing went up");
});

test("playoff misses that can't be recorded at the rollover are said in the update's notes", async (t) => {
  t.mock.method(console, "error", () => {});
  const w = discordWorld();
  const x = playoffs();
  const rec = Object.values(x.st.games)[1], by = rec.by;
  Object.defineProperty(rec, "by", { enumerable: true, get: () => { if (new Error().stack!.includes("playoffMisses")) throw new Error("bad record"); return by; } });
  const out = await _test.runActivity(w.lg(), x.st, league({ year: 2028, stage: 1, week: 0 }, [team(1, "AAA", "Alpha")]));
  assert.match(out, /2027's playoff misses couldn't be recorded, so a free miss could be used on one/);
});

// ---------- the record's free: mark ----------

test("order: a refused payment's mark is replaced when the retry uses no free miss, so the next grant lands where it should", async () => {
  const x = paying([grant("alpha", 1, 2027)]);
  x.w.st.seed!.rows[0].misses = [1];
  x.w.answer = async () => ({ ok: false, id: null, error: "UnbelievaBoat 400: no" });
  await x.pay("alpha", 70_000);
  x.take();
  Object.values(x.w.st.games)[0].by["1"].s = "P";
  x.w.answer = async () => ({ ok: true, id: 9 });
  assert.equal((await x.pay("alpha", 70_000)).status, 200);
  assert.deepEqual(x.w.rows.map((r) => [r.amount, r.misses, freeUsed(r as never, 2)]), [[70_000, 2, 0]]);
  x.give(grant("alpha", 1, 2026));
  const ledger = safeFreeLedger(x.w.st, x.w.d, [], x.w.rows as never).ledger!;
  assert.equal(ledger.freeFor(2026, ["alpha"]), 1);
  assert.equal((await x.row("Alpha")).difference, 0);
});

test("order: a difference still waiting on UnbelievaBoat keeps its free miss; settled as not sent, it's free to move", async () => {
  for (const [as, old] of [["paid", 0], ["failed", 1]] as const) {
    const x = twoNames([]);
    await x.payOld();
    await x.payNew();
    x.give(grant("new", 1, 2027));
    x.w.answer = async () => { throw new Error("timed out"); };
    await x.send("difference", (await x.of("new", 2028)).difference, "new", 2028);
    x.links.mark();
    assert.equal((await x.of("old", 2027)).free, 0, "it may have gone through");
    const row = x.w.rows.find((r) => r.status === "paying")!;
    assert.equal((await postPayouts("tst", { op: "resolve", season: 2028, id: row.id, as }, x.deps)).status, 200);
    assert.equal((await x.of("old", 2027)).free, old, as);
  }
});

test("a free: mark that isn't whole reads as none used", () => {
  for (const a of ["free:2:", "free:x:1", "free:2:1x", "free:2", "xfree:2:1", "free:21:1"]) assert.equal(freeUsed({ aliases: [a] }, 2), 0, a);
  assert.equal(freeUsed({ aliases: ["free:2:1", "free:3:2"] }, 2), 1);
});

test("every season's payment records are read, past the first page", async () => {
  const rows = Array.from({ length: 1001 }, (_, i) => ({
    id: String(i).padStart(5, "0"), league_id: "l", season: i === 1000 ? 2028 : i % 2 ? 2027 : 2029, status: "paid", amount: i === 1000 ? 1 : 0, misses: 0,
    user_key: i === 1000 ? "new" : `u${i}`, aliases: i === 1000 ? ["new", "free:0:1"] : [], discord_user_id: null,
  }));
  const client = { from: () => {
    const tests: ((r: Record<string, unknown>) => boolean)[] = [];
    let span = [0, 999];
    const q = {
      select: () => q, order: () => q, range: (a: number, b: number) => { span = [a, b]; return q; },
      eq: (c: string, v: unknown) => { tests.push((r) => r[c] === v); return q; },
      then: (ok: (v: unknown) => unknown) => Promise.resolve({ data: rows.filter((r) => tests.every((f) => f(r))).slice(span[0], span[1] + 1), error: null }).then(ok),
    };
    return q;
  } };
  const db = payoutDb(() => client as never);
  const all = await db.list("l", null), one = await db.list("l", 2027);
  assert.ok(all.ok && one.ok);
  assert.deepEqual([all.rows.length, one.rows.length, one.rows.every((r) => r.season === 2027)], [1001, 500, true]);
  const x = twoNames();
  x.links.mark();
  assert.equal(safeFreeLedger(x.w.st, x.w.d, x.members, all.rows).ledger!.freeFor(2027, ["old"]), 0, "the one on the second page is pinned");
});

// ---------- a reading that fails never takes the tab or the charts with it ----------

/** A grant that reads well until the ledger is asked for a season's figure. */
function breaking(person: string): FreeGrant {
  const g = grant(person, 1, 2027);
  return Object.defineProperty(g, "count", { enumerable: true, get: () => { if (new Error().stack!.includes("freeFor")) throw new Error("bad ledger"); return 1; } });
}

test("a ledger that fails as it's read: the payout tab still shows, with the note and no free misses", async (t) => {
  t.mock.method(console, "error", () => {});
  const x = paying([breaking("alpha")]);
  const view = await x.view();
  assert.equal(view.freeNote, FREE_UNREAD);
  assert.deepEqual(money(view.rows.find((r) => r.name === "Alpha")!), [3, 0, 55_000]);
});

test("a ledger that fails as it's read: the charts are still posted, with the note", async (t) => {
  t.mock.method(console, "error", () => {});
  const w = discordWorld();
  const ids = ["activity-tracker-week", "activity-tracker-season", "activity-tracker-cycle"].map((name) => w.discord.add({ name }));
  const st: ActivityState = { categoryId: "cat", channelId: ids[0], seasonChannelId: ids[1], cycleChannelId: ids[2], totalsMessageId: "totals", season: 2027, start: "1:0", games: {}, wrapped: [], admin: { freeMisses: [breaking("user3")] } };
  const out = await _test.runActivity(w.lg(), st, smallLeague(), true);
  assert.doesNotMatch(out, /couldn't be posted/);
  for (const id of ids.slice(1)) assert.match(String(w.discord.sent("POST", new RegExp(`${id}/messages`))[0].body.content), /Free misses couldn.t be worked out/);
});

// ---------- the last week's wrap-up and the admin's edits ----------

/** user1 missed once in 2026 and holds two; the league has advanced to the offseason and nothing has synced since. */
async function advanced(o: { final: boolean; held: boolean }) {
  const x = tracked({ history: { "2026": { user1: [1, 1] } } });
  await x.sync();
  if (o.held) await x.add("user1", 2);
  if (o.final) await x.act({ op: "final", season: 2027 });
  x.use({ ...x.data(), season: { ...x.data().season, stage: 2, week: 1, title: "Offseason" } });
  assert.equal(cycleEnd(x.st(), x.data()), null, "nothing is over until the last week is counted");
  assert.deepEqual(x.st().wrapped, ["1:0"]);
  const figures = () => { const l = x.ledger(); return [l.freeFor(2027, ["user1"]), l.endFor(2026, ["user1"]), x.st().cycleEndDrawn]; };
  return { ...x, figures };
}

test("order: after the advance, before the sync: the final mark set or cleared, a grant added or removed", async () => {
  const set = await advanced({ final: false, held: true });
  await set.act({ op: "final", season: 2027 });
  assert.deepEqual([set.st().wrapped, set.figures()], [["1:0", "1:1"], [1, 1, 2027]], "marked");
  const cleared = await advanced({ final: true, held: true });
  await cleared.act({ op: "final", season: "" });
  assert.deepEqual(cleared.figures(), [1, 0, undefined], "cleared");
  const added = await advanced({ final: true, held: false });
  await added.add("user1", 2);
  assert.deepEqual(added.figures(), [1, 1, 2027], "added");
  const removed = await advanced({ final: true, held: true });
  await removed.remove();
  assert.deepEqual([removed.st().wrapped, safeFreeLedger(removed.st(), removed.data(), [], []).ledger, removed.st().cycleEndDrawn], [["1:0", "1:1"], null, undefined], "removed");
});

test("order: the final mark over a refused or unanswered payment, then settled as not sent", async () => {
  for (const how of ["refused", "unanswered"]) {
    const x = paying([grant("alpha", 1, 2027)]);
    x.w.answer = how === "refused" ? async () => ({ ok: false, id: null, error: "UnbelievaBoat 400: no" }) : async () => { throw new Error("timed out"); };
    await x.pay("alpha", 70_000);
    const mark = (year: number | null) => { x.w.st.admin = { ...x.w.st.admin, finalSeason: year == null ? null : { year, at: "", by: "Commish" } }; };
    mark(2027);
    if (how === "unanswered") {
      assert.equal((await x.row("Alpha")).status, "paying");
      assert.equal((await postPayouts("tst", { op: "resolve", season: 2027, id: x.w.rows[0].id, as: "failed" }, x.deps)).status, 200);
    }
    const r = await x.row("Alpha");
    assert.deepEqual([r.status, r.free, r.canPay, r.canMark, r.paid], ["final", 1, false, false, 0], how);
    assert.equal((await x.pay("alpha", 70_000)).status, 409, how);
    assert.equal(x.w.calls.length, 1, how);
    mark(null);
    x.w.answer = async () => ({ ok: true, id: 9 });
    assert.equal((await x.pay("alpha", 70_000)).status, 200, how);
    assert.deepEqual(x.w.rows.map((row) => [row.amount, row.misses, freeUsed(row as never, 2)]), [[70_000, 2, 1]], how);
  }
});

test("a grant on a season whose account can't be told doesn't reach the later holder of the name when their figures are read", () => {
  const l = freeLedger([grant("name:pat", 5, 2026)], [under(2026, "name:pat", [], 0), under(2027, "name:pat", ["acct"])]);
  assert.equal(l.freeFor(2027, ["name:pat"]), 0);
});

test("a grant for a season whose row under the name has no account stays on that row", async () => {
  const x = tracked({ admin: { names: { user3: "Rook" } }, seed: { seasons: ["Season 1"], gamesPerSeason: 17, rows: [{ ...sheetRow("Rook", "PIT", [1]), ea: "" }] } as unknown as ActivityState["seed"] });
  await x.sync();
  await x.add("name:rook", 1, 2026, false);
  assert.deepEqual(x.st().admin!.freeMisses![0].tags, []);
  assert.deepEqual([x.ledger().freeFor(2026, ["name:rook"]), x.ledger().freeFor(2027, ["name:rook"])], [1, 0]);
  // and for the season the account is known in, the account is kept with it
  await x.add("name:rook", 1, 2027, false);
  assert.deepEqual(x.st().admin!.freeMisses![1].tags, ["user3"]);
  assert.equal(x.ledger().freeFor(2027, ["name:rook"]), 1);
});

test("a grant saved with accounts of its own never goes to the name's earlier holder while they have no game", () => {
  const g = grant("name:pat", 1, 2028, { tags: ["second"] });
  const before = [under(2027, "name:pat", ["first"]), under(2028, "first", ["first"], 2)];
  const waiting = freeLedger([g], before);
  assert.deepEqual([waiting.freeFor(2028, ["first"]), waiting.grants[0].left], [0, 1]);
  const after = freeLedger([g], [...before, under(2028, "name:pat", ["second"])]);
  assert.deepEqual([after.freeFor(2028, ["name:pat"]), after.freeFor(2028, ["first"])], [1, 0]);
  // nor through a sheet row that used to carry the name
  const row = freeLedger([g], [{ ...under(2027, "name:row", ["first"]), aka: "name:pat" }, under(2028, "first", ["first"], 2)]);
  assert.equal(row.freeFor(2028, ["first"]), 0);
  // held for their own account: not moved on to a later season under the name whose account can't be told
  const later = freeLedger([g], [under(2027, "name:pat", ["first"]), under(2029, "name:pat", [], 1)]);
  assert.deepEqual([later.freeFor(2029, ["name:pat"]), later.grants[0].left], [0, 1]);
  // with nobody else known under the name, such a season is still theirs to take
  const untold = freeLedger([g], [under(2028, "name:pat", [], 1)]);
  assert.equal(untold.freeFor(2028, ["name:pat"]), 1);
});

/** #activity-tracker-season and -cycle each hold an old chart; `then` answers whatever else is asked. */
function oldCharts(x: ReturnType<typeof tracked>, then: (method: string, path: string) => Answer) {
  x.discord.on = (m, p) => then(m, p)
    ?? (m === "GET" && /\/messages/.test(p) ? new Response(JSON.stringify([{ id: "1" }]))
    : m === "DELETE" ? new Response(null, { status: 204 }) : undefined);
}

test("a chart that was cleared and then didn't go up says the channel may be left empty", async (t) => {
  t.mock.method(console, "error", () => {});
  const x = tracked();
  await x.sync();
  const posting = (m: string, p: string) => m === "POST" && p === `/channels/${x.channels.season}/messages`;
  const said = () => x.add("user3", 1);
  const empty = /Activity charts couldn't be posted: .*\(the channel may be left empty\); the next advance/;
  for (const answer of [() => new Response("{}", { status: 403 }), () => new Response("{}", { status: 500 }), () => "throw" as const]) {
    oldCharts(x, (m, p) => (posting(m, p) ? answer() : undefined));
    assert.match(await said(), empty);
  }
  oldCharts(x, (m) => (m === "DELETE" ? "throw" : undefined));
  assert.match(await said(), empty, "timed out while clearing");
  // nothing was deleted: the channel couldn't be read, had nothing in it, or wouldn't let the old one go
  const refused = () => new Response("{}", { status: 403 });
  for (const [method, answer] of [["GET", refused], ["GET", () => new Response("[]")], ["DELETE", refused]] as const) {
    oldCharts(x, (m, p) => (posting(m, p) ? refused() : m === method && /\/messages/.test(p) ? answer() : undefined));
    const out = await said();
    assert.match(out, /couldn't be posted: The bot can't post/, method);
    assert.doesNotMatch(out, /left empty/, method);
  }
  oldCharts(x, () => undefined);
  assert.doesNotMatch(await said(), /couldn't be posted|left empty/);
});

// ---------- a held one put on an old miss ----------

const spend = (g: FreeGrant, season: number, o: Partial<FreeSpend> = {}): FreeSpend =>
  ({ id: `s${++made}`, person: g.person, grant: g.at, name: g.name, season, at: `2027-06-01T00:00:${String(made % 60).padStart(2, "0")}.000Z`, by: "a member", ...o });
const spends = (r: ReturnType<typeof applyFreeMisses>) => [r.used, r.spent, r.left];

test("spend: one for this season, the other on an old miss the grant never reached", () => {
  const g = grant("a", 2, 2028);
  const seasons = misses([2026, 1], [2028, 1]);
  assert.deepEqual(spends(applyFreeMisses([g], seasons)), [{ 2028: 1 }, {}, 1], "left alone it's held");
  assert.deepEqual(spends(applyFreeMisses([g], seasons, null, {}, [spend(g, 2026)])), [{ 2028: 1 }, { 2026: 1 }, 0], "from season 3 on, used on season 1");
  // one season's own grant goes anywhere too once it's held
  const one = only("a", 1, 2028);
  assert.deepEqual(spends(applyFreeMisses([one], misses([2026, 1]), null, {}, [spend(one, 2026)])), [{}, { 2026: 1 }, 0]);
});

test("spend: a new miss right after it can't have the same one", () => {
  const g = grant("a", 1, 2028), used = [spend(g, 2026)];
  assert.deepEqual(spends(applyFreeMisses([g], misses([2026, 1], [2028, 2]), null, {}, used)), [{}, { 2026: 1 }, 0]);
  assert.deepEqual(spends(applyFreeMisses([g], misses([2026, 1], [2029, 1]), null, {}, used)), [{}, { 2026: 1 }, 0]);
});

test("spend: with nothing left to cover it's held again, and once released it never covers again", () => {
  const g = grant("a", 1, 2028), used = [spend(g, 2026)];
  const fixed = applyFreeMisses([g], misses([2026, 0]), null, {}, used);
  assert.deepEqual([...spends(fixed), fixed.covering.length], [{}, {}, 1, 0]);
  assert.deepEqual(fixed.idle.map((s) => s.id), [used[0].id]);
  assert.deepEqual(spends(applyFreeMisses([g], misses([2026, 1], [2028, 1]), null, {}, releaseSpends(used, new Set([used[0].id]), "2027-07-01"))), [{ 2028: 1 }, {}, 0]);
  // and the next miss takes it by itself
  assert.deepEqual(spends(applyFreeMisses([g], misses([2026, 0], [2028, 1]), null, {}, used)), [{ 2028: 1 }, {}, 0]);
  assert.deepEqual(spends(applyFreeMisses([g], misses([2026, 1], [2028, 1]), null, {}, used)), [{}, { 2026: 1 }, 0]);
  // a later grant that reaches the season covers it by itself: the spent one is held again
  const early = grant("a", 1, 2026);
  assert.deepEqual(spends(applyFreeMisses([g, early], misses([2026, 1]), null, {}, used)), [{ 2026: 1 }, {}, 1]);
});

test("spend: one miss takes one; a removed grant's and an undone one count for nothing", () => {
  const g = grant("a", 3, 2028);
  const two = applyFreeMisses([g], misses([2026, 1]), null, {}, [spend(g, 2026), spend(g, 2026)]);
  assert.deepEqual([...spends(two), two.covering.length], [{}, { 2026: 1 }, 2, 1]);
  assert.deepEqual(spends(applyFreeMisses([grant("a", 1, 2028)], misses([2026, 1]), null, {}, [spend(g, 2026)])), [{}, {}, 1]);
  assert.deepEqual(spends(applyFreeMisses([g], misses([2026, 1]), null, {}, [spend(g, 2026, { undone: { at: "", by: "Commish" } })])), [{}, {}, 3]);
});

test("spend: a payment keeps the free miss it used; the spend takes another or none", () => {
  const first = grant("a", 1, 2027), later = grant("a", 1, 2028);
  // the 2028 season is paid with one: the spend's own grant is the one the payment keeps, so it comes out of the other
  const r = applyFreeMisses([first, later], misses([2026, 1], [2028, 1]), null, { 2028: 1 }, [spend(later, 2026)]);
  assert.deepEqual(spends(r), [{ 2028: 1 }, { 2026: 1 }, 0]);
  const none = applyFreeMisses([later], misses([2026, 1], [2028, 1]), null, { 2028: 1 }, [spend(later, 2026)]);
  assert.deepEqual(spends(none), [{ 2028: 1 }, {}, 0]);
  assert.deepEqual(none.idle, [], "one waiting for a free miss isn't released while its miss is still there");
});

test("spend: the cycle's end clears with what's left after the spends", () => {
  const g = grant("a", 2, 2029);
  const seasons = misses([2026, 1], [2027, 2]);
  assert.deepEqual(figures(applyFreeMisses([g], seasons, 2029)), [{}, { 2027: 2 }, 0]);
  const r = applyFreeMisses([g], seasons, 2029, {}, [spend(g, 2026)]);
  assert.deepEqual([r.used, r.spent, r.end, r.left], [{}, { 2026: 1 }, { 2027: 1 }, 0]);
  // the most recent season's miss is already covered by the spend: the leftover goes further back
  const recent = applyFreeMisses([g], misses([2026, 1], [2027, 1]), 2029, {}, [spend(g, 2027)]);
  assert.deepEqual([recent.spent, recent.end, recent.left], [{ 2027: 1 }, { 2026: 1 }, 0]);
});

test("spend: saved ones that can't be read count none at all", () => {
  assert.deepEqual(spendsOf(undefined), []);
  const odd = { ...spend(grant("a", 1, 2027), 2026), released: "yes" };
  for (const raw of ["x", [{ id: "a" }], [spend(grant("a", 1, 2027), 2026), null], [odd]]) assert.throws(() => spendsOf(raw));
});

// ---------- using one, on the tracker ----------

const D3 = "discord-3";
const writeOver = (slug: string, d: LeagueData) => { fs.writeFileSync(path.join(process.env.LOCAL_LEAGUE_DATA!, `${slug}.json`), JSON.stringify(d)); forgetLeagueData(slug); };
const three = member(3, "user3");
/** user3 missed once in Season 1 (the sheet) and once this season, and holds two from this season on: one covers this season's. */
async function inventory(o: { members?: Member[]; count?: number; sheetMisses?: number } = {}) {
  const x = tracked({ seed: { seasons: ["Season 1"], gamesPerSeason: 17, rows: [sheetRow("user3", "PIT", [o.sheetMisses ?? 1])] } as unknown as ActivityState["seed"] });
  await x.sync();
  await x.add("user3", o.count ?? 2);
  const reads = { members: async () => o.members ?? [three], records: async () => [] as PayoutRecord[] };
  const env: FreeMissEnv = { ...reads, slugFor: async () => x.slug, newId: () => `req${++made}` };
  const tap = (id: string, user = D3) => freeMissTap({ type: 3, id: "i", application_id: "a", token: "t", guild_id: x.guild, member: { user: { id: user, username: "rook" } }, data: { custom_id: id } } as never, env);
  const cmd = (user = D3) => freeMissCmd({ type: 2, id: "i", application_id: "a", token: "t", guild_id: x.guild, member: { user: { id: user, username: "rook" } }, data: { name: "freemiss" } } as never, x.slug, env);
  const stored = () => x.st().admin?.freeSpends ?? [];
  const use = (season = 2026, id = `req${++made}`, user = D3) => spendFreeMiss(x.slug, "rook", { discordId: user }, season, id, reads);
  const full = () => safeFreeLedger(x.st(), x.data(), o.members ?? [three], []).ledger!;
  const figuresNow = () => { const l = full(); return [l.freeFor(2027, ["user3"]), l.spentFor(2026, ["user3"]), l.holding({ accounts: ["user3"] }).held]; };
  return { ...x, env, reads, tap, cmd, stored, use, full, figuresNow };
}
type Button = { label: string; custom_id: string };
const buttons = (m: { components?: unknown[] } | undefined) => ((m?.components ?? []) as { components: Button[] }[]).flatMap((r) => r.components);

test("/freemiss: what's held, the old season, a confirmation, and one use", async () => {
  const x = await inventory();
  assert.deepEqual(x.figuresNow(), [1, 0, 1], "this season's covered itself; one held, season 1 open");
  const first = await x.cmd();
  assert.match(String(first.content), /^You're holding \*\*1\*\* free miss\. Left alone, it's used by itself on your next regular season miss\./);
  assert.deepEqual(buttons(first).map((b) => b.label), ["Season 1 (2026) · 1 missed"]);
  const asked = (await x.tap(buttons(first)[0].custom_id)).message!;
  assert.equal(asked.content, "Use 1 free miss on a missed game in **Season 1 (2026)**?\nIt adds back that season's pay for the miss (15,000 Tickets; an admin pays it if the season was already paid) and counts for the No Miss streak, which can raise a streak bonus. Only an admin can undo this, and not once a payment has included what it added.");
  assert.deepEqual(x.stored(), [], "nothing until it's confirmed");
  const [yes, no] = buttons(asked);
  assert.deepEqual([yes.label, no.label], ["Use it", "Cancel"]);
  assert.equal((await x.tap(no.custom_id)).message!.content, "Cancelled. Nothing was used.");
  const posted = x.discord.sent("POST", new RegExp(`${x.channels.season}/messages$`)).length;
  const done = (await x.tap(yes.custom_id)).message!;
  assert.equal(done.content, "Done. You used a free miss on a missed game in Season 1 (2026). It adds back that season's pay for the miss (15,000 Tickets; an admin pays it if the season was already paid) and counts for the No Miss streak, which can raise a streak bonus. Only an admin can undo it, and not once a payment has included what it added.");
  assert.deepEqual([x.stored().map((s) => [s.season, s.by, s.name]), x.figuresNow()], [[[2026, "rook", "user3"]], [1, 1, 0]]);
  assert.equal(x.discord.sent("POST", new RegExp(`${x.channels.week}/messages$`)).at(-1)!.body.content, "🎟️ **user3** used a free miss on a missed game in Season 1 (2026). It adds back that season's pay for the miss (15,000 Tickets; an admin pays it if the season was already paid) and counts for the No Miss streak, which can raise a streak bonus.");
  assert.ok(x.discord.sent("POST", new RegExp(`${x.channels.season}/messages$`)).length > posted, "the charts are redrawn");
  // the same confirmation again uses nothing more
  assert.equal((await x.tap(yes.custom_id)).message!.content, ALREADY_USED);
  assert.equal(x.stored().length, 1);
  // the free count is in the season it cleared
  const season = _test.seasonRows(x.data(), x.st(), x.full()).find((r) => r.key === "user3")!;
  const cycle = _test.cycleRows(x.data(), x.st(), x.full()).rows.find((r) => r.key === "user3")!;
  assert.deepEqual([season.missed, season.free, cycle.missed, cycle.free], [1, 1, 2, 2]);
  // and nothing is left to offer
  assert.equal((await x.cmd()).content, "You're not holding a free miss.");
});

test("/freemiss: refused clearly, with nothing saved", async () => {
  const unlinked = await inventory();
  assert.equal((await unlinked.cmd("discord-9")).content, SPEND_UNLINKED);
  assert.equal((await unlinked.use(2026, "r1", "discord-9")).text, SPEND_UNLINKED);
  const shared = await inventory({ members: [three, { ...member(4, "user3") }] });
  assert.equal((await shared.cmd()).content, SPEND_SHARED);
  assert.equal((await shared.use()).text, SPEND_SHARED);
  const none = await inventory({ count: 1 });
  assert.equal((await none.cmd()).content, "You're not holding a free miss.");
  assert.equal((await none.use()).text, NONE_HELD);
  const clean = await inventory({ sheetMisses: 0 });
  assert.equal((await clean.cmd()).content, "You're holding **1** free miss. You have no old missed game to use one on, so it's used by itself on your next regular season miss.");
  assert.equal((await clean.use()).text, NO_MISS_LEFT);
  const x = await inventory();
  assert.equal((await x.use(2027)).text, NO_MISS_LEFT, "this season's is covered already");
  assert.equal((await x.tap(`fmp|${D3}|2027`)).message!.content, NO_MISS_LEFT);
  for (const y of [unlinked, shared, none, clean, x]) assert.deepEqual(y.stored(), []);
});

test("a member can't undo, and can't tap someone else's buttons", async () => {
  const x = await inventory();
  await x.use();
  assert.equal(x.stored().length, 1);
  const id = x.stored()[0].id;
  for (const custom of [`fmu|${D3}|${id}`, `fmz|${D3}`]) assert.equal(isFreeMissTap(custom), false);
  assert.match((await x.tap(`fmy|${D3}|2026|r9`, "discord-4")).reply!, /someone else's/);
  assert.equal((await x.tap(`fmu|${D3}|2026|${id}`)).reply, "That button isn't one of /freemiss's.");
  assert.deepEqual(x.stored().map((s) => s.undone), [undefined]);
  const c = (COMMANDS as unknown as { name: string; options?: unknown[] }[]).find((v) => v.name === "freemiss")!;
  assert.equal(c.options, undefined, "no subcommand that could undo");
});

test("two spends racing for one held free miss: only one gets it", async () => {
  const x = await inventory({ sheetMisses: 2 });
  const [a, b] = await Promise.all([x.use(2026, "r1"), x.use(2026, "r2")]);
  assert.equal([a, b].filter((r) => r.ok).length, 1);
  assert.equal(x.stored().length, 1);
  assert.equal((await x.use(2026, "r3")).text, NONE_HELD);
});

test("spend: refused while the grants, spends or payments can't be read, or it can't be saved; the tracker carries on", async (t) => {
  t.mock.method(console, "error", () => {});
  for (const bad of [{ freeMisses: [{ person: 1 }] }, { freeSpends: "x" }, { freeSpends: [{ id: "a" }] }]) {
    const spendsOnly = "freeSpends" in bad;
    const x = await inventory();
    Object.assign(x.st().admin!, bad);
    x.row().settings_rev = Number(x.row().settings_rev) + 1;
    assert.equal((await x.use()).text, SPEND_UNREAD, JSON.stringify(bad));
    assert.equal((await x.cmd()).content, SPEND_UNREAD);
    // the sync and the charts go on, with the note
    await syncActivity(x.slug);
    const free = safeFreeLedger(x.st(), x.data(), [], []);
    assert.deepEqual([free.note, free.ledger?.freeFor(2027, ["user3"])], spendsOnly ? [SPENDS_UNREAD, 1] : [FREE_UNREAD, undefined], "unreadable spends leave the grants applied");
  }
  const x = await inventory();
  const reads = { ...x.reads, records: async () => { throw new Error("timeout"); } };
  assert.equal((await spendFreeMiss(x.slug, "rook", { discordId: D3 }, 2026, "r1", reads)).text, SPEND_UNREAD);
  x.failSave(x.changes("activity"));
  const failed = await x.use();
  assert.deepEqual([failed.ok, failed.text], [false, "Couldn't save that. Nothing was changed. Try again."]);
  assert.deepEqual(x.stored(), []);
});

test("spend and the cycle's end: made before it, the end clears with the rest; after it, nothing is held", async () => {
  for (const when of ["before", "after"] as const) {
    const x = await inventory({ sheetMisses: 2, count: 4 });
    if (when === "before") assert.equal((await x.use()).ok, true);
    await x.act({ op: "final", season: 2027 });
    const over = { ...x.data(), season: { ...x.data().season, stage: 2, week: 1, title: "Offseason" } };
    writeOver(x.slug, over);
    await syncActivity(x.slug);
    const l = safeFreeLedger(x.st(), over, [three], []).ledger!;
    assert.equal(l.last, 2027);
    assert.equal(l.freeFor(2027, ["user3"]), 2, "the last week's miss took one by itself");
    const got = [l.spentFor(2026, ["user3"]), l.endFor(2026, ["user3"]), l.holding({ accounts: ["user3"] }).held];
    if (when === "before") assert.deepEqual(got, [1, 1, 0]);
    else {
      assert.deepEqual(got, [0, 2, 0]);
      assert.equal((await spendFreeMiss(x.slug, "rook", { discordId: D3 }, 2026, "r1", x.reads)).text, NONE_HELD);
    }
  }
});

test("/activitychannels doesn't write over a free miss used while it was starting", async () => {
  const x = await inventory();
  const g = x.st().admin!.freeMisses![0];
  let done = false;
  x.db.hooks.before = (op) => {
    if (done || op.table !== "leagues" || op.kind !== "update") return;
    done = true;
    (x.settings().activity as ActivityState).admin!.freeSpends = [spend(g, 2026)];
    x.row().settings_rev = Number(x.row().settings_rev) + 1;
  };
  await activityChannelsCmd(x.slug, false);
  x.db.hooks.before = undefined;
  assert.equal(done, true);
  assert.equal(x.stored().length, 1);
});

test("Admin -> Activity: who holds one, using it for them, and the undo", async () => {
  const x = await inventory();
  const data = async () => (await activityAdminData(x.slug))!;
  const holder = (await data()).free.holders;
  assert.deepEqual(holder.map((h) => [h.name, h.held, h.open.map((o) => [o.year, o.misses, o.label])]), [["user3", 1, [[2026, 1, "Season 1"]]]]);
  assert.match(holder[0].open[0].effect, /\(15,000 Tickets;/);
  const html = async () => renderToStaticMarkup(React.createElement(AppRouterContext.Provider, { value: {} as never }, React.createElement(ActivityAdmin, { slug: x.slug, data: await data() })));
  assert.match(await html(), /Use on an old miss<\/button>/);
  const text = await x.act({ op: "spend", grant: holder[0].grant, person: holder[0].person, season: 2026 });
  assert.match(text, /^\*\*user3\*\* used a free miss on a missed game in Season 1 \(2026\)\./);
  assert.match(String(x.discord.sent("POST", new RegExp(`${x.channels.week}/messages$`)).at(-1)!.body.content), /\(site admin\): \*\*user3\*\* used a free miss/);
  assert.deepEqual((await data()).free.spends.map((s) => [s.name, s.season, s.by, s.state]), [["user3", "Season 1", "Commish", "covering"]]);
  assert.match(await html(), />Undo<\/button>/);
  assert.match((await data()).free.grants[0].used!, /1 in Season 1 \(old miss\)/);
  const id = x.stored()[0].id;
  assert.match(await x.act({ op: "unspend", id }), /^Undid \*\*user3\*\*'s free miss on Season 1 \(2026\): it's theirs to use again\./);
  assert.deepEqual([x.stored()[0].undone!.by, x.figuresNow(), (await data()).free.spends[0].state], ["Commish", [1, 0, 1], "undone"]);
  assert.doesNotMatch(await html(), />Undo<\/button>/);
  const again = await activityAdminAction(x.slug, "Commish", { op: "unspend", id });
  assert.deepEqual([again.ok, again.text], [false, "That's already undone or gone."]);
  // an entry that can't be read is listed and can be taken off
  x.st().admin!.freeSpends!.push({ id: "" } as never);
  x.row().settings_rev = Number(x.row().settings_rev) + 1;
  const bad = (await data()).free.spends.find((s) => s.bad)!;
  await x.act({ op: "unspend", id: bad.id });
  assert.equal(x.stored().length, 1);
});

test("/freemiss is in /help", () => {
  assert.match(JSON.stringify(helpReply({ command: "freemiss" })), /Only an admin can undo it, and not once a payment has included/);
  assert.match(JSON.stringify(helpReply({})), /\/freemiss/);
});

// ---------- money ----------

/** Alpha: `old` misses on the sheet's season 1 (2026), `middle` in 2027 (kept), none in 2028 (over). Grants from 2028 on. */
function cycleOfThree(old: number, middle: number, o: { grants?: FreeGrant[]; bravo?: boolean } = {}) {
  const teams = [team(1, "AAA", "Alpha"), ...(o.bravo ? [team(2, "BBB", "Bravo")] : [])];
  const weeks = (n: number) => Array.from({ length: 18 }, (_, w) => ({ 1: ["Alpha", w < n ? "M" : "P"], ...(o.bravo ? { 2: ["Bravo", "P"] } : {}) }) as Record<number, [string, "P" | "M"]>);
  const x = paying([], { st: state(weeks(middle)), d: league({}, teams) });
  x.w.st.seed!.rows = [sheetRow("Alpha", "AAA", [old]), ...(o.bravo ? [sheetRow("Bravo", "BBB", [1])] : [])];
  keepSeason(x.w.st, x.w.d);
  const next = state(weeks(0), 2028);
  Object.assign(x.w.st, { season: 2028, start: "1:0", games: next.games, wrapped: next.wrapped });
  x.w.d = league({ year: 2028 }, teams);
  const g = o.grants ?? [grant("alpha", 1, 2028)];
  x.give(...g);
  const use = (season: number) => {
    const done = addSpend(x.w.st, x.w.d, { members: [member(1, "alpha")], records: x.w.rows as never }, { grant: g[0].at, person: "alpha" }, season, `req${++made}`, "a member");
    if ("error" in done) assert.fail(done.error);
    return done.spend;
  };
  const undo = () => { x.w.st.admin!.freeSpends = x.w.st.admin!.freeSpends!.map((s) => ({ ...s, undone: { at: "", by: "Commish" } })); };
  const figuresOf = async (season: number) => { const r = await x.row("Alpha", season); return { misses: r.misses, free: r.free, spent: r.spent, streak: r.streak, bonus: r.bonus, payout: r.payout, paid: r.paid, difference: r.difference, topUp: r.topUp, canTopUp: r.canTopUp }; };
  return { ...x, use, undo, figuresOf };
}
const pick = <T extends object, K extends keyof T>(o: T, ...keys: K[]) => keys.map((k) => o[k]);

test("order: used before the season's payout: its base and its streak no longer count the miss, and Pay sends that", async () => {
  const x = cycleOfThree(0, 1);
  assert.deepEqual(pick(await x.figuresOf(2027), "streak", "bonus", "payout"), [0, 0, 85_000]);
  const a = x.use(2027);
  assert.deepEqual(pick(await x.figuresOf(2027), "misses", "free", "spent", "streak", "bonus", "payout"), [1, 0, 1, 2, 10_000, 110_000]);
  assert.equal((await x.pay("alpha", 110_000, "pay", 2027)).status, 200);
  assert.deepEqual(x.w.rows.map((r) => [r.amount, r.misses, (r.aliases as string[]).filter((m) => /^(free|spent):/.test(m))]), [[110_000, 0, [`spent:110000:${a.id}`]]]);
  assert.deepEqual(pick(await x.figuresOf(2027), "paid", "difference", "topUp"), [110_000, 0, 0]);
});

test("order: used after the season's payout: the miss's pay and the bonus it earns are offered, neither sent by itself", async () => {
  const x = cycleOfThree(0, 1);
  assert.equal((await x.pay("alpha", 85_000, "pay", 2027)).status, 200);
  x.use(2027);
  assert.deepEqual(pick(await x.figuresOf(2027), "payout", "paid", "difference", "topUp", "canTopUp"), [100_000, 85_000, 15_000, 10_000, true]);
  assert.deepEqual(x.sent(), [85_000]);
});

test("order: used before a later season is paid: that season's streak bonus counts it", async () => {
  const x = cycleOfThree(0, 1);
  assert.deepEqual(pick(await x.figuresOf(2028), "streak", "bonus", "payout"), [1, 0, 100_000]);
  x.use(2027);
  assert.deepEqual(pick(await x.figuresOf(2028), "streak", "bonus", "payout"), [3, 25_000, 125_000]);
});

test("order: used after a later season's bonus was paid: the rise is owed as a top-up, once, never with Pay all", async () => {
  const x = cycleOfThree(1, 0);
  assert.equal((await x.pay("alpha", 110_000, "pay", 2028)).status, 200);
  x.use(2026);
  assert.deepEqual(pick(await x.figuresOf(2028), "streak", "payout", "paid", "difference", "topUp", "canTopUp"), [3, 110_000, 110_000, 0, 15_000, true]);
  assert.equal((await x.view(2028)).rows[0].canPay, false);
  assert.deepEqual(x.sent(), [110_000], "nothing goes by itself");
  assert.equal((await x.send("bonus", 15_000, "alpha", 2028)).status, 200);
  assert.deepEqual(pick(await x.figuresOf(2028), "paid", "bonus", "topUp"), [125_000, 25_000, 0]);
  assert.equal((await x.send("bonus", 15_000, "alpha", 2028)).status, 409);
  assert.deepEqual(x.sent(), [110_000, 15_000]);
});

test("order: an undo before the top-up takes the offer back, and using it again brings it back", async () => {
  const x = cycleOfThree(1, 0);
  await x.pay("alpha", 110_000, "pay", 2028);
  x.use(2026);
  x.undo();
  assert.deepEqual(pick(await x.figuresOf(2028), "streak", "topUp", "paid"), [2, 0, 110_000]);
  assert.equal((await x.send("bonus", 15_000, "alpha", 2028)).status, 409);
  x.use(2026);
  assert.equal((await x.figuresOf(2028)).topUp, 15_000);
});

test("a bonus that rose without a free miss being used is still only noted", async () => {
  const x = cycleOfThree(1, 0, { grants: [grant("alpha", 1, 2029)] });
  await x.pay("alpha", 110_000, "pay", 2028);
  x.w.st.seed!.rows = [sheetRow("Alpha", "AAA", [0])];
  const r = (await x.view(2028)).rows[0];
  assert.deepEqual([r.streak, r.topUp], [3, 0]);
  assert.match(r.note, /the difference isn't sent from here/);
});

test("order: used on a season, then its miss is fixed to played: held again, the pay and the streak worked out anew", async () => {
  // a single season's grant with nothing to do there, so this season's miss stays open for it
  const g = only("alpha", 1, 2027);
  const x = cycleOfThree(0, 0, { grants: [g] });
  Object.values(x.w.st.games)[0].by["1"].s = "M";
  x.use(2028);
  assert.deepEqual(pick(await x.figuresOf(2028), "misses", "spent", "streak", "payout"), [1, 1, 3, 125_000]);
  Object.values(x.w.st.games)[0].by["1"].s = "P";
  assert.deepEqual(pick(await x.figuresOf(2028), "misses", "spent", "streak", "payout"), [0, 0, 3, 125_000]);
  const held = safeFreeLedger(x.w.st, x.w.d, [], []).ledger!.holding({ grant: g.at, person: "alpha" });
  assert.deepEqual([held.held, held.open], [1, []]);
});

test("a paid season that used one keeps it when another is used on the same season", async () => {
  const x = cycleOfThree(0, 2, { grants: [grant("alpha", 1, 2027), grant("alpha", 1, 2028)] });
  assert.equal((await x.pay("alpha", 85_000, "pay", 2027)).status, 200);
  const done = addSpend(x.w.st, x.w.d, { members: [], records: x.w.rows as never }, { grant: x.w.st.admin!.freeMisses![1].at, person: "alpha" }, 2027, "r1", "a member");
  assert.ok(!("error" in done));
  assert.deepEqual(pick(await x.figuresOf(2027), "free", "spent", "paid", "difference"), [1, 1, 85_000, 15_000]);
});

test("order: used, then a new miss is counted: the used one is gone", async () => {
  const x = await inventory();
  assert.equal((await x.use()).ok, true);
  // week 2 is over with nobody having played: user3 misses again
  writeOver(x.slug, { ...x.data(), season: { ...x.data().season, week: 2, title: "Week 3" } });
  await syncActivity(x.slug);
  assert.equal(x.st().games["3"].by["3"].s, "M");
  assert.deepEqual(x.figuresNow(), [1, 1, 0]);
});

test("/freemiss through the bot's own routing and the site's accounts", async () => {
  const x = await inventory();
  const run = (forced?: unknown) => runCommand({ type: 2, id: "1", application_id: "app", token: "t", guild_id: x.guild, member: { user: { id: D3, username: "rook" } }, data: { name: "freemiss" }, ...(forced ? { forced } : {}) } as never, "https://example.test");
  assert.equal((await run()).content, SPEND_UNLINKED, "no account on the site yet");
  x.db.tables.league_members = [{ league_id: x.id, user_id: "u3" }];
  x.db.tables.ea_connections = [{ id: 1, user_id: "u3", persona_name: "User3" }];
  x.db.users.push({ id: "u3", app_metadata: { discord_id: D3, discord_name: "rook" } });
  const shown = await run();
  assert.equal(shown.flags, 64);
  const tap = (custom_id: string) => freeMissTap({ type: 3, id: "i", application_id: "a", token: "t", guild_id: x.guild, member: { user: { id: D3, username: "rook" } }, data: { custom_id } } as never);
  const asked = (await tap(buttons(shown)[0].custom_id)).message!;
  assert.match((await tap(buttons(asked)[0].custom_id)).message!.content!, /^Done\./);
  assert.equal(x.stored().length, 1);
  assert.match((await run(x.lg())).content!, /in the league's own Discord server/, "not from a picked league");
  const route = fs.readFileSync("src/app/api/discord/interactions/route.ts", "utf8");
  assert.ok((JSON.parse(/const quiet = (\[[^\]]*\])/.exec(route)![1]) as string[]).includes("freemiss"), "answered privately");
  assert.match(route, /isFreeMissTap\(cid\)[\s\S]*?await freeMissTap\(/);
});

test("the payout post takes a used one off the misses and the pay", async () => {
  const x = cycleOfThree(0, 1);
  x.use(2027);
  const post = async () => { const r = postModel(await x.view(2027), { slug: "tst", leagueName: "Test" }).picture.rows[0]; return [r.misses, r.used, r.payout]; };
  assert.deepEqual(await post(), [0, true, 110_000], "100,000 base and the 10,000 streak bonus");
  x.w.st.admin = { ...x.w.st.admin, finalSeason: { year: 2027, at: "", by: "Commish" } };
  assert.deepEqual((await post()).slice(0, 2), [0, true]);
});

test("spend: it comes out of the grant later misses could least want", () => {
  const wide = grant("a", 1, 2026), one = only("a", 1, 2027), late = grant("a", 1, 2029);
  const from = (...g: FreeGrant[]) => freeLedger(g, [under(2027, "a", ["a"], 0)]).holding({ accounts: ["a"] }).from;
  assert.equal(from(wide, one, late), one);
  assert.equal(from(wide, late), late);
});

test("one used on this season counts in this season's free ones", async () => {
  // Season 1's own free miss with nothing to do there: this season's miss stays open for it
  const x = await inventory({ sheetMisses: 0, count: 1 });
  await x.remove();
  await x.add("user3", 1, 2026, false);
  const row = () => _test.seasonRows(x.data(), x.st(), x.full()).find((r) => r.key === "user3")!;
  assert.deepEqual([row().missed, row().free], [1, 0]);
  assert.equal((await x.use(2027)).ok, true);
  assert.deepEqual([row().missed, row().free], [1, 1]);
});

// ---------- a released one stays released ----------

test("spend: one with nothing to cover doesn't keep the next one from its free miss", () => {
  const g = grant("a", 1, 2028), two = [spend(g, 2026), spend(g, 2027)];
  const r = applyFreeMisses([g], misses([2026, 0], [2027, 1]), null, {}, two);
  assert.deepEqual([...spends(r), r.covering.map((s) => s.id), r.idle.map((s) => s.id)], [{}, { 2027: 1 }, 0, [two[1].id], [two[0].id]]);
});

/** The recount after a count changes, for the money world (which has no tracker run). */
const recount = (x: ReturnType<typeof cycleOfThree>) => releaseIdle(x.w.st, safeFreeLedger(x.w.st, x.w.d, [member(1, "alpha")], x.w.rows as never).ledger);
const sheetAlpha = (x: ReturnType<typeof cycleOfThree>, n: number) => { x.w.st.seed!.rows = [sheetRow("Alpha", "AAA", [n])]; };

test("order: used, fixed to played, used elsewhere: the second covers, and keeps covering when the first miss returns", async () => {
  const x = cycleOfThree(1, 1, { grants: [grant("alpha", 1, 2029)] });
  const first = x.use(2026);
  sheetAlpha(x, 0);
  const second = x.use(2027);
  assert.deepEqual(x.w.st.admin!.freeSpends!.map((s) => [s.id, Boolean(s.released)]), [[first.id, true], [second.id, false]], "making the second releases the first");
  assert.deepEqual(pick(await x.figuresOf(2027), "spent"), [1]);
  sheetAlpha(x, 1);
  assert.deepEqual(pick(await x.figuresOf(2027), "spent"), [1]);
  assert.equal(safeFreeLedger(x.w.st, x.w.d, [], []).ledger!.spentFor(2026, ["alpha"]), 0);
});

test("order: used, fixed to played, taken by a later miss, then the first miss returns: the later season keeps it", async () => {
  for (const paid of [false, true]) {
    const x = cycleOfThree(1, 0);
    x.use(2026);
    sheetAlpha(x, 0);
    recount(x);
    Object.values(x.w.st.games)[0].by["1"].s = "M";
    const later = async () => { const r = await x.figuresOf(2028); return [r.misses, r.free, r.payout - r.bonus, r.difference]; };
    assert.deepEqual(await later(), [1, 1, 100_000, 0]);
    if (paid) assert.equal((await x.pay("alpha", 125_000, "pay", 2028)).status, 200);
    sheetAlpha(x, 1);
    recount(x);
    assert.deepEqual(await later(), [1, 1, 100_000, 0], paid ? "paid" : "unpaid");
    assert.equal(safeFreeLedger(x.w.st, x.w.d, [], x.w.rows as never).ledger!.spentFor(2026, ["alpha"]), 0);
  }
});

/** user3's one free miss, for 2026 only, with nothing to do there: used on this season's missed game. */
async function onThisSeason() {
  const x = await inventory({ sheetMisses: 0, count: 1 });
  await x.remove();
  await x.add("user3", 1, 2026, false);
  assert.equal((await x.use(2027)).ok, true);
  return x;
}
const releasedNow = (x: Awaited<ReturnType<typeof inventory>>) => x.stored().map((s) => Boolean(s.released));

test("order: used, then the admin fixes the game to played: the recount saves the release, and fixing it back doesn't retake it", async () => {
  const x = await onThisSeason();
  assert.deepEqual(releasedNow(x), [false]);
  await x.fix("P");
  assert.deepEqual(releasedNow(x), [true]);
  await x.fix("M");
  assert.deepEqual([releasedNow(x), x.full().spentFor(2027, ["user3"]), x.full().holding({ accounts: ["user3"] }).held], [[true], 0, 1]);
  const data = (await activityAdminData(x.slug))!;
  assert.deepEqual(data.free.spends.map((s) => s.state), ["released"]);
  const html = renderToStaticMarkup(React.createElement(AppRouterContext.Provider, { value: {} as never }, React.createElement(ActivityAdmin, { slug: x.slug, data })));
  assert.match(html, /nothing was left there to cover, so it&#x27;s theirs again/);
  assert.doesNotMatch(html, />Undo<\/button>/);
});

test("order: used, then /set makes the game played: the release is saved with it", async () => {
  const x = await onThisSeason();
  writeOver(x.slug, { ...x.data(), games: x.data().games.map((g) => (g.id === 2 ? { ...g, final: true, simmed: false, as: 3, hs: 7 } : g)) });
  assert.match(await activityAfterForce(x.slug, 2), /Activity tracker updated/);
  assert.deepEqual(releasedNow(x), [true]);
});

// ---------- what a spend can add to a paid bonus ----------

test("a paid bonus another fix raised isn't sent because someone else used a free miss", async () => {
  const x = cycleOfThree(1, 0, { bravo: true, grants: [grant("alpha", 1, 2029), grant("bravo", 1, 2028)] });
  assert.equal((await x.pay("alpha", 110_000, "pay", 2028)).status, 200);
  const done = addSpend(x.w.st, x.w.d, { members: [member(2, "bravo")], records: x.w.rows as never }, { grant: x.w.st.admin!.freeMisses![1].at, person: "bravo" }, 2026, "b1", "a member");
  assert.ok(!("error" in done));
  x.w.st.seed!.rows = [sheetRow("Alpha", "AAA", [0]), sheetRow("Bravo", "BBB", [1])];
  const r = await x.row("Alpha", 2028);
  assert.deepEqual([r.bonus, r.topUp, r.canTopUp], [10_000, 0, false]);
  assert.match(r.note, /now gives 25,000 \(paid with 10,000\): the difference isn't sent from here/);
});

test("over a paid bonus only the part the free miss caused is offered, not another rise with it", async () => {
  const x = cycleOfThree(1, 0);
  assert.equal((await x.pay("alpha", 110_000, "pay", 2028)).status, 200);
  x.w.settings = { activityStreakBonus: { on: true, two: 15_000, three: 25_000, four: 50_000 } };
  x.use(2026);
  const r = await x.row("Alpha", 2028);
  assert.deepEqual([r.topUp, r.canTopUp], [10_000, true]);
  assert.match(r.note, /only 10,000 of the difference is sent from here/);
  assert.equal((await x.send("bonus", 10_000, "alpha", 2028)).status, 200);
  // the other 5,000 is the tiers', not the free miss's: nothing more is offered, then or on asking
  assert.deepEqual(pick(await x.figuresOf(2028), "paid", "topUp", "canTopUp"), [120_000, 0, false]);
  assert.match((await x.row("Alpha", 2028)).note, /now gives 25,000 \(paid with 20,000\): the difference isn't sent from here/);
  await x.send("bonus", 5_000, "alpha", 2028);
  assert.deepEqual(x.sent(), [110_000, 10_000]);
});

/** Paid with a 10,000 bonus, then the tiers go to `two` and `three`, and a free miss makes it three seasons. */
async function raisedThenUsed(two: number, three: number) {
  const x = cycleOfThree(1, 0);
  await x.pay("alpha", 110_000, "pay", 2028);
  const tiers = (a: number, b: number) => { x.w.settings = { activityStreakBonus: { on: true, two: a, three: b, four: 50_000 } }; };
  tiers(two, three);
  const spend = x.use(2026);
  const topUp = async (by: "send" | "mark", n: number) => {
    x.w.noWallet = by === "mark";
    const r = by === "send" ? await x.send("bonus", n, "alpha", 2028) : await postPayouts("tst", { op: "mark", kind: "bonus", season: 2028, key: "alpha", expect: n }, x.deps);
    x.w.noWallet = false;
    return r;
  };
  return { ...x, tiers, spend, topUp };
}

for (const by of ["send", "mark"] as const) {
  test(`what a top-up left out is never offered again (${by})`, async () => {
    const x = await raisedThenUsed(25_000, 50_000);
    assert.equal((await x.figuresOf(2028)).topUp, 25_000);
    assert.equal((await x.topUp(by, 25_000)).status, 200);
    assert.deepEqual(pick(await x.figuresOf(2028), "paid", "topUp"), [135_000, 0]);
    assert.match((await x.row("Alpha", 2028)).note, /now gives 50,000 \(paid with 35,000\): the difference isn't sent from here/);
  });

  test(`a top-up that was refused leaves no note behind (${by} after it)`, async () => {
    const x = await raisedThenUsed(15_000, 25_000);
    x.w.answer = async () => ({ ok: false, id: null, error: "UnbelievaBoat 400: no" });
    assert.equal((await x.topUp("send", 10_000)).body.ok, false);
    x.w.answer = async () => ({ ok: true, id: 8 });
    assert.equal((await x.figuresOf(2028)).topUp, 10_000);
    // the tiers come back down and it goes through for that; then the three-season one goes up again, which the free miss earns
    x.tiers(10_000, 20_000);
    assert.equal((await x.topUp(by, 10_000)).status, 200);
    x.tiers(10_000, 25_000);
    assert.equal((await x.figuresOf(2028)).topUp, 5_000);
  });
}

test("paid on: a top-up that left part of the rise out still has the free miss's part in it", async () => {
  // with no free miss it would be 25,000, more than the 15,000 the record holds: 5,000 of that is the free miss's all the same
  const x = await raisedThenUsed(25_000, 30_000);
  assert.deepEqual(paidOf(x, x.spend.id), []);
  assert.equal((await x.topUp("send", 5_000)).status, 200);
  assert.deepEqual(paidOf(x, x.spend.id), [x.spend.id]);
});

test("a free miss used on the paid season itself can bring back the bonus a later miss took", async () => {
  const x = cycleOfThree(1, 0, { grants: [only("alpha", 1, 2027)] });
  assert.equal((await x.pay("alpha", 110_000, "pay", 2028)).status, 200);
  Object.values(x.w.st.games)[0].by["1"].s = "M";
  sheetAlpha(x, 0);
  x.use(2028);
  assert.deepEqual(pick(await x.figuresOf(2028), "streak", "topUp", "canTopUp"), [3, 15_000, true]);
});

const THREE_UP = { activityStreakBonus: { on: true, two: 10_000, three: 25_000, four: 25_000 } };

test("order: two held, used one at a time: the second's rise is offered on top of the first's", async () => {
  const x = cycleOfThree(1, 1, { grants: [grant("alpha", 2, 2029)] });
  x.w.settings = THREE_UP;
  assert.equal((await x.pay("alpha", 100_000, "pay", 2028)).status, 200);
  x.use(2027);
  assert.equal((await x.send("bonus", 10_000, "alpha", 2028)).status, 200);
  x.use(2026);
  assert.deepEqual(pick(await x.figuresOf(2028), "topUp", "canTopUp"), [15_000, true]);
  assert.equal((await x.send("bonus", 15_000, "alpha", 2028)).status, 200);
  assert.deepEqual(x.sent(), [100_000, 10_000, 15_000]);
});

test("order: two held, both used before the send: one top-up for both", async () => {
  const x = cycleOfThree(1, 1, { grants: [grant("alpha", 2, 2029)] });
  x.w.settings = THREE_UP;
  await x.pay("alpha", 100_000, "pay", 2028);
  x.use(2027);
  x.use(2026);
  assert.equal((await x.figuresOf(2028)).topUp, 25_000);
});

// ---------- no undo after it's paid ----------

/** Which of these spends a payment has paid for. */
const paidOf = (x: ReturnType<typeof cycleOfThree>, ...ids: string[]) =>
  [...paidSpends({ slug: "tst", st: x.w.st, d: x.w.d, settings: x.w.settings, members: [member(1, "alpha"), member(2, "bravo")], records: x.w.rows as never, ids })];

test("paid on: not before a payment, and yes once a normal Pay has the rise in it", async () => {
  const x = cycleOfThree(0, 1);
  const a = x.use(2027);
  assert.deepEqual(paidOf(x, a.id), []);
  assert.equal((await x.pay("alpha", 110_000, "pay", 2027)).status, 200);
  assert.deepEqual(paidOf(x, a.id), [a.id]);
});

test("paid on: not by a payment whose bonus didn't depend on it, and yes once its top-up is sent", async () => {
  const x = cycleOfThree(1, 0);
  await x.pay("alpha", 110_000, "pay", 2028);
  const a = x.use(2026);
  assert.deepEqual(paidOf(x, a.id), []);
  await x.send("bonus", 15_000, "alpha", 2028);
  assert.deepEqual(paidOf(x, a.id), [a.id]);
});

test("paid on: each one is judged on its own, so one stays undoable while another is paid on", async () => {
  const x = cycleOfThree(1, 1, { grants: [grant("alpha", 2, 2029)] });
  x.w.settings = THREE_UP;
  await x.pay("alpha", 100_000, "pay", 2028);
  const a = x.use(2027);
  await x.send("bonus", 10_000, "alpha", 2028);
  const b = x.use(2026);
  assert.deepEqual([paidOf(x, a.id), paidOf(x, b.id)], [[a.id], []]);
});

test("paid on: a bonus the record's note says it holds counts, over what its own amount shows", async () => {
  const x = cycleOfThree(1, 0);
  await x.pay("alpha", 110_000, "pay", 2028);
  const a = x.use(2026);
  assert.deepEqual(paidOf(x, a.id), []);
  (x.w.rows[0].aliases as string[]).push("bonus:known:15000");
  assert.deepEqual(paidOf(x, a.id), [a.id]);
});

test("paid on: while a top-up is still waiting, not after it's refused or marked not sent", async () => {
  const x = cycleOfThree(1, 0);
  await x.pay("alpha", 110_000, "pay", 2028);
  const a = x.use(2026);
  x.w.answer = async () => ({ ok: false, id: null, error: "UnbelievaBoat 400: no" });
  await x.send("bonus", 15_000, "alpha", 2028);
  assert.deepEqual(paidOf(x, a.id), []);
  x.w.answer = async () => { throw new Error("timeout"); };
  await x.send("bonus", 15_000, "alpha", 2028);
  assert.equal(x.w.rows[0].status, "paying");
  assert.deepEqual(paidOf(x, a.id), [a.id]);
  x.w.time = new Date(x.w.time.getTime() + 3_600_000);
  const id = (await x.row("Alpha", 2028)).recordId;
  assert.equal((await postPayouts("tst", { op: "resolve", season: 2028, id, as: "failed" }, x.deps)).status, 200);
  assert.deepEqual(paidOf(x, a.id), []);
});

test("paid on: a top-up marked by hand counts, and so does each of two that a bonus needs", async () => {
  const x = cycleOfThree(1, 0);
  await x.pay("alpha", 110_000, "pay", 2028);
  const a = x.use(2026);
  x.w.noWallet = true;
  assert.equal((await postPayouts("tst", { op: "mark", season: 2028, key: "alpha", kind: "bonus", expect: 15_000 }, x.deps)).status, 200);
  assert.deepEqual(paidOf(x, a.id), [a.id]);
  const y = cycleOfThree(2, 0, { grants: [grant("alpha", 2, 2029)] });
  const two = [y.use(2026).id, y.use(2026).id];
  assert.equal((await y.pay("alpha", 110_000, "pay", 2027)).status, 200);
  assert.deepEqual(paidOf(y, ...two), two);
});

test("paid on: not by someone else's payment, nor by a season before the one it's used on", async () => {
  const x = cycleOfThree(0, 0, { bravo: true, grants: [grant("bravo", 1, 2028)] });
  assert.equal((await x.pay("alpha", 125_000, "pay", 2028)).status, 200);
  const done = addSpend(x.w.st, x.w.d, { members: [member(2, "bravo")], records: x.w.rows as never }, { grant: x.w.st.admin!.freeMisses![0].at, person: "bravo" }, 2026, "b1", "a member");
  assert.ok(!("error" in done));
  // Alpha's counts have fallen under what they were paid since
  x.w.st.seed!.rows = [sheetRow("Alpha", "AAA", [1]), sheetRow("Bravo", "BBB", [1])];
  assert.deepEqual(paidOf(x, "b1"), []);
  const y = cycleOfThree(0, 0, { grants: [only("alpha", 1, 2027)] });
  assert.equal((await y.pay("alpha", 110_000, "pay", 2027)).status, 200);
  y.w.st.seed!.rows = [sheetRow("Alpha", "AAA", [1])];
  Object.values(y.w.st.games)[0].by["1"].s = "M";
  assert.deepEqual(paidOf(y, y.use(2028).id), []);
});

test("paid on: a payment under an old name is found by its Discord account, and one that can't be judged counts", async () => {
  const x = cycleOfThree(1, 0);
  await x.pay("alpha", 110_000, "pay", 2028);
  const a = x.use(2026);
  await x.send("bonus", 15_000, "alpha", 2028);
  Object.assign(x.w.rows[0], { user_key: "name:old", aliases: [] });
  assert.deepEqual(paidOf(x, a.id), [a.id]);
  // a season with no list of who was in it
  Object.assign(x.w.rows[0], { user_key: "alpha", aliases: ["alpha"], season: 2030 });
  assert.deepEqual(paidOf(x, a.id), [a.id]);
  // a streak that can't be told: the season's weeks are gone
  Object.assign(x.w.rows[0], { season: 2028 });
  x.w.st.games = {};
  x.w.st.wrapped = [];
  assert.deepEqual(paidOf(x, a.id), [a.id]);
});

test("paid on: the streak bonus switched off since doesn't change the answer", async () => {
  const x = cycleOfThree(1, 0);
  await x.pay("alpha", 110_000, "pay", 2028);
  const a = x.use(2026);
  x.w.settings = { activityStreakBonus: { on: false } };
  assert.deepEqual(paidOf(x, a.id), []);
  x.w.st.admin!.freeSpends!.push({ id: "" } as never);
  assert.throws(() => paidOf(x, a.id));
});

/** user3's payment for this season: its base, one free miss, and `bonus` on top. */
const paidRow = (leagueId: string, bonus: number) => ({ id: "pr1", league_id: leagueId, season: 2027, user_key: "user3", user_name: "user3", aliases: ["user3", "free:0:1"], discord_user_id: D3,
  status: "paid", source: "manual", amount: 100_000 + bonus, misses: 0, pending_amount: null, pending_misses: null, base: 100_000, per_miss: 15_000, claim: null, claimed_at: null, move_id: null, error: null, paid_at: null, paid_by: "Commish" });

test("Admin -> Activity: the undo and the grant's removal are refused once a payment has the bonus it raised", async (t) => {
  t.mock.method(console, "error", () => {});
  const x = await inventory();
  await x.use();
  const id = x.stored()[0].id, grantAt = x.st().admin!.freeMisses![0].at;
  const ask = async (b: Row) => { const r = await activityAdminAction(x.slug, "Commish", b); return [r.ok, r.text]; };
  x.db.tables.activity_payouts = [paidRow(x.id, 10_000)];
  assert.deepEqual(await ask({ op: "unspend", id }), [false, UNDO_PAID]);
  assert.deepEqual(await ask({ op: "unfree", at: grantAt }), [false, GRANT_PAID]);
  assert.deepEqual([x.stored()[0].undone, x.st().admin!.freeMisses!.length], [undefined, 1]);
  // a saved entry that can't be read: it has to go first, and it can
  for (const [list, op] of [["freeSpends", { op: "unspend", id: "bad:1" }], ["freeMisses", { op: "unfree", at: "bad:1" }]] as const) {
    (x.st().admin![list] as unknown[]).push({});
    x.row().settings_rev = Number(x.row().settings_rev) + 1;
    assert.deepEqual(await ask({ op: "unspend", id }), [false, ENTRY_UNREAD]);
    assert.deepEqual(await ask({ op: "unfree", at: grantAt }), [false, ENTRY_UNREAD]);
    await x.act(op);
    assert.deepEqual(await ask({ op: "unspend", id }), [false, UNDO_PAID]);
  }
  // nobody knows what's been paid
  x.db.hooks.fail = (op) => (op.table === "activity_payouts" ? { message: "down" } : null);
  assert.deepEqual(await ask({ op: "unspend", id }), [false, PAID_UNCHECKED]);
  // a grant with nothing used from it can still go
  await x.add("user4", 1);
  await x.act({ op: "unfree", at: x.st().admin!.freeMisses![1].at });
  x.db.hooks.fail = undefined;
  // while a payment is being taken, nothing is undone
  await withLeagueLock(x.id, "activityPayouts", null, async () => {
    assert.deepEqual(await ask({ op: "unspend", id }), [false, PAYMENT_BUSY]);
  });
  // a payment with no bonus in it has nothing standing on this
  x.db.tables.activity_payouts = [paidRow(x.id, 0)];
  assert.match(await x.act({ op: "unspend", id }), /^Undid/);
});

// ---------- one top-up at a time ----------

const bonusMarkOf = (x: ReturnType<typeof cycleOfThree>, expect: number, season: number) =>
  postPayouts("tst", { op: "mark", kind: "bonus", season, key: "alpha", expect }, x.deps);

test("a top-up reads its figures and takes its row under the league's payment lock, and sends after it", async () => {
  const x = cycleOfThree(1, 0);
  await x.pay("alpha", 110_000, "pay", 2028);
  x.use(2026);
  const held: boolean[] = [];
  const { members, send } = x.deps;
  const { update } = x.deps.db;
  x.deps.members = async (l) => { held.push(x.w.held); return members(l); };
  x.deps.db = { ...x.deps.db, update: (l, id, match, patch) => { if (patch.status === "paying") held.push(x.w.held); return update(l, id, match, patch); } };
  x.deps.send = async (a) => { held.push(x.w.held); return send(a); };
  assert.equal((await x.send("bonus", 15_000, "alpha", 2028)).status, 200);
  // the figures, the row taken, the send
  assert.deepEqual(held, [true, true, false]);
  assert.equal(realDeps.lock, payoutLock);
});

test("a payment, a difference and a mark of the base don't wait for a top-up", async () => {
  const x = cycleOfThree(1, 0);
  x.w.held = true;
  assert.equal((await x.pay("alpha", 110_000, "pay", 2028)).status, 200);
  assert.equal((await x.mark("alpha", 100_000, 2027)).status, 200);
  assert.notEqual((await x.pay("alpha", 5_000, "difference", 2028)).body.error, PAYMENT_BUSY);
  assert.deepEqual([x.w.rows.length, x.w.waits], [2, 0]);
});

test("a top-up waits for the one ahead of it, sent or marked, and says so when that never finishes", async () => {
  const x = cycleOfThree(1, 0);
  await x.pay("alpha", 110_000, "pay", 2028);
  x.use(2026);
  x.w.held = true;
  for (const ask of [() => x.send("bonus", 15_000, "alpha", 2028), () => bonusMarkOf(x, 15_000, 2028)]) {
    x.w.waits = 0;
    const r = await ask();
    assert.deepEqual([r.status, r.body.error], [409, PAYMENT_BUSY]);
    assert.match(PAYMENT_BUSY, /it clears by itself within 11 minutes\.$/);
    assert.ok(x.w.waits > 3);
  }
  assert.deepEqual(x.sent(), [110_000]);
  // the one ahead finishes while it's waiting
  x.w.waits = 0;
  x.deps.sleep = async () => { if (++x.w.waits === 3) x.w.held = false; };
  assert.equal((await x.send("bonus", 15_000, "alpha", 2028)).status, 200);
  assert.deepEqual([x.sent(), x.w.waits], [[110_000, 15_000], 3]);
});

test("a top-up whose lock can't be checked isn't waited for: it says so", async () => {
  const x = cycleOfThree(1, 0);
  await x.pay("alpha", 110_000, "pay", 2028);
  x.use(2026);
  x.deps.lock = async (_l, _busy, _fn, unread) => unread;
  const r = await x.send("bonus", 15_000, "alpha", 2028);
  assert.deepEqual([r.status, r.body.error, x.w.waits], [503, LOCK_UNREAD, 0]);
});

test("two top-ups for one person's two seasons at the same moment: both go, one after the other, and each rise is paid once", async () => {
  const x = cycleOfThree(1, 0);
  await x.pay("alpha", 100_000, "pay", 2027);
  await x.pay("alpha", 110_000, "pay", 2028);
  x.use(2026);
  const both = await Promise.all([x.send("bonus", 10_000, "alpha", 2027), x.send("bonus", 15_000, "alpha", 2028)]);
  assert.deepEqual(both.map((r) => r.status), [200, 200]);
  assert.ok(x.w.waits > 0);
  assert.deepEqual([...x.sent()].sort((a, b) => a - b), [10_000, 15_000, 100_000, 110_000]);
  assert.deepEqual([(await x.figuresOf(2027)).topUp, (await x.figuresOf(2028)).topUp], [0, 0]);
});

// ---------- the release, on any sync ----------

/** The missed game turns out played, with nothing for a sync to recount. */
function playedQuietly(x: Awaited<ReturnType<typeof inventory>>) {
  x.st().games["2"].by["3"].s = "P";
  x.row().settings_rev = Number(x.row().settings_rev) + 1;
}

test("release: a plain sync releases one with nothing left to cover", async () => {
  const x = await onThisSeason();
  playedQuietly(x);
  await syncActivity(x.slug);
  assert.deepEqual(releasedNow(x), [true]);
});

test("release: one that couldn't be checked is logged and tried again at the next sync", async (t) => {
  const logged = t.mock.method(console, "error", () => {});
  const x = await onThisSeason();
  playedQuietly(x);
  await syncActivity(x.slug, { endsAt: Date.now() });
  assert.deepEqual(releasedNow(x), [false]);
  assert.ok(logged.mock.calls.some((c) => /weren't checked for release/.test(String(c.arguments[0]))));
  await syncActivity(x.slug);
  assert.deepEqual(releasedNow(x), [true]);
});

test("spend: a recount that fails after it's saved is logged, and the member is told the payouts are right and when the charts follow", async (t) => {
  const logged = t.mock.method(console, "error", () => {});
  const x = await inventory();
  x.failSave((_next, now) => Boolean((now.activity as ActivityState).admin?.freeSpends?.length));
  const done = (await x.tap(`fmy|${D3}|2026|r1`)).message!;
  assert.match(String(done.content), /^Done\. .*The payouts are already right; the charts catch up after the next advance or an admin edit\.$/);
  assert.equal(x.stored().length, 1);
  assert.ok(logged.mock.calls.some((c) => /recount after an admin edit failed/.test(String(c.arguments[0]))));
});

// ---------- unreadable spends, payments, the confirmation ----------

test("a used free miss that can't be read turns off the spends only: grants still pay, and nothing can be used", async (t) => {
  t.mock.method(console, "error", () => {});
  const x = cycleOfThree(0, 1, { grants: [grant("alpha", 1, 2027)] });
  x.w.st.admin!.freeSpends = {} as never;
  assert.equal((await x.view()).rows.length, 1, "not even a list: the tab still shows");
  x.w.st.admin!.freeSpends = [{ id: "a" } as never];
  const v = await x.view(2027);
  assert.deepEqual([v.freeNote, v.rows[0].free, v.rows[0].payout, v.rows[0].streak], [SPENDS_UNREAD, 1, 110_000, 2]);
  assert.equal((await x.pay("alpha", 110_000, "pay", 2027)).status, 200);
  const y = await inventory();
  await y.use();
  y.st().admin!.freeSpends!.push({ id: "" } as never);
  y.row().settings_rev = Number(y.row().settings_rev) + 1;
  assert.equal((await y.use()).text, SPEND_UNREAD);
  const data = (await activityAdminData(y.slug))!;
  assert.deepEqual([data.free.note, data.free.spends.map((s) => s.state)], [SPENDS_UNREAD, ["", ""]]);
});

test("/freemiss: a free miss a payment already used isn't held", async () => {
  const x = await inventory({ sheetMisses: 1, count: 1 });
  await x.fix("P");
  const paid = { id: "p1", season: 2029, user_key: "user3", user_name: "user3", aliases: ["user3", "free:0:1"], discord_user_id: D3, status: "paid", amount: 100_000, misses: 0 } as never as PayoutRecord;
  const reads = (records: PayoutRecord[]) => ({ members: async () => [three], records: async () => records });
  assert.equal((await spendFreeMiss(x.slug, "rook", { discordId: D3 }, 2026, "r1", reads([paid]))).text, NONE_HELD);
  assert.deepEqual(x.stored(), []);
  assert.equal((await spendFreeMiss(x.slug, "rook", { discordId: D3 }, 2026, "r2", reads([]))).ok, true, "without the payment it's there to use");
});

test("a confirmation loses its buttons at once, so Cancel can't show after it", async () => {
  const x = await inventory();
  const i = (custom_id: string, user = D3) => ({ type: 3, id: "i", application_id: "a", token: "t", member: { user: { id: user } }, data: { custom_id } }) as never;
  assert.deepEqual(freeMissAck(i(`fmy|${D3}|2026|r1`)), { type: 7, data: { content: "Working on it...", components: [] } });
  for (const [custom, user] of [[`fmp|${D3}|2026`, D3], [`fmx|${D3}`, D3], [`fmy|${D3}|2026|r1`, "discord-4"], [`fmy|${D3}|2026`, D3]]) assert.deepEqual(freeMissAck(i(custom, user)), { type: 6 }, custom);
  const done = (await x.tap(`fmy|${D3}|2026|r1`)).message!;
  assert.deepEqual(done.components, []);
  const route = fs.readFileSync("src/app/api/discord/interactions/route.ts", "utf8");
  assert.match(route, /const ack = freeMissAck\([\s\S]*?return NextResponse\.json\(ack\);/);
  assert.match(route, /if \(ack\.type === 7\) await editOriginal/);
});

test("the tracker line that can't be posted doesn't undo a use, and nor does a redraw that can't be saved", async (t) => {
  t.mock.method(console, "error", () => {});
  for (const how of ["403", "throw"] as const) {
    const x = await inventory();
    x.discord.on = (m, p) => (m === "POST" && p === `/channels/${x.channels.week}/messages` ? (how === "throw" ? "throw" : new Response("{}", { status: 403 })) : undefined);
    const r = await x.use();
    assert.deepEqual([r.ok, x.stored().length], [true, 1], how);
  }
  const x = await inventory();
  let saves = 0;
  // the use is saved; the recount's save after it isn't
  x.failSave((_next, now) => Boolean((now.activity as ActivityState).admin?.freeSpends?.length) && ++saves > 0);
  const r = await x.use();
  assert.deepEqual([r.ok, x.stored().length, saves > 0], [true, 1, true]);
  assert.match(r.text, /tracker couldn't be updated/);
});

test("spend: members that never answer refuse it", async (t) => {
  t.mock.method(console, "error", () => {});
  const x = await inventory();
  let reading = false;
  const members = () => { reading = true; return new Promise<Member[]>(() => {}); };
  const out = await onStoppedClock(t, MEMBERS_MS, () => reading, () => spendFreeMiss(x.slug, "rook", { discordId: D3 }, 2026, "r1", { ...x.reads, members }));
  assert.deepEqual([out, x.stored()], [{ ok: false, text: SPEND_UNREAD }, []]);
});

test("undoing one of two used free misses leaves the other", async () => {
  const x = await inventory({ sheetMisses: 2, count: 3 });
  await x.use(2026, "r1");
  await x.use(2026, "r2");
  await x.act({ op: "unspend", id: "r1" });
  assert.deepEqual([x.stored().map((s) => [s.id, Boolean(s.undone)]), x.full().spentFor(2026, ["user3"]), x.full().holding({ accounts: ["user3"] }).held], [[["r1", true], ["r2", false]], 1, 1]);
});

test("the cycle's end after a use changes no payout and no difference", async () => {
  const x = cycleOfThree(1, 1, { grants: [grant("alpha", 2, 2029)] });
  assert.equal((await x.pay("alpha", 85_000, "pay", 2027)).status, 200);
  x.use(2026);
  const money27 = async () => pick(await x.figuresOf(2027), "payout", "paid", "difference");
  const before = await money27();
  x.w.st.admin = { ...x.w.st.admin, finalSeason: { year: 2028, at: "", by: "Commish" } };
  assert.equal(safeFreeLedger(x.w.st, x.w.d, [], x.w.rows as never).ledger!.endFor(2027, ["alpha"]), 1, "the leftover went on 2027");
  assert.deepEqual(await money27(), before);
});

test("the payouts tab shows the misses left after every free miss, marked and explained, with no Free column", () => {
  const source = fs.readFileSync("src/components/league/ActivityPayouts.tsx", "utf8");
  assert.match(source, /takes one miss off the payout and the streak, one used later on an old miss too \(where that season was already paid, send the difference from its row: Pay all leaves it out\)/);
  assert.doesNotMatch(source, />Free<\/th>/);
  for (const used of [/<MissesCell r=\{r\} \/>/, /<MissesTotal rows=\{rows\} \/>/, /<UsedNote rows=\{rows\} \/>/]) assert.match(source, used);
  const row = (misses: number, free = 0, spent = 0, endFree = 0) => ({ misses, free, spent, endFree });
  const said = (el: React.ReactElement) => renderToStaticMarkup(el).replace(/<[^>]+>/g, "|");
  // used in season, on an old miss, and at the cycle's end all come off
  assert.equal(said(React.createElement(MissesCell, { r: row(1, 1) })), "|0*|");
  assert.equal(said(React.createElement(MissesCell, { r: row(4, 1, 1, 1) })), "|1*|");
  assert.equal(said(React.createElement(MissesCell, { r: row(2) })), "|2|");
  assert.equal(said(React.createElement(MissesTotal, { rows: [row(1, 1), row(2)] })), "|2*|");
  assert.equal(said(React.createElement(MissesTotal, { rows: [row(3), row(2)] })), "|5|");
  assert.equal(said(React.createElement(UsedNote, { rows: [row(1, 0, 1), row(2)] })), "|* a free miss was used|");
  assert.equal(said(React.createElement(UsedNote, { rows: [row(2)] })), "");
});

// ---------- a used one counts for the season's pay ----------

/** cycleOfThree with the streak bonus off, so only the pay per miss is in play. */
function pays(old: number, middle: number, o: Parameters<typeof cycleOfThree>[2] = {}) {
  const x = cycleOfThree(old, middle, o);
  x.w.settings = {};
  const line = async (season: number) => (await x.view(season)).rows.find((r) => r.name === "Alpha")!;
  const post = async (season: number) => postModel(await x.view(season), { slug: "tst", leagueName: "Test" });
  const marks = (k = 0) => (x.w.rows[k].aliases as string[]).filter((a) => a.startsWith("spent:"));
  const release = () => { releaseIdle(x.w.st, safeFreeLedger(x.w.st, x.w.d, [member(1, "alpha")], x.w.rows as never).ledger); };
  /** 2027's saved totals as if Alpha's misses were fixed to played. */
  const played2027 = () => { x.w.st.history!["2027"].alpha = [18, 0]; };
  const sheetFixed = () => { x.w.st.seed!.rows[0] = sheetRow("Alpha", "AAA", [0]); };
  const refused = async () => { x.w.answer = async () => ({ ok: false, id: null, error: "UnbelievaBoat 400: no" }); };
  const answers = () => { x.w.answer = async () => ({ ok: true, id: 7 }); };
  return { ...x, line, post, marks, release, played2027, sheetFixed, refused, answers };
}

test("pay: used after the season was paid: 15,000 owed, sent once from the row, never by Pay all", async () => {
  const x = pays(0, 1);
  assert.equal((await x.pay("alpha", 85_000, "pay", 2027)).status, 200);
  const a = x.use(2027);
  const r = await x.line(2027);
  assert.deepEqual([r.payout, r.paid, r.difference, r.spendDue, r.canPayDifference, r.canPay, inPayAll(r)], [100_000, 85_000, 15_000, true, true, false, false]);
  assert.match(r.note, /15,000 of what's owed is for a free miss used on an old miss: it's sent or marked from this row, not by Pay all\./);
  assert.deepEqual((await x.post(2027)).components, []);
  assert.match((await x.post(2027)).picture.rows[0].status, /15,000 owed/);
  assert.deepEqual(paidOf(x, a.id), [], "not sent yet, so it can still be undone");
  assert.equal((await x.send("difference", 15_000, "alpha", 2027)).status, 200);
  assert.deepEqual([x.w.rows.map((w) => [w.amount, w.misses]), x.marks()], [[[100_000, 0]], [`spent:100000:${a.id}`]]);
  assert.deepEqual(paidOf(x, a.id), [a.id]);
  assert.equal((await x.send("difference", 15_000, "alpha", 2027)).status, 409);
  const after = await x.line(2027);
  assert.deepEqual([after.difference, after.spendDue, x.sent()], [0, false, [85_000, 15_000]]);
});

test("pay: an undo before the difference is sent leaves nothing owed, and using it again owes it again", async () => {
  const x = pays(0, 1);
  await x.pay("alpha", 85_000, "pay", 2027);
  x.use(2027);
  x.undo();
  assert.equal((await x.line(2027)).difference, 0);
  assert.equal((await x.send("difference", 15_000, "alpha", 2027)).status, 409);
  x.use(2027);
  assert.equal((await x.line(2027)).difference, 15_000);
});

test("pay: once the used one is paid for, a later corrected count is an ordinary difference, Pay all's too", async () => {
  const x = pays(0, 2);
  x.use(2027);
  assert.equal((await x.pay("alpha", 85_000, "pay", 2027)).status, 200);
  x.w.st.history!["2027"].alpha = [17, 1];
  assert.deepEqual(pick(await x.line(2027), "spent", "difference", "spendDue", "canPayDifference"), [1, 15_000, false, true]);
});

/** An admin presses "Pay all unpaid" on 2027's post as it is now. */
async function pressPayAll(x: ReturnType<typeof pays>, id?: string) {
  const [button] = id ? [{ custom_id: id }] : ((await x.post(2027)).components as { components: { custom_id: string }[] }[])[0].components;
  const env: PayAllEnv = {
    isAdmin: async () => true,
    league: async () => ({ id: LEAGUE, slug: "tst", name: "Test", is_public: true, settings: { ...x.w.settings, discord: { guildId: "guild" } } }) as never,
    usesTickets: async () => true,
    pay: (leagueId, userId, by) => depsForAdmin(leagueId, userId, by, x.deps),
  };
  return payAllTap({ guild_id: "guild", data: { custom_id: button.custom_id }, member: { user: { id: "100", username: "presser" } } } as PayAllTap, env);
}

test("pay: Discord's Pay all sends the others and leaves a used one's difference", async () => {
  const x = pays(0, 1, { bravo: true });
  x.w.settings = { activityPayoutPosting: true };
  await x.pay("alpha", 85_000, "pay", 2027);
  x.use(2027);
  const out = await pressPayAll(x);
  assert.match(out.reply, /paid 1 \(100,000 Tickets\)/);
  assert.deepEqual([x.sent(), (await x.line(2027)).difference], [[85_000, 100_000], 15_000]);
});

test("pay: two used on one season: together, or one after the other, each sent once", async () => {
  const both = pays(0, 2, { grants: [grant("alpha", 2, 2029)] });
  await both.pay("alpha", 70_000, "pay", 2027);
  const a = both.use(2027), b = both.use(2027);
  assert.equal((await both.line(2027)).difference, 30_000);
  assert.equal((await both.send("difference", 30_000, "alpha", 2027)).status, 200);
  assert.deepEqual([paidOf(both, a.id), paidOf(both, b.id)], [[a.id], [b.id]]);

  const turns = pays(0, 2, { grants: [grant("alpha", 2, 2029)] });
  await turns.pay("alpha", 70_000, "pay", 2027);
  const c = turns.use(2027);
  await turns.send("difference", 15_000, "alpha", 2027);
  const d = turns.use(2027);
  assert.deepEqual([paidOf(turns, c.id), paidOf(turns, d.id), (await turns.line(2027)).difference], [[c.id], [], 15_000]);
  assert.equal((await turns.send("difference", 15_000, "alpha", 2027)).status, 200);
  assert.deepEqual([turns.sent(), turns.w.rows[0].amount, paidOf(turns, c.id), paidOf(turns, d.id)], [[70_000, 15_000, 15_000], 100_000, [c.id], [d.id]]);
});

test("pay: a refused difference leaves it undoable, an unanswered one doesn't until it's marked not sent", async () => {
  const x = pays(0, 1);
  await x.pay("alpha", 85_000, "pay", 2027);
  const a = x.use(2027);
  await x.refused();
  await x.send("difference", 15_000, "alpha", 2027);
  assert.deepEqual(paidOf(x, a.id), []);
  x.w.answer = async () => { throw new Error("timeout"); };
  await x.send("difference", 15_000, "alpha", 2027);
  assert.deepEqual([x.w.rows[0].status, paidOf(x, a.id)], ["paying", [a.id]]);
  x.w.time = new Date(x.w.time.getTime() + 3_600_000);
  const id = (await x.line(2027)).recordId;
  assert.equal((await postPayouts("tst", { op: "resolve", season: 2027, id, as: "failed" }, x.deps)).status, 200);
  assert.deepEqual(paidOf(x, a.id), []);
  x.answers();
  assert.equal((await x.send("difference", 15_000, "alpha", 2027)).status, 200);
  assert.deepEqual(paidOf(x, a.id), [a.id]);
});

test("pay: the note of a payment that never went in is dropped when the record is next written", async () => {
  // a bonus top-up on a paid record, after a refused difference
  const x = pays(0, 1);
  x.w.settings = THREE_UP;
  await x.pay("alpha", 85_000, "pay", 2027);
  x.use(2027);
  await x.refused();
  await x.send("difference", 15_000, "alpha", 2027);
  assert.equal(x.marks().length, 1);
  x.answers();
  assert.equal((await x.send("bonus", 10_000, "alpha", 2027)).status, 200);
  assert.deepEqual(x.marks(), []);

  // a failed payout retried without it
  const y = pays(0, 1);
  y.use(2027);
  await y.refused();
  await y.pay("alpha", 100_000, "pay", 2027);
  assert.equal(y.marks().length, 1);
  y.undo();
  y.answers();
  assert.equal((await y.pay("alpha", 85_000, "pay", 2027)).status, 200);
  assert.deepEqual(y.marks(), []);
});

test("pay: used, then its miss fixed to played: unpaid it just counts the games; paid with it, nothing more goes and it isn't undone", async () => {
  const unpaid = pays(0, 1);
  const a = unpaid.use(2027);
  unpaid.played2027();
  unpaid.release();
  assert.deepEqual(pick(await unpaid.line(2027), "misses", "spent", "payout"), [0, 0, 100_000]);
  assert.equal((await unpaid.pay("alpha", 100_000, "pay", 2027)).status, 200);
  assert.deepEqual([unpaid.marks(), paidOf(unpaid, a.id)], [[], []]);

  const paid = pays(0, 1);
  const b = paid.use(2027);
  await paid.pay("alpha", 100_000, "pay", 2027);
  paid.played2027();
  paid.release();
  assert.ok(paid.w.st.admin!.freeSpends![0].released);
  assert.equal((await paid.line(2027)).difference, 0);
  assert.equal((await paid.send("difference", 15_000, "alpha", 2027)).status, 409);
  assert.deepEqual([paidOf(paid, b.id), paid.sent()], [[b.id], [100_000]]);
});

test("sheet season: a used one is owed there, sent once from its row, and a second is a difference at the same amount", async () => {
  // Bravo missed one there too and used nothing: no row
  const x = pays(2, 0, { grants: [grant("alpha", 2, 2029)], bravo: true });
  assert.deepEqual((await x.view()).seasons, [2028, 2027]);
  const a = x.use(2026);
  const v = await x.view(2026);
  assert.deepEqual([v.seasons, v.owed, v.payable, v.rows.map((r) => [r.name, r.misses, r.spent, r.payout, r.status, r.spendDue, r.canPay])], [[2028, 2027, 2026], true, true, [["Alpha", 2, 1, 15_000, "unpaid", true, true]]]);
  assert.deepEqual((await x.post(2026)).components, []);
  assert.deepEqual(paidOf(x, a.id), []);
  assert.equal((await x.send("pay", 15_000, "alpha", 2026)).status, 200);
  assert.deepEqual(x.w.rows.map((w) => [w.season, w.base, w.per_miss, w.amount, w.misses]), [[2026, 0, 15_000, 15_000, 1]]);
  assert.ok((x.w.rows[0].aliases as string[]).includes("owed:sheet"));
  assert.equal(recordedBonus(x.w.rows[0] as never), 0, "none of it is a streak bonus");
  assert.deepEqual([x.marks(), paidOf(x, a.id)], [[`spent:15000:${a.id}`], [a.id]]);
  assert.equal((await x.send("pay", 15_000, "alpha", 2026)).status, 409);
  assert.equal((await x.mark("alpha", 15_000, 2026)).status, 409);
  x.w.settings = { activityPayout: { base: 100_000, perMiss: 20_000 } };
  const b = x.use(2026);
  assert.deepEqual(pick(await x.line(2026), "payout", "paid", "difference", "canPayDifference"), [30_000, 15_000, 15_000, true]);
  assert.equal((await x.send("difference", 15_000, "alpha", 2026)).status, 200);
  assert.deepEqual([x.w.rows.length, x.w.rows[0].amount, x.w.rows[0].misses, paidOf(x, a.id), paidOf(x, b.id), x.sent()], [1, 30_000, 2, [a.id], [b.id], [15_000, 15_000]]);
  assert.deepEqual(pick(await x.line(2028), "free", "spent", "payout"), [0, 0, 100_000]);
});

test("sheet season: marked paid by hand once, for someone no longer on a team too", async () => {
  const x = pays(1, 0);
  const a = x.use(2026);
  x.w.d = league({ year: 2028 }, [team(2, "BBB", "Bravo")]);
  assert.deepEqual(pick(await x.line(2026), "status", "canPay", "canMark"), ["left", false, true]);
  assert.equal((await x.mark("alpha", 15_000, 2026)).status, 200);
  assert.deepEqual(x.w.rows.map((w) => [w.source, w.amount]), [["manual", 15_000]]);
  assert.equal((await x.mark("alpha", 15_000, 2026)).status, 409);
  assert.deepEqual([x.sent(), paidOf(x, a.id), (await x.line(2026)).byHand], [[], [a.id], true]);
});

test("sheet season: its miss fixed to played takes an unpaid amount away; a paid one stays, with nothing sent again", async () => {
  const unpaid = pays(1, 0);
  unpaid.use(2026);
  unpaid.sheetFixed();
  unpaid.release();
  assert.deepEqual((await unpaid.view()).seasons, [2028, 2027]);

  const paid = pays(1, 0);
  const a = paid.use(2026);
  await paid.send("pay", 15_000, "alpha", 2026);
  paid.sheetFixed();
  paid.release();
  assert.deepEqual(pick(await paid.line(2026), "payout", "paid", "difference", "canPayDifference", "canMark"), [0, 15_000, -15_000, false, false]);
  assert.equal((await paid.send("difference", 15_000, "alpha", 2026)).status, 409);
  assert.deepEqual([paidOf(paid, a.id), paid.sent()], [[a.id], [15_000]]);
});

test("sheet season: a grant's own cover and the cycle's end leftovers owe nothing", async () => {
  const granted = pays(1, 0, { grants: [grant("alpha", 1, 2026)] });
  assert.equal(safeFreeLedger(granted.w.st, granted.w.d, [], []).ledger!.freeFor(2026, ["alpha"]), 1);
  assert.deepEqual((await granted.view()).seasons, [2028, 2027]);

  const left = pays(1, 0, { grants: [grant("alpha", 1, 2029)] });
  left.w.st.admin = { ...left.w.st.admin, finalSeason: { year: 2028, at: "", by: "Commish" } };
  assert.equal(safeFreeLedger(left.w.st, left.w.d, [], []).ledger!.endFor(2026, ["alpha"]), 1);
  assert.deepEqual((await left.view()).seasons, [2028, 2027]);
  assert.notEqual((await left.send("pay", 15_000, "alpha", 2026)).status, 200);
  assert.deepEqual(left.sent(), []);
});

test("pay: a payment or a mark that takes in a used one waits its turn with an undo; one that doesn't goes on", async () => {
  const x = pays(2, 0);
  x.use(2026);
  x.w.held = true;
  for (const out of [await x.send("pay", 15_000, "alpha", 2026), await x.mark("alpha", 15_000, 2026)]) assert.deepEqual([out.status, out.body.result, out.body.error], [409, "skipped", PAYMENT_BUSY]);
  assert.equal(x.w.rows.length, 0);
  assert.equal((await x.send("pay", 100_000, "alpha", 2027)).status, 200);
});

test("pay: a season's payment notes its own season's used ones only", async () => {
  const x = pays(1, 1, { grants: [grant("alpha", 2, 2029)] });
  const a = x.use(2026), b = x.use(2027);
  assert.equal((await x.pay("alpha", 100_000, "pay", 2027)).status, 200);
  assert.deepEqual([x.marks(), paidOf(x, a.id), paidOf(x, b.id)], [[`spent:100000:${b.id}`], [], [b.id]]);
});

test("pay: a bonus marked by hand doesn't take the miss's pay as sent", async () => {
  const x = pays(0, 1);
  x.w.settings = THREE_UP;
  await x.pay("alpha", 85_000, "pay", 2027);
  x.use(2027);
  x.w.noWallet = true;
  assert.equal((await bonusMarkOf(x, 10_000, 2027)).status, 200);
  assert.deepEqual([x.marks(), (await x.line(2027)).difference], [[], 15_000]);
});

test("sheet season: two sheet rows of one person are one, and a payment stays listed once their row is gone", async () => {
  const x = pays(1, 0);
  x.w.st.seed!.rows.push({ ...sheetRow("Alpha2", "BBB", [2]), ea: "Alpha" });
  assert.deepEqual(sheetUsers(x.w.st, x.w.d, 2026).map((u) => [u.key, u.missed, u.teams]), [["alpha", 3, ["AAA", "BBB"]]]);
  x.use(2026);
  await x.send("pay", 15_000, "alpha", 2026);
  x.w.st.seed!.rows = [];
  assert.deepEqual((await x.view(2026)).rows.map((r) => [r.name, r.paid, r.status, r.canPay, r.canPayDifference]), [["Alpha", 15_000, "paid", false, false]]);
});

/** 2026's sheet has Bob by name alone (no account), who missed one and used a free miss on it. */
function byName(o: Parameters<typeof cycleOfThree>[2] = {}) {
  const x = pays(0, 0, { grants: [grant("name:bob", 1, 2029)], ...o });
  x.w.st.seed!.rows = [{ name: "Bob", team: "AAA", ea: null, misses: [1] }];
  const done = addSpend(x.w.st, x.w.d, { members: [member(1, "alpha")], records: [] }, { grant: x.w.st.admin!.freeMisses![0].at, person: "name:bob" }, 2026, `req${++made}`, "a member");
  if ("error" in done) assert.fail(done.error);
  const link = () => { x.w.st.seed!.rows = [{ name: "Bob", team: "AAA", ea: "Alpha", misses: [1] }]; };
  const sheet = async () => (await x.view(2026)).rows.map((r) => [r.name, r.status, r.paid, r.difference, r.canPay, r.canPayDifference, r.canMark]);
  return { ...x, spend: done.spend, link, sheet };
}

test("sheet season: paid by hand under a name, then the row is linked to an account: nothing is owed again", async () => {
  const x = byName();
  assert.deepEqual(await x.sheet(), [["Bob", "unlinked", 0, 0, false, false, true]]);
  assert.equal((await x.mark("name:bob", 15_000, 2026)).status, 200);
  x.link();
  assert.deepEqual(await x.sheet(), [["Bob", "paid", 15_000, 0, false, false, false]]);
  assert.match((await x.view(2026)).rows[0].note, /Paid under the name Bob\./);
  assert.equal((await x.send("pay", 15_000, "alpha", 2026)).status, 409);
  assert.equal((await x.mark("alpha", 15_000, 2026)).status, 409);
  assert.deepEqual([x.w.rows.length, x.sent()], [1, []]);
});

test("a tracked season: a payment under a name no row has now stays with the row holding the use it paid for", async () => {
  const x = pays(0, 1);
  x.use(2027);
  assert.equal((await x.mark("alpha", 100_000, 2027)).status, 200);
  Object.assign(x.w.rows[0], { user_key: "name:old", user_name: "Old", discord_user_id: null, aliases: (x.w.rows[0].aliases as string[]).filter((a) => a.startsWith("spent:")) });
  assert.deepEqual((await x.view(2027)).rows.map((r) => [r.name, r.status, r.paid, r.difference, r.canPay, r.canMark]), [["Alpha", "paid", 100_000, 0, false, false]]);
  assert.equal((await x.mark("alpha", 100_000, 2027)).status, 409);
});

test("a use recorded on another row's payment: the row holding it is neither paid nor marked", async () => {
  const x = pays(0, 1, { bravo: true });
  const a = x.use(2027);
  assert.equal((await x.pay("bravo", 100_000, "pay", 2027)).status, 200);
  (x.w.rows[0].aliases as string[]).push(`spent:100000:${a.id}`);
  const r = await x.line(2027);
  assert.deepEqual([r.payout, r.canPay, r.canMark], [100_000, false, false]);
  assert.match(r.note, /already recorded as paid on another row/);
  assert.equal((await x.pay("alpha", 100_000, "pay", 2027)).status, 409);
  assert.equal((await x.mark("alpha", 100_000, 2027)).status, 409);
});

test("sheet season: a use recorded on another row's payment isn't paid or marked again", async () => {
  const x = pays(1, 0, { bravo: true, grants: [grant("alpha", 1, 2028), grant("bravo", 1, 2028)] });
  x.use(2026);
  const done = addSpend(x.w.st, x.w.d, { members: [member(1, "alpha")], records: [] }, { grant: x.w.st.admin!.freeMisses![1].at, person: "bravo" }, 2026, `req${++made}`, "a member");
  if ("error" in done) assert.fail(done.error);
  assert.equal((await x.mark("bravo", 15_000, 2026)).status, 200);
  (x.w.rows[0].aliases as string[]).push(`spent:15000:${x.w.st.admin!.freeSpends![0].id}`);
  const r = await x.line(2026);
  assert.deepEqual([r.payout, r.canPay, r.canMark, r.heldBack], [15_000, false, false, true]);
  assert.match(r.note, /already recorded as paid on another row/);
  assert.equal((await x.send("pay", 15_000, "alpha", 2026)).status, 409);
  assert.deepEqual(x.sent(), []);
});

test("two rows of one person share their uses: each keeps its own, so paying one doesn't stop the other", () => {
  const user = (key: string): PayUser => ({ key, keys: [key], tags: [], name: key, teams: [], played: 17, misses: 1, spent: 1, spendIds: ["s1", "s2"], account: null, unlinked: "", here: "unknown", playsAs: [], markedLeft: false });
  const users = [{ ...user("b"), spendIds: ["s1", "s2", "s3"] }, { ...user("a"), spendIds: ["s1", "s2", "s3"] }];
  const paid = { id: "p1", user_key: "a", aliases: ["a", "spent:100000:s1"], discord_user_id: null, status: "paid", amount: 100_000, pending_amount: null } as PayoutRecord;
  assert.deepEqual(settleSpends(users, [paid]).map((u) => [u.key, u.spendIds, u.adopted, u.elsewhere]), [["b", ["s2"], [], false], ["a", ["s1"], [], false]]);
});

test("pay: Discord's Pay all says why someone the lock kept waiting wasn't paid, not that they were already paid", async () => {
  for (const why of [PAYMENT_BUSY, LOCK_UNREAD]) {
    const x = pays(0, 1, { bravo: true });
    x.w.settings = { activityPayoutPosting: true };
    x.use(2027);
    x.deps.lock = (why === PAYMENT_BUSY ? async (_l: string, busy: unknown) => busy : async (_l: string, _b: unknown, _f: unknown, unread: unknown) => unread) as typeof x.deps.lock;
    const reply = (await pressPayAll(x)).reply;
    assert.ok(reply.split("\n").includes(`Not paid 1: ${why}`), reply);
    assert.doesNotMatch(reply, /Skipped|already paid|Nobody was left/);
    assert.match(reply, /paid 1 \(100,000 Tickets\)/);
  }
});

test("pay: a lock that can't be had holds up the user with a used one only: Pay all goes on, on the site and in Discord", async () => {
  for (const how of ["site", "discord"] as const) {
    // both unpaid; Alpha's takes in a used one, so it waits for the lock
    const x = pays(0, 1, { bravo: true });
    x.w.settings = { activityPayoutPosting: true };
    x.use(2027);
    x.w.held = true;
    if (how === "site") {
      const due = (await x.view(2027)).rows.filter((r) => r.canPay && inPayAll(r));
      const got: unknown[] = [];
      const left = await oneAtATime(due, async (r) => {
        const a = (await postPayouts("tst", { op: "pay", season: 2027, key: r.key, kind: "pay", expect: r.payout }, x.deps)).body as { result?: string };
        got.push([r.name, a.result]);
        return a;
      });
      assert.deepEqual([left, got], [0, [["Alpha", "skipped"], ["Bravo", "paid"]]]);
    } else {
      assert.match((await pressPayAll(x)).reply, /paid 1 \(100,000 Tickets\)[\s\S]*Not paid 1: A payment is being recorded right now/);
    }
    assert.deepEqual(x.sent(), [100_000], how);
  }
});

test("pay: a paid row's ordinary difference takes no lock, though one of its uses was already paid for", async () => {
  const x = pays(0, 2);
  x.use(2027);
  await x.pay("alpha", 85_000, "pay", 2027);
  x.w.st.history!["2027"].alpha = [17, 1];
  x.w.held = true;
  assert.equal((await x.send("difference", 15_000, "alpha", 2027)).status, 200);
});

test("the bulk mark by hand leaves a used one's difference on a paid season to its row", async () => {
  // someone who left: the difference can only be recorded by hand
  const x = pays(0, 1);
  await x.pay("alpha", 85_000, "pay", 2027);
  x.use(2027);
  x.w.d = league({ year: 2028 }, [team(2, "BBB", "Bravo")]);
  const r = await x.line(2027);
  assert.deepEqual([r.spendDue, r.canMark, inMarkAll(r)], [true, true, false]);
  assert.equal(inMarkAll({ canMark: true, spendDue: false }), true);
  assert.match(fs.readFileSync("src/components/league/ActivityPayouts.tsx", "utf8"), /const unmarked = view\?\.rows\.filter\(inMarkAll\)/);
});

test("pay: a used one's difference that could be sent can be marked paid by hand instead, once", async () => {
  const x = pays(0, 1);
  await x.pay("alpha", 85_000, "pay", 2027);
  const a = x.use(2027);
  assert.deepEqual(pick(await x.line(2027), "canPayDifference", "canMark"), [true, true]);
  assert.equal((await x.mark("alpha", 15_000, 2027)).status, 200);
  assert.deepEqual([x.w.rows.map((w) => [w.amount, w.misses]), x.marks(), paidOf(x, a.id)], [[[100_000, 0]], [`spent:100000:${a.id}`], [a.id]]);
  assert.equal((await x.mark("alpha", 15_000, 2027)).status, 409);
  assert.equal((await x.send("difference", 15_000, "alpha", 2027)).status, 409);
  assert.deepEqual(x.sent(), [85_000]);
});

test("sheet season: a second one's difference can be marked paid by hand too", async () => {
  const x = pays(2, 0, { grants: [grant("alpha", 2, 2029)] });
  x.use(2026);
  await x.send("pay", 15_000, "alpha", 2026);
  x.use(2026);
  assert.deepEqual(pick(await x.line(2026), "canPayDifference", "canMark"), [true, true]);
  assert.equal((await x.mark("alpha", 15_000, 2026)).status, 200);
  assert.deepEqual([x.w.rows.map((w) => [w.amount, w.misses]), x.sent(), (await x.line(2026)).difference], [[[30_000, 2]], [15_000], 0]);
});

test("sheet season: records, grants or uses that can't be read don't make it vanish or say nothing is owed", async (t) => {
  t.mock.method(console, "error", () => {});
  const broken = async (x: ReturnType<typeof pays>, what: RegExp) => {
    const v = await x.view(2026);
    assert.deepEqual([v.season, v.owed, v.seasons.includes(2026)], [2026, true, true]);
    assert.match(v.freeNote || v.blocked, what);
    for (const out of [await x.send("pay", 15_000, "alpha", 2026), await x.mark("alpha", 15_000, 2026)]) {
      assert.equal(out.status, 503);
      assert.match(String(out.body.error), what);
    }
    assert.deepEqual(x.sent(), []);
    return v;
  };
  const records = pays(1, 0);
  records.use(2026);
  records.deps.db = { ...records.deps.db, list: async () => ({ ok: false, missing: false }) };
  await broken(records, /free miss|payout records/i);

  const grants = pays(1, 0);
  grants.use(2026);
  grants.w.st.admin!.freeMisses = {} as never;
  await broken(grants, /free miss/i);

  for (const bad of [(s: unknown[]) => [...s, { id: "x" }], () => ({})]) {
    const uses = pays(1, 0);
    uses.use(2026);
    uses.w.st.admin!.freeSpends = bad(uses.w.st.admin!.freeSpends!) as never;
    await broken(uses, /used on old misses/i);
  }

  // one already paid isn't called overpaid, and can't be marked
  const paid = pays(2, 0, { grants: [grant("alpha", 2, 2029)] });
  paid.use(2026);
  await paid.send("pay", 15_000, "alpha", 2026);
  paid.w.st.admin!.freeMisses = {} as never;
  assert.deepEqual(pick(await paid.line(2026), "paid", "payout", "difference", "canPay", "canMark"), [15_000, 15_000, 0, false, false]);
  assert.match(fs.readFileSync("src/components/league/ActivityPayouts.tsx", "utf8"), /view\.freeNote \|\| view\.sheetNote \|\| view\.blocked \? "What's owed for this season can't be told just now\."/);
});

test("sheet season: marking someone left while the free misses can't be worked out says why, not that they're gone", async (t) => {
  t.mock.method(console, "error", () => {});
  const x = pays(1, 0);
  x.use(2026);
  x.w.st.admin!.freeMisses = {} as never;
  const out = await postPayouts("tst", { op: "left", season: 2026, key: "alpha", on: true }, x.deps);
  assert.equal(out.status, 503);
  assert.match(String(out.body.error), /free miss/i);
});

test("a season that isn't listed while something can't be read says why, not that there's no activity", async (t) => {
  t.mock.method(console, "error", () => {});
  const x = pays(1, 0);
  x.deps.db = { ...x.deps.db, list: async () => ({ ok: false, missing: false }) };
  for (const out of [await x.send("pay", 15_000, "alpha", 2026), await x.mark("alpha", 15_000, 2026), await postPayouts("tst", { op: "left", season: 2026, key: "alpha", on: true }, x.deps)]) {
    assert.equal(out.status, 503);
    assert.doesNotMatch(String(out.body.error), /no activity/);
  }
});

test("a past-seasons sheet that can't be read drops its own years only, and says so", async (t) => {
  t.mock.method(console, "error", () => {});
  const x = pays(1, 0, { grants: [] });
  x.w.st.admin = { sheet: { seasons: null, rows: [] } as never };
  const v = await x.view();
  assert.deepEqual([v.seasons, v.rows.map((r) => [r.name, r.payout]), v.sheetNote, v.freeNote], [[2028, 2027], [["Alpha", 100_000]], SHEET_UNREAD, ""]);
  const out = await x.send("pay", 15_000, "alpha", 2026);
  assert.deepEqual([out.status, out.body.error], [503, SHEET_UNREAD]);
  assert.equal((await x.send("pay", 100_000, "alpha", 2028)).status, 200);

  // a year already paid on is still listed; a row that can't be read doesn't take the tab down, and nothing is called overpaid
  const paid = pays(1, 0);
  paid.use(2026);
  await paid.send("pay", 15_000, "alpha", 2026);
  paid.w.st.admin = { ...paid.w.st.admin, sheet: { seasons: ["Season 1"], gamesPerSeason: 17, rows: [{ name: "Alpha", team: "AAA", ea: "Alpha" }] } as never };
  assert.match(fs.readFileSync("src/components/league/ActivityPayouts.tsx", "utf8"), /\{view\.sheetNote && <p className="notice error">\{view\.sheetNote\}<\/p>\}/);
  const old = await paid.view(2026);
  assert.deepEqual([old.sheetNote, old.rows.map((r) => [r.name, r.paid, r.difference, r.canPay, r.canMark])], [SHEET_UNREAD, [["Alpha", 15_000, 0, false, false]]]);
});

test("a paid row whose user is no longer listed still shows the misses left, marked", async () => {
  const x = pays(0, 1);
  x.use(2027);
  await x.pay("alpha", 100_000, "pay", 2027);
  x.w.st.history!["2027"] = {};
  const [r] = (await x.view(2027)).rows;
  assert.deepEqual([r.key, r.misses, r.spent, remaining(r)], ["", 1, 1, { misses: 0, used: true }]);

  const sheet = pays(1, 0);
  sheet.use(2026);
  await sheet.send("pay", 15_000, "alpha", 2026);
  sheet.w.st.seed!.rows = [];
  const [s] = (await sheet.view(2026)).rows;
  assert.deepEqual([s.key, remaining(s)], ["", { misses: 0, used: true }]);
});

test("pay: the figures are read again under the lock: an undo that slips in first leaves nothing to send or mark", async () => {
  for (const how of ["pay", "mark"] as const) {
    const x = pays(0, 1);
    await x.pay("alpha", 85_000, "pay", 2027);
    x.use(2027);
    const lock = x.deps.lock;
    x.deps.lock = (async (...args: Parameters<typeof lock>) => { x.undo(); return lock(...args); }) as typeof lock;
    const out = how === "pay" ? await x.send("difference", 15_000, "alpha", 2027) : await x.mark("alpha", 15_000, 2027);
    assert.deepEqual([out.status, x.sent(), x.w.rows.map((w) => w.amount), x.marks()], [409, [85_000], [85_000], []], how);
  }
});

test("pay: an unanswered difference for a used one, marked as arrived, is settled and not sent again", async () => {
  const x = pays(0, 1);
  await x.pay("alpha", 85_000, "pay", 2027);
  const a = x.use(2027);
  x.w.answer = async () => { throw new Error("timeout"); };
  await x.send("difference", 15_000, "alpha", 2027);
  x.w.time = new Date(x.w.time.getTime() + 3_600_000);
  const id = (await x.line(2027)).recordId;
  assert.equal((await postPayouts("tst", { op: "resolve", season: 2027, id, as: "paid" }, x.deps)).status, 200);
  x.answers();
  assert.deepEqual([(await x.line(2027)).difference, paidOf(x, a.id), x.w.rows[0].amount], [0, [a.id], 100_000]);
  assert.equal((await x.send("difference", 15_000, "alpha", 2027)).status, 409);
  assert.deepEqual(x.sent(), [85_000, 15_000]);
});

test("sheet season: refused then tried again is one record, sent once; unanswered, it isn't sent twice", async () => {
  const x = pays(1, 0);
  const a = x.use(2026);
  await x.refused();
  await x.send("pay", 15_000, "alpha", 2026);
  assert.deepEqual([x.w.rows.map((w) => [w.status, w.amount]), paidOf(x, a.id)], [[["failed", 0]], []]);
  x.answers();
  assert.equal((await x.send("pay", 15_000, "alpha", 2026)).status, 200);
  assert.deepEqual([x.w.rows.map((w) => [w.status, w.base, w.amount]), (x.w.rows[0].aliases as string[]).includes("owed:sheet"), x.marks()], [[["paid", 0, 15_000]], true, [`spent:15000:${a.id}`]]);
  assert.equal((await x.send("pay", 15_000, "alpha", 2026)).status, 409);

  const y = pays(1, 0);
  y.use(2026);
  y.w.answer = async () => { throw new Error("timeout"); };
  await y.send("pay", 15_000, "alpha", 2026);
  assert.equal(y.w.rows[0].status, "paying");
  y.answers();
  assert.equal((await y.send("pay", 15_000, "alpha", 2026)).status, 409);
  assert.equal((await y.mark("alpha", 15_000, 2026)).status, 409);
  assert.deepEqual(y.sent(), [15_000]);
});

test("sheet season: a renamed user marked as now playing as their new name is sent it once", async () => {
  const x = pays(1, 0);
  x.use(2026);
  x.w.d = league({ year: 2028 }, [team(1, "AAA", "NewName")]);
  assert.equal((await x.line(2026)).status, "left");
  assert.equal((await postPayouts("tst", { op: "here", season: 2026, key: "alpha", on: true, tag: "newname" }, x.deps)).status, 200);
  assert.deepEqual(pick(await x.line(2026), "payout", "canPay"), [15_000, true]);
  assert.equal((await x.send("pay", 15_000, "alpha", 2026)).status, 200);
  assert.equal((await x.send("pay", 15_000, "alpha", 2026)).status, 409);
  assert.deepEqual([x.sent(), x.w.rows.length], [[15_000], 1]);
});

test("pay: Discord's Pay all pays an ordinary correction and leaves a used one's difference owed", async () => {
  const x = pays(0, 1, { bravo: true });
  x.w.settings = { activityPayoutPosting: true };
  x.w.st.history!["2027"].bravo = [17, 1];
  await x.pay("alpha", 85_000, "pay", 2027);
  await x.pay("bravo", 85_000, "pay", 2027);
  x.use(2027);
  x.w.st.history!["2027"].bravo = [18, 0];
  assert.match((await pressPayAll(x)).reply, /paid 1 \(15,000 Tickets\)/);
  const [alpha, bravo] = (await x.view(2027)).rows;
  assert.deepEqual([alpha.name, alpha.difference, bravo.name, bravo.difference, x.sent()], ["Alpha", 15_000, "Bravo", 0, [85_000, 85_000, 15_000]]);
});

test("pay: Discord's Pay all says who's held back for a use on another row, never that nobody was left", async () => {
  const x = pays(0, 1, { bravo: true });
  x.w.settings = { activityPayoutPosting: true };
  const a = x.use(2027);
  const [button] = ((await x.post(2027)).components as { components: { custom_id: string }[] }[])[0].components;
  await x.pay("bravo", 100_000, "pay", 2027);
  (x.w.rows[0].aliases as string[]).push(`spent:100000:${a.id}`);
  const reply = (await pressPayAll(x, button.custom_id)).reply;
  assert.ok(reply.split("\n").includes("1 held back: check it in the payouts tab."), reply);
  assert.doesNotMatch(reply, /Nobody was left to pay/);
  assert.deepEqual([x.sent(), (await x.view(2027)).rows.map((r) => [r.name, r.heldBack])], [[100_000], [["Alpha", true], ["Bravo", false]]]);
});

test("a row held back for a use on another row offers no streak bonus either: not sent, recorded or typed in", () => {
  const user = (key: string, discordId: string) => ({ key, keys: [key], tags: [key], name: key, teams: [], played: 17, misses: 0, account: { discordId, discordName: key }, unlinked: "", here: "yes", playsAs: [], markedLeft: false }) as unknown as PayUser;
  const paid = (key: string, discordId: string) => ({ id: key, season: 2027, user_key: key, user_name: key, discord_user_id: discordId, aliases: [key], status: "paid", amount: 100_000, pending_amount: null, misses: 0, base: 100_000, per_miss: 15_000, source: "payout" }) as unknown as PayoutRecord;
  // a bonus to send, one that can only be recorded (paid to another account), and one that can't be told
  const users = [user("send", "1"), user("record", "2"), user("typed", "3")];
  const records = [paid("send", "1"), paid("record", "9"), paid("typed", "3")];
  const earned = { known: true as const, bonus: 10_000, seasons: 2, why: "" };
  const streaks = new Map<string, unknown>([["send", earned], ["record", earned], ["typed", { known: false, why: "can't be told" }]]);
  const offers = (elsewhere: boolean) => Object.fromEntries(payoutRows({ users: users.map((u) => ({ ...u, elsewhere })), records, rates: DEFAULT_RATES, streaks: streaks as never, final: false, payable: true, now: 0 })
    .map((r) => [r.key, [r.canTopUp, r.canMarkTopUp, r.canEnterBonus, r.heldBack]]));
  assert.deepEqual(offers(false), { send: [true, false, false, false], record: [false, true, false, false], typed: [false, false, true, false] });
  assert.deepEqual(offers(true), { send: [false, false, false, true], record: [false, false, false, true], typed: [false, false, false, false] });
});

/** Alpha's row by account: without the sheet, it goes by the account's name. */
const alphaRow = async (x: ReturnType<typeof pays>) => (await x.view(2027)).rows.find((r) => r.key === "alpha")!;
/** The past-seasons sheet saved so it can't be read. */
const breakSheet = (x: ReturnType<typeof pays>, sheet: unknown = { seasons: null, rows: [] }) => { x.w.st.admin = { ...x.w.st.admin, sheet: sheet as never }; };

test("a past-seasons sheet that can't be read: the tracked seasons keep the free misses granted for them", async (t) => {
  t.mock.method(console, "error", () => {});
  // one that can't be read at all, and one with a row that can't
  for (const sheet of [undefined, { seasons: ["Season 1"], gamesPerSeason: 17, rows: [{ name: "Alpha", team: "AAA", ea: "Alpha" }] }]) {
    const x = pays(0, 1, { grants: [grant("alpha", 1, 2027)] });
    breakSheet(x, sheet);
    const v = await x.view(2027);
    assert.deepEqual([v.sheetNote, v.freeNote, v.rows.map((r) => [r.key, r.free, r.payout])], [SHEET_UNREAD, SHEET_FREE_UNREAD, [["alpha", 1, 100_000]]]);
    assert.equal((await x.send("pay", 100_000, "alpha", 2027)).status, 200);
  }
});

test("a past-seasons sheet that can't be read: a free miss granted for its seasons is held back, not moved to a later one", async (t) => {
  t.mock.method(console, "error", () => {});
  // it went on 2026's miss
  const x = pays(1, 1, { grants: [grant("alpha", 1, 2026)] });
  assert.deepEqual(pick(await alphaRow(x), "free", "payout"), [0, 85_000]);
  breakSheet(x);
  assert.deepEqual(pick(await alphaRow(x), "free", "payout"), [0, 85_000]);
});

test("a past-seasons sheet that can't be read: one used on a sheet season's miss stays used, and nothing is released or used", async (t) => {
  t.mock.method(console, "error", () => {});
  // used on 2026's miss while 2027 had none; the one counted in 2027 afterwards doesn't get it back
  const x = pays(1, 0, { grants: [grant("alpha", 1, 2027)] });
  x.use(2026);
  x.w.st.history!["2027"].alpha = [17, 1];
  breakSheet(x);
  assert.deepEqual(pick(await alphaRow(x), "free", "payout"), [0, 85_000]);
  x.release();
  assert.equal(x.w.st.admin!.freeSpends![0].released, undefined);
  assert.throws(() => x.use(2027), new RegExp(SPEND_UNREAD.slice(0, 30)));

  // one whose miss was fixed to played waits for the whole picture too
  const y = pays(0, 1);
  y.use(2027);
  y.played2027();
  const whole = y.w.st.admin;
  breakSheet(y);
  y.release();
  assert.equal(y.w.st.admin!.freeSpends![0].released, undefined);
  y.w.st.admin = { ...whole, freeSpends: y.w.st.admin!.freeSpends };
  y.release();
  assert.ok(y.w.st.admin!.freeSpends![0].released);
});

test("the words for a use: the league's amount per miss, and nothing to pay in the final season", () => {
  const st = state([]);
  assert.match(spendEffect(st, 2027, 20_000), /^It adds back that season's pay for the miss \(20,000 Tickets; an admin pays it if the season was already paid\)/);
  assert.match(spendEffect(st, null), /^It adds back that season's pay for the miss \(an admin pays it/);
  assert.match(spendEffect(st, 2027, 0), /^That season's pay is already at 0, so it adds none back\./);
  st.admin = { finalSeason: { year: 2027, at: "", by: "Commish" } };
  assert.match(spendEffect(st, 2027, 15_000), /final season has no payout/);
});

test("what a use adds: the season's own amount once paid, the current one until then, and no more than a floored pay rises", async () => {
  const dearer = { activityPayout: { base: 100_000, perMiss: 20_000 } };
  const adds = (x: ReturnType<typeof pays>, season: number) =>
    spendAdds(x.w.st, x.w.d, x.w.settings, { members: [member(1, "alpha")], records: x.w.rows as never }, { grant: x.w.st.admin!.freeMisses![0].at, person: "alpha" }, season);
  const paid = pays(0, 1);
  await paid.pay("alpha", 85_000, "pay", 2027);
  paid.w.settings = dearer;
  assert.equal(adds(paid, 2027), 15_000);
  const unpaid = pays(0, 1);
  unpaid.w.settings = dearer;
  assert.equal(adds(unpaid, 2027), 20_000);
  // 7 misses are 5,000 below 0: one fewer is worth 10,000, not 15,000; 9 are still at 0 with 8
  assert.deepEqual([adds(pays(0, 7), 2027), adds(pays(0, 9), 2027)], [10_000, 0]);
  // a sheet season has no base pay to be down at 0
  assert.equal(adds(pays(9, 0), 2026), 15_000);
  const sheet = pays(2, 0, { grants: [grant("alpha", 2, 2029)] });
  sheet.w.settings = dearer;
  assert.equal(adds(sheet, 2026), 20_000);
  sheet.w.settings = {};
  sheet.use(2026);
  await sheet.send("pay", 15_000, "alpha", 2026);
  sheet.w.settings = dearer;
  assert.equal(adds(sheet, 2026), 15_000);
  assert.equal(sheet.w.st.admin!.freeSpends!.length, 1, "working it out uses nothing");
});

test("payout floored at 0: a used one adds what the pay really rises by, sent once", async () => {
  const x = pays(0, 7);
  assert.equal((await x.line(2027)).payout, 0);
  x.use(2027);
  assert.equal((await x.line(2027)).payout, 10_000);
  assert.equal((await x.pay("alpha", 10_000, "pay", 2027)).status, 200);
  assert.deepEqual([x.sent(), x.w.rows.map((w) => [w.amount, w.misses])], [[10_000], [[10_000, 6]]]);
});

test("the admin's confirm and /freemiss say the amount that season would add", async () => {
  const x = await inventory();
  x.row().settings = { ...(x.row().settings as object), activityPayout: { base: 100_000, perMiss: 20_000 } };
  x.row().settings_rev = Number(x.row().settings_rev) + 1;
  const asked = (await x.tap(buttons(await x.cmd())[0].custom_id)).message!;
  assert.match(String(asked.content), /\(20,000 Tickets;/);
  assert.match((await activityAdminData(x.slug))!.free.holders[0].open[0].effect, /\(20,000 Tickets;/);
  assert.match(fs.readFileSync("src/app/l/[slug]/admin/activity/ActivityAdmin.tsx", "utf8"), /\(\$\{picked\.year\}\)\? \$\{picked\.effect\}`/);
});

test("the payouts tab leaves a used one's money out of Pay all, and hides it for a sheet season", () => {
  const source = fs.readFileSync("src/components/league/ActivityPayouts.tsx", "utf8");
  assert.match(source, /const due = view\?\.rows\.filter\(\(r\) => r\.canPay && inPayAll\(r\)\)/);
  assert.match(source, /\{!view\.final && !view\.owed && \(/);
});
