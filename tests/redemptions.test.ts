// Holiday redemptions: holdings, what members see, and the rules for making, publishing, picking and cancelling, against a fake database.
// Pure checks: no network, no database; all ids are made up.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  cancelRedemption, createEvent, deleteEvent, nextOptionLabel, NO_CLOSE, NO_EVENT_TEXT, publishEvent, redeem, unpublishEvent, updateEvent,
  type CleanOption, type EventFields, type RedemptionDb,
} from "../src/lib/redemptions/actions";
import { eventPhase, holdings, isLocked, isOpen, memberEvents, storeLink } from "../src/lib/redemptions/holdings";
import { redemptionDb } from "../src/lib/redemptions/db";
import { whoMayRedeem, type MemberDeps } from "../src/lib/redemptions/site";
import { grantChoices, grantDescription } from "../src/lib/redemptions/inventory";
import { DEV_STEP_KEY, MINI_OR_BULK_KEY, MINI_STEROID, SPECIAL_BULK } from "../src/lib/redemptions/specials";
import type { EventInput, GrantUse, Redemption, RedemptionEvent } from "../src/lib/redemptions/types";

const ME = "100000000000000001";
const OTHER = "100000000000000002";
const ADMIN = "100000000000000009";
const NOW = new Date("2026-12-24T12:00:00.000Z");
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

/** The plan's example event, as the editor sends it. */
const EXAMPLE: EventInput = {
  title: "Holiday redemption",
  opensAt: "2026-12-24T05:00:00.000Z",
  deadline: { kind: "superBowl" },
  options: [
    { label: "Option A", items: [{ grantKey: DEV_STEP_KEY, qty: 2 }, { grantKey: "steroid", qty: 2 }, { grantKey: "ota_xl", qty: 3 }, { grantKey: "amnesty", qty: 1 }] },
    { label: "Option B", items: [{ grantKey: DEV_STEP_KEY, qty: 1 }, { grantKey: "steroid", qty: 1 }, { grantKey: MINI_OR_BULK_KEY, qty: 3 }, { grantKey: "ota_xl", qty: 5 }] },
  ],
};

/** The dates of an event made before deadlines were advances: one already live keeps them. */
const OLD = { closesAt: "2026-12-27T05:00:00.000Z", useBy: "2027-01-15T05:00:00.000Z", useBySuperBowl: false };

function fakeDb() {
  let n = 0;
  const events = new Map<string, RedemptionEvent>();
  const picks: Redemption[] = [];
  const uses: GrantUse[] = [];
  const locks = new Set<string>();
  /** How often saveEvent was asked to replace options. */
  const rewrites = { count: 0 };
  const build = (options: CleanOption[]) => options.map((o) => ({ id: uuid(++n), label: o.label, items: o.items.map((i) => ({ id: uuid(++n), ...i })) }));
  const db: RedemptionDb = {
    async event(id) { return events.get(id) ?? null; },
    async hasRedemption(id) { return picks.some((p) => p.eventId === id); },
    async saveEvent(id, fields: EventFields, options) {
      if (id == null) {
        const made = uuid(++n);
        events.set(made, { id: made, ...fields, publishedAt: null, options: build(options!) });
        return { status: "ok", id: made };
      }
      const old = events.get(id);
      if (!old) return { status: "not_found" };
      if (options && picks.some((p) => p.eventId === id)) return { status: "locked" };
      if (options) rewrites.count++;
      events.set(id, { ...old, ...fields, options: options ? build(options) : old.options });
      return { status: "ok", id };
    },
    async publishEvent(id, _by, at, season) {
      const e = events.get(id);
      if (!e || e.publishedAt) return false;
      events.set(id, { ...e, publishedAt: at, ...(season == null ? {} : { useBySeason: season }) });
      return true;
    },
    async deadlineReady() { return true; },
    async setDeadline(id, d, o = {}) {
      const e = events.get(id);
      if (!e || (o.unstamped && e.useBy != null)) return false;
      events.set(id, { ...e, closesAt: NO_CLOSE, useBy: null, useBySuperBowl: d.kind === "superBowl", useByWeek: d.kind === "week" ? d.week : undefined, useBySeason: o.season ?? undefined, useBySeen: null });
      return true;
    },
    async unpublishEvent(id) {
      const e = events.get(id);
      if (!e) return "not_found";
      if (picks.some((p) => p.eventId === id)) return "redeemed";
      events.set(id, { ...e, publishedAt: null });
      return "ok";
    },
    async deleteDraft(id) {
      const e = events.get(id);
      return e && !e.publishedAt ? events.delete(id) : false;
    },
    async activeRedemption(eventId, discordId) { return picks.find((p) => p.eventId === eventId && p.discordUserId === discordId && p.status === "active") ?? null; },
    async addRedemption({ eventId, discordId, optionId }) {
      if (!events.get(eventId)?.publishedAt) return "hidden";
      if (picks.some((p) => p.eventId === eventId && p.discordUserId === discordId && p.status === "active")) return "already";
      picks.push({ id: uuid(++n), eventId, discordUserId: discordId, optionId, status: "active", redeemedAt: NOW.toISOString() });
      return "ok";
    },
    async redemption(id) { return picks.find((p) => p.id === id) ?? null; },
    async usesOf(id) { return uses.filter((u) => u.redemptionId === id); },
    async cancelRedemption(id) {
      const p = picks.find((x) => x.id === id);
      if (!p || p.status !== "active") return false;
      p.status = "cancelled";
      return true;
    },
    async lock(discordId) { if (locks.has(discordId)) return "busy"; locks.add(discordId); return "ok"; },
    async unlock(discordId) { locks.delete(discordId); },
  };
  return { db, events, picks, uses, locks, rewrites };
}

