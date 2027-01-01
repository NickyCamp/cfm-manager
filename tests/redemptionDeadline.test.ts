// A special redemption's one deadline, a Madden advance (Nick, 2027-01-01): picking closes and unused items expire at that moment. Every
// order of publish, pick, use, refund, unlock, sync, the advance and the cron's stamp, over the real database adapters and cron on a small
// in-memory client. No network, no database; every id and name is made up.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createEvent, NO_CLOSE, publishEvent, redeem, unpublishEvent, updateEvent, type RedemptionDb } from "../src/lib/redemptions/actions";
import { redemptionCron, type CronDeps } from "../src/lib/redemptions/cron";
import { grantUseDb, loadEvents, loadWaitingWeekEvents, redemptionDb, redemptionPostDb, stampWeekEvent } from "../src/lib/redemptions/db";
import { eventPhase } from "../src/lib/redemptions/holdings";
import { unlockItem } from "../src/lib/redemptions/unlock";
import { useGrant, type UseGrantInput } from "../src/lib/redemptions/use";
import { seasonNow, seasonNowOf } from "../src/lib/redemptions/seasonNow";
import type { SeasonNow } from "../src/lib/redemptions/wheel";
import { infoLines, trackerLines } from "../src/lib/discord/redemptionTracker";
import type { PostDeps } from "../src/lib/discord/redemptionTracker";
import { askForRefundWith, eventUseBy, refundUseBy, type RefundEnv } from "../src/lib/refunds/site";
import { refundDb } from "../src/lib/refunds/db";
import { DEFAULT_CATALOG } from "../src/lib/store/catalogDoc/defaults";
import { refundWindow } from "../src/lib/refunds/rules";
import { OFFSEASON_STAGE } from "../src/lib/league/phase";
import { ADMIN, fakeClient, LEAGUE, ME, roster, SPECIAL, SPECIAL_ITEM, SPECIAL_OPTION, specialRow, uuid, YOU, type DbFault, type Row } from "./wheelWorld";

const WEEK = 5;
type Kind = "superBowl" | "week";
const KINDS: Kind[] = ["superBowl", "week"];
const WORDS: Record<Kind, string> = { superBowl: "the advance after the Super Bowl", week: `the advance out of Week ${WEEK} (2027 season)` };
const POSTED = "2026-12-02T00:00:00.000Z";

const deadlineColumns = (kind: Kind, season: number | null = 2027): Row => ({
  closes_at: NO_CLOSE, use_by: null, use_by_season: season,
  use_by_super_bowl: kind === "superBowl", use_by_seen: kind === "week" ? { week: WEEK } : null,
});

