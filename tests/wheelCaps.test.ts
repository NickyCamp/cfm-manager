// A wheel that follows the store's OTA caps (Nick, 2026-12-31): the store's season cap and limit per rating on its OTAs, still no limits;
// an unticked wheel as before. The world is wheelWorld.ts: the real adapters over an in-memory client.
import { test } from "node:test";
import assert from "node:assert/strict";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import { HeldGrants } from "../src/components/league/redemptions/HeldGrants";
import { WheelEditor } from "../src/components/league/redemptions/WheelEditor";
import { redeemCmd, type RedeemEnv } from "../src/lib/discord/redeemCommands";
import { loadCalcRedeemed } from "../src/lib/redemptions/calcLoad";
import { otaShape, sourcePlan, type CalcGrant, type Redeemed, type ShapeStep, type SourceContext } from "../src/lib/redemptions/calcPlan";
import { loadEvents, loadRedemptions } from "../src/lib/redemptions/db";
import { checkGrantUse, type GrantContext } from "../src/lib/redemptions/grantCheck";
import { redeemPort } from "../src/lib/redemptions/discordPort";
import { DEFAULT_REDEMPTION_CATALOG } from "../src/lib/redemptions/inventory";
import { grantUseFor, type ActionDeps, type UseData } from "../src/lib/redemptions/site";
import { storeCapsCatalog } from "../src/lib/redemptions/storeCaps";
import { STORE_CAPS_UNREAD, storeCapped } from "../src/lib/redemptions/wheel";
import { createWheel, postWheel, updateWheel } from "../src/lib/redemptions/wheelActions";
import { wheelDb } from "../src/lib/redemptions/wheelDb";
import { wheelSummary } from "../src/lib/redemptions/wheelSite";
import { DEFAULT_CATALOG } from "../src/lib/store/catalogDoc/defaults";
import { pointsEffect } from "../src/lib/store/catalogDoc/lookup";
import type { Catalog } from "../src/lib/store/catalogDoc/types";
import { RATING_KEY, type UseDetails } from "../src/lib/store/eligibility";
import { otaSeasonCap } from "../src/lib/store/rules";
import { DEFAULT_SEASON_STARTS } from "../src/lib/store/items";
import { limitRows } from "../src/lib/store/limits";
import { planOtas, splitLeftover } from "../src/lib/store/plan";
import type { QueueRow } from "../src/lib/store/queueText";
import { verifyApplied, type VerifyDeps } from "../src/lib/store/verifyRun";
import { RATING_KEYS } from "../src/lib/league/ratings";
import { ADMIN, BIG, CFG, fakeClient, item, LEAGUE, ME, OTA, player, SMALL, STEROID, uuid, WHEEL, wheelRow, world } from "./wheelWorld";

(globalThis as { React?: unknown }).React = React; // the pages are .tsx
const STARTS = DEFAULT_SEASON_STARTS; // the world's clock is in season 3: cap 91
const wr = { ...player(1, "WR"), ratings: { AWR: 90, CAT: 70 } };
const squad = () => new Map([[1, wr]]);
const without = <T extends object>(from: T, key: keyof T): T => { const out = { ...from }; delete out[key]; return out; };
const PLAIN = uuid(105); // a plain OTA (+4 per rating in the store), beside the OTA-XL (none)
const POSTED = { published_at: "2026-12-02T00:00:00.000Z", use_by_season: 2027 };
const capsRow = (over: Record<string, unknown> = {}) => wheelRow({
  ...POSTED, apply_rating_caps: true,
  redemption_options: [
    { id: BIG, position: 1, label: "Jackpot", roll_min: 1, roll_max: 10, redemption_option_items: [item(STEROID, 1, "steroid", "Steroid", 2)] },
    { id: SMALL, position: 2, label: "Consolation", roll_min: 11, roll_max: 20, redemption_option_items: [item(OTA, 1, "ota_xl", "OTA-XL", 3), item(PLAIN, 2, "ota", "OTA", 3)] },
  ],
  ...over,
});
/** A member holding the Consolation reward, and one use by him on the WR (AWR 90, CAT 70). */
async function holder(events = [capsRow()]) {
  const w = world({ events });
  await w.assign(ME, { reward: SMALL });
  const ota = (optionItemId: string, add: Record<string, number>, over: Parameters<typeof w.use>[0] = {}) =>
    w.use({ optionItemId, choice: undefined, players: [{ id: 1, add }], roster: squad(), starts: STARTS, storeCatalog: async () => DEFAULT_CATALOG, ...over });
  return { w, ota };
}
const refusal = (r: Awaited<ReturnType<ReturnType<typeof world>["use"]>>) => (r.ok ? "allowed" : r.error);