/** A fake database with the example event saved: a draft, or (`live`) posted and given the old calendar dates. */
async function withEvent(live = true, input: EventInput = EXAMPLE) {
  const f = fakeDb();
  const made = await createEvent(f.db, input, ADMIN);
  assert.ok(made.ok);
  if (live) {
    assert.ok((await publishEvent(f.db, NOW, { eventId: made.id, by: ADMIN })).ok);
    f.events.set(made.id, { ...f.events.get(made.id)!, ...OLD });
  }
  const event = () => f.events.get(made.id)!;
  const option = (i: number) => event().options[i].id;
  // the synced league is mid-season, so no advance has come
  const season = async () => ({ year: 2027, stage: 1, week: 10, pulledAt: NOW.toISOString() });
  const pick = (who = ME, i = 1, at = NOW) => redeem(f.db, at, { discordId: who, eventId: made.id, optionId: option(i) }, season);
  return { ...f, id: made.id, event, option, pick };
}
const visible = (f: { events: Map<string, RedemptionEvent>; picks: Redemption[] }, at = NOW, who = ME) =>
  memberEvents([...f.events.values()], f.picks.filter((p) => p.discordUserId === who), [], at);

// ---------- the editor's data shape ----------

test("the plan's example event (two options, store items and special grants) can be expressed and saved", async () => {
  const { event } = await withEvent(false);
  const shown = event().options.map((o) => ({ label: o.label, items: o.items.map((i) => `${i.qty} ${i.label}`) }));
  assert.deepEqual(shown, [
    { label: "Option A", items: ["2 Dev Increase", "2 Steroid", "3 OTA-XL", "1 Amnesty"] },
    { label: "Option B", items: ["1 Dev Increase", "1 Steroid", "3 Mini Steroid / Special Bulk", "5 OTA-XL"] },
  ]);
  assert.deepEqual(event().options[1].items[2].special, { kind: "mini_or_bulk" });
});

test("the specials: a mini steroid leaves Speed alone and a special bulk doesn't lower it", () => {
  assert.deepEqual(MINI_STEROID.add, { ACC: 1, AGI: 1, COD: 1, JMP: 1 });
  assert.deepEqual(SPECIAL_BULK.add, { STR: 2 });
  assert.equal(SPECIAL_BULK.weight, 10);
  assert.ok(grantDescription(MINI_OR_BULK_KEY)!.includes(MINI_STEROID.effect));
  const keys = grantChoices().map((c) => c.key);
  assert.equal(new Set(keys).size, keys.length);
  for (const k of ["ota_xl", "steroid", "amnesty", DEV_STEP_KEY, MINI_OR_BULK_KEY, "special:custom"]) assert.ok(keys.includes(k), k);
});