function world(kind: Kind, over: Row = {}) {
  const clock = { at: new Date("2026-12-10T12:00:00.000Z") };
  const now = () => clock.at;
  const tables: Record<string, Row[]> = {
    redemption_events: [specialRow({ published_at: POSTED, ...deadlineColumns(kind), ...over })],
    redemptions: [], redemption_uses: [], redemption_unlocks: [], store_uses: [], leagues: [{ id: LEAGUE, slug: "test", last_synced_at: null, starts: [], settings: {} }],
  };
  const fault: { now: DbFault | null } = { now: null };
  const client = fakeClient(tables, fault, now);
  const league: { season: SeasonNow | null } = { season: { year: 2027, stage: 1, week: 3, pulledAt: "2026-12-10T06:00:00.000Z" } };
  const season = async () => league.season;
  const later = (hours = 1) => { clock.at = new Date(clock.at.getTime() + hours * 3_600_000); };
  /** A sync: the league data now says this, pulled now. */
  const sync = (stage: number, week: number, year = 2027) => { later(); league.season = { year, stage, week, pulledAt: now().toISOString() }; };
  /** The Madden advance that is this event's deadline, once synced. */
  const advance = () => (kind === "superBowl" ? sync(OFFSEASON_STAGE, 0) : sync(1, WEEK));
  const held = new Set<string>();
  const locks = {
    lock: async (id: string) => { if (held.has(id)) return "busy" as const; held.add(id); return "ok" as const; },
    unlock: async (id: string) => { held.delete(id); },
  };
  const real = redemptionDb(LEAGUE, client);
  // saving the event's header goes to an SQL function in the real database: here it writes the row
  const db: RedemptionDb = {
    ...real, ...locks,
    saveEvent: async (id, fields, options) => {
      const made = id ?? uuid(200);
      const columns = { title: fields.title, opens_at: fields.opensAt, closes_at: fields.closesAt, use_by: fields.useBy };
      const row = tables.redemption_events.find((e) => e.id === made);
      if (row) Object.assign(row, columns);
      else tables.redemption_events.push(specialRow({ ...columns, id: made, published_at: null, use_by_super_bowl: false, use_by_season: null, use_by_seen: null, redemption_options: [] }));
      assert.ok(!options || !row, "these tests don't change options");
      return { status: "ok", id: made };
    },
  };
  const useDb = { ...grantUseDb(LEAGUE, client), ...locks, pending: async () => [], applied: async () => [] };
  const logs: string[] = [];
  const posts: PostDeps = {
    leftovers: async () => ({ info: [], tracker: [] }), channels: async () => null, draw: async () => undefined,
    db: () => redemptionPostDb(LEAGUE, client), dc: (async () => ({ ok: true, status: 200, data: {} })) as PostDeps["dc"],
    serial: (_l, work) => work(), base: "https://example.test", now, log: (m) => logs.push(m),
  };
  const cronDeps: CronDeps = {
    client, posts, now, log: (m) => logs.push(m), season,
    data: async () => (league.season ? { players: [], season: league.season, pulledAt: league.season.pulledAt } : null),
  };
  const cron = () => redemptionCron({ deadline: now().getTime() + 60_000 }, cronDeps);
  const row = () => tables.redemption_events[0];
  const event = async () => (await real.event(SPECIAL))!;
  const pick = (member = ME) => redeem(db, now(), { discordId: member, eventId: SPECIAL, optionId: SPECIAL_OPTION }, season);
  let n = 0;
  const use = (over: Partial<UseGrantInput> = {}) => useGrant(useDb, now, {
    discordId: ME, eventId: SPECIAL, optionItemId: SPECIAL_ITEM, requestId: uuid(900 + ++n), players: [{ id: 1 }], choice: "thp", roster: roster(), starts: [],
    season: league.season, freshSeason: season, ...over,
  });
  const unlock = () => unlockItem(
    { redemption: real.redemption, event: real.event, usesOf: real.usesOf, addUnlock: real.addUnlock! },
    now(), { redemptionId: String(tables.redemptions[0].id), optionItemId: SPECIAL_ITEM, by: ADMIN }, season);
  const refundBy = async () => refundUseBy(await event(), season, now());
  const refundOpen = async () => refundWindow("grant", { appliedAt: POSTED }, await refundBy(), now()).open;
  const picks = () => tables.redemptions.length;
  const uses = () => tables.redemption_uses.length;
  return { clock, now, tables, fault, league, season, later, sync, advance, db, client, cron, cronDeps, logs, row, event, pick, use, unlock, refundBy, refundOpen, picks, uses };
}

// ---------- the order of the advance and the stamp ----------