test("a ticked wheel's OTA over the store's season cap or limit per rating is refused under the lock; within them it is saved with the caps", async () => {
  const { w, ota } = await holder();
  assert.match(refusal(await ota(OTA, { AWR: 2 })), /90 \+ 2 = 92 is over season 3's cap of 91/);
  assert.match(refusal(await ota(PLAIN, { CAT: 5 })), /over the \+4 limit per attribute/);
  assert.equal(w.tables.redemption_uses.length, 0);
  assert.equal(refusal(await ota(PLAIN, { CAT: 4, AWR: 1 })), "allowed");
  assert.equal(refusal(await ota(OTA, { CAT: 7 })), "allowed"); // the XL has no limit per rating in the store
  const [plain, xl] = w.tables.redemption_uses.map((u) => u.details as UseDetails);
  assert.deepEqual([plain.ratingCap, plain.wheel, pointsOf(plain)], [91, true, [true, 4]]);
  assert.deepEqual([xl.ratingCap, pointsOf(xl)], [91, [true, null]]);
});
const pointsOf = (d: UseDetails) => (d.effect?.kind === "points" ? [d.effect.seasonCap, d.effect.perAttribute] : null);

test("an unticked wheel, or one read without the column, is uncapped as before and never asks for the store's catalog", async () => {
  for (const row of [capsRow({ apply_rating_caps: false }), without(capsRow(), "apply_rating_caps")]) {
    const { w, ota } = await holder([row]);
    assert.equal((await loadEvents(LEAGUE, {}, w.client))[0].storeCaps, undefined);
    const unasked = async (): Promise<Catalog> => { throw new Error("asked for the store's catalog"); };
    assert.equal(refusal(await ota(PLAIN, { AWR: 7 }, { storeCatalog: unasked })), "allowed");
    const d = w.tables.redemption_uses[0].details as UseDetails;
    assert.deepEqual([d.ratingCap, pointsOf(d)], [undefined, [false, null]]);
  }
});

test("a ticked wheel whose store catalog can't be read uses no OTA, and its other items still go through", async () => {
  const { w, ota } = await holder();
  for (const storeCatalog of [async () => null, async (): Promise<Catalog> => { throw new Error("down"); }, undefined]) {
    const r = await ota(OTA, { CAT: 1 }, { storeCatalog });
    assert.ok(!r.ok && r.code === "unavailable");
    assert.equal(r.error, STORE_CAPS_UNREAD);
  }
  assert.equal(w.tables.redemption_uses.length, 0);
  const b = await holder();
  await b.w.cancel();
  await b.w.assign(ME, { reward: BIG });
  assert.equal(refusal(await b.w.use({ storeCatalog: async () => null })), "allowed"); // a Steroid has no OTA caps
});

test("the caps are the store's, not the redemption inventory's: by item key, the season cap alone for an item the store hasn't got", () => {
  const xl = DEFAULT_REDEMPTION_CATALOG.items.find((i) => i.key === "ota_xl")!;
  const own: Catalog = {
    ...DEFAULT_REDEMPTION_CATALOG, seasonCaps: [99], limits: [{ id: "x", label: "OTA", keys: ["ota"], scope: "season", counts: "uses", limit: 1 }],
    items: [...DEFAULT_REDEMPTION_CATALOG.items.map((i) => (i.key === "ota" && i.effect.kind === "points" ? { ...i, effect: { ...i.effect, perAttribute: 1 } } : i)), { ...xl, key: "r_camp", label: "Camp", builtin: false }],
  };
  const store: Catalog = { ...DEFAULT_CATALOG, seasonCaps: [70, 75, 80], items: DEFAULT_CATALOG.items.map((i) => (i.key === "ota" && i.effect.kind === "points" ? { ...i, effect: { ...i.effect, perAttribute: 3 } } : i)) };
  const capped = storeCapped(own, store);
  assert.deepEqual([capped.seasonCaps, capped.limits], [[70, 75, 80], []]);
  assert.deepEqual(["ota", "ota_xl", "ol_ota", "r_camp"].map((k) => [pointsEffect(capped, k)!.seasonCap, pointsEffect(capped, k)!.perAttribute]),
    [[true, 3], [true, null], [true, pointsEffect(store, "ol_ota")!.perAttribute], [true, null]]);

  const ctx: GrantContext = { roster: squad(), pending: [], uses: [], starts: STARTS, now: new Date("2026-12-10T00:00:00.000Z"), catalog: own, wheel: true, storeCaps: true, store };
  const camp = checkGrantUse("r_camp", "Camp", 1, { players: [{ id: 1, add: { AWR: 1 } }] }, ctx);
  assert.ok(!camp.ok && /over season 3's cap of 80/.test(camp.errors[0]));
});

test("the per-rating cap is per player: one OTA split over two takes +4 on the same rating for each", () => {
  const ctx: GrantContext = { roster: new Map([[1, wr], [2, { ...wr, id: 2 }]]), pending: [], uses: [], starts: STARTS, now: new Date("2026-12-10T00:00:00.000Z"), wheel: true, storeCaps: true, store: DEFAULT_CATALOG };
  const split = (a: number, b: number) => checkGrantUse("ota", "OTA", 1, { players: [{ id: 1, add: { CAT: a } }, { id: 2, add: { CAT: b } }] }, ctx);
  assert.equal(split(4, 3).ok, true);
  assert.equal(split(5, 2).ok, false);
});

test("the site's use reads the store's catalog through its deps, and refuses when it can't", async () => {
  const { w } = await holder();
  const deps: ActionDeps = {
    db: () => w.rdb, useDb: () => w.useDb, seasonStarts: async () => STARTS, catalog: async () => DEFAULT_REDEMPTION_CATALOG, storeCatalog: async () => DEFAULT_CATALOG,
    leagueData: async () => null, now: w.now, picked: () => {}, used: () => {},
  };
  const use = (n: number, add: Record<string, number>, d: ActionDeps) => grantUseFor({ leagueId: LEAGUE, discordId: ME }, "test",
    { eventId: WHEEL, optionItemId: OTA, requestId: uuid(700 + n), players: [{ id: 1, add }] }, { team: { id: 1, abbr: "AAA", name: "A" }, players: [...squad().values()] }, d);
  assert.match(String((await use(1, { AWR: 2 }, deps)).body.error), /over season 3's cap of 91/);
  assert.equal((await use(2, { CAT: 2 }, { ...deps, storeCatalog: async () => null })).status, 503);
  assert.equal((await use(3, { CAT: 2 }, deps)).status, 200);
});

test("the store catalog for caps: the league's saved one, the built-in one when none is saved, null when it can't be read", async () => {
  const w = world();
  assert.deepEqual(await storeCapsCatalog(LEAGUE, w.client), DEFAULT_CATALOG); // no row
  const broken = fakeClient({}, { now: () => ({ code: "57014", message: "timeout" }) }, w.now);
  assert.equal(await storeCapsCatalog(LEAGUE, broken), null);
});

test("/redeem use on a ticked wheel refuses over the caps before Confirm, and when the store's can't be read", async () => {
  const { w } = await holder();
  const env = (storeCatalog: () => Promise<Catalog | null>) => ({
    port: {
      who: async () => ({ ok: true, who: { leagueId: LEAGUE, discordId: ME, userId: "u" } }),
      data: async () => ({ events: await loadEvents(LEAGUE, { publishedOnly: true }, w.client), picks: await loadRedemptions(LEAGUE, ME, w.client), uses: [] }),
      team: async () => ({ team: { id: 1, abbr: "AAA", name: "A" }, players: [...squad().values()] }),
      catalog: async () => DEFAULT_REDEMPTION_CATALOG, storeCatalog,
      useContext: async () => ({ pending: [], applied: [], uses: [], starts: STARTS }),
    },
    slugFor: async () => "test", now: w.now, base: "https://example.test", newId: () => "abcdef01234567890001",
  } as unknown as RedeemEnv);
  const said = async (ratings: string, e: RedeemEnv) => {
    const options = [{ name: "item", value: OTA }, { name: "player", value: "1" }, { name: "ratings", value: ratings }];
    return JSON.stringify(await redeemCmd({ guild_id: CFG.guildId, member: { user: { id: ME } }, data: { name: "redeem", options: [{ type: 1, name: "use", options }] } } as never, "test", e));
  };
  assert.match(await said("AWR+2", env(async () => DEFAULT_CATALOG)), /over season 3's cap of 91/);
  assert.match(await said("CAT+2", env(async () => DEFAULT_CATALOG)), /Use \*\*OTA-XL\*\*/);
  assert.match(await said("CAT+2", env(async () => null)), /Couldn't read the store's OTA caps/);
});

// ---------- the calculator ----------

test("the calculator plans a ticked wheel's OTA by the store's caps, and says so", async () => {
  const grant = (grantKey: string, over: Partial<CalcGrant> = {}): CalcGrant => ({ eventId: WHEEL, optionItemId: uuid(10), grantKey, label: grantKey, event: "Spin", useBy: null, week: 10, wheel: true, left: 1, ...over });
  const now = "2026-12-01T12:00:00.000Z";
  const offered = (g: CalcGrant, add: Record<string, number>, ratings: Record<string, number> = { AWR: 70, CAT: 70 }) => {
    const p = { id: 1, name: "Player One", pos: "WR", dev: 0, ratings };
    const redeemed: Redeemed = { ok: true, items: [g], catalog: DEFAULT_REDEMPTION_CATALOG, uses: [], starts: STARTS, now, devWaiting: false };
    const ctx: SourceContext = { season: 3, player: p, teammates: [], catalog: DEFAULT_CATALOG, held: [], ubIds: {}, limits: limitRows(STARTS, new Date(now), [], DEFAULT_CATALOG).rows, startDay: false, redeemed };
    const step: ShapeStep = { kind: "ota", key: g.grantKey, label: g.label, price: 0, add };
    return sourcePlan([step], ctx)?.steps[0].options.find((o) => o.type === "redeemed")?.rules ?? null;
  };
  // past season 3's cap of 91
  assert.equal(offered(grant("ota_xl", { storeCaps: true }), { AWR: 5 }, { AWR: 88, CAT: 70 }), null);
  assert.equal(offered(grant("ota_xl"), { AWR: 5 }, { AWR: 88, CAT: 70 }), "Wheel rules: no season cap, any amount on one rating, no limits");
  // past the store's +4 per rating
  assert.equal(offered(grant("ota", { storeCaps: true }), { CAT: 5 }), null);
  assert.notEqual(offered(grant("ota"), { CAT: 5 }), null);
  assert.equal(offered(grant("ota", { storeCaps: true }), { CAT: 4 }), "Wheel rules: season 3 cap 91, at most +4 on one rating, no limits");

  const { w } = await holder();
  const calc = await loadCalcRedeemed(LEAGUE, ME, { playerId: 1, starts: STARTS, now: w.now() }, w.client as never);
  assert.ok(calc.ok, calc.ok ? "" : calc.error);
  assert.deepEqual(calc.items.map((i) => i.storeCaps), [true, true]);
});

// ---------- saving the box ----------

const REWARDS = [{ label: "A", rollMin: 1, items: [{ grantKey: "ota", qty: 1 }] }];

test("a new wheel is unticked unless ticked, a draft's box can change, and a posted wheel's is refused", async () => {
  const w = world({ events: [] });
  const make = async (over: Record<string, unknown>) => {
    const r = await createWheel(w.db, { title: "Spin", useByWeek: 9, options: REWARDS, ...over }, ADMIN);
    assert.ok(r.ok);
    return r.id;
  };
  const read = async (id: string) => (await loadEvents(LEAGUE, {}, w.client)).find((e) => e.id === id)!.storeCaps;
  assert.equal(await read(await make({})), undefined);
  const id = await make({ storeCaps: true });
  assert.equal(await read(id), true);
  const save = (storeCaps?: boolean) => updateWheel(w.db, id, { title: "Spin", useByWeek: 9, ...(storeCaps === undefined ? {} : { storeCaps }) }, ADMIN, w.season);
  assert.ok((await save(false)).ok);
  assert.equal(await read(id), undefined);
  assert.ok((await save(true)).ok);
  // the admin panel's lines say which follow the store's caps
  const lines = await wheelSummary(LEAGUE, w.state.season, w.client);
  assert.ok(Array.isArray(lines));
  assert.deepEqual(lines.map((l) => [l.id === id, l.storeCaps]).sort(), [[false, undefined], [true, true]]);
  assert.ok((await postWheel(w.db, w.now(), w.state.season, { eventId: id, by: ADMIN })).ok);
  const off = await save(false);
  assert.ok(!off.ok && off.code === "locked");
  assert.match(off.error, /can't change\. Nothing was saved/);
  assert.equal(await read(id), true);
  // refused before anything is sent to the database (which refuses it too: wheelCapsSql.test.ts)
  const unsent = { ...w.db, saveWheel: async (): Promise<never> => { throw new Error("sent to the database"); } };
  const early = await updateWheel(unsent, id, { title: "Spin", useByWeek: 9, storeCaps: false }, ADMIN, w.season);
  assert.ok(!early.ok && early.code === "locked");
  assert.ok((await save(true)).ok);
  assert.ok((await save()).ok);
  assert.equal(await read(id), true);
});

test("posted between the read and the write: the database's refusal is said", async () => {
  const w = world({ events: [wheelRow()] });
  const db = { ...w.db, saveWheel: async (...a: Parameters<typeof w.db.saveWheel>) => { Object.assign(w.event(), POSTED); return w.db.saveWheel(...a); } };
  const r = await updateWheel(db, WHEEL, { title: "Spin Night", useByWeek: 10, storeCaps: true }, ADMIN, w.season);
  assert.ok(!r.ok && r.code === "locked" && /store's OTA caps/.test(r.error));
  assert.notEqual(w.event().apply_rating_caps, true);
});

test("without migration 0038 a wheel saves as before; ticking the box saves nothing and says why", async () => {
  const w = world({ events: [] });
  // the function without p_caps, as PostgREST answers a call that names it
  const real = w.client();
  const calls: boolean[] = [];
  const old = (() => ({
    from: (t: string) => (real as unknown as { from(t: string): unknown }).from(t),
    rpc: async (name: string, a: Record<string, unknown>) => {
      calls.push("p_caps" in a);
      return "p_caps" in a ? { data: null, error: { code: "PGRST202", message: "no function" } } : (real as unknown as { rpc(n: string, a: unknown): unknown }).rpc(name, a);
    },
  })) as never;
  const db = { ...wheelDb(LEAGUE, old), lock: w.db.lock, unlock: w.db.unlock };
  const make = (storeCaps: boolean) => createWheel(db, { title: "Spin", useByWeek: 9, options: REWARDS, storeCaps }, ADMIN);
  const on = await make(true);
  assert.ok(!on.ok && /migration 0038/.test(on.error));
  assert.equal(w.tables.redemption_events.length, 0);
  assert.ok((await make(false)).ok);
  assert.deepEqual(calls, [true, true, false]);
});

// ---------- the Madden check ----------

test("the check against Madden goes by the cap saved with the use, not the redemption inventory's", async () => {
  const details: UseDetails = { players: [{ id: "1", name: "Player One", position: "WR" }], add: { "1": { AWR: 5 } }, wheel: true, ratingCap: 91,
    effect: { kind: "points", points: 12, perAttribute: null, maxPlayers: 2, attributes: ["AWR"], positions: null, seasonCap: true } };
  const row = (d: UseDetails): QueueRow => ({
    messageId: "grant:1", requestId: "1", discordUserId: ME, itemKey: "ota_xl", rawName: "OTA-XL", carried: false, usedAt: "2026-12-10T00:00:00.000Z", details: d, status: "applied",
    needsReview: false, reviewNote: null, appliedBy: ADMIN, appliedAt: "2026-12-10T01:00:00.000Z", queueMessageId: null, completedMessageId: null,
    before: { at: "use", players: { "1": { dev: 0, r: { AWR: 88 } } } }, verifyState: "waiting", verifyChecks: 0, verifySyncAt: null, verifiedAt: null, verifyNote: null,
  });
  const check = async (d: UseDetails) => {
    const saved: string[] = [];
    const deps: VerifyDeps = {
      waiting: async () => [row(d)], players: async () => [{ id: 1, dev: 0, ratings: ratingsWith(RATING_KEY.AWR, 91) }] as never, starts: STARTS,
      catalog: { ...DEFAULT_REDEMPTION_CATALOG, seasonCaps: [99] },
      save: async (_m, _c, patch) => { saved.push(patch.state); return true; }, refresh: async () => {}, flag: async () => {}, now: () => new Date("2026-12-11T00:00:00.000Z"), log: () => {},
    };
    await verifyApplied("2026-12-10T02:00:00.000Z", deps);
    return saved;
  };
  assert.deepEqual(await check(details), ["confirmed"]); // 88 + 5, stopped at 91
  assert.deepEqual(await check(without(details, "ratingCap")), ["waiting"]); // by the inventory's 99 it would want 93
});
const ratingsWith = (key: string, value: number) => RATING_KEYS.map((k) => (k === key ? value : 50));

// ---------- the pages ----------

const inApp = (node: React.ReactElement) => renderToStaticMarkup(React.createElement(AppRouterContext.Provider, { value: { refresh() {} } as never }, node));

test("the redeem page offers no OTA of a ticked wheel when the store's caps couldn't be read", () => {
  const use: UseData = { team: { abbr: "AAA", name: "A" }, roster: [wr], pending: [], applied: [], uses: [], starts: STARTS, now: "2026-12-10T00:00:00.000Z", catalog: DEFAULT_REDEMPTION_CATALOG };
  const held = [{ optionItemId: OTA, grantKey: "ota_xl", label: "OTA-XL", granted: 1, used: 0, left: 1, useBy: null, expired: false }] as never;
  const page = (storeCatalog: Catalog | null) => inApp(React.createElement(HeldGrants, { slug: "test", viewer: "u", eventId: WHEEL, held, use: { ...use, storeCatalog }, wheelWeek: 10, storeCaps: true }));
  assert.match(page(null), /disabled=""[^>]*>Unavailable</);
  assert.match(page(null), /Couldn&#x27;t read the store&#x27;s OTA caps/);
  assert.match(page(DEFAULT_CATALOG), />Use</);
  assert.doesNotMatch(page(DEFAULT_CATALOG), /Unavailable/);
});

test("the editor's box is unticked on a new wheel, and locked with a reason once posted", () => {
  const edit = (wheel?: Record<string, unknown>) => inApp(React.createElement(WheelEditor, { slug: "test", items: [], onClose: () => {}, ...(wheel ? { wheel: { id: WHEEL, title: "Spin", useByWeek: 10, options: [], ...wheel } as never } : {}) }));
  const box = (html: string) => /<input type="checkbox"[^>]*>/.exec(html)![0];
  assert.doesNotMatch(box(edit()), /checked|disabled/);
  assert.match(box(edit({ publishedAt: null, storeCaps: true })), /checked=""/);
  assert.doesNotMatch(box(edit({ publishedAt: null, storeCaps: true })), /disabled/);
  const posted = edit({ publishedAt: POSTED.published_at, storeCaps: true });
  assert.match(box(posted), /disabled="".*checked=""|checked="".*disabled=""/);
  assert.match(posted, /Posted, so this can&#x27;t change\./);
});

// ---------- whose season's cap: the one the wheel was posted for ----------

// the calendar's third season belongs to league year 2027 (S3, cap 91); a wheel posted in its playoffs runs to 2028, season 4 (cap 95)
const FOR_S4 = () => capsRow({ use_by_season: 2028 });
const PLAYOFFS = { year: 2027, stage: 1, week: 19 };
const S4_STARTS = [...STARTS, "2026-12-05T05:00:00.000Z"];

test("a wheel posted in season 3's playoffs takes season 4's cap, used then or in season 4, and that cap is saved", async () => {
  for (const when of [{ starts: STARTS, eaYear: 2027, season: PLAYOFFS }, { starts: S4_STARTS, eaYear: 2028, season: { year: 2028, stage: 1, week: 2 } }, { starts: STARTS, eaYear: null, season: PLAYOFFS }]) {
    const { w, ota } = await holder([FOR_S4()]);
    assert.match(refusal(await ota(OTA, { AWR: 6 }, when)), /90 \+ 6 = 96 is over season 4's cap of 95/);
    assert.equal(w.tables.redemption_uses.length, 0);
    assert.equal(refusal(await ota(OTA, { AWR: 5 }, when)), "allowed"); // past season 3's 91
    const d = w.tables.redemption_uses[0].details as UseDetails;
    assert.equal(d.ratingCap, 95);
  }
});

test("a wheel posted for season 3 keeps season 3's cap when it is used in season 4", async () => {
  const { w, ota } = await holder();
  await w.assign(ME, { reward: SMALL });
  assert.match(refusal(await ota(OTA, { AWR: 2 }, { starts: S4_STARTS, eaYear: 2028 })), /over season 3's cap of 91/);
});

test("a posted wheel with no season on it goes by the season of the use, and says so in the log", async (t) => {
  const logged = t.mock.method(console, "error", () => {});
  const { ota } = await holder([capsRow({ use_by_season: null })]);
  assert.match(refusal(await ota(OTA, { AWR: 2 }, { eaYear: 2027 })), /over season 3's cap of 91/);
  assert.match(String(logged.mock.calls[0].arguments[0]), /use-by season missing/);
});

test("the site's use and /redeem's preview take the posted season's cap too", async () => {
  const { w } = await holder([FOR_S4()]);
  const deps: ActionDeps = {
    db: () => w.rdb, useDb: () => w.useDb, seasonStarts: async () => STARTS, eaYear: async () => 2027, catalog: async () => DEFAULT_REDEMPTION_CATALOG, storeCatalog: async () => DEFAULT_CATALOG,
    leagueData: async () => null, now: w.now, picked: () => {}, used: () => {},
  };
  const port = (eaYear: number | null, d: ActionDeps) => redeemPort({ ...d, eaYear: async () => eaYear, client: w.client, member: async () => ({ ok: false }) as never, team: async () => ({ team: null, players: [] }) });
  const who = { leagueId: LEAGUE, discordId: ME, userId: "u" };
  assert.equal((await port(2027, deps).useContext("test", who)).eaYear, 2027);
  // the tracker hasn't recorded its year yet: the synced league's stands in
  assert.equal((await port(null, { ...deps, leagueData: async () => ({ season: PLAYOFFS, players: [] }) as never }).useContext("test", who)).eaYear, 2027);

  const env = {
    port: {
      who: async () => ({ ok: true, who }),
      data: async () => ({ events: await loadEvents(LEAGUE, { publishedOnly: true }, w.client), picks: await loadRedemptions(LEAGUE, ME, w.client), uses: [] }),
      team: async () => ({ team: { id: 1, abbr: "AAA", name: "A" }, players: [...squad().values()] }),
      catalog: async () => DEFAULT_REDEMPTION_CATALOG, storeCatalog: async () => DEFAULT_CATALOG,
      useContext: async () => ({ pending: [], applied: [], uses: [], starts: STARTS, eaYear: 2027 }),
    },
    slugFor: async () => "test", now: w.now, base: "https://example.test", newId: () => "abcdef01234567890001",
  } as unknown as RedeemEnv;
  const said = async (ratings: string) => {
    const options = [{ name: "item", value: OTA }, { name: "player", value: "1" }, { name: "ratings", value: ratings }];
    return JSON.stringify(await redeemCmd({ guild_id: CFG.guildId, member: { user: { id: ME } }, data: { name: "redeem", options: [{ type: 1, name: "use", options }] } } as never, "test", env));
  };
  assert.match(await said("AWR+6"), /over season 4's cap of 95/);
  assert.match(await said("AWR+5"), /Use \*\*OTA-XL\*\*/);

  const use = await grantUseFor({ leagueId: LEAGUE, discordId: ME }, "test", { eventId: WHEEL, optionItemId: OTA, requestId: uuid(720), players: [{ id: 1, add: { AWR: 5 } }] },
    { team: { id: 1, abbr: "AAA", name: "A" }, players: [...squad().values()] }, deps);
  assert.equal(use.status, 200);
  assert.equal((w.tables.redemption_uses[0].details as UseDetails).ratingCap, 95);
});

test("the calculator takes the posted season's cap: what it offers, plans and shares", async () => {
  const { w } = await holder([FOR_S4()]);
  const calc = await loadCalcRedeemed(LEAGUE, ME, { playerId: 1, starts: STARTS, eaYear: 2027, now: w.now() }, w.client as never);
  assert.ok(calc.ok, calc.ok ? "" : calc.error);
  assert.deepEqual(calc.items.map((i) => i.capSeason), [4, 4]);

  const now = "2026-12-10T00:00:00.000Z";
  const xl = (capSeason?: number): CalcGrant => ({ eventId: WHEEL, optionItemId: uuid(10), grantKey: "ota_xl", label: "OTA-XL", event: "Spin", useBy: null, week: 10, wheel: true, storeCaps: true, left: 1, ...(capSeason ? { capSeason } : {}) });
  const p = { id: 1, name: "Player One", pos: "WR", dev: 0, ratings: { AWR: 88, CAT: 70 } };
  const mate = { id: 2, name: "Player Two", pos: "WR", dev: 0, ratings: { AWR: 92, CAT: 70 } };
  const ctx = (g: CalcGrant): SourceContext => ({ season: 3, player: p, teammates: [mate], catalog: DEFAULT_CATALOG, held: [], ubIds: {}, limits: [], startDay: false,
    redeemed: { ok: true, items: [g], catalog: DEFAULT_REDEMPTION_CATALOG, uses: [], starts: STARTS, now, devWaiting: false } });
  const planned = (g: CalcGrant, pts: number) => otaShape({ position: "WR", ratings: p.ratings, increases: { AWR: pts }, season: 3, catalog: DEFAULT_CATALOG }, ctx(g));
  const s4 = planned(xl(4), 7);
  assert.deepEqual([s4.plan.blockers, s4.swapped, s4.plan.items.map((i) => [i.key, i.add])], [[], true, [["grant~0", { AWR: 7 }]]]);
  assert.match(planned(xl(), 7).plan.blockers.join(" "), /over season 3's cap of 91/);

  const step: ShapeStep = { kind: "ota", key: "ota_xl", label: "OTA-XL", price: 0, add: { AWR: 7 } };
  const made = sourcePlan([step], ctx(xl(4)))!;
  assert.equal(made.steps[0].options.find((o) => o.type === "redeemed")!.rules, "Wheel rules: season 4 cap 95, any amount on one rating, no limits");
  const shared = (g: CalcGrant, pts: number) => {
    const c = ctx(g), one = sourcePlan([{ ...step, add: { AWR: 2 } }], c, { 0: `redeemed:${g.optionItemId}` })!;
    return splitLeftover(one.picked.plan, p, mate, { AWR: pts }, 3, one.picked.catalog);
  };
  assert.deepEqual(shared(xl(4), 3).blockers, []);
  assert.match(shared(xl(4), 4).blockers.join(" "), /over season 4's cap of 95/);
  assert.match(shared(xl(), 3).blockers.join(" "), /over season 3's cap of 91/);
});

test("a plan of store OTAs and a wheel OTA with another season's cap: the lower cap's goes first and stops there", () => {
  for (const [capSeason, now, top, low] of [[4, 88, 95, "store"], [2, 84, 91, "wheel"]] as const) {
    const ota = storeCapped(DEFAULT_REDEMPTION_CATALOG, DEFAULT_CATALOG, capSeason).items.find((i) => i.key === "ota")!;
    const catalog: Catalog = { ...DEFAULT_CATALOG, items: [...DEFAULT_CATALOG.items, { ...ota, key: "grant~0", enabled: false, builtin: false }] };
    const plan = (AWR: number) => planOtas({ position: "WR", ratings: { AWR: now }, increases: { AWR }, season: 3, catalog, held: { ota: 1, "grant~0": 1 } });
    const both = plan(top - now);
    assert.deepEqual(both.blockers, []);
    // +4 per rating each, so it takes both; the one with the lower cap runs first and never passes it
    assert.deepEqual(both.items.map((i) => i.key), low === "store" ? ["ota", "grant~0"] : ["grant~0", "ota"]);
    let rating: number = now;
    for (const i of both.items) { rating += i.add.AWR ?? 0; assert.ok(rating <= otaSeasonCap(i.key === "ota" ? 3 : capSeason, DEFAULT_CATALOG), `${i.key} takes him to ${rating}`); }
    assert.equal(rating, top);
    assert.match(plan(top - now + 1).blockers.join(" "), new RegExp(`over season ${capSeason === 4 ? 4 : 3}'s cap of ${top}`));
  }
});