test("a custom grant is named by its text; an item's name never comes from the request", async () => {
  const f = fakeDb();
  const made = await createEvent(f.db, { ...EXAMPLE, options: [{ items: [{ grantKey: "special:custom", qty: 1, text: "  +1 Kick Power  " }, { grantKey: "ota", qty: "2", label: "Free money" }] }] }, ADMIN);
  assert.ok(made.ok);
  const [o] = f.events.get(made.id)!.options;
  assert.equal(o.label, "Option A");
  assert.deepEqual(o.items.map((i) => [i.label, i.qty, i.special]), [["+1 Kick Power", 1, { kind: "custom", text: "+1 Kick Power" }], ["OTA", 2, null]]);
});

test("bad events are refused with a reason", async () => {
  const bad = async (change: Record<string, unknown>, want: RegExp) => {
    const f = fakeDb();
    const r = await createEvent(f.db, { ...EXAMPLE, ...change }, ADMIN);
    assert.ok(!r.ok && r.code === "invalid" && r.errors!.some((e) => want.test(e)), `${JSON.stringify(change)} -> ${r.ok ? "accepted" : r.errors}`);
    assert.equal(f.events.size, 0);
  };
  const one = (item: Record<string, unknown>) => ({ options: [{ items: [item] }] });
  await bad({ title: "  " }, /title/);
  await bad({ opensAt: "2026-12-24T05:00" }, /opens/); // no time zone
  await bad({ deadline: undefined }, /Choose when picking closes/);
  await bad({ deadline: { kind: "date", at: "2026-12-27T05:00:00.000Z" } }, /Choose when picking closes/);
  await bad({ deadline: { kind: "week" } }, /from 1 to 18/);
  await bad({ deadline: { kind: "week", week: 0 } }, /from 1 to 18/);
  await bad({ deadline: { kind: "week", week: 19 } }, /from 1 to 18/);
  await bad({ deadline: { kind: "week", week: 2.5 } }, /from 1 to 18/);
  await bad({ options: [] }, /at least one option/);
  await bad({ options: [{ items: [] }] }, /no items/);
  await bad(one({ grantKey: "money", qty: 1 }), /pick an item/);
  await bad(one({ grantKey: "ota", qty: 0 }), /quantity/);
  await bad(one({ grantKey: "ota", qty: 1.5 }), /quantity/);
  await bad(one({ grantKey: "special:custom", qty: 1, text: " " }), /custom item/);
  await bad({ options: [{ items: [{ grantKey: "ota", qty: 1 }, { grantKey: "ota", qty: 2 }] }] }, /twice/);
  await bad({ options: [{ label: "A", items: [{ grantKey: "ota", qty: 1 }] }, { label: "a", items: [{ grantKey: "ota", qty: 1 }] }] }, /called/);
});

// ---------- holdings ----------

test("holdings are the picked option's items minus the uses that aren't cancelled", async () => {
  const { event } = await withEvent();
  const items = event().options[1].items;
  const use = (item: number, qty: number, status: GrantUse["status"], redemptionId = uuid(500)): GrantUse => ({ redemptionId, optionItemId: items[item].id, qty, status });
  const uses = [use(2, 1, "pending"), use(2, 1, "applied"), use(2, 1, "cancelled"), use(3, 2, "cancelling"), use(0, 1, "applied", uuid(501))];
  const held = holdings({ id: uuid(500), status: "active" }, items, uses, event().useBy, NOW);
  assert.deepEqual(held.map((h) => [h.label, h.granted, h.left]), [["Dev Increase", 1, 1], ["Steroid", 1, 1], ["Mini Steroid / Special Bulk", 3, 1], ["OTA-XL", 5, 3]]);
  assert.ok(held.every((h) => !h.expired && h.useBy === OLD.useBy));
  assert.ok(holdings({ id: uuid(500), status: "active" }, items, [], event().useBy, new Date(OLD.useBy!)).every((h) => h.expired));
  assert.ok(holdings({ id: uuid(500), status: "active" }, items, [], null, new Date("2030-01-01T00:00:00Z")).every((h) => !h.expired && h.left === h.granted));
  assert.deepEqual(holdings({ id: uuid(500), status: "cancelled" }, items, uses, null, NOW), []);
});