for (const kind of KINDS) {
  test(`${kind}: picks and uses work before the advance, and are refused from the synced advance on, stamped or not`, async () => {
    const w = world(kind);
    assert.equal((await w.pick()).ok, true);
    assert.equal((await w.use()).ok, true);
    // the cron runs before the advance: nothing is stamped
    await w.cron();
    assert.equal(w.row().use_by, null);
    assert.equal((await w.pick(YOU)).ok, true, "still open");

    w.tables.redemptions.pop();
    w.advance();
    // between the advance and the stamp: the cron is late
    const late = await w.pick(YOU);
    assert.ok(!late.ok && late.code === "not_open" && late.error.includes(WORDS[kind]), !late.ok ? late.error : "accepted");
    const lateUse = await w.use();
    assert.ok(!lateUse.ok && /expired|use-by/i.test(lateUse.error), !lateUse.ok ? lateUse.error : "accepted");
    assert.deepEqual([w.picks(), w.uses(), w.row().use_by], [1, 1, null]);

    w.later();
    await w.cron();
    const stamp = w.now().toISOString();
    assert.deepEqual([w.row().use_by, w.row().closes_at], [stamp, stamp], "picking closed and items expired at the same moment");
    w.later();
    const after = await w.pick(YOU);
    assert.ok(!after.ok && after.code === "not_open");
    assert.equal((await w.use()).ok, false);
    assert.deepEqual([w.picks(), w.uses()], [1, 1]);
    assert.equal(eventPhase(await w.event(), w.now()), "closed");
  });

  test(`${kind}: the cron never ran before the advance: the first run after it stamps, and nothing got through in between`, async () => {
    const w = world(kind);
    w.advance();
    assert.equal((await w.pick()).ok, false);
    assert.equal(w.picks(), 0);
    w.later(72);
    await w.cron();
    assert.equal(w.row().use_by, w.now().toISOString());
  });

  test(`${kind}: league data that can't be read refuses picks, uses, unlocks and refunds, writing nothing, until it can`, async () => {
    const w = world(kind);
    assert.equal((await w.pick()).ok, true);
    const was = w.league.season;
    w.league.season = null;
    const pick = await w.pick(YOU);
    assert.ok(!pick.ok && pick.code === "unavailable" && /Nothing was picked/.test(pick.error));
    const use = await w.use();
    assert.ok(!use.ok && use.code === "unavailable" && /Nothing was used/.test(use.error), !use.ok ? use.error : "accepted");
    const unlock = await w.unlock();
    assert.ok(!unlock.ok && unlock.code === "unavailable", JSON.stringify(unlock));
    await assert.rejects(w.refundBy(), /couldn't be read/);
    assert.deepEqual([w.picks(), w.uses(), w.tables.redemption_unlocks.length], [1, 0, 0]);
    // the cron waits too
    await w.cron();
    assert.equal(w.row().use_by, null);
    w.league.season = was;
    assert.equal((await w.use()).ok, true);
  });

  test(`${kind}: a use goes by the league data read now, not an older cached copy`, async () => {
    const w = world(kind);
    assert.equal((await w.pick()).ok, true);
    const cached = w.league.season;
    w.advance();
    const use = await w.use({ season: cached });
    assert.equal(use.ok, false);
    assert.equal(w.uses(), 0);
  });

  test(`${kind}: a failed fresh read refuses the use, whatever the cached copy says`, async () => {
    const w = world(kind);
    assert.equal((await w.pick()).ok, true);
    const cached = w.league.season;
    w.advance();
    const use = await w.use({ season: cached, freshSeason: async () => null });
    assert.ok(!use.ok && use.code === "unavailable" && /Nothing was used/.test(use.error), !use.ok ? use.error : "accepted");
    assert.equal(w.uses(), 0);
  });

  test(`${kind}: refunds can be asked before the advance, not between it and the stamp, nor after`, async () => {
    const w = world(kind);
    assert.equal(await w.refundOpen(), true);
    w.advance();
    assert.equal(await w.refundOpen(), false, "before the stamp");
    await w.cron();
    w.later();
    assert.equal(await w.refundOpen(), false, "after the stamp");
    assert.equal(await w.refundBy(), w.row().use_by);
  });

  test(`${kind}: an admin's unlock has nothing to do before the advance, and lifts the expiry before and after the stamp`, async () => {
    const w = world(kind);
    assert.equal((await w.pick()).ok, true);
    const early = await w.unlock();
    assert.ok(!early.ok && early.code === "changed", JSON.stringify(early));
    w.advance();
    assert.equal((await w.use()).ok, false);
    const unlocked = await w.unlock();
    assert.equal(unlocked.ok, true, JSON.stringify(unlocked));
    assert.equal((await w.use()).ok, true, "unlocked before the stamp");
    w.later();
    await w.cron();
    assert.ok(w.row().use_by);
    w.later();
    assert.equal((await w.use()).ok, true, "and stays unlocked after it");
  });

  test(`${kind}: an unlock after the stamp`, async () => {
    const w = world(kind);
    assert.equal((await w.pick()).ok, true);
    w.advance();
    await w.cron();
    w.later();
    assert.equal((await w.use()).ok, false);
    assert.equal((await w.unlock()).ok, true);
    assert.equal((await w.use()).ok, true);
  });

  // ---------- the admin changes the deadline ----------

  const edit = async (w: ReturnType<typeof world>, over: Row) =>
    updateEvent(w.db, SPECIAL, { title: "Draft Day", opensAt: "2026-12-01T00:00:00.000Z", ...over }, ADMIN, undefined, { now: w.now(), season: w.season });
  const other: Record<Kind, Row> = { superBowl: { deadline: { kind: "week", week: 12 } }, week: { deadline: { kind: "superBowl" } } };

  test(`${kind}: the deadline can change before the advance`, async () => {
    const w = world(kind);
    const done = await edit(w, other[kind]);
    assert.equal(done.ok, true, JSON.stringify(done));
    const e = await w.event();
    assert.deepEqual([Boolean(e.useBySuperBowl), e.useByWeek, e.useBy], kind === "superBowl" ? [false, 12, null] : [true, undefined, null]);
    if (kind === "superBowl") assert.equal(e.useBySeason, 2027, "a live week deadline has its season at once");
    // the old advance no longer closes it
    w.advance();
    if (kind === "superBowl") return;
    assert.equal((await w.pick()).ok, true, "Week 5 passing doesn't close a Super Bowl deadline");
  });

  test(`${kind}: once the advance has come the deadline can't change, stamped or not; the title still can`, async () => {
    const w = world(kind);
    w.advance();
    for (const stamped of [false, true]) {
      if (stamped) { await w.cron(); w.later(); assert.ok(w.row().use_by); }
      const before = structuredClone(w.row());
      const refused = await edit(w, other[kind]);
      assert.ok(!refused.ok && refused.code === "locked" && /deadline has passed/.test(refused.error), JSON.stringify(refused));
      assert.deepEqual(w.row(), before);
      const title = await edit(w, { title: "Renamed" });
      assert.equal(title.ok, true, JSON.stringify(title));
      assert.deepEqual([w.row().title, w.row().use_by, w.row().use_by_seen, w.row().use_by_super_bowl], ["Renamed", before.use_by, before.use_by_seen, before.use_by_super_bowl]);
    }
  });

  test(`${kind}: a deadline change while the league data can't be read is refused`, async () => {
    const w = world(kind);
    w.league.season = null;
    const before = structuredClone(w.row());
    const refused = await edit(w, other[kind]);
    assert.ok(!refused.ok && refused.code === "unavailable", JSON.stringify(refused));
    assert.deepEqual(w.row(), before);
  });

  test(`${kind}: a stamp that lands while the admin is saving a new deadline stays`, async () => {
    const w = world(kind);
    const stamp = "2026-12-10T12:30:00.000Z";
    const racing: RedemptionDb = { ...w.db, setDeadline: async (...args) => { Object.assign(w.row(), { use_by: stamp, closes_at: stamp }); return w.db.setDeadline!(...args); } };
    const refused = await updateEvent(racing, SPECIAL, { title: "Draft Day", opensAt: "2026-12-01T00:00:00.000Z", ...other[kind] }, ADMIN, undefined, { now: w.now(), season: w.season });
    assert.ok(!refused.ok && refused.code === "locked", JSON.stringify(refused));
    assert.equal(w.row().use_by, stamp);
  });
}

for (const kind of KINDS) {
  /** The cron's stamp lands right after the save's first read of the event. */
  const stampedMidSave = () => {
    const w = world(kind);
    const stamp = "2026-12-10T12:30:00.000Z";
    let reads = 0;
    const db: RedemptionDb = { ...w.db, event: async (id) => { const e = await w.db.event(id); if (++reads === 1) Object.assign(w.row(), { use_by: stamp, closes_at: stamp }); return e; } };
    const save = (over: Row) => updateEvent(db, SPECIAL, { title: "Renamed", opensAt: "2026-12-01T00:00:00.000Z", ...over }, ADMIN, undefined, { now: w.now(), season: w.season });
    return { ...w, stamp, save };
  };

  test(`${kind}: a stamp that lands before a title save is written is kept`, async () => {
    const w = stampedMidSave();
    const done = await w.save({});
    assert.equal(done.ok, true, JSON.stringify(done));
    assert.deepEqual([w.row().title, w.row().use_by, w.row().closes_at], ["Renamed", w.stamp, w.stamp]);
  });

  test(`${kind}: a stamp that lands before a deadline change is written refuses the change, saving nothing`, async () => {
    const w = stampedMidSave();
    const refused = await w.save({ deadline: kind === "superBowl" ? { kind: "week", week: 12 } : { kind: "superBowl" } });
    assert.ok(!refused.ok && refused.code === "locked" && /nothing was saved/.test(refused.error), JSON.stringify(refused));
    assert.deepEqual([w.row().title, w.row().use_by, w.row().closes_at, w.row().use_by_super_bowl], ["Draft Day", w.stamp, w.stamp, kind === "superBowl"]);
  });
}

/** Live since before deadlines were advances: calendar dates and nothing else. */
const dated = (closes: string, useBy: string | null = null) => world("superBowl", { closes_at: closes, use_by: useBy, use_by_super_bowl: false, use_by_season: null });

for (const kind of KINDS) {
  const deadline = kind === "week" ? { kind, week: 12 } : { kind };
  const save = (w: ReturnType<typeof world>, over: Row) =>
    updateEvent(w.db, SPECIAL, { title: "Draft Day", opensAt: "2026-12-01T00:00:00.000Z", ...over }, ADMIN, undefined, { now: w.now(), season: w.season });

  test(`${kind}: a dated event whose picking has closed can't be moved to an advance; its title can still change`, async () => {
    for (const useBy of [null, "2027-03-01T00:00:00.000Z"]) {
      const w = dated("2026-12-05T00:00:00.000Z", useBy);
      const before = structuredClone(w.row());
      const refused = await save(w, { deadline });
      assert.ok(!refused.ok && refused.code === "locked" && /would reopen picking/.test(refused.error), JSON.stringify(refused));
      assert.deepEqual(w.row(), before);
      assert.equal((await save(w, { title: "Renamed" })).ok, true);
      assert.deepEqual([w.row().title, w.row().closes_at], ["Renamed", "2026-12-05T00:00:00.000Z"]);
    }
  });

  test(`${kind}: a dated event still open for picks can be moved to an advance`, async () => {
    const w = dated("2027-01-08T00:00:00.000Z");
    const done = await save(w, { deadline });
    assert.equal(done.ok, true, JSON.stringify(done));
    assert.deepEqual([w.row().closes_at, w.row().use_by_super_bowl], [NO_CLOSE, kind === "superBowl"]);
  });
}

test("a dated event whose use-by has passed can't be given a deadline", async () => {
  const w = dated("2026-12-05T00:00:00.000Z", "2026-12-08T00:00:00.000Z");
  const before = structuredClone(w.row());
  const refused = await updateEvent(w.db, SPECIAL, { title: "Draft Day", opensAt: "2026-12-01T00:00:00.000Z", deadline: { kind: "superBowl" } }, ADMIN, undefined, { now: w.now(), season: w.season });
  assert.ok(!refused.ok && refused.code === "locked" && /deadline has passed/.test(refused.error), JSON.stringify(refused));
  assert.deepEqual(w.row(), before);
});

test("changing a live event to a week the league has already advanced out of is refused", async () => {
  const w = world("superBowl");
  w.sync(1, 8);
  const refused = await updateEvent(w.db, SPECIAL, { title: "Draft Day", opensAt: "2026-12-01T00:00:00.000Z", deadline: { kind: "week", week: 8 } }, ADMIN, undefined, { now: w.now(), season: w.season });
  assert.ok(!refused.ok && /already advanced out of Week 8/.test(refused.error), JSON.stringify(refused));
  assert.equal(w.row().use_by_super_bowl, true);
});

// ---------- the refund request's own path ----------

for (const kind of KINDS) {
  test(`${kind}: a refund request is taken before the advance, and refused with no refund row from the advance on`, async () => {
    const w = world(kind);
    assert.equal((await w.pick()).ok, true);
    assert.equal((await w.use()).ok, true);
    const used = w.tables.redemption_uses[0];
    Object.assign(used, { status: "applied", applied_at: w.now().toISOString() });
    const refunds = () => (w.tables.use_refunds ??= []);
    const env: RefundEnv = {
      depsFor: async () => ({ db: refundDb(LEAGUE, w.client), store: {} as never, ub: null, catalog: DEFAULT_CATALOG, now: w.now }),
      teamPlayers: async () => new Set(["1"]),
      eventUseBy: (leagueId, messageId) => eventUseBy(leagueId, messageId, { client: w.client, season: w.season, now: w.now }),
      refund: async () => null, leagueForGuild: async () => null, undo: async () => null, view: async () => null, after: () => undefined,
    };
    const ask = () => askForRefundWith({ id: LEAGUE, slug: "test" }, { userId: "user-1", discordId: ME, admin: false }, { kind: "grant", useId: String(used.message_id).replace("grant:", "") }, env);

    const before = await ask();
    assert.equal(before.status, 200, JSON.stringify(before.body));
    assert.equal(refunds().length, 1);
    refunds().length = 0;

    const mid = w.league.season;
    w.league.season = null;
    assert.equal((await ask()).status, 503);
    assert.equal(refunds().length, 0);
    w.league.season = mid;

    w.advance();
    const late = await ask();
    assert.equal(late.status, 403, JSON.stringify(late.body));
    assert.match(String((late.body as { error?: string }).error), /use-by date of that event has passed/);
    assert.equal(refunds().length, 0);
  });
}

// ---------- events already live when this is deployed ----------

test("a live Super Bowl event whose placeholder close date has passed: the deploy changes nothing, and it runs to its own Super Bowl", async () => {
  const w = world("superBowl", { closes_at: "2026-12-05T00:00:00.000Z", use_by_season: 2028 });
  assert.equal((await w.pick()).ok, true);
  assert.equal((await w.use()).ok, true);
  const snapshot = () => {
    // the cron marks the passed close date for the posts: that column aside
    const event: Row = { ...w.row() };
    delete event.info_message_ids;
    return structuredClone({ event, picks: w.tables.redemptions, uses: w.tables.redemption_uses });
  };
  const before = snapshot();
  for (const [stage, week, year] of [[OFFSEASON_STAGE, 0, 2027], [1, 1, 2028]]) {
    w.sync(stage, week, year);
    await w.cron();
    assert.deepEqual(snapshot(), before, `stage ${stage} of ${year}`);
  }
  assert.equal((await w.use()).ok, true);
  assert.equal((await w.pick(YOU)).ok, true);

  w.sync(OFFSEASON_STAGE, 0, 2028);
  const pick = await w.pick(uuid(5));
  assert.ok(!pick.ok && pick.code === "not_open", JSON.stringify(pick));
  const use = await w.use({ discordId: YOU });
  assert.ok(!use.ok && /expired|use-by/i.test(use.error), JSON.stringify(use));
  assert.deepEqual([w.picks(), w.uses()], [2, 2]);
});

for (const [kind, season, seen] of [["superBowl", 2028, { year: 2027, pulledAt: "2026-11-30T06:00:00.000Z" }], ["week", 2029, { week: WEEK }]] as const) {
  test(`${kind}: saving a new title with the same deadline keeps the season and what was seen`, async () => {
    const w = world(kind, { use_by_season: season, use_by_seen: seen });
    w.sync(OFFSEASON_STAGE, 0);
    const db: RedemptionDb = { ...w.db, setDeadline: async () => assert.fail("the deadline isn't rewritten") };
    const done = await updateEvent(db, SPECIAL, { title: "Renamed", opensAt: "2026-12-01T00:00:00.000Z", deadline: kind === "week" ? { kind, week: WEEK } : { kind } }, ADMIN, undefined, { now: w.now(), season: w.season });
    assert.equal(done.ok, true, JSON.stringify(done));
    assert.deepEqual([w.row().title, w.row().use_by_season, w.row().use_by_seen, w.row().use_by], ["Renamed", season, seen, null]);
  });
}

// ---------- a league read that never answers ----------

const never = () => new Promise<never>(() => {});

for (const [stuck, reads] of [["data file", { slugOf: async () => "test", data: never, ms: 20 }], ["league lookup", { slugOf: never, data: never, ms: 20 }]] as const) {
  test(`a hung ${stuck} read counts as failed: the use and the pick are refused, and the member's lock is let go`, { timeout: 5_000 }, async () => {
    const w = world("superBowl");
    assert.equal((await w.pick()).ok, true);
    const hung = () => seasonNowOf(LEAGUE, reads);
    const use = await w.use({ freshSeason: hung });
    assert.ok(!use.ok && use.code === "unavailable", JSON.stringify(use));
    assert.equal(w.uses(), 0);
    const pick = await redeem(w.db, w.now(), { discordId: YOU, eventId: SPECIAL, optionId: SPECIAL_OPTION }, hung);
    assert.ok(!pick.ok && pick.code === "unavailable", JSON.stringify(pick));
    // the lock went back: the next try is taken, not "busy"
    assert.equal((await w.use()).ok, true);
  });
}

test("a hung read by slug comes back as unread, within the limit", { timeout: 5_000 }, async () => {
  assert.equal(await seasonNow("test", { data: never, ms: 20 }), null);
});

test("a hung read in the cron leaves that stamp for the next run and gets on with the rest", { timeout: 5_000 }, async () => {
  const w = world("superBowl");
  w.advance();
  await redemptionCron({ deadline: w.now().getTime() + 60_000 }, { ...w.cronDeps, data: never, readMs: 20 });
  assert.equal(w.row().use_by, null);
  assert.ok(w.logs.some((l) => /Super Bowl dates of test failed: reading the league data took too long/.test(l)), w.logs.join("\n"));
});

// ---------- making and posting ----------

const draftInput = (deadline: unknown) => ({ title: "Made-up Day", opensAt: "2026-12-01T00:00:00.000Z", deadline, options: [{ items: [{ grantKey: "steroid", qty: 1 }] }] });

for (const kind of KINDS) {
  test(`${kind}: a new event is saved with the advance and no calendar date`, async () => {
    const w = world(kind);
    w.tables.redemption_events.length = 0;
    const made = await createEvent(w.db, draftInput(kind === "week" ? { kind, week: WEEK } : { kind }), ADMIN);
    assert.equal(made.ok, true, JSON.stringify(made));
    assert.deepEqual(
      [w.row().closes_at, w.row().use_by, w.row().use_by_super_bowl, w.row().use_by_season, w.row().use_by_seen],
      [NO_CLOSE, null, kind === "superBowl", null, kind === "week" ? { week: WEEK } : null]);
  });
}

const draft = (kind: Kind, over: Row = {}) => world(kind, { published_at: null, ...deadlineColumns(kind, null), ...over });
const publish = (w: ReturnType<typeof world>) => publishEvent(w.db, w.now(), { eventId: SPECIAL, by: ADMIN }, w.season);

test("posting a week deadline records the season it runs to; after that week it is refused", async () => {
  const before = draft("week");
  assert.equal((await publish(before)).ok, true);
  assert.equal(before.row().use_by_season, 2027);

  const after = draft("week");
  after.sync(1, WEEK);
  const refused = await publish(after);
  assert.ok(!refused.ok && /already advanced out of Week 5/.test(refused.error), JSON.stringify(refused));
  assert.equal(after.row().published_at, null);

  // in the offseason the week is next season's, and picking is open until then
  const off = draft("week");
  off.sync(OFFSEASON_STAGE, 0);
  assert.equal((await publish(off)).ok, true);
  assert.equal(off.row().use_by_season, 2028);
  assert.equal((await off.pick()).ok, true);

  const unread = draft("week");
  unread.league.season = null;
  const no = await publish(unread);
  assert.ok(!no.ok && no.code === "unavailable");
  assert.equal(unread.row().published_at, null);
});

test("a Super Bowl deadline posted in the offseason runs to the next one", async () => {
  const w = draft("superBowl");
  w.sync(OFFSEASON_STAGE, 0);
  assert.equal((await publish(w)).ok, true);
  assert.equal((await w.pick()).ok, true);
  w.sync(OFFSEASON_STAGE, 0);
  await w.cron();
  assert.deepEqual([w.row().use_by_season, w.row().use_by], [2028, null]);
  w.sync(1, 2, 2028);
  await w.cron();
  assert.equal((await w.pick(YOU)).ok, true);
  w.sync(OFFSEASON_STAGE, 0, 2028);
  assert.equal((await w.pick(uuid(5))).ok, false);
  await w.cron();
  assert.equal(w.row().use_by, w.now().toISOString());
});

test("a season the cron hasn't recorded yet still closes picking at the advance, going by the pull before the open", async () => {
  const w = world("superBowl", { opens_at: "2026-12-11T00:00:00.000Z", use_by_season: null, use_by_seen: { year: 2027, pulledAt: "2026-12-10T06:00:00.000Z" } });
  w.clock.at = new Date("2026-12-11T12:00:00.000Z");
  w.sync(OFFSEASON_STAGE, 0);
  const late = await w.pick();
  assert.ok(!late.ok && late.code === "not_open", JSON.stringify(late));
});

test("a posted week deadline with no season recorded takes no pick: it can't be told whether the week has gone", async () => {
  const w = world("week", { use_by_season: null });
  const no = await w.pick();
  assert.ok(!no.ok && no.code === "unavailable", JSON.stringify(no));
  assert.equal(w.picks(), 0);
});

test("an unlock works between the advance and the stamp when the cron never recorded the season", async () => {
  const w = world("superBowl", { opens_at: "2026-12-11T00:00:00.000Z", use_by_season: null, use_by_seen: { year: 2027, pulledAt: "2026-12-10T06:00:00.000Z" } });
  w.clock.at = new Date("2026-12-11T12:00:00.000Z");
  w.sync(1, 3);
  assert.equal((await w.pick()).ok, true);
  w.advance();
  assert.equal((await w.use()).ok, false);
  const unlocked = await w.unlock();
  assert.equal(unlocked.ok, true, JSON.stringify(unlocked));
  assert.equal((await w.use()).ok, true);
});

test("a draft with only calendar dates can't be posted", async () => {
  const w = world("superBowl", { published_at: null, use_by_super_bowl: false, use_by_season: null, closes_at: "2027-01-08T00:00:00.000Z" });
  const refused = await publish(w);
  assert.ok(!refused.ok && /no deadline yet/.test(refused.error), JSON.stringify(refused));
  assert.equal(w.row().published_at, null);
});

for (const kind of KINDS) {
  test(`${kind}: posted, stamped, taken back to draft and posted again: the old stamp doesn't close it`, async () => {
    const w = world(kind);
    w.advance();
    await w.cron();
    w.later();
    assert.ok(w.row().use_by);
    assert.equal((await unpublishEvent(w.db, { eventId: SPECIAL })).ok, true);
    if (kind === "week") {
      const gone = await publish(w);
      assert.ok(!gone.ok && /pick a later week/.test(gone.error), "not into the week that has just passed");
      w.sync(OFFSEASON_STAGE, 0);
    }
    const posted = await publish(w);
    assert.equal(posted.ok, true, JSON.stringify(posted));
    // a week is placed in the season it runs to now; a Super Bowl one is worked out afresh by the cron
    assert.equal(w.row().use_by, null);
    assert.equal(w.row().use_by_season, kind === "week" ? 2028 : null);
    assert.equal((await w.pick()).ok, true);
  });
}

// ---------- old dates ----------

test("a live Super Bowl event with a placeholder close date stays open past it, until the advance is stamped", async () => {
  const w = world("superBowl", { closes_at: "2026-12-05T00:00:00.000Z" });
  assert.equal(eventPhase(await w.event(), w.now()), "open");
  assert.equal((await w.pick()).ok, true);
  w.advance();
  await w.cron();
  assert.equal(w.row().closes_at, w.row().use_by);
});

// ---------- the week's stamp ----------

test("the cron stamps a week deadline once its week has passed, and not one an admin has just moved", async () => {
  const w = world("week");
  w.sync(1, WEEK - 1);
  await w.cron();
  assert.equal(w.row().use_by, null, "still in Week 5");
  w.sync(1, WEEK);
  const [waiting] = await loadWaitingWeekEvents(w.client);
  assert.deepEqual([waiting.week, waiting.season], [WEEK, 2027]);
  w.row().use_by_seen = { week: 12 };
  assert.equal(await stampWeekEvent(waiting, w.now(), w.client), false);
  assert.equal(w.row().use_by, null);
  w.row().use_by_seen = { week: WEEK };
  await w.cron();
  assert.equal(w.row().use_by, w.now().toISOString());
  assert.deepEqual(await loadWaitingWeekEvents(w.client), []);
});

// ---------- the words ----------

for (const kind of KINDS) {
  test(`${kind}: the info post and the tracker say the advance, never a date`, async () => {
    const w = world(kind);
    const [e] = await loadEvents(LEAGUE, {}, w.client);
    const info = infoLines(e, { link: "https://example.test/x" }).join("\n");
    assert.ok(info.includes(`to ${WORDS[kind]}.`) && info.includes(`Use your items before ${WORDS[kind]}.`), info);
    assert.doesNotMatch(info, /9999|253370/);
    assert.equal((info.match(/<t:/g) ?? []).length, 1, "only when picking opens");
    const tracker = trackerLines(e, [], [], w.now()).join("\n");
    assert.ok(tracker.includes(`Picking closes and unused items expire at ${WORDS[kind]}.`), tracker);
  });
}

// ---------- a refund asked in time and applied later ----------

for (const kind of KINDS) {
  /** One of the two units used before the advance, its refund asked then too. */
  const asked = async () => {
    const w = world(kind);
    assert.equal((await w.pick()).ok, true);
    assert.equal((await w.use()).ok, true);
    assert.equal(await w.refundOpen(), true);
    const apply = () => { w.later(); Object.assign(w.tables.redemption_uses[0], { status: "refunded", applied_at: w.now().toISOString() }); w.later(); };
    return { ...w, apply };
  };

  test(`${kind}: a refund applied between the advance and the stamp comes back expired, and an admin can unlock it`, async () => {
    const w = await asked();
    w.advance();
    w.apply();
    assert.equal((await w.use()).ok, false);
    w.later();
    await w.cron();
    w.later();
    assert.equal((await w.use()).ok, false, "it counts as refunded before the use-by");
    assert.equal((await w.unlock()).ok, true);
    assert.equal((await w.use()).ok, true);
  });

  test(`${kind}: a refund applied after the stamp comes back usable, and only that unit`, async () => {
    const w = await asked();
    w.advance();
    await w.cron();
    w.apply();
    w.later();
    assert.equal((await w.use()).ok, true);
    assert.equal((await w.use()).ok, false, "the unit that expired unused stays expired");
  });
}
