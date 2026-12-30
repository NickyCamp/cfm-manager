// Wheel redemptions: every order of the steps (post, assign, flip, use, cancel, the sync passing the use-by week) and each Discord or
// database step failing. The world is wheelWorld.ts: the real adapters over an in-memory client.
import { test } from "node:test";
import assert from "node:assert/strict";
import { COMMANDS } from "../src/lib/discord/commands";
import { wheelChoices, wheelCmd } from "../src/lib/discord/wheelCommands";
import { redeemCmd, type RedeemEnv } from "../src/lib/discord/redeemCommands";
import { redemptionEventChoices, redemptionUpdateCmd } from "../src/lib/discord/redemptionCommands";
import { postEvent, postPick, refreshLiveEvents, wheelTrackerLines } from "../src/lib/discord/redemptionTracker";
import { cancelRedemption, deleteEvent, publishEvent, redeem, unpublishEvent, updateEvent } from "../src/lib/redemptions/actions";
import { redemptionCron } from "../src/lib/redemptions/cron";
import { grantUseDb, loadEvents, loadEventsUses, loadRedemptions, redemptionDb } from "../src/lib/redemptions/db";
import { holdings, memberEvents, storeLink } from "../src/lib/redemptions/holdings";
import { redeemedUses, redemptionLimitErrors } from "../src/lib/redemptions/limitUses";
import { grantUseFor, redemptionSummary, type ActionDeps } from "../src/lib/redemptions/site";
import { loadCalcRedeemed } from "../src/lib/redemptions/calcLoad";
import { redeemedKinds, type CalcGrant, type Redeemed } from "../src/lib/redemptions/calcPlan";
import { DEFAULT_REDEMPTION_CATALOG } from "../src/lib/redemptions/inventory";
import { DEFAULT_CATALOG } from "../src/lib/store/catalogDoc/defaults";
import { seasonAtPost, uncapped, weekPassed } from "../src/lib/redemptions/wheel";
import { assignReward, cleanRewards, createWheel, flipReward, postWheel, updateWheel } from "../src/lib/redemptions/wheelActions";
import { adminWheel, wheelSummary } from "../src/lib/redemptions/wheelSite";
import { wheelDb } from "../src/lib/redemptions/wheelDb";
import type { Catalog } from "../src/lib/store/catalogDoc/types";
import {
  ADMIN, BIG, CFG, fakeClient, interaction, LEAGUE, ME, OTA, roster, SMALL, SPECIAL, SPECIAL_ITEM, SPECIAL_OPTION, specialRow, STEROID, uuid, WHEEL, wheelRow, world, YOU,
} from "./wheelWorld";

const rid = (n: number) => `abcdef0123456789${String(n).padStart(4, "0")}`;
/** The catalog with a season limit of one Steroid and one OTA-XL. */
const limit = (key: string, label: string) => ({ id: key, label, keys: [key], scope: "season" as const, counts: "uses" as const, limit: 1 });
const LIMITED: Catalog = {
  ...DEFAULT_REDEMPTION_CATALOG, limits: [limit("steroid", "Steroid"), limit("ota_xl", "OTA-XL")],
  items: DEFAULT_REDEMPTION_CATALOG.items.map((i) => DEFAULT_CATALOG.items.find((s) => s.key === i.key) ?? i),
};
const held = (w: ReturnType<typeof world>, member = ME) => {
  const pick = w.active(member)!;
  const event = w.tables.redemption_events.find((e) => e.id === pick.event_id)!;
  const option = (event.redemption_options as { id: string; redemption_option_items: { id: string; grant_key: string; label: string; qty: number }[] }[]).find((o) => o.id === pick.option_id)!;
  return holdings({ id: String(pick.id), status: "active", ...(pick.flip ? { flip: pick.flip as never } : {}) },
    option.redemption_option_items.map((i) => ({ id: i.id, grantKey: i.grant_key, label: i.label, qty: i.qty, special: null })),
    w.tables.redemption_uses.map((u) => ({ redemptionId: String(u.redemption_id), optionItemId: String(u.option_item_id), qty: Number(u.qty), status: u.status as never, usedAt: String(u.used_at) })),
    event.use_by as string | null, w.now());
};
const line = (w: ReturnType<typeof world>, member = ME) => { const [h] = held(w, member); return [h.granted, h.used, h.left, h.expired]; };
const usedOk = async (w: ReturnType<typeof world>, over = {}) => { const r = await w.use(over); assert.ok(r.ok, r.ok ? "" : r.error); return r.messageId; };
const passWeek = async (w: ReturnType<typeof world>, week = 10) => { w.state.season = { year: 2027, stage: 1, week }; await w.cron(); };

// ---------- the orders ----------