test("an event is open from opensAt up to closesAt, and only once published", () => {
  const e = { opensAt: EXAMPLE.opensAt, closesAt: OLD.closesAt, useBy: null, publishedAt: NOW.toISOString() };
  const at = (iso: string) => new Date(iso);
  assert.equal(eventPhase(e, at("2026-12-24T04:59:59Z")), "upcoming");
  assert.equal(eventPhase(e, at(EXAMPLE.opensAt)), "open");
  assert.equal(eventPhase(e, at(OLD.closesAt)), "closed");
  assert.equal(isOpen(e, NOW), true);
  assert.equal(isOpen({ ...e, publishedAt: null }, NOW), false);
  assert.equal(isOpen(e, at(OLD.closesAt)), false);
});

// ---------- drafts ----------

test("a new event is a draft, hidden from the member listing even after it would have opened", async () => {
  const f = await withEvent(false);
  assert.equal(f.event().publishedAt, null);
  for (const at of ["2026-12-20T00:00:00Z", "2026-12-25T00:00:00Z", "2027-02-01T00:00:00Z"]) assert.deepEqual(visible(f, new Date(at)), []);
});

test("a pick on a draft is refused exactly like a pick on an event that doesn't exist", async () => {
  const f = await withEvent(false);
  const draft = await f.pick();
  const none = await redeem(f.db, NOW, { discordId: ME, eventId: uuid(999), optionId: uuid(998) });
  assert.deepEqual(draft, none);
  assert.ok(!draft.ok && draft.error === NO_EVENT_TEXT);
  assert.equal(f.picks.length, 0);
});

test("publishing shows the event and lets members pick; publishing twice says it's live already", async () => {
  const f = await withEvent(false);
  const done = await publishEvent(f.db, NOW, { eventId: f.id, by: ADMIN });
  assert.ok(done.ok && done.title === EXAMPLE.title);
  assert.equal(f.event().publishedAt, NOW.toISOString());
  assert.equal(visible(f).length, 1);
  const again = await publishEvent(f.db, NOW, { eventId: f.id, by: ADMIN });
  assert.ok(!again.ok && again.code === "already");
  const r = await f.pick();
  assert.ok(r.ok && r.option === "Option B");
  assert.equal(visible(f)[0].mine!.option, "Option B");
  assert.equal(visible(f, NOW, OTHER)[0].mine, null);
});

test("a published event shows before it opens (no picking yet) and, once closed, only to those who picked", async () => {
  const f = await withEvent();
  const before = new Date("2026-12-23T00:00:00Z"), after = new Date("2026-12-28T00:00:00Z");
  assert.deepEqual(visible(f, before).map((e) => e.phase), ["upcoming"]);
  const early = await f.pick(ME, 0, before);
  assert.ok(!early.ok && early.code === "not_open");
  assert.ok((await f.pick()).ok);
  assert.equal(visible(f, after).length, 1);
  assert.deepEqual(visible(f, after, OTHER), []);
});

test("an event can go back to draft only while nobody has redeemed", async () => {
  const f = await withEvent();
  assert.ok((await unpublishEvent(f.db, { eventId: f.id })).ok);
  assert.deepEqual(visible(f), []);
  // one on the old calendar dates has to be given a deadline before it can be posted again
  const dated = await publishEvent(f.db, NOW, { eventId: f.id, by: ADMIN });
  assert.ok(!dated.ok && /no deadline yet/.test(dated.error));
  assert.ok((await updateEvent(f.db, f.id, EXAMPLE, ADMIN, undefined, { now: NOW })).ok);
  assert.ok((await publishEvent(f.db, NOW, { eventId: f.id, by: ADMIN })).ok);
  assert.ok((await f.pick()).ok);
  const refused = await unpublishEvent(f.db, { eventId: f.id });
  assert.ok(!refused.ok && refused.code === "locked");
  assert.ok(f.event().publishedAt);
  // a cancelled pick still counts: the member has seen it
  assert.ok((await cancelRedemption(f.db, NOW, { redemptionId: f.picks[0].id, by: ADMIN, requestId: "r1" })).ok);
  assert.equal((await unpublishEvent(f.db, { eventId: f.id })).ok, false);
});

// ---------- the store page's link ----------

test("the store page's link is about this member: something to pick, or items of their own left to use", async () => {
  const f = await withEvent();
  const after = new Date("2026-12-28T00:00:00Z"), expired = new Date(OLD.useBy!);
  const link = (who: string, at = NOW, uses: GrantUse[] = []) => storeLink([...f.events.values()], f.picks.filter((p) => p.discordUserId === who), uses, at);
  assert.equal(link(ME), "open");
  assert.equal(link(ME, new Date("2026-12-23T00:00:00Z")), null, "not open yet");
  assert.equal(link(ME, after), null, "closed and never picked");
  assert.ok((await f.pick()).ok);
  assert.equal(link(ME), "held", "picked: nothing left to choose, items to use");
  assert.equal(link(ME, after), "held");
  assert.equal(link(OTHER), "open");
  assert.equal(link(OTHER, after), null, "someone else's items are not theirs");
  assert.equal(link(ME, expired), null, "past the use-by date");
  const [p] = f.picks;
  const spent = f.event().options[1].items.map((i): GrantUse => ({ redemptionId: p.id, optionItemId: i.id, qty: i.qty, status: "applied" }));
  assert.equal(link(ME, after, spent), null, "all used");
  assert.equal(link(ME, after, spent.slice(1)), "held", "one line left");
  assert.ok((await cancelRedemption(f.db, NOW, { redemptionId: p.id, by: ADMIN, requestId: "r1" })).ok);
  assert.equal(link(ME), "open", "a cancelled pick: pick again");
  assert.equal(link(ME, after), null, "a cancelled pick holds nothing");
  const draft = await withEvent(false);
  assert.equal(storeLink([...draft.events.values()], [], [], NOW), null, "a draft");
});

// ---------- option names ----------

test("an added option takes the first letter not in use", () => {
  assert.equal(nextOptionLabel([]), "Option A");
  assert.equal(nextOptionLabel(["Option A", "Option B"]), "Option C");
  assert.equal(nextOptionLabel(["Option B"]), "Option A", "after removing A");
  assert.equal(nextOptionLabel(["Option A", "Option C"]), "Option B");
  assert.equal(nextOptionLabel([" option a ", "Big bundle"]), "Option B");
  assert.equal(nextOptionLabel(["", "Option C"]), "Option B", "a blank name uses its position's letter");
});

// ---------- deleting a draft ----------

test("a draft can be deleted for good", async () => {
  const f = await withEvent(false);
  const r = await deleteEvent(f.db, { eventId: f.id });
  assert.ok(r.ok && r.title === EXAMPLE.title);
  assert.equal(f.events.size, 0);
  const again = await deleteEvent(f.db, { eventId: f.id });
  assert.ok(!again.ok && again.code === "not_found");
});

test("a posted event, or one anyone has redeemed, can't be deleted", async () => {
  const f = await withEvent();
  const refused = async (db: RedemptionDb = f.db) => {
    const r = await deleteEvent(db, { eventId: f.id });
    assert.ok(!r.ok && r.code === "locked");
    assert.equal(f.events.size, 1);
  };
  await refused();
  // posted between the check and the delete: the conditional delete takes nothing
  await refused({ ...f.db, event: async (id) => ({ ...(await f.db.event(id))!, publishedAt: null }) });
  assert.ok((await f.pick()).ok);
  assert.ok((await cancelRedemption(f.db, NOW, { redemptionId: f.picks[0].id, by: ADMIN, requestId: "r1" })).ok);
  f.events.set(f.id, { ...f.event(), publishedAt: null }); // can't happen through the app; a cancelled pick still blocks
  await refused();
});