test("O1 a draft wheel: nothing can be assigned and it is offered nowhere in Discord", async () => {
  const w = world({ posted: false });
  assert.match(await w.run("wheelassign", { user: ME, wheel: WHEEL, reward: BIG }), /isn't posted yet/);
  assert.match(await w.assign(), /No wheel is posted/);
  assert.deepEqual(await wheelChoices(LEAGUE, interaction("wheelassign", { wheel: "" }, "wheel"), w.cmdDeps), []);
  assert.deepEqual(await wheelChoices(LEAGUE, interaction("wheelassign", { wheel: WHEEL, reward: "" }, "reward"), w.cmdDeps), []);
  assert.equal(w.picks().length, 0);
});

test("O2 post, assign, use: the tracker goes up on post, then says who got what and that it was used; no info post", async () => {
  const w = world({ posted: false });
  const posted = await w.post();
  assert.ok(posted.ok);
  assert.match(w.tracker(), /Spin Night.*wheel rewards \(0\)[\s\S]*Week 10 \(2027 season\)[\s\S]*Nobody has a reward yet/);
  const said = await w.assign();
  assert.match(said, /Gave <@100000000000000001> \*\*Jackpot\*\* \(roll 1-10\).*2 × Steroid.*Week 10/);
  assert.match(w.tracker(), /<@100000000000000001> · \*\*Jackpot\*\* \(roll 1-10\) · not flipped · not used · Steroid: 0 used, 2 left/);
  assert.match(w.logLines()[0], /gave <@100000000000000001> \*\*Jackpot\*\* \(roll 1-10\) from \*\*Spin Night\*\*/);
  const id = await usedOk(w);
  await (await import("../src/lib/discord/redemptionTracker")).postUse(LEAGUE, id, w.posts);
  assert.match(w.tracker(), /· used · Steroid: 1 used, 1 left/);
  assert.equal(w.discord.inChannel("C-info").length, 0);
  assert.equal(w.discord.inChannel("C-track").length, 1, "one post, edited");
});

test("O3 assign, double, use: twice the items", async () => {
  const w = world();
  await w.assign();
  assert.match(await w.double(), /Doubled .*4 × Steroid/);
  assert.deepEqual(line(w), [4, 0, 4, false]);
  for (let n = 0; n < 4; n++) await usedOk(w);
  const fifth = await w.use();
  assert.ok(!fifth.ok && /used all/.test(fifth.error));
  await postEvent(LEAGUE, WHEEL, w.posts);
  assert.match(w.tracker(), /doubled · used · Steroid: 4 used, 0 left/);
  assert.match(w.logLines().at(-1)!, /was doubled/);
});

test("O4 assign, bust: nothing left and nothing can be used", async () => {
  const w = world();
  await w.assign();
  assert.match(await w.bust(), /Wiped/);
  assert.deepEqual(line(w), [0, 0, 0, false]);
  const r = await w.use();
  assert.ok(!r.ok && /wiped by the coin flip/.test(r.error));
  assert.equal(w.tables.redemption_uses.length, 0);
  assert.match(w.tracker(), /Jackpot\*\* \(roll 1-10\) · busted: wiped/);
  assert.match(w.logLines().at(-1)!, /was wiped: bust/);
});

test("O5 assign, use, then double or bust: refused, the reward stays as it was", async () => {
  const w = world();
  await w.assign();
  await usedOk(w);
  assert.match(await w.double(), /already been used, so it can't be flipped/);
  assert.match(await w.bust(), /already been used/);
  assert.equal(w.active()!.flip, null);
  assert.deepEqual(line(w), [2, 1, 1, false]);
});

test("O6 a cancelled or refunded use still counts as used for the flip", async () => {
  const w = world();
  await w.assign();
  const id = await usedOk(w);
  assert.equal((await w.cancelUse(id)).ok, true);
  assert.deepEqual(line(w), [2, 0, 2, false]);
  assert.match(await w.double(), /already been used/);
  w.tables.redemption_uses[0].status = "refunded";
  assert.match(await w.bust(), /already been used/);
  assert.equal(w.active()!.flip, null);
  await postEvent(LEAGUE, WHEEL, w.posts);
  assert.match(w.tracker(), /not flipped · not used \(a use was cancelled or refunded\)/);
});

test("O7 one flip only, whichever side came first", async () => {
  for (const [first, then] of [["wheeldouble", "wheelbust"], ["wheelbust", "wheeldouble"], ["wheeldouble", "wheeldouble"]]) {
    const w = world();
    await w.assign();
    await w.run(first, { user: ME });
    const flip = w.active()!.flip;
    assert.match(await w.run(then, { user: ME }), /already (doubled|busted)\. There's one coin flip/);
    assert.equal(w.active()!.flip, flip);
    assert.equal(w.logLines().length, 2, "no second flip line");
  }
});

test("O8 a flip with no reward is refused", async () => {
  const w = world();
  assert.match(await w.double(), /don't have a reward from Spin Night/);
  assert.match(await w.bust(), /don't have a reward/);
});

test("O9 a second assign is refused and names what they have", async () => {
  const w = world();
  await w.assign();
  assert.match(await w.assign(ME, { reward: SMALL }), /already have Jackpot from Spin Night\. Cancel it on the site/);
  assert.equal(w.picks().length, 1);
  assert.match(await w.assign(YOU, { reward: SMALL }), /Gave/);
});

test("O10 cancel, then assign again: a fresh reward, the old flip and uses don't follow it", async () => {
  const w = world();
  await w.assign();
  await w.double();
  assert.equal((await w.cancel()).ok, true);
  assert.match(w.logLines().at(-1)!, /cancelled <@100000000000000001>'s wheel reward \*\*Jackpot\*\* from \*\*Spin Night\*\*/);
  assert.match(w.tracker(), /wheel rewards \(0\)/);
  await w.assign();
  assert.equal(w.active()!.flip, null);
  assert.deepEqual(line(w), [2, 0, 2, false]);
  assert.match(await w.double(), /Doubled/);
});

test("O11 bust, cancel, assign again", async () => {
  const w = world();
  await w.assign();
  await w.bust();
  assert.match(await w.assign(), /already have/);
  assert.equal((await w.cancel()).ok, true);
  assert.match(await w.assign(), /Gave/);
  assert.deepEqual(line(w), [2, 0, 2, false]);
});

test("O12 a reward with a use can't be cancelled until the use is", async () => {
  const w = world();
  await w.assign();
  const id = await usedOk(w);
  const refused = await w.cancel();
  assert.ok(!refused.ok && refused.code === "has_uses");
  await w.cancelUse(id);
  assert.equal((await w.cancel()).ok, true);
});

test("O13 the sync passes the week before anyone is assigned: the use-by is stamped and assigning is refused", async () => {
  const w = world();
  await passWeek(w, 9); // Week 10 is week index 9: still being played
  assert.equal(w.event().use_by, null);
  await passWeek(w, 10);
  assert.equal(w.event().use_by, w.now().toISOString());
  assert.match(await w.assign(), /use-by \(the advance out of Week 10\) has passed/);
  assert.equal(w.picks().length, 0);
});

test("O14 assigned, then the week passes before the flip: no flip either way, nothing posted, and the items are expired", async () => {
  const w = world();
  await w.assign();
  await passWeek(w);
  assert.deepEqual(line(w), [2, 0, 2, true]);
  const calls = w.discord.calls.length;
  for (const said of [await w.double(), await w.bust()]) assert.match(said, /use-by \(the advance out of Week 10\) has passed, so there's no coin flip any more\. Nothing was changed/);
  assert.equal(w.active()!.flip, null);
  assert.equal(w.discord.calls.length, calls);
  assert.deepEqual(line(w), [2, 0, 2, true]);
  const r = await w.use();
  assert.ok(!r.ok && r.code === "expired");
  // and it stays closed: an admin can't move the week later
  const moved = await w.edit(12);
  assert.ok(!moved.ok && moved.code === "locked");
  assert.match(await w.double(), /has passed/);
});

test("O15 doubled, then the week passes: the doubled items expire", async () => {
  const w = world();
  await w.assign();
  await w.double();
  await passWeek(w);
  assert.deepEqual(line(w), [4, 0, 4, true]);
  assert.match(w.tracker(), /has passed[\s\S]*doubled · not used · Steroid: 0 used, 4 expired/);
  // the use-by is what it answers, even for a reward already flipped
  assert.match(await w.bust(), /has passed, so there's no coin flip any more/);
  assert.equal(w.active()!.flip, "doubled");
});

test("O16 used, then the week passes: the rest expires, and a use refunded afterwards comes back", async () => {
  const w = world();
  await w.assign();
  await usedOk(w);
  w.clock.at = new Date("2026-12-10T18:00:00.000Z");
  await passWeek(w);
  assert.deepEqual(line(w), [2, 1, 1, true]);
  w.clock.at = new Date("2026-12-11T12:00:00.000Z");
  Object.assign(w.tables.redemption_uses[0], { status: "refunded", applied_at: w.now().toISOString() });
  const [back] = holdings({ id: String(w.active()!.id), status: "active" }, [{ id: STEROID, grantKey: "steroid", label: "Steroid", qty: 2, special: null }],
    [{ redemptionId: String(w.active()!.id), optionItemId: STEROID, qty: 1, status: "refunded", usedAt: String(w.tables.redemption_uses[0].used_at), refundedAt: w.now().toISOString() }], w.event().use_by as string, w.now());
  assert.deepEqual([back.left, back.returned, back.expired], [1, true, false]);
  // and a use of it goes through: the league is still past the week, but the stamped date is what a refund is measured against
  Object.assign(w.tables.redemption_uses[0], { refunded_at: w.now().toISOString() });
  w.clock.at = new Date("2026-12-11T13:00:00.000Z");
  await usedOk(w);
});

test("O17 posting a wheel whose week has already passed is refused, and nothing is posted", async () => {
  const w = world({ posted: false, season: { year: 2027, stage: 1, week: 10 } });
  const r = await w.post();
  assert.ok(!r.ok && /already in Week 11, past the end of Week 10/.test(r.error));
  assert.equal(w.event().published_at, null);
  assert.equal(w.discord.calls.length, 0);
  w.state.season = { year: 2027, stage: 1, week: 9 };
  assert.ok((await w.post()).ok, "during Week 10 it can still be posted");
});

test("O18 posted in the playoffs or the offseason: it runs to next season's week, and this offseason doesn't expire it", async () => {
  for (const season of [{ year: 2027, stage: 1, week: 19 }, { year: 2027, stage: 2, week: 2 }]) {
    const w = world({ posted: false, season });
    const r = await w.post();
    assert.ok(r.ok && r.season === 2028 && r.nextSeason);
    for (const at of [season, { year: 2027, stage: 2, week: 5 }, { year: 2028, stage: 0, week: 0 }, { year: 2028, stage: 1, week: 9 }]) {
      w.state.season = at;
      await w.cron();
      assert.equal(w.event().use_by, null, JSON.stringify(at));
    }
    w.state.season = { year: 2028, stage: 1, week: 10 };
    await w.cron();
    assert.ok(w.event().use_by);
  }
  assert.deepEqual(seasonAtPost({ year: 2027, stage: 0, week: 0 }, 4), { season: 2027 });
  assert.equal(weekPassed({ year: 2027, stage: 2, week: 0 }, 2027, 18), true);
  assert.equal(weekPassed({ year: 2027, stage: 1, week: 17 }, 2027, 18), false);
  assert.equal(weekPassed({ year: 2027, stage: 1, week: 18 }, 2027, 18), true);
});

test("O19 a sync that arrives late stamps on first sight; unreadable data stamps nothing and is logged", async () => {
  const w = world();
  w.state.data = "none";
  await w.cron();
  w.state.data = "throw";
  await w.cron();
  assert.equal(w.event().use_by, null);
  assert.ok(w.logs.some((l) => /league data couldn't be read/.test(l)) && w.logs.some((l) => /wheel weeks of test failed: storage is down/.test(l)));
  w.state.data = "ok";
  w.state.season = { year: 2028, stage: 1, week: 0 }; // nothing was synced for a season
  assert.match(String((await w.cron())["redemption wheels"]), /1 wheel/);
  const stamped = w.event().use_by;
  w.clock.at = new Date("2026-12-12T12:00:00.000Z");
  await w.cron();
  assert.equal(w.event().use_by, stamped, "stamped once");
});

const pull = (w: ReturnType<typeof world>) => unpublishEvent(w.rdb, { eventId: WHEEL }, w.season);
const CLOSED = /use-by \(the advance out of Week 10\) has passed.*A passed wheel stays closed: make a new one\./;

test("O20 a passed wheel can't go back to draft, stamped or not, so it can't be posted into next season", async () => {
  const w = world();
  w.state.season = { year: 2027, stage: 1, week: 10 }; // past the week, not stamped yet
  const early = await pull(w);
  assert.ok(!early.ok && early.code === "locked" && CLOSED.test(early.error), JSON.stringify(early));
  w.state.data = "none";
  const unread = await pull(w);
  assert.ok(!unread.ok && unread.code === "unavailable" && /whether Week 10 has passed\. Nothing was changed/.test(unread.error));
  const blind = await unpublishEvent(w.rdb, { eventId: WHEEL }); // no way to read the league: refused too
  assert.ok(!blind.ok && blind.code === "unavailable");
  w.state.data = "ok";
  await passWeek(w);
  w.state.data = "none"; // the stamp says it, whatever can be read
  const late = await pull(w);
  assert.ok(!late.ok && late.code === "locked" && CLOSED.test(late.error));
  assert.equal(w.event().published_at, "2026-12-02T00:00:00.000Z");
});

test("O20b back to draft before the week passes and posted again: still allowed, on the same week and season", async () => {
  const w = world();
  assert.ok((await pull(w)).ok);
  await postEvent(LEAGUE, WHEEL, w.posts);
  assert.equal(w.discord.inChannel("C-track").length, 0, "a draft's tracker comes down");
  assert.ok((await w.post()).ok);
  assert.deepEqual([w.event().use_by, w.event().use_by_season], [null, 2027]);
});

test("O20c pulled back before the week passed, then it passes: no week edit and no post before any stamp", async () => {
  const w = world();
  assert.ok((await pull(w)).ok);
  w.state.season = { year: 2027, stage: 1, week: 10 };
  await w.cron();
  assert.equal(w.event().use_by, null, "the cron leaves drafts alone");
  const moved = await w.edit(12);
  assert.ok(!moved.ok && moved.code === "locked" && /can't change\. Nothing was saved\. Make a new wheel instead/.test(moved.error), JSON.stringify(moved));
  const posted = await w.post();
  assert.ok(!posted.ok && /can't be posted again\. Nothing was posted\. A passed wheel stays closed: make a new one\./.test(posted.error), JSON.stringify(posted));
  assert.deepEqual([...weekOf(w), w.event().published_at], [10, 2027, null]);
  assert.ok((await w.edit(10, "Renamed")).ok, "the title still saves");
  w.state.data = "none";
  const unread = await w.edit(12);
  assert.ok(!unread.ok && unread.code === "unavailable");
});

test("O20d a draft that was posted before takes a new week as a posted wheel does", async () => {
  const w = world();
  assert.ok((await pull(w)).ok);
  const past = await w.edit(2); // the league is in Week 4
  assert.ok(!past.ok && /already in Week 4, past the end of Week 2/.test(past.error));
  assert.ok((await w.edit(12)).ok);
  assert.deepEqual(weekOf(w), [12, 2027]);
  w.state.season = { year: 2027, stage: 1, week: 10 };
  assert.ok((await w.post()).ok, "Week 10 is no longer its week");
  assert.deepEqual([w.event().use_by, w.event().use_by_season], [null, 2027]);
});

test("O20e a stamped wheel left in draft is never posted again, in the offseason either", async () => {
  const w = world();
  await passWeek(w);
  const stamped = w.event().use_by;
  w.event().published_at = null; // as a stamp landing while it was put back to draft would leave it
  w.state.season = { year: 2027, stage: 2, week: 1 };
  const r = await w.post();
  assert.ok(!r.ok && r.code === "expired" && /can't be posted again/.test(r.error), JSON.stringify(r));
  w.state.data = "none";
  assert.equal((await w.post()).ok, false);
  // and the write itself refuses it, for a stamp that lands after the check
  assert.equal(await w.db.publishWheel(WHEEL, ADMIN, w.now().toISOString(), 2028, 10), false);
  assert.deepEqual([w.event().published_at, w.event().use_by], [null, stamped]);
});

test("O21 once someone has a reward, the wheel can't be deleted or put back to draft", async () => {
  const w = world();
  await w.assign();
  await w.cancel();
  const back = await pull(w);
  assert.ok(!back.ok && /given a reward from this wheel, so it can't go back to a draft/.test(back.error));
  const del = await deleteEvent(w.rdb, { eventId: WHEEL });
  assert.ok(!del.ok && del.code === "locked");
  assert.match(del.error, /Spin Night has been posted or redeemed, so it can't be deleted/);
  assert.ok(w.tables.redemption_events.some((e) => e.id === WHEEL));
});

test("O22 the week moved before it passed goes by the new week, and after the stamp it can't move", async () => {
  const w = world();
  await w.assign();
  assert.ok((await w.edit(12)).ok);
  await passWeek(w);
  assert.equal(w.event().use_by, null);
  assert.equal(line(w)[3], false);
  await passWeek(w, 12);
  assert.ok(w.event().use_by);
  const stamped = w.event().use_by;
  for (const week of [14, 11]) {
    const r = await w.edit(week);
    assert.ok(!r.ok && r.code === "locked");
    assert.match(r.error, /use-by \(the advance out of Week 12\) has passed, so its week can't change\. Nothing was saved\. Make a new wheel instead/);
  }
  assert.deepEqual([...weekOf(w), w.event().use_by], [12, 2027, stamped]);
  // the title alone still saves, and keeps the date
  assert.ok((await w.edit(12, "Renamed")).ok);
  assert.deepEqual([w.event().title, w.event().use_by], ["Renamed", stamped]);
});

test("O22b a stamp for a week an admin has just moved writes nothing", async () => {
  const w = world();
  const { stampWheel } = await import("../src/lib/redemptions/wheelDb");
  w.event().use_by_week = 12;
  assert.equal(await stampWheel({ leagueId: LEAGUE, eventId: WHEEL, week: 10, season: 2027 }, w.now(), w.client), false);
  w.event().use_by_week = 10;
  w.event().use_by_season = 2028;
  assert.equal(await stampWheel({ leagueId: LEAGUE, eventId: WHEEL, week: 10, season: 2027 }, w.now(), w.client), false);
  w.event().use_by_season = 2027;
  assert.equal(await stampWheel({ leagueId: LEAGUE, eventId: WHEEL, week: 10, season: 2027 }, w.now(), w.client), true);
  w.clock.at = new Date("2026-12-12T12:00:00.000Z");
  assert.equal(await stampWheel({ leagueId: LEAGUE, eventId: WHEEL, week: 10, season: 2027 }, w.now(), w.client), false);
});

test("O23 a member who left their team keeps the reward and can use nothing; the tracker still lists it and an admin can cancel", async () => {
  const w = world();
  await w.assign();
  const r = await w.use({ roster: new Map() });
  assert.equal(r.ok, false);
  assert.equal(w.tables.redemption_uses.length, 0);
  await postEvent(LEAGUE, WHEEL, w.posts);
  assert.match(w.tracker(), /100000000000000001/);
  assert.equal((await w.cancel()).ok, true);
});

test("O23b a member who hasn't linked Discord can be given a reward, and the admin is told", async () => {
  const w = world();
  w.cmdDeps.linked = async () => false;
  assert.match(await w.assign(), /Gave[\s\S]*need \/connect/);
});

test("O24 double and bust at the same moment: exactly one is recorded", async () => {
  const w = world();
  await w.assign();
  const [a, b] = await Promise.all([w.double(), w.bust()]);
  const won = [a, b].filter((r) => /^(🪙|💥)/u.test(r));
  assert.equal(won.length, 1, `${a} | ${b}`);
  assert.match([a, b].find((r) => !won.includes(r))!, /request going through|already/);
  assert.equal(w.active()!.flip, a === won[0] ? "doubled" : "busted");
  assert.equal(w.logLines().length, 2);
});

test("O24b even with the lock lost (expired), the one conditional update lets only one side be recorded", async () => {
  const w = world();
  await w.assign();
  const open = { ...w.db, lock: async () => "ok" as const, unlock: async () => {} };
  const flip = (side: "doubled" | "busted") => flipReward(open, w.now(), { eventId: WHEEL, discordId: ME, flip: side, by: ADMIN, requestId: rid(1), season: w.season });
  const [a, b] = await Promise.all([flip("doubled"), flip("busted")]);
  assert.equal([a, b].filter((r) => r.ok).length, 1);
  const lost = [a, b].find((r) => !r.ok)!;
  assert.ok(!lost.ok && /already (doubled|busted)/.test(lost.error));
  assert.equal(w.active()!.flip, a.ok ? "doubled" : "busted");
});

/** A promise and its release, to hold one request in the middle. */
function gate() { let open!: () => void; const wait = new Promise<void>((r) => { open = r; }); return { wait, open }; }

test("O25 assign while a cancel is going through: told to try again, then it works", async () => {
  const w = world();
  await w.assign();
  const g = gate(), at = gate();
  const slow = { ...w.rdb, usesOf: async (id: string) => { at.open(); await g.wait; return w.rdb.usesOf(id); } };
  const cancelling = cancelRedemption(slow, w.now(), { redemptionId: w.active()!.id, by: ADMIN, requestId: rid(2) });
  await at.wait;
  // the gate is opened whatever happens, or a failure here would leave the cancel waiting for ever
  const during = await w.assign().finally(g.open);
  assert.match(during, /request going through/);
  assert.equal((await cancelling).ok, true);
  assert.match(await w.assign(), /Gave/);
  assert.equal(w.picks().filter((p) => p.status === "active").length, 1);
});

test("O26 a flip while a use is going through is refused, so nothing is both used and flipped", async () => {
  const w = world();
  await w.assign();
  const g = gate(), at = gate();
  const addUse = w.useDb.addUse.bind(w.useDb);
  w.useDb.addUse = async (row) => { at.open(); await g.wait; return addUse(row); };
  const using = w.use();
  await at.wait;
  // the gate is opened whatever happens: uses are queued per member, so one left waiting would hang every test after it
  const during = await w.double().finally(g.open);
  assert.match(during, /request going through/);
  assert.ok((await using).ok);
  assert.match(await w.double(), /already been used/);
  assert.equal(w.active()!.flip, null);
});

test("O7b a flipped reward that has since been used still answers that it was flipped", async () => {
  const w = world();
  await w.assign();
  await w.double();
  await usedOk(w);
  assert.match(await w.bust(), /already doubled\. There's one coin flip/);
});

// ---------- Special paths refuse a wheel ----------

test("O27 no pick path takes a wheel: the site, /redeem, publish, edit and /redemptionupdate", async () => {
  const w = world();
  const picked = await redeem(w.rdb, w.now(), { discordId: ME, eventId: WHEEL, optionId: BIG });
  assert.ok(!picked.ok && /nothing to pick/.test(picked.error));
  // the database refuses it too
  assert.equal(await w.rdb.addRedemption({ eventId: WHEEL, discordId: ME, optionId: BIG }), "hidden");
  const draft = world({ posted: false });
  const published = await publishEvent(draft.rdb, draft.now(), { eventId: WHEEL, by: ADMIN });
  assert.ok(!published.ok && /Wheels page/.test(published.error));
  const edited = await updateEvent(draft.rdb, WHEEL, { title: "Holiday", opensAt: "2026-12-20T00:00:00Z", closesAt: "2026-12-21T00:00:00Z", options: [] }, ADMIN);
  assert.ok(!edited.ok && /Wheels page/.test(edited.error));
  const cmd = await redemptionUpdateCmd(LEAGUE, { eventId: WHEEL, by: ADMIN }, { db: async () => draft.rdb, live: async (l) => refreshLiveEvents(l, draft.posts), now: draft.now });
  assert.match(cmd, /Wheels page/);
  assert.equal(draft.event().published_at, null);
  const box = await redemptionEventChoices({}, LEAGUE, "", { isAdmin: async () => true, events: () => loadEvents(LEAGUE, {}, draft.client) });
  assert.deepEqual(box, []);
});

test("O27b /redeem: a member never sees a wheel to pick from, and holding a reward shows it with its words", async () => {
  const w = world();
  const env = {
    port: {
      who: async () => ({ ok: true, who: { leagueId: LEAGUE, discordId: ME, userId: "u" } }),
      data: async () => ({ events: await loadEvents(LEAGUE, { publishedOnly: true }, w.client), picks: await loadRedemptions(LEAGUE, ME, w.client), uses: [] }),
      waiting: async () => [],
    },
    slugFor: async () => "test", now: w.now, base: "https://example.test", newId: () => rid(1),
  } as unknown as RedeemEnv;
  const events = await loadEvents(LEAGUE, { publishedOnly: true }, w.client);
  assert.deepEqual(memberEvents(events, [], [], w.now()), []);
  // a wheel made a moment ago by a database clock a little ahead is not "picking opens soon"
  const ahead = new Date(w.now().getTime() + 5000).toISOString();
  assert.deepEqual(memberEvents(events.map((e) => ({ ...e, opensAt: ahead, closesAt: ahead })), [], [], w.now()), []);
  assert.equal(storeLink(events, [], [], w.now()), null);
  const say = async (sub: string, options: unknown[] = []) => JSON.stringify(await redeemCmd({ guild_id: CFG.guildId, member: { user: { id: ME } }, data: { name: "redeem", options: [{ type: 1, name: sub, options }] } } as never, "test", env));
  assert.match(await say("pick", [{ name: "event", value: WHEEL }]), /Pick an event from the list|nothing to pick/);
  await w.assign();
  await w.double();
  const mine = await say("mine");
  assert.match(mine, /your wheel reward: \*\*Jackpot\*\* \(doubled\)/);
  assert.match(mine, /Use by the advance out of Week 10/);
  assert.doesNotMatch(mine, /you picked/);
  assert.match(await say("pick", [{ name: "event", value: WHEEL }]), /nothing to pick/);
});

test("O27c the admin's Special lists leave wheels out", async () => {
  const w = world({ events: [specialRow(), wheelRow({ published_at: "2026-12-02T00:00:00.000Z" })] });
  const s = await redemptionSummary(LEAGUE, w.client as never);
  assert.ok("events" in s);
  assert.deepEqual(s.events.map((e) => e.title), ["Draft Day"]);
});

test("O27d a Special pick still posts and logs as before, with an info post", async () => {
  const w = world({ events: [specialRow(), wheelRow({ published_at: "2026-12-02T00:00:00.000Z" })] });
  assert.ok((await redeem(w.rdb, w.now(), { discordId: ME, eventId: SPECIAL, optionId: SPECIAL_OPTION })).ok);
  await postPick(LEAGUE, SPECIAL, ME, w.posts);
  await postEvent(LEAGUE, SPECIAL, w.posts);
  assert.match(w.logLines()[0], /picked \*\*Option A\*\* in \*\*Draft Day\*\*/);
  assert.equal(w.discord.inChannel("C-info").length, 1);
  const r = await w.use({ eventId: SPECIAL, optionItemId: SPECIAL_ITEM });
  assert.ok(r.ok);
  assert.equal("wheel" in (w.tables.redemption_uses[0].details as object), false);
});

// ---------- before the migration ----------

test("O28 without migration 0037: special events and picks read as before, no wheel is found, saving one says it isn't switched on", async () => {
  const w = world({ events: [specialRow()] });
  w.fault.now = (table, _op, cols) => (/use_by_week|roll_min|flip|kind/.test(cols) ? { code: "42703", message: "column does not exist" }
    : table === "redemption_save_wheel" ? { code: "PGRST202", message: "no function" } : null);
  // the picks read first, before anything has found the columns missing
  assert.deepEqual(await loadRedemptions(LEAGUE, ME, w.client), []);
  assert.deepEqual((await loadEvents(LEAGUE, {}, w.client)).map((e) => [e.title, e.kind]), [["Draft Day", undefined]]);
  assert.ok((await redeem(w.rdb, w.now(), { discordId: ME, eventId: SPECIAL, optionId: SPECIAL_OPTION })).ok);
  assert.equal((await loadRedemptions(LEAGUE, ME, w.client)).length, 1);
  assert.equal((await redemptionDb(LEAGUE, w.client).activeRedemption(SPECIAL, ME))!.status, "active");
  assert.deepEqual(await w.cron(), {});
  assert.ok(!w.logs.some((l) => /failed/.test(l)), w.logs.join("\n"));
  await assert.rejects(() => createWheel(w.db, { title: "Spin", useByWeek: 3, options: [{ label: "A", rollMin: 1, items: [{ grantKey: "steroid", qty: 1 }] }] }, ADMIN), /aren't switched on|isn't switched on|not switched on/i);
});

test("O28b a failed read is never taken for a special event or an unflipped reward", async () => {
  const w = world();
  await w.assign();
  await w.bust();
  const fresh = fakeClient(w.tables, { now: (table, op, cols) => (/flip|use_by_week/.test(cols) && op === "select" ? { code: "57014", message: "timeout" } : null) }, w.now);
  await assert.rejects(() => loadEvents(LEAGUE, {}, fresh), /Couldn't read/);
  await assert.rejects(() => loadRedemptions(LEAGUE, ME, fresh), /Couldn't read/);
  await assert.rejects(() => wheelDb(LEAGUE, fresh).activeRedemption(WHEEL, ME), /Couldn't read/);
  await assert.rejects(() => grantUseDb(LEAGUE, fresh).event(WHEEL), /Couldn't read/);
});

test("O29 the wheel's cron step failing stops none of the other jobs", async () => {
  const w = world({ events: [specialRow({ closes_at: "2026-12-02T00:00:00.000Z" }), wheelRow({ published_at: "2026-12-02T00:00:00.000Z", use_by_season: 2027 })] });
  await postEvent(LEAGUE, SPECIAL, w.posts);
  w.fault.now = (table, op, cols) => (table === "redemption_events" && cols.startsWith("id, league_id, use_by_week") ? { code: "57014", message: "timeout" } : null);
  const out = await w.cron();
  assert.ok(w.logs.some((l) => /redemption wheel weeks failed/.test(l)), w.logs.join("\n"));
  assert.match(String(out["redemption dates"]), /past the close/);
});

test("O29b the wheel step stops at its deadline", async () => {
  const w = world();
  w.state.season = { year: 2027, stage: 1, week: 10 };
  await redemptionCron({ deadline: w.now().getTime() }, w.cronDeps);
  assert.equal(w.event().use_by, null);
});

// ---------- no caps, no limits ----------

test("O30 a wheel reward's use ignores limits and season caps, and doesn't count against a Special one", async () => {
  const w = world();
  await w.assign();
  await w.assign(YOU, { reward: SMALL });
  const starts = ["2026-12-01T00:00:00.000Z"];
  for (let n = 0; n < 2; n++) await usedOk(w, { catalog: LIMITED, starts });
  assert.equal((w.tables.redemption_uses[0].details as { wheel?: boolean }).wheel, true);
  // WR's CAT is 98: past season 1's cap, and more on one rating than a Special OTA-XL allows
  const ota = await w.use({ discordId: YOU, optionItemId: OTA, choice: undefined, players: [{ id: 1, add: { CAT: 1 } }], catalog: LIMITED, starts });
  assert.ok(ota.ok, ota.ok ? "" : ota.error);
  const effect = (w.tables.redemption_uses.at(-1)!.details as { effect?: { seasonCap?: boolean; perAttribute?: number | null } }).effect!;
  assert.deepEqual([effect.seasonCap, effect.perAttribute], [false, null]);
  const rows = w.tables.redemption_uses.map((u) => ({ discord_user_id: String(u.discord_user_id), grant_key: String(u.grant_key), item_key: String(u.item_key), raw_name: String(u.raw_name), qty: 1, used_at: String(u.used_at), details: u.details as never }));
  assert.deepEqual(redeemedUses(rows), []);
  assert.deepEqual(redemptionLimitErrors(starts, w.now(), redeemedUses(rows), [{ keys: ["steroid"], qty: 1 }], LIMITED), []);
});

test("O30b the calculator: a wheel line isn't held to the redemption limits and says so", () => {
  const u = uncapped(LIMITED);
  assert.deepEqual(u.limits, []);
  const grant = (over: Partial<CalcGrant>): CalcGrant => ({ eventId: "e", optionItemId: "o", grantKey: "ota_xl", label: "OTA-XL", event: "Spin", useBy: null, left: 3, ...over });
  const r = (items: CalcGrant[]): Redeemed => ({ ok: true, items, catalog: LIMITED, uses: [], starts: ["2026-12-01T00:00:00.000Z"], now: "2026-12-10T00:00:00.000Z", devWaiting: false });
  const count = (items: CalcGrant[]) => Object.values(redeemedKinds(r(items), "WR", DEFAULT_REDEMPTION_CATALOG)!.held);
  assert.deepEqual(count([grant({})]), [1]);
  assert.deepEqual(count([grant({ wheel: true, week: 10 })]), [3]);
});

test("O30c /redeem use on a wheel item previews it with no caps, and the calculator is told it is a wheel's", async () => {
  const w = world();
  await w.assign(ME, { reward: SMALL });
  const env = {
    port: {
      who: async () => ({ ok: true, who: { leagueId: LEAGUE, discordId: ME, userId: "u" } }),
      data: async () => ({ events: await loadEvents(LEAGUE, { publishedOnly: true }, w.client), picks: await loadRedemptions(LEAGUE, ME, w.client), uses: [] }),
      team: async () => ({ team: { id: 1, abbr: "AAA", name: "A" }, players: [...roster().values()] }),
      catalog: async () => LIMITED,
      useContext: async () => ({ pending: [], applied: [], uses: [], starts: ["2026-12-01T00:00:00.000Z"] }),
    },
    slugFor: async () => "test", now: w.now, base: "https://example.test", newId: () => rid(1),
  } as unknown as RedeemEnv;
  const options = [{ name: "item", value: OTA }, { name: "player", value: "1" }, { name: "ratings", value: "CAT+1" }];
  const said = JSON.stringify(await redeemCmd({ guild_id: CFG.guildId, member: { user: { id: ME } }, data: { name: "redeem", options: [{ type: 1, name: "use", options }] } } as never, "test", env));
  assert.match(said, /Use \*\*OTA-XL\*\*/);
  assert.doesNotMatch(said, /❌/);
  const calc = await loadCalcRedeemed(LEAGUE, ME, { playerId: 1, starts: [], now: w.now() }, w.client as never);
  assert.ok(calc.ok, calc.ok ? "" : calc.error);
  assert.deepEqual(calc.items.map((i) => [i.label, i.wheel, i.week]), [["OTA-XL", true, 10]]);
});

// ---------- rewards and rolls ----------

test("O31 roll numbers: ranges can't overlap; the roll typed must be covered and match the reward picked", async () => {
  const reward = (label: string, rollMin: unknown, rollMax?: unknown) => ({ label, rollMin, rollMax, items: [{ grantKey: "steroid", qty: 1 }] });
  const errors = (list: unknown[]) => { const r = cleanRewards(list); return r.ok ? [] : r.errors; };
  assert.deepEqual(errors([reward("A", 1, 10), reward("B", 11), reward("C", "20", "30")]), []);
  assert.match(errors([reward("A", 1, 10), reward("B", 10, 12)])[0], /share roll numbers/);
  assert.match(errors([reward("A", 1, 50), reward("B", 2, 3), reward("C", 40, 45)]).join(" "), /"A" \(1-50\) and "C"/);
  assert.match(errors([reward("A", 5, 1)])[0], /roll numbers/);
  assert.match(errors([reward("A", "")])[0], /roll numbers/);
  assert.match(errors([reward("A", 1), reward("a", 2)])[0], /called/);
  assert.match(errors([])[0], /at least one reward/);
  assert.match(errors(Array.from({ length: 26 }, (_, i) => reward(`R${i}`, i)))[0], /25 rewards/);

  const w = world();
  assert.match(await w.assign(ME, {}), /Pick the reward, or type/);
  assert.match(await w.assign(ME, { roll: 99 }), /No reward on Spin Night covers a roll of 99/);
  assert.match(await w.assign(ME, { roll: 15, reward: BIG }), /lands on Consolation, not Jackpot\. Nothing was given/);
  assert.equal(w.picks().length, 0);
  assert.match(await w.assign(ME, { roll: 15 }), /Gave .*Consolation/);
  assert.match(await w.assign(YOU, { roll: 10, reward: BIG }), /Gave .*Jackpot/);
});

test("O32 the rewards are locked once one is given; the title and week still save", async () => {
  const w = world();
  await w.assign();
  const options = [{ label: "New", rollMin: 1, rollMax: 2, items: [{ grantKey: "steroid", qty: 1 }] }];
  const r = await updateWheel(w.db, WHEEL, { title: "Spin Night", useByWeek: 10, options }, ADMIN, w.season);
  assert.ok(!r.ok && r.code === "locked");
  assert.ok((await updateWheel(w.db, WHEEL, { title: "Other", useByWeek: 10 }, ADMIN, w.season)).ok);
  assert.equal((w.event().redemption_options as unknown[]).length, 2);
});

test("O33 a new wheel is a hidden draft", async () => {
  const w = world({ events: [] });
  const r = await createWheel(w.db, { title: "Spin", useByWeek: 3, options: [{ label: "A", rollMin: 1, items: [{ grantKey: "steroid", qty: 1 }] }] }, ADMIN);
  assert.ok(r.ok);
  assert.equal(w.event((r as { id: string }).id).published_at, null);
});

// ---------- the commands ----------

test("the commands are for admins only, and with two posted wheels one has to be chosen", async () => {
  const w = world();
  w.cmdDeps.isAdmin = async () => false;
  for (const name of ["wheelassign", "wheeldouble", "wheelbust"]) assert.match(await w.run(name, { user: ME, reward: BIG }), /admin/);
  assert.deepEqual(await wheelChoices(LEAGUE, interaction("wheelassign", { wheel: "" }, "wheel"), w.cmdDeps), []);
  assert.equal(w.picks().length, 0);
  const up = "2026-12-02T00:00:00.000Z";
  const two = world({ events: [wheelRow({ published_at: up, use_by_season: 2027 }), wheelRow({ id: uuid(200), title: "Second", published_at: up, use_by_season: 2027 })] });
  assert.match(await two.assign(), /More than one wheel/);
  assert.match(await two.run("wheelassign", { user: ME, wheel: WHEEL, reward: BIG }), /Gave/);
  // an expired one doesn't count: the live one is meant
  two.event(uuid(200)).use_by = "2026-12-01T00:00:00.000Z";
  assert.match(await two.double(), /Doubled/);
});

test("the reward box lists roll numbers, finds a typed roll, and the commands are registered", async () => {
  const w = world();
  const box = async (typed: string) => (await wheelChoices(LEAGUE, interaction("wheelassign", { reward: typed }, "reward"), w.cmdDeps)).map((c) => c.name);
  assert.deepEqual(await box(""), ["1-10: Jackpot", "11-20: Consolation"]);
  assert.deepEqual(await box("15"), ["11-20: Consolation"]);
  assert.deepEqual(await box("jack"), ["1-10: Jackpot"]);
  for (const name of ["wheelassign", "wheeldouble", "wheelbust"]) {
    const c = COMMANDS.find((x) => x.name === name) as { description: string; options: { description: string; required?: boolean }[] };
    assert.ok(c.description.startsWith("Admins:") && c.description.length <= 100);
    assert.ok(c.options.every((o) => o.description.length <= 100));
  }
  assert.ok(COMMANDS.length <= 100);
  assert.equal(await wheelCmd({ id: LEAGUE, slug: "test" }, interaction("wheelassign", { user: ME, wheel: "nope" }), w.cmdDeps), "Pick the wheel from the list as you type.");
});

test("the site's status page: who got what, the roll, the flip, used, and Cancel only while nothing counts", async () => {
  const w = world();
  await w.assign();
  await w.assign(YOU, { reward: SMALL });
  await w.double(YOU);
  await usedOk(w);
  const events = await loadEvents(LEAGUE, {}, w.client);
  const uses = await (await import("../src/lib/redemptions/db")).redemptionPostDb(LEAGUE, w.client).uses(WHEEL);
  const view = () => adminWheel(events[0], [], uses, new Map(), w.now(), w.state.season);
  assert.equal(view().locked, false);
  const picks = await loadRedemptions(LEAGUE, undefined, w.client);
  const rows = adminWheel(events[0], picks, uses, new Map([[ME, "Alex"]]), w.now(), w.state.season).picks;
  assert.deepEqual(rows.map((p) => [p.member, p.option, p.roll, p.flip, p.used, p.cancellable]), [
    ["Alex", "Jackpot", "1-10", null, "yes", false],
    [YOU, "Consolation", "11-20", "doubled", "no", true],
  ]);
  assert.match(rows[1].held, /OTA-XL: 2 of 2 left/);
  assert.equal(wheelTrackerLines(events[0], picks, uses, w.now()).length, 4);
});

// ---------- Discord failing ----------

test("D1 the tracker can't be posted when the wheel goes up: rewards are still given, the admin is told, and the next change posts it", async () => {
  const w = world({ posted: false });
  w.discord.fail("POST", "C-track", 403);
  assert.ok((await w.post()).ok);
  assert.ok(w.event().published_at);
  const said = await w.assign();
  assert.match(said, /Gave[\s\S]*didn't go out[\s\S]*tracker/);
  assert.equal(w.picks().length, 1);
  w.discord.heal();
  await w.assign(YOU, { reward: SMALL });
  assert.match(w.tracker(), /Jackpot[\s\S]*Consolation/);
});

test("D2 the log channel is forbidden or gone: the reward is recorded, the tracker updated and the admin told", async () => {
  for (const status of [403, 404]) {
    const w = world();
    w.discord.fail("POST", "C-log", status);
    assert.match(await w.assign(), new RegExp(`Gave[\\s\\S]*#redemption-log.*${status}`));
    assert.equal(w.picks().length, 1);
    assert.match(w.tracker(), /Jackpot/);
    assert.equal(w.picks()[0].log_message_id, null);
  }
});

test("D3 the tracker edit fails on a flip: the flip stands, the admin is told, /redemptionupdate redraws it", async () => {
  const w = world();
  await w.assign();
  w.discord.fail("PATCH", "C-track", 500);
  assert.match(await w.double(), /Doubled[\s\S]*didn't go out/);
  assert.equal(w.active()!.flip, "doubled");
  assert.doesNotMatch(w.tracker(), /doubled/);
  w.discord.heal();
  const r = await refreshLiveEvents(LEAGUE, w.posts);
  assert.deepEqual([r.problems, r.posted], [[], ["Spin Night"]]);
  assert.match(w.tracker(), /doubled/);
  assert.equal(w.discord.inChannel("C-info").length, 0, "a wheel has no info post");
});

test("D4 a tracker post deleted by hand is posted again", async () => {
  const w = world();
  await w.assign();
  w.discord.messages.delete(w.discord.inChannel("C-track")[0].id);
  await w.double();
  assert.equal(w.discord.inChannel("C-track").length, 1);
  assert.match(w.tracker(), /doubled/);
});

test("D5 the tracker was sent but its id can't be saved: no orphan stays, and the next change posts one", async () => {
  const w = world();
  w.fault.now = (table, op) => (table === "redemption_events" && op === "update" ? { code: "57014", message: "timeout" } : null);
  assert.match(await w.assign(), /Gave[\s\S]*didn't go out/);
  assert.equal(w.discord.inChannel("C-track").length, 0);
  w.fault.now = null;
  await w.double();
  assert.equal(w.discord.inChannel("C-track").length, 1);
});

test("D6 a tracker post that arrived without an answer is adopted, not posted twice", async () => {
  const w = world();
  w.discord.fail("POST", "C-track", "arrives");
  assert.doesNotMatch(await w.assign(), /didn't go out/);
  w.discord.heal();
  await w.double();
  assert.equal(w.discord.inChannel("C-track").length, 1);
  assert.match(w.tracker(), /doubled/);
});

test("D6b no answer and nothing arrived: reported, and posted by the next change", async () => {
  const w = world();
  w.discord.fail("POST", "C-track", "throw");
  assert.match(await w.assign(), /didn't go out/);
  w.discord.heal();
  await w.double();
  assert.equal(w.discord.inChannel("C-track").length, 1);
});

test("D6c another wheel's tracker with the very same words is not mistaken for the one that didn't answer", async () => {
  const up = "2026-12-02T00:00:00.000Z";
  const w = world({ events: [wheelRow({ published_at: up, use_by_season: 2027 }), wheelRow({ id: uuid(200), published_at: up, use_by_season: 2027 })] });
  await postEvent(LEAGUE, WHEEL, w.posts);
  w.discord.fail("POST", "C-track", "throw");
  await postEvent(LEAGUE, uuid(200), w.posts);
  w.discord.heal();
  assert.equal(w.discord.inChannel("C-track").length, 1);
  assert.deepEqual((w.event(uuid(200)).info_message_ids as { tracker?: string[] } | null)?.tracker ?? [], []);
});

test("D8 no answer and the channel can't be read back: left alone and reported", async () => {
  const w = world();
  w.discord.fail("POST", "C-track", "arrives");
  w.discord.fail("GET", "C-track", 403);
  assert.match(await w.assign(), /couldn't tell whether the post arrived/);
});

test("D7 the log line went out but couldn't be recorded: the reward stands, the admin is told, the tracker follows", async () => {
  const w = world();
  w.fault.now = (table, op) => (table === "redemptions" && op === "update" ? { code: "57014", message: "timeout" } : null);
  assert.match(await w.assign(), /Gave[\s\S]*didn't go out/);
  assert.equal(w.logLines().length, 1);
  assert.match(w.tracker(), /Jackpot/);
  w.fault.now = null;
  await refreshLiveEvents(LEAGUE, w.posts);
  assert.equal(w.logLines().length, 1, "log lines aren't posted again");
  assert.match(await w.assign(), /already have Jackpot/);
  assert.equal(w.logLines().length, 1, "a rerun takes the line that is there");
  const sent = w.discord.inChannel("C-log")[0].id;
  assert.equal(w.active()!.log_message_id, sent);
});

test("D9 a server with no redemption channels: recorded, and the reply says nothing was posted", async () => {
  const w = world({ cfg: null });
  assert.match(await w.assign(), /Gave[\s\S]*no Redemption channels/);
  assert.match(await w.double(), /Doubled[\s\S]*no Redemption channels/);
  assert.equal(w.discord.calls.length, 0);
});

test("D10 the flip's log line fails: the flip stands and the admin is told", async () => {
  const w = world();
  await w.assign();
  w.discord.fail("POST", "C-log", 404);
  assert.match(await w.bust(), /Wiped[\s\S]*#redemption-log/);
  assert.equal(w.active()!.flip, "busted");
  assert.match(w.tracker(), /busted/);
});

test("D11 Discord is down: everything is still recorded", async () => {
  const w = world({ posted: false });
  w.discord.fail("*", "*", "throw");
  assert.ok((await w.post()).ok);
  assert.match(await w.assign(), /Gave[\s\S]*didn't go out/);
  assert.match(await w.double(), /Doubled[\s\S]*didn't go out/);
  assert.equal(w.active()!.flip, "doubled");
});

test("D12 the reward or the flip can't be saved: an error, and nothing is posted", async () => {
  const w = world();
  w.fault.now = (table, op) => (table === "redemptions" && op === "insert" ? { code: "57014", message: "timeout" } : null);
  assert.match(await w.assign(), /Couldn't read the database|Something went wrong/);
  assert.equal(w.discord.calls.length, 0);
  w.fault.now = null;
  await w.assign();
  const before = w.discord.calls.length;
  w.fault.now = (table, op) => (table === "redemptions" && op === "update" ? { code: "57014", message: "timeout" } : null);
  assert.match(await w.double(), /Couldn't read the database|Something went wrong/);
  assert.equal(w.discord.calls.length, before);
  assert.equal(w.active()!.flip, null);
  // and the lock was let go
  w.fault.now = null;
  assert.match(await w.double(), /Doubled/);
});

test("D14 the use-by can't be saved by the cron: logged, redrawn by none, stamped next run", async () => {
  const w = world();
  await w.assign();
  w.state.season = { year: 2027, stage: 1, week: 10 };
  w.fault.now = (table, op, cols) => (table === "redemption_events" && op === "update" && cols === "id" ? { code: "57014", message: "timeout" } : null);
  await w.cron();
  assert.equal(w.event().use_by, null);
  assert.ok(w.logs.some((l) => /wheel weeks of test failed/.test(l)));
  assert.doesNotMatch(w.tracker(), /has passed/);
  w.fault.now = null;
  await w.cron();
  assert.ok(w.event().use_by);
  assert.match(w.tracker(), /has passed/);
});

test("D16 the tracker can't be redrawn after the stamp: the next cron run tries again", async () => {
  const w = world();
  await w.assign();
  w.discord.fail("PATCH", "C-track", 500);
  await passWeek(w);
  assert.ok(w.event().use_by);
  assert.doesNotMatch(w.tracker(), /has passed/);
  w.discord.heal();
  await w.cron();
  assert.match(w.tracker(), /has passed/);
});

// ---------- editing the week, the synced week before the stamp, uses and the flip ----------

const OTHER = "100000000000000002";
const weekOf = (w: ReturnType<typeof world>) => [w.event().use_by_week, w.event().use_by_season];

test("O34 a posted wheel's week can't be moved to one the season is already past", async () => {
  const w = world();
  w.state.season = { year: 2027, stage: 1, week: 9 }; // Week 10 is being played: Week 9 is over
  const r = await w.edit(9);
  assert.ok(!r.ok && r.code === "bad");
  assert.match(r.error, /already in Week 10, past the end of Week 9\. Set a later use-by week\. Nothing was saved/);
  assert.deepEqual(weekOf(w), [10, 2027]);
  assert.ok((await w.edit(11)).ok);
  assert.deepEqual(weekOf(w), [11, 2027]);
});

test("O35 league data that can't be read: a posted wheel's week can't move, its title and a draft's week still save", async () => {
  const w = world();
  w.state.data = "none";
  const r = await w.edit(12);
  assert.ok(!r.ok && r.code === "unavailable");
  assert.match(r.error, /Couldn't read the league data[\s\S]*Nothing was saved\. Try again/);
  assert.deepEqual(weekOf(w), [10, 2027]);
  assert.ok((await w.edit(10, "Renamed")).ok);
  assert.equal(w.event().title, "Renamed");
  const draft = world({ posted: false });
  draft.state.data = "none";
  assert.ok((await draft.edit(12)).ok);
  assert.equal(draft.event().use_by_week, 12);
});

test("O36 last season's wheel stays closed: nothing new on it, and its week can't move", async () => {
  const w = world();
  await w.assign();
  await passWeek(w);
  w.state.season = { year: 2028, stage: 1, week: 2 };
  const finished = /ran to Week 10 of the 2027 season, which is over/;
  const given = await w.assign(OTHER);
  assert.match(given, finished);
  assert.match(given, /Nothing was given\. Make a new wheel for this season\.$/);
  const flipped = await w.double();
  assert.match(flipped, finished);
  assert.match(flipped, /no coin flip any more\. Nothing was changed/);
  const stamped = w.event().use_by;
  const r = await w.edit(12);
  assert.ok(!r.ok && r.code === "locked");
  assert.deepEqual([...weekOf(w), w.event().use_by], [10, 2027, stamped]);
  const used = await w.use();
  assert.ok(!used.ok && used.code === "expired");
});

test("O36b a wheel for next season, its week moved in the playoffs, stays next season's", async () => {
  const w = world({ posted: false });
  w.state.season = { year: 2027, stage: 1, week: 19 };
  assert.ok((await postWheel(w.db, w.now(), w.state.season, { eventId: WHEEL, by: ADMIN })).ok);
  assert.ok((await w.edit(3)).ok);
  assert.deepEqual(weekOf(w), [3, 2028]);
});

test("O42 the league is past the week before the stamp: the week is held all the same", async () => {
  const w = world();
  await w.assign();
  for (const season of [{ year: 2027, stage: 1, week: 10 }, { year: 2027, stage: 2, week: 0 }, { year: 2028, stage: 1, week: 0 }]) {
    w.state.season = season;
    const r = await w.edit(17);
    assert.ok(!r.ok && r.code === "locked", JSON.stringify(season));
    assert.match(r.error, /so its week can't change/);
  }
  assert.deepEqual([...weekOf(w), w.event().use_by], [10, 2027, null]);
  assert.ok((await w.edit(10, "Renamed")).ok);
});

test("O43 a stamp that lands between the read and the save keeps the week", async () => {
  const w = world();
  const db: typeof w.db = { ...w.db, saveWheel: (...a) => { w.event().use_by = w.now().toISOString(); return w.db.saveWheel(...a); } };
  const r = await updateWheel(db, WHEEL, { title: "Spin Night", useByWeek: 12 }, ADMIN, w.season);
  assert.ok(!r.ok && r.code === "locked");
  assert.match(r.error, /so its week can't change/);
  assert.deepEqual(weekOf(w), [10, 2027]);
});

test("O44 a passed wheel nobody had a reward from, left in draft, still keeps its week", async () => {
  const w = world();
  await passWeek(w);
  w.event().published_at = null;
  w.state.data = "none"; // the stamp says it, whatever can be read
  const r = await w.edit(12);
  assert.ok(!r.ok && r.code === "locked");
  assert.deepEqual(weekOf(w), [10, 2027]);
});

test("the Wheels page says why a week is held", async () => {
  const w = world();
  const view = (season: { year: number; stage: number; week: number } | null) => adminWheel((events[0]), [], [], new Map(), w.now(), season).weekHeld;
  const events = await loadEvents(LEAGUE, {}, w.client);
  assert.equal(view({ year: 2027, stage: 1, week: 9 }), null);
  assert.equal(view({ year: 2027, stage: 1, week: 10 }), "passed");
  assert.equal(view(null), "unknown");
  events[0].useBy = w.now().toISOString();
  assert.equal(view({ year: 2027, stage: 1, week: 3 }), "passed");
  Object.assign(events[0], { useBy: null, publishedAt: null });
  assert.equal(view(null), "unknown"); // posted once, so its week still counts
  assert.equal(view({ year: 2027, stage: 1, week: 10 }), "passed");
  delete events[0].useBySeason;
  assert.equal(view({ year: 2027, stage: 1, week: 10 }), null); // never posted
});

test("the Redemptions tab's wheels: rewards given, what can be deleted, which have closed", async () => {
  const w = world();
  await w.assign();
  await w.assign(OTHER);
  assert.equal((await w.cancel(OTHER)).ok, true);
  w.tables.redemption_events.push({ ...wheelRow(), id: uuid(61), title: "Next spin", published_at: null, opens_at: "2027-01-01T00:00:00.000Z" });
  w.tables.redemption_events.push(specialRow()); // a Special event is no wheel
  const rows = async () => { const r = await wheelSummary(LEAGUE, w.state.season, w.client); assert.ok(Array.isArray(r)); return r; };
  assert.deepEqual(await rows(), [
    { id: uuid(61), title: "Next spin", live: false, week: 10, closed: false, given: 0, deletable: true },
    { id: WHEEL, title: "Spin Night", live: true, week: 10, closed: false, given: 1, deletable: false },
  ]);
  // a draft that has had a reward, even a cancelled one, offers no Delete
  w.tables.redemptions.push({ league_id: LEAGUE, id: uuid(62), event_id: uuid(61), discord_user_id: ME, status: "cancelled" });
  assert.deepEqual((await rows()).map((r) => [r.given, r.deletable]), [[0, false], [1, false]]);
  w.state.season = { year: 2027, stage: 1, week: 10 };
  assert.deepEqual((await rows()).map((r) => r.closed), [false, true]);
  const unread = await wheelSummary(LEAGUE, null, w.client);
  assert.ok(Array.isArray(unread));
  assert.deepEqual(unread.map((r) => r.closed), [false, false]);
  // back in draft after being posted: closed once its week has passed. A wheel never posted isn't.
  Object.assign(w.tables.redemption_events.find((e) => e.id === uuid(61))!, { use_by_season: 2027 });
  assert.deepEqual((await rows()).map((r) => [r.live, r.closed]), [[false, true], [true, true]]);
});

test("the Redemptions tab's wheels: without the migration the section is left out, any other failed read says so", async () => {
  const w = world();
  for (const code of ["42703", "PGRST204"]) {
    w.fault.now = (t, op) => (t === "redemption_events" && op === "select" ? { code, message: "column does not exist" } : null);
    assert.equal(await wheelSummary(LEAGUE, w.state.season, w.client), null, code);
  }
  for (const table of ["redemption_events", "redemptions"]) {
    w.fault.now = (t, op) => (t === table && op === "select" ? { code: "57014", message: "canceling statement due to statement timeout" } : null);
    assert.equal(await wheelSummary(LEAGUE, w.state.season, w.client), "error", table);
  }
  w.fault.now = null;
  const rows = await wheelSummary(LEAGUE, w.state.season, w.client);
  assert.equal(Array.isArray(rows) && rows.length, 1);
});

test("O37 a wheel posted between the read and the save keeps its week", async () => {
  const w = world({ posted: false });
  const db: typeof w.db = { ...w.db, saveWheel: (...a) => { Object.assign(w.event(), { published_at: w.now().toISOString(), use_by_season: 2027 }); return w.db.saveWheel(...a); } };
  const r = await updateWheel(db, WHEEL, { title: "Spin Night", useByWeek: 12 }, ADMIN, w.season);
  assert.ok(!r.ok && r.code === "changed");
  assert.match(r.error, /Nothing was saved\. Reload/);
  assert.deepEqual(weekOf(w), [10, 2027]);
});

test("O38 a week edited between the read and the post: nothing is posted with the old week's season", async () => {
  const w = world({ posted: false });
  const post = (db: typeof w.db) => postWheel(db, w.now(), w.state.season, { eventId: WHEEL, by: ADMIN });
  const r = await post({ ...w.db, publishWheel: (...a) => { w.event().use_by_week = 2; return w.db.publishWheel(...a); } });
  assert.ok(!r.ok && r.code === "changed");
  assert.match(r.error, /Nothing was posted/);
  assert.equal(w.event().published_at, null);
  w.event().use_by_week = 10;
  const twice = await post({ ...w.db, publishWheel: (...a) => { w.event().published_at = w.now().toISOString(); return w.db.publishWheel(...a); } });
  assert.ok(!twice.ok && twice.code === "already");
});

test("O39 the league is past the week but the cron hasn't stamped it: no reward, no flip, no use", async () => {
  const w = world();
  await w.assign();
  w.state.season = { year: 2027, stage: 1, week: 10 };
  const calls = w.discord.calls.length;
  assert.match(await w.assign(OTHER), /use-by \(the advance out of Week 10\) has passed, so a reward from it would already be expired\. Nothing was given\. A passed wheel stays closed: make a new one/);
  assert.equal(w.picks(OTHER).length, 0);
  for (const said of [await w.double(), await w.bust()]) assert.match(said, /has passed, so there's no coin flip any more\. Nothing was changed/);
  assert.equal(w.active()!.flip ?? null, null);
  const r = await w.use();
  assert.ok(!r.ok && r.code === "expired");
  assert.equal(w.tables.redemption_uses.length, 0);
  assert.equal(w.discord.calls.length, calls);
  assert.equal(w.event().use_by, null);
});

test("O39b an item an admin unlocked stays usable while the new stamp is still to come", async () => {
  const w = world();
  await w.assign();
  w.state.season = { year: 2027, stage: 1, week: 10 };
  (w.tables.redemption_unlocks ??= []).push({ league_id: LEAGUE, redemption_id: w.active()!.id, option_item_id: STEROID });
  await usedOk(w);
});

test("O39c /redeem and the site pass the synced week to a use", async () => {
  const w = world();
  await w.assign();
  const players = [...roster().values()];
  let season = { year: 2027, stage: 1, week: 10 };
  const deps = {
    useDb: () => w.useDb, seasonStarts: async () => [], catalog: async () => DEFAULT_REDEMPTION_CATALOG, now: w.now, used: () => {},
    leagueData: async () => ({ players: [], pulledAt: w.now().toISOString(), season }),
  } as unknown as ActionDeps;
  const use = (n: number) => grantUseFor({ leagueId: LEAGUE, discordId: ME }, "test", { eventId: WHEEL, optionItemId: STEROID, requestId: uuid(700 + n), players: [{ id: 1 }], choice: "thp" },
    { team: { abbr: "AAA" }, players, syncedAt: null } as unknown as Parameters<typeof grantUseFor>[3], deps);
  const late = await use(1);
  assert.deepEqual([late.body.ok, late.body.code], [false, "expired"]);
  season = { year: 2027, stage: 1, week: 9 };
  const inTime = await use(2);
  assert.equal(inTime.body.ok, true, String(inTime.body.error));
});

test("O40 league data that can't be read: no reward and no flip, a use goes by the stamp alone", async () => {
  const w = world();
  await w.assign();
  w.state.data = "none";
  assert.match(await w.assign(OTHER), /Couldn't read the league data[\s\S]*Nothing was given\. Try again/);
  assert.equal(w.picks(OTHER).length, 0);
  assert.match(await w.double(), /Couldn't read the league data[\s\S]*Nothing was changed\. Try again/);
  assert.equal(w.active()!.flip ?? null, null);
  await usedOk(w);
  // stamped: it says so whether or not the data can be read
  w.state.data = "ok";
  await passWeek(w);
  w.state.data = "none";
  assert.match(await w.double(), /has passed[\s\S]*A passed wheel stays closed/);
  const r = await w.use();
  assert.ok(!r.ok && r.code === "expired");
});

test("O41 a use ends the flip for good: cancelled, the reward cancelled and another given, still no flip", async () => {
  const w = world();
  await w.assign();
  const id = await usedOk(w);
  assert.equal((await w.cancelUse(id)).ok, true);
  assert.equal((await w.cancel()).ok, true);
  await w.assign();
  assert.equal(w.picks().length, 2);
  for (const said of [await w.double(), await w.bust()]) assert.match(said, /already been used, so it can't be flipped/);
  assert.equal(w.active()!.flip ?? null, null);
  // someone else on the same wheel is not held to it
  await w.assign(OTHER);
  assert.match(await w.double(OTHER), /Doubled/);
});

test("O41b a use from another event doesn't end the flip, and a flipped reward never used gets a new one", async () => {
  const w = world();
  await w.assign();
  w.tables.redemption_uses.push({ league_id: LEAGUE, event_id: uuid(77), redemption_id: uuid(78), discord_user_id: ME, message_id: "grant:other", status: "redeemed" });
  assert.match(await w.double(), /Doubled/);
  assert.equal((await w.cancel()).ok, true);
  await w.assign();
  assert.match(await w.bust(), /Wiped/);
});

test("D13 the stamp can't be saved: the synced week closes the wheel all the same", async () => {
  const w = world();
  await w.assign();
  w.state.season = { year: 2027, stage: 1, week: 10 };
  w.fault.now = (table, op, cols) => (table === "redemption_events" && op === "update" && cols === "id" ? { code: "57014", message: "timeout" } : null);
  await w.cron();
  assert.equal(w.event().use_by, null);
  assert.match(await w.double(), /has passed/);
  const r = await w.use();
  assert.ok(!r.ok && r.code === "expired");
});

test("D15 the member's uses can't be read: no flip, nothing posted, the lock let go", async () => {
  const w = world();
  await w.assign();
  const calls = w.discord.calls.length;
  w.fault.now = (table, op) => (table === "redemption_uses" && op === "select" ? { code: "57014", message: "timeout" } : null);
  assert.match(await w.double(), /Couldn't read the database|Something went wrong/);
  assert.equal(w.active()!.flip ?? null, null);
  assert.equal(w.discord.calls.length, calls);
  w.fault.now = null;
  assert.match(await w.double(), /Doubled/);
});

test("the Wheels page reads every wheel's uses at once, grouped by event", async () => {
  const w = world();
  await w.assign();
  await usedOk(w);
  w.tables.redemption_uses.push({ ...w.tables.redemption_uses[0], event_id: uuid(77), message_id: "grant:other" });
  w.tables.redemption_uses.push({ ...w.tables.redemption_uses[0], event_id: uuid(88), message_id: "grant:third" });
  const byEvent = await loadEventsUses(LEAGUE, [WHEEL, uuid(77)], w.client);
  assert.deepEqual([...byEvent].map(([id, uses]) => [id, uses.length]).sort(), [[WHEEL, 1], [uuid(77), 1]].sort());
  assert.equal((await loadEventsUses(LEAGUE, [], w.client)).size, 0);
});

test("assignReward and flipReward refuse what the box can't send", async () => {
  const w = world();
  const a = await assignReward(w.db, w.now(), { eventId: "x", discordId: ME, by: ADMIN, requestId: rid(1), season: w.season });
  assert.ok(!a.ok && a.code === "bad");
  const b = await assignReward(w.db, w.now(), { eventId: uuid(77), discordId: ME, by: ADMIN, requestId: rid(1), season: w.season, roll: 1 });
  assert.ok(!b.ok && b.code === "not_found");
  const c = await assignReward(w.db, w.now(), { eventId: WHEEL, discordId: ME, optionId: uuid(77), by: ADMIN, requestId: rid(1), season: w.season });
  assert.ok(!c.ok && c.code === "changed");
  assert.equal(roster().size, 2);
});