/** Supabase's query builder, as far as the event lookup and the delete use it, over rows in memory. */
function fakeClient(tables: Record<string, Record<string, unknown>[]>) {
  const from = (table: string) => {
    const tests: ((r: Record<string, unknown>) => boolean)[] = [];
    let removing = false;
    const hits = () => tables[table].filter((r) => tests.every((t) => t(r)));
    const run = () => {
      const data = hits();
      if (removing) tables[table] = tables[table].filter((r) => !data.includes(r));
      return { data, count: data.length, error: null };
    };
    const q = {
      select: () => q,
      delete: () => { removing = true; return q; },
      eq: (col: string, value: unknown) => { tests.push((r) => r[col] === value); return q; },
      is: (col: string, value: unknown) => { tests.push((r) => (r[col] ?? null) === value); return q; },
      // the Super Bowl setting's read (migration 0036) pages through the events
      order: () => q,
      range: () => q,
      maybeSingle: async () => ({ data: hits()[0] ?? null, error: null }),
      then: (done: (x: ReturnType<typeof run>) => unknown) => Promise.resolve(run()).then(done),
    };
    return q;
  };
  return () => ({ from }) as never;
}

test("another league's event is refused: the lookup and the delete are scoped to the league", async () => {
  const tables = {
    redemption_events: [{ id: uuid(1), league_id: "league-a", title: "Holiday", opens_at: EXAMPLE.opensAt, closes_at: OLD.closesAt, use_by: null, published_at: null } as Record<string, unknown>],
    redemptions: [] as Record<string, unknown>[],
  };
  const client = fakeClient(tables);
  const other = redemptionDb("league-b", client), own = redemptionDb("league-a", client);
  const r = await deleteEvent(other, { eventId: uuid(1) });
  assert.ok(!r.ok && r.code === "not_found");
  assert.equal(await other.deleteDraft(uuid(1)), false);
  assert.equal(tables.redemption_events.length, 1);
  assert.ok((await deleteEvent(own, { eventId: uuid(1) })).ok);
  assert.equal(tables.redemption_events.length, 0);
});

// ---------- who may redeem ----------

test("a signed-in league member with a linked Discord account may redeem; no store is involved", async () => {
  const deps: MemberDeps = {
    leagueId: async (slug) => (slug === "no-store" ? uuid(7) : null),
    userId: async () => "user-1",
    isMember: async () => true,
    discordId: async () => ME,
  };
  assert.deepEqual(await whoMayRedeem("no-store", deps), { ok: true, leagueId: uuid(7), userId: "user-1", discordId: ME });
  const refused = async (change: Partial<MemberDeps>, state: string, status: number, slug = "no-store") => {
    const who = await whoMayRedeem(slug, { ...deps, ...change });
    assert.ok(!who.ok && who.state === state && who.status === status, state);
  };
  await refused({}, "missing", 404, "elsewhere");
  await refused({ userId: async () => null }, "signin", 401);
  await refused({ isMember: async () => false }, "notMember", 403);
  await refused({ discordId: async () => null }, "nolink", 403);
});

// ---------- picking ----------

test("one pick per member per event, also when two requests race past the check", async () => {
  const f = await withEvent();
  assert.ok((await f.pick()).ok);
  const twice = await f.pick(ME, 0);
  assert.ok(!twice.ok && twice.code === "already" && /Option B/.test(twice.error));
  assert.ok((await f.pick(OTHER, 0)).ok, "another member picks for themselves");
  // the database's unique index is the last word
  const blind: RedemptionDb = { ...f.db, activeRedemption: async () => null };
  const raced = await redeem(blind, NOW, { discordId: ME, eventId: f.id, optionId: f.option(0) });
  assert.ok(!raced.ok && raced.code === "already");
  assert.equal(f.picks.length, 2);
});

test("a pick is refused when picking has closed, when the option isn't the event's, or the request is garbled", async () => {
  const f = await withEvent();
  const closed = await f.pick(ME, 0, new Date(OLD.closesAt));
  assert.ok(!closed.ok && closed.code === "not_open" && /closed/.test(closed.error));
  const stray = await redeem(f.db, NOW, { discordId: ME, eventId: f.id, optionId: uuid(999) });
  assert.ok(!stray.ok && stray.code === "changed");
  const junk = await redeem(f.db, NOW, { discordId: ME, eventId: f.id, optionId: "1 or 1=1" });
  assert.ok(!junk.ok && junk.code === "bad");
  assert.equal(f.picks.length, 0);
});

// ---------- the lock ----------

test("options can change until someone picks; unchanged options aren't rewritten", async () => {
  const f = await withEvent();
  const ids = () => f.event().options.map((o) => o.id);
  const before = ids();
  assert.ok((await updateEvent(f.db, f.id, { ...EXAMPLE, title: "Winter redemption" }, ADMIN, undefined, { now: NOW })).ok);
  assert.deepEqual(ids(), before);
  assert.equal(f.rewrites.count, 0);
  const changed = { ...EXAMPLE, options: [{ label: "Option A", items: [{ grantKey: "ota", qty: 1 }] }] };
  assert.ok((await updateEvent(f.db, f.id, changed, ADMIN, undefined, { now: NOW })).ok);
  assert.equal(f.event().options.length, 1);
});

test("after a pick the options are refused, but title and dates still save", async () => {
  const f = await withEvent();
  assert.equal(isLocked(f.picks), false);
  assert.ok((await f.pick()).ok);
  assert.equal(isLocked(f.picks), true);
  const refused = async (change: Record<string, unknown>) => {
    const r = await updateEvent(f.db, f.id, { ...EXAMPLE, ...change }, ADMIN, undefined, { now: NOW });
    assert.ok(!r.ok && r.code === "locked", JSON.stringify(change));
  };
  await refused({ options: [EXAMPLE.options[0]] });
  await refused({ options: [EXAMPLE.options[0], { ...EXAMPLE.options[1], items: [{ grantKey: "ota_xl", qty: 6 }] }] });
  // the editor of a locked event sends no options; sending the same ones is fine too
  const header = { title: "New title", opensAt: EXAMPLE.opensAt };
  assert.ok((await updateEvent(f.db, f.id, header, ADMIN, undefined, { now: NOW })).ok);
  assert.ok((await updateEvent(f.db, f.id, { ...EXAMPLE, title: "Again" }, ADMIN, undefined, { now: NOW })).ok);
  assert.equal(f.event().title, "Again");
  // the database refuses too, for a pick made between the check and the save
  const blind: RedemptionDb = { ...f.db, hasRedemption: async () => false };
  const raced = await updateEvent(blind, f.id, { ...EXAMPLE, options: [EXAMPLE.options[0]] }, ADMIN, undefined, { now: NOW });
  assert.ok(!raced.ok && raced.code === "locked");
});

// ---------- cancelling ----------

test("an admin's cancel frees the member to pick again, unless something from the pick is used", async () => {
  const f = await withEvent();
  assert.ok((await f.pick()).ok);
  const [p] = f.picks;
  const cancel = () => cancelRedemption(f.db, NOW, { redemptionId: p.id, by: ADMIN, requestId: "r1" });
  const use: GrantUse = { redemptionId: p.id, optionItemId: f.event().options[1].items[0].id, qty: 1, status: "pending" };
  f.uses.push(use);
  for (const status of ["pending", "applied", "cancelling"] as const) {
    use.status = status;
    const r = await cancel();
    assert.ok(!r.ok && r.code === "has_uses", status);
  }
  use.status = "cancelled";
  f.locks.add(ME);
  const busy = await cancel();
  assert.ok(!busy.ok && busy.code === "busy");
  f.locks.delete(ME);
  assert.ok((await cancel()).ok);
  assert.equal(f.locks.size, 0, "the lock is let go");
  const again = await cancel();
  assert.ok(!again.ok && again.code === "already");
  assert.ok((await f.pick(ME, 0)).ok);
});
