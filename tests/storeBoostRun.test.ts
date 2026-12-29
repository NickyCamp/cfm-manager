// The calculator's stat upgrades from plan to run: what happens when the store changes, a step fails or an answer is lost, limits shared
// with other items, a second player, and more upgrades than can be compared. Pure: every id and name is made up.
import { test } from "node:test";
import assert from "node:assert/strict";
import { blankItemForm, newItemOf } from "../src/components/league/store/catalogEdit";
import { calcPanel, stepSig, type PanelInput } from "../src/lib/redemptions/calcPanel";
import { sourcePlan, type CalcGrant, type Redeemed, type ShapeStep, type SourceContext } from "../src/lib/redemptions/calcPlan";
import { DEFAULT_REDEMPTION_CATALOG } from "../src/lib/redemptions/inventory";
import { RATING_KEYS } from "../src/lib/league/ratings";
import { buyItem, consumeItem, type Deps, type PurchaseRow, type StoreDb, type UseRow } from "../src/lib/store/actions";
import type { HeldRow } from "../src/lib/store/catalog";
import { DEFAULT_CATALOG } from "../src/lib/store/catalogDoc/defaults";
import { parseCatalog } from "../src/lib/store/catalogDoc/parse";
import type { Catalog, CatalogItem, CatalogLimit, FixedChoice } from "../src/lib/store/catalogDoc/types";
import { BOOST_MOVED_TEXT, boostMoved, RATING_KEY, type PlayerInfo } from "../src/lib/store/eligibility";
import { DEFAULT_SEASON_STARTS } from "../src/lib/store/items";
import { limitRows } from "../src/lib/store/limits";
import { boostOptions, increasesFromRatings, openRun, planOtas, runSignature, runSteps, splitLeftover, type OtaPlan, type OtaPlanInput, type Run, type RunStep } from "../src/lib/store/plan";
import { keptRun, sendBuy, sendRun, stopLine, sendUse, unansweredBuy, unansweredUse, type post, type Reply } from "../src/lib/store/post";
import { loadCalcMine, parseUse, type CalcMine, type CalcMineDeps } from "../src/lib/store/site";
import { UbError, type UbPort } from "../src/lib/store/ub";

const STARTS = DEFAULT_SEASON_STARTS; // season 3, cap 91
const NOW = new Date("2026-12-01T12:00:00.000Z");
const RATINGS = { AWR: 70, SPD: 80, ACC: 80, STR: 70, PBK: 70 };
const ME = "100000000000000001";
const rid = (n: number) => `11111111-2222-3333-4444-${String(n).padStart(12, "0")}`;

const choice = (key: string, add: Record<string, number>, over: Partial<FixedChoice> = {}): FixedChoice => ({ key, label: key, add, ...over });
const boost = (key: string, price: number, choices: FixedChoice[], over: Partial<CatalogItem> = {}): CatalogItem =>
  ({ key, label: key.slice(2).toUpperCase(), group: "training", price, enabled: true, archived: false, order: 100, holding: "site", refundable: true, effect: { kind: "fixed", choices }, ...over });
function store(items: CatalogItem[], limits: CatalogLimit[] = []): Catalog {
  const c = structuredClone(DEFAULT_CATALOG);
  c.items.push(...structuredClone(items));
  c.limits.push(...limits);
  const parsed = parseCatalog(c);
  assert.ok(parsed.ok, parsed.ok ? "" : parsed.errors.join(" "));
  return parsed.catalog;
}
const limit = (keys: string[], n: number): CatalogLimit => ({ id: "mine", label: "Upgrades", keys, scope: "season", counts: "uses", limit: n });
const rows = (catalog: Catalog) => limitRows(STARTS, NOW, [], catalog, []).rows;
const plan = (catalog: Catalog, increases: Record<string, number>, o: Partial<OtaPlanInput> = {}): OtaPlan =>
  planOtas({ position: "WR", ratings: RATINGS, increases, season: 3, catalog, ...o });
const SPD = (n = 2, over: Partial<CatalogItem> = {}) => boost("c_speed", 5_000, [choice("a", { SPD: n })], over);
const DRILL = (limits: CatalogLimit[] = []) => store([boost("c_drill", 5_000, [choice("spd", { SPD: 2 }), choice("acc", { ACC: 2 })])], limits);
const held = (key: string, qty = 1): HeldRow => ({ key, itemId: `site:${key}`, name: key, qty, carried: false });
const me: PlayerInfo = { id: 1, name: "Player One", pos: "WR", dev: 0, ratings: { ...RATINGS } };
const mate: PlayerInfo = { id: 2, name: "Player Two", pos: "WR", dev: 0, ratings: { ...RATINGS } };

const mine = (catalog: Catalog, o: Partial<CalcMine> = {}): CalcMine => ({
  balance: 100_000, held: [], ubIds: { ota: "ub-ota", ota_xl: "ub-ota_xl", ns: "ub-ns", c_drill: "site:c_drill", c_speed: "site:c_speed", c_film: "site:c_film" }, player: me, catalog, teammates: [mate], limits: rows(catalog), startDay: false,
  buyReady: true, siteBuyReady: true, useReady: true, pendingRead: true, grantReady: true, blocked: false, needsAccess: false, problems: [], ...o,
});
function panelInput(m: CalcMine, add: Record<string, number>, o: Partial<PanelInput> = {}): PanelInput {
  const original = RATING_KEYS.map(() => 50), target = [...original];
  for (const [code, key] of Object.entries(RATING_KEY)) {
    const i = RATING_KEYS.indexOf(key as (typeof RATING_KEYS)[number]);
    if (typeof m.player.ratings[code] === "number") original[i] = target[i] = m.player.ratings[code];
    if (add[code]) target[i] += add[code];
  }
  return { mine: m, p: { pos: m.player.pos, ratings: original, dev: m.player.dev }, ratings: target, dev: m.player.dev, labels: {}, season: 3, cap: 91, ...o };
}
const grant = (grantKey: string, optionItemId: string): CalcGrant => ({ eventId: "e", optionItemId, grantKey, label: grantKey, event: "Holiday", useBy: null, superBowl: true, left: 1 });
const redeemed = (...items: CalcGrant[]): Redeemed => ({ ok: true, items, catalog: DEFAULT_REDEMPTION_CATALOG, uses: [], starts: STARTS, now: NOW.toISOString(), devWaiting: false });

// ---------- a second player ----------

test("points only a stat upgrade wastes can't go to a teammate, and one picked earlier doesn't hold Run up", () => {
  const other = { id: "2", add: { AWR: 2 } };
  const plain = calcPanel(panelInput(mine(store([SPD()])), { SPD: 1 }, { other }));
  assert.deepEqual([plain.ota.leftover, plain.second, plain.blockers, plain.canRun], [1, undefined, [], true]);
  // with redeemed items in the plan too: an upgrade is never part of what the picked OTAs have left over
  const input = panelInput(mine(store([SPD()]), { redeemed: redeemed(grant("ota_xl", "o")) }), { SPD: 1, AWR: 7 }, { other });
  const first = calcPanel(input);
  assert.ok(first.mixed);
  const picks = Object.fromEntries(first.mixed.steps.map((s, i) => [first.sigs[i], s.shape.kind === "boost" ? "buy:c_speed" : "buy:ota_xl"]));
  const mixed = calcPanel({ ...input, picks });
  assert.deepEqual([mixed.second, mixed.blockers, mixed.canRun], [undefined, [], true]);
});

test("leftover still goes to a teammate with a boost in the plan, on the right OTA", () => {
  const catalog = store([SPD()]);
  const base = plan(catalog, { SPD: 2, AWR: 2 });
  assert.deepEqual(base.items.map((i) => i.key), ["ota", "c_speed"]);
  const split = splitLeftover(base, me, mate, { PBK: 3 }, 3, catalog);
  assert.deepEqual([split.blockers, split.items[0].second?.add, split.items[1].second], [[], { PBK: 3 }, undefined]);
  // the same through the source picker, whatever order the steps come in: the share sits on the OTA step
  const steps: ShapeStep[] = [
    { kind: "boost", key: "c_speed", label: "SPEED", price: 5_000, add: { SPD: 2 }, waste: 0 },
    { kind: "ota", key: "ota", label: "OTA", price: 15_000, add: { AWR: 2 }, points: 2, leftover: 5 },
  ] as ShapeStep[];
  const m = mine(catalog, { redeemed: redeemed(grant("ota_xl", "o")) });
  const ctx: SourceContext = { season: 3, noSeasonCap: false, player: me, teammates: [mate], catalog, held: [], ubIds: m.ubIds, limits: m.limits, startDay: false, redeemed: m.redeemed as Extract<Redeemed, { ok: true }> };
  const got = sourcePlan(steps, ctx, { 0: "buy:c_speed", 1: "buy:ota" }, { player: mate, add: { PBK: 3 } });
  assert.ok(got);
  assert.deepEqual(got.run.map((s) => [s.kind, s.second?.add]), [["boost", undefined], ["ota", { PBK: 3 }]]);
  assert.deepEqual(got.blockers, []);
});

// ---------- more upgrades than can be compared ----------

test("the only item that raises a rating is kept among many", () => {
  const many = Array.from({ length: 30 }, (_, i) => boost(`c_a${i}`, 100 + i, [choice("a", i % 2 ? { AWR: 1 } : { PBK: 1 })]));
  const p = plan(store([...many, boost("c_iron", 50_000, [choice("a", { STR: 2 })])]), { AWR: 8, PBK: 8, STR: 2 });
  assert.ok(p.items.some((i) => (i.key as string) === "c_iron"));
  assert.match((p.notes ?? []).join(" "), /^Too many stat upgrades to compare at once, so this plan leaves out A\d/);
  assert.deepEqual(p.blockers, []);
  // even when what the member holds would fill the whole search first
  const codes = ["AWR", "PBK", "RBK", "CAR"];
  const film = codes.map((c, i) => boost(`c_h${i}`, 100, [choice("a", { [c]: 1 })]));
  const ratings = { ...RATINGS, RBK: 70, CAR: 70 };
  const q = plan(store([...film, boost("c_iron", 50_000, [choice("a", { STR: 2 })])]), { AWR: 5, PBK: 5, RBK: 5, CAR: 5, STR: 2 }, { ratings, held: { c_h0: 5, c_h1: 5, c_h2: 5, c_h3: 5 } });
  assert.ok(q.items.some((i) => (i.key as string) === "c_iron"), q.blockers.join(" "));
});

test("an upgrade that would take a side rating past 99 takes no room in the search", () => {
  const stuck = [0, 1].map((i) => boost(`c_b${i}`, 1, [choice("a", { PBK: 1, CAR: 1 })]));
  const catalog = store([...stuck, boost("c_real", 2, [choice("a", { PBK: 1 })]), boost("c_film", 2, [choice("a", { AWR: 1 })])]);
  assert.equal(plan(catalog, { PBK: 8, AWR: 8 }, { ratings: { ...RATINGS, CAR: 99 } }).notes, undefined);
});

test("four held upgrades at +4 each are all used, none bought", () => {
  const codes = ["AWR", "PBK", "RBK", "CAR"];
  const catalog = store(codes.map((c, i) => boost(`c_h${i}`, 100, [choice("a", { [c]: 1 })])));
  const o = { ratings: { ...RATINGS, RBK: 70, CAR: 70 }, held: { c_h0: 4, c_h1: 4, c_h2: 4, c_h3: 4 } };
  const p = plan(catalog, { AWR: 4, PBK: 4, RBK: 4, CAR: 4 }, o);
  assert.deepEqual([p.items.length, p.cost, p.blockers, p.notes], [16, 0, [], undefined]);
  assert.ok(p.items.every((i) => i.fromHeld && i.boost));
  // cheaper ones on sale don't push them out of the search
  const cheap = store([...codes.map((c, i) => boost(`c_h${i}`, 100, [choice("a", { [c]: 1 })])), ...codes.map((c, i) => boost(`c_s${i}`, 1, [choice("a", { [c]: 1 })]))]);
  const q = plan(cheap, { AWR: 4, PBK: 4, RBK: 4, CAR: 4 }, o);
  assert.deepEqual([q.items.length, q.cost, q.items.filter((i) => !i.fromHeld)], [16, 0, []]);
});

test("the one upgrade that takes a rating past the OTA cap is kept among many", () => {
  const many = Array.from({ length: 4 }, (_, i) => boost(`c_p${i}`, 100 + i, [choice("a", { PBK: 1 })]));
  const p = plan(store([...many, boost("c_film", 50_000, [choice("a", { AWR: 2 })])]), { AWR: 9, PBK: 20 }, { ratings: { ...RATINGS, AWR: 90, PBK: 60 } });
  assert.ok(p.items.some((i) => (i.key as string) === "c_film"), p.blockers.join(" "));
});

test("a dev upgrade over its own limit is said once", () => {
  const catalog = store([], [limit(["ns"], 1)]);
  const used = limitRows(STARTS, NOW, [{ discordUserId: "u", itemKey: "ns", rawName: "ns", qty: 1, carried: false, usedAt: NOW.toISOString() }], catalog, []).rows;
  const got = calcPanel(panelInput(mine(catalog, { limits: used }), {}, { dev: 1 }));
  assert.equal(got.blockers.length, 1, got.blockers.join(" | "));
});

test("an upgrade that doesn't fit the search is noted, and the shortfall says why", () => {
  // no OTA raises these, so each needs its own upgrade: the sixth has no room in the search at all
  const codes = ["SPD", "ACC", "STR", "AGI", "JMP", "COD"];
  const catalog = store(codes.map((c, i) => boost(`c_x${i}`, 100 + i, [choice("a", { [c]: 1 })])));
  const p = plan(catalog, Object.fromEntries(codes.map((c) => [c, 4])), { ratings: Object.fromEntries(codes.map((c) => [c, 70])) });
  assert.deepEqual(p.notes, ["Too many stat upgrades to compare at once, so this plan leaves out X5."]);
  assert.match(p.blockers.join(" "), /only give \+2 of \+4 here\. X4: too many stat upgrades to compare at once\. Aim for fewer rating points\./);
  assert.match(p.blockers.join(" "), /no stat upgrade can add \+4 here\. X5: too many stat upgrades to compare at once/);
});

// ---------- what is left out ----------

test("an upgrade whose other rating isn't in the league data is left out with a note", () => {
  const catalog = store([boost("c_both", 5_000, [choice("a", { SPD: 2, ACC: 1 })])]);
  const p = plan(catalog, { SPD: 2 }, { ratings: { SPD: 80 } });
  assert.deepEqual(p.items, []);
  assert.deepEqual(p.notes, ["BOTH: it also changes Acceleration, which isn't in the league data yet, so this plan leaves it out."]);
  assert.match(p.blockers.join(" "), /no stat upgrade can add \+2 here/);
});

test("a zero or part-point rating change is a bad item, not an upgrade", (t) => {
  t.mock.method(console, "error", () => {});
  const good = store([SPD()]);
  for (const add of [{ SPD: 0 }, { SPD: 1.5 }]) {
    const bad: Catalog = { ...good, items: good.items.map((i) => (i.key === "c_speed" ? { ...i, effect: { kind: "fixed", choices: [{ key: "a", label: "a", add }] } } : i)) };
    const got = boostOptions(bad);
    assert.deepEqual([got.options, got.lowering, got.notes], [[], [], ["SPEED: its rating boost couldn't be read, so this plan leaves it out."]], JSON.stringify(add));
  }
});

// ---------- waiting uses ----------

test("what a waiting use already gives is covered even once the item is turned off and none is held", () => {
  for (const [current, covered, increases] of [[82, 2, {}], [83, 2, {}], [81, 1, { Speed: 1 }]] as const) {
    const got = increasesFromRatings({ keys: ["speedRating"], target: [82], original: [80], current: { SPD: current }, labels: { speedRating: "Speed" }, catalog: store([SPD(2, { enabled: false })]) });
    assert.deepEqual([got.covered, got.increases], [covered, increases], String(current));
  }
});

const calcState = (catalog: Catalog, o: Record<string, unknown>) => ({
  held: [], items: [], invOk: true, pending: [], purchases: [], usesList: [], refundsOn: false, refunds: [], balance: 100_000, season: 3, now: NOW,
  buyReady: true, useReady: true, pendingRead: true, grantReady: true, blocked: false, needsAccess: false, problems: [], starts: STARTS, catalog, catalogOk: true, siteReady: true, ...o,
});
const calcDeps = (state: ReturnType<typeof calcState>) => ({
  setup: async () => ({ lg: { id: "L", slug: "as" }, cfg: {}, starts: STARTS }),
  league: async () => ({ players: [{ id: 1, first: "Player", last: "One", pos: "WR", dev: 0, team: 1, ratings: RATING_KEYS.map((k) => (k === RATING_KEY.SPD ? 80 : 50)) }] }),
  catalog: async () => state.catalog,
  gate: async () => ({ ok: true, setup: {}, who: { discordId: "d" }, season: 3, cap: 91 }),
  member: async () => state,
  roster: async () => ({ team: null, players: [] }),
  redeemed: async () => undefined,
}) as unknown as CalcMineDeps;

test("planning again after a boost was used and is waiting: covered, nothing to run or pay", async () => {
  const catalog = store([SPD(2, { enabled: false })]);
  const pending = [{ itemKey: "c_speed", details: { players: [{ id: "1", name: "Player One", position: "WR" }] } }];
  const r = await loadCalcMine("as", 1, calcDeps(calcState(catalog, { pending })));
  assert.ok(r.ok);
  assert.equal(r.mine.player.ratings.SPD, 82);
  const original = RATING_KEYS.map((k) => (k === RATING_KEY.SPD ? 80 : 50)), target = original.map((v, i) => (RATING_KEYS[i] === RATING_KEY.SPD ? 82 : v));
  const got = calcPanel({ mine: r.mine, p: { pos: "WR", ratings: original, dev: 0 }, ratings: target, dev: 0, labels: {}, season: 3, cap: 91 });
  assert.deepEqual([got.covered, got.run.steps, got.cost, got.blockers, got.empty], [2, [], 0, [], true]);
});

test("planning again after a boost was bought but not used: the held one, with its choice, nothing to buy", () => {
  const got = calcPanel(panelInput(mine(DRILL(), { held: [held("c_drill")] }), { ACC: 2 }));
  assert.deepEqual([got.run.steps.map((s) => [s.key, s.buy, s.choice]), got.cost], [[["c_drill", false, "acc"]], 0]);
});

test("of two held items the plan uses first, the dearer one too", () => {
  const catalog = store([boost("c_cheap", 100, [choice("a", { AWR: 1 })]), boost("c_dear", 90_000, [choice("a", { AWR: 1 })])]);
  const p = plan(catalog, { AWR: 2 }, { held: { c_dear: 1 } });
  assert.deepEqual(p.items.map((i) => [i.key, i.fromHeld]), [["c_dear", true], ["c_cheap", false]]);
});

test("boost steps that differ have different pick signatures", () => {
  const a: ShapeStep = { kind: "boost", key: "c_drill", label: "DRILL", price: 1, add: { ACC: 2 }, choice: "acc", waste: 0 } as ShapeStep;
  const sigs = [a, { ...a, key: "c_other" }, { ...a, choice: "spd" }, { ...a, add: { ACC: 1 } }].map((s) => stepSig(s as ShapeStep, 0));
  assert.equal(new Set(sigs).size, 4);
});

// ---------- a limit shared with a dev upgrade ----------

test("a limit over a boost and a dev upgrade counts both, so Run doesn't buy what would be refused", () => {
  const film = boost("c_film", 100, [choice("a", { AWR: 2 })]);
  const catalog = store([film], [limit(["c_film", "ns"], 1)]);
  const input = panelInput(mine(catalog), { AWR: 2 }, { dev: 1 });
  const got = calcPanel(input);
  assert.deepEqual(got.run.steps.map((s) => s.key), ["c_film", "ns"]);
  assert.deepEqual([got.blockers, got.canRun], [["Only 1 Upgrade is left this season, and this needs 2."], false]);
  // on a season's first day the server may count the dev upgrade in the season before, as planDev allows for
  const first = calcPanel({ ...input, mine: { ...input.mine, startDay: true } });
  assert.deepEqual([first.blockers, first.canRun], [[], true]);
});

test("a redeemed dev upgrade doesn't count toward a store limit shared with a boost", () => {
  const catalog = store([boost("c_film", 100, [choice("a", { AWR: 2 })])], [limit(["c_film", "ns"], 1)]);
  const input = panelInput(mine(catalog, { redeemed: redeemed(grant("dev_step", "d")) }), { AWR: 2 }, { dev: 1 });
  const first = calcPanel(input);
  assert.ok(first.mixed);
  const picks = Object.fromEntries(first.mixed.steps.map((s, i) => [first.sigs[i], s.shape.kind === "dev" ? "redeemed:d" : "buy:c_film"]));
  const got = calcPanel({ ...input, picks });
  assert.deepEqual([got.run.steps.map((s) => Boolean(s.grant)), got.blockers, got.canRun], [[false, true], [], true]);
});

// ---------- the store changes under a plan ----------

/** A site-held store: Tickets, purchase and use rows. */
function fakes(catalog: Catalog, o: { reload?: Catalog; cash?: number } = {}) {
  const P: PurchaseRow[] = [], U: UseRow[] = [], calls: string[] = [];
  let cash = o.cash ?? 100_000;
  const ub = {
    balance: async () => cash,
    adjust: async (_id: string, n: number) => { cash += n; calls.push(`adjust ${n}`); return cash; },
    storeItems: async () => [], inventory: async () => [],
    addItem: async () => { throw new UbError(0, "network", "never"); }, removeItem: async () => { throw new UbError(0, "network", "never"); },
  } as unknown as UbPort;
  const db = {
    purchases: async () => P.map((p) => ({ ...p, priceMismatch: false })),
    sitePurchases: async () => P.map((p) => ({ messageId: p.messageId, discordUserId: p.discordUserId, itemKey: p.itemKey, qty: p.qty, amount: p.amount, boughtAt: p.boughtAt, refundState: null, needsReview: false })),
    uses: async () => U, pending: async () => [], applied: async () => [], blocked: async () => false,
    exists: async (kind: string, id: string) => (kind === "use" ? U : P).some((r) => r.messageId === id),
    addPurchase: async (r: PurchaseRow) => { P.push(r); return "ok"; }, addUse: async (r: UseRow) => { if (U.some((u) => u.messageId === r.messageId)) return "duplicate"; U.push(r); return "ok"; },
    drop: async (_kind: string, id: string) => { const i = P.findIndex((p) => p.messageId === id); if (i >= 0) P.splice(i, 1); return true; },
    lock: async () => "ok", unlock: async () => {}, clearFlag: async () => true, flag: async () => true,
  } as unknown as StoreDb;
  const deps: Deps = { ub, db, starts: STARTS, now: () => NOW, catalog, ...(o.reload ? { reload: async () => o.reload! } : {}) };
  return { deps, P, U, calls };
}
const uses = (request: Record<string, unknown>, id: string) => ({ discordId: ME, ubItemId: id, roster: new Map([[1, me]]), players: request.players as { id: number }[], choice: request.choice as string | undefined });

test("an item edited between the plan and Run is refused before anything is bought", async () => {
  const before = store([SPD()]), after = store([SPD(3)]);
  const p = plan(before, { SPD: 2 });
  const { steps } = runSteps(p.items, [], [], { c_speed: "site:c_speed" });
  const bodies: Record<string, unknown>[] = [];
  const shop = fakes(after);
  const send: typeof post = async (_slug, path, body) => {
    const b = body as Record<string, unknown>;
    bodies.push(b);
    assert.equal(path, "buy");
    const r = await buyItem(shop.deps, { discordId: ME, itemKey: b.itemKey as string, requestId: rid(1), expectPrice: b.price as number, expect: b.expect as never });
    return { ok: r.ok, status: r.ok ? 200 : 409, code: r.ok ? "" : r.code, error: r.ok ? "" : r.error, errors: [], needsAdmin: false, lost: false, body: {} };
  };
  const stop = await sendRun("edited", 1, steps, openRun(null, "s", 1, () => "id", 1), () => {}, ME, send);
  assert.deepEqual([stop?.buying, stop?.reply.code], [true, "changed"]);
  assert.deepEqual(bodies[0].expect, { add: { SPD: 2 }, weight: 0 });
  assert.deepEqual([shop.P, shop.calls], [[], []]);
  // edited between this request reading the store and the charge: the row is taken back, nothing charged
  const late = fakes(before, { reload: after });
  const r = await buyItem(late.deps, { discordId: ME, itemKey: "c_speed", requestId: rid(2), expectPrice: 5_000, expect: { add: { SPD: 2 }, weight: 0 } });
  assert.deepEqual([r.ok ? "" : r.code, late.P, late.calls], ["changed", [], []]);
  // a held one: the use is refused the same way, and the item is still held
  const have = fakes(after);
  have.P.push({ messageId: "site:p", discordUserId: ME, itemKey: "c_speed", rawName: "SPEED", qty: 1, amount: 5_000, boughtAt: NOW.toISOString() } as PurchaseRow);
  const u = await consumeItem(have.deps, { ...uses({ players: [{ id: 1 }] }, "site:c_speed"), requestId: rid(3), expect: { add: { SPD: 2 }, weight: 0 } });
  assert.deepEqual([u.ok ? "" : u.code, have.U], ["changed", []]);
  const same = await consumeItem(have.deps, { ...uses({ players: [{ id: 1 }] }, "site:c_speed"), requestId: rid(4), expect: { add: { SPD: 3 }, weight: 0 } });
  assert.equal(same.ok, true);
});

test("a use refused as changed after its buy went through doesn't say nothing was bought", async () => {
  const before = store([SPD()]);
  const { steps } = runSteps(plan(before, { SPD: 2 }).items, [], [], { c_speed: "site:c_speed" });
  const shop = fakes(before);
  const send: typeof post = async (_slug, path, body) => {
    const b = body as Record<string, unknown>;
    // the admin edits the item between the buy and the use
    const r = path === "buy"
      ? await buyItem(shop.deps, { discordId: ME, itemKey: b.itemKey as string, requestId: rid(21), expectPrice: b.price as number, expect: b.expect as never })
      : await consumeItem({ ...shop.deps, catalog: store([SPD(3)]) }, { ...uses({ players: [{ id: 1 }] }, "site:c_speed"), requestId: rid(22), expect: b.expect as never });
    return { ok: r.ok, status: r.ok ? 200 : 409, code: r.ok ? "" : r.code, error: r.ok ? "" : r.error, errors: [], needsAdmin: false, lost: false, body: {} };
  };
  const run = newRun(steps), stop = await sendRun("moved", 1, steps, run, () => {}, ME, send);
  assert.deepEqual([stop?.buying, stop?.reply.code, shop.P.length, shop.U.length], [false, "changed", 1, 0]);
  assert.equal(stop!.reply.error, BOOST_MOVED_TEXT);
  assert.equal(BOOST_MOVED_TEXT, "That stat upgrade was changed in the store since the plan was made, so this step wasn't done. Plan again to see what it does.");
  assert.equal(stopLine(steps, run, stop!), "Done so far: nothing. Bought but not used yet: SPEED (it's in your items). Not done: SPEED. Close this to see the plan as it is now.");
});

test("the line under a stopped run says what to do next by why it stopped", () => {
  const steps = oneStep(), run = newRun(steps);
  const line = (reply: Partial<Reply>, unsure = false) => stopLine(steps, run, { at: 0, buying: true, unsure, reply: { ...refused("limit"), ...reply } });
  assert.equal(line({}), "Done so far: nothing. Not done: SPEED. Nothing is charged twice if you tap again.");
  assert.equal(line({ code: "price_changed" }), "Done so far: nothing. Not done: SPEED. Close this to see the new price.");
  assert.equal(line({ needsAdmin: true }), "Done so far: nothing. SPEED may have gone through: check your items and Tickets. Stop here and give an admin the request id above.");
  assert.equal(line({ code: "duplicate" }), "Done so far: nothing. SPEED may have gone through: check your items and Tickets.");
});

test("held upgrades the search has no room for are named, so a purchase beside them is explained", () => {
  const codes = ["AWR", "PBK", "RBK", "CAR", "CAT"];
  const catalog = store(codes.map((c, i) => boost(`c_h${i}`, 100, [choice("a", { [c]: 1 })])));
  const ratings = { ...RATINGS, RBK: 70, CAR: 70, CAT: 70 }, wanted = Object.fromEntries(codes.map((c) => [c, 4]));
  const held = { c_h0: 4, c_h1: 4, c_h2: 4, c_h3: 4, c_h4: 4 };
  const p = plan(catalog, wanted, { ratings, held });
  assert.deepEqual(p.notes, ["Too many stat upgrades to compare at once, so this plan uses only some of the H4 you hold."]);
  assert.equal(p.items.filter((i) => (i.key as string) === "c_h4" && i.fromHeld).length, 2);
  assert.ok(p.cost > 0);
  // as many held as the search has room for: every one of them is used, and nothing is said
  assert.equal(plan(catalog, wanted, { ratings, held: { ...held, c_h4: 2 } }).notes, undefined);
});

test("what counts as the same boost: the chosen choice's ratings and pounds", () => {
  const item = boost("c_drill", 1, [choice("spd", { SPD: 2 }), choice("acc", { ACC: 2 }, { weight: 10 })]);
  assert.equal(boostMoved(item, "acc", { add: { ACC: 2 }, weight: 10 }), false);
  assert.equal(boostMoved(item, "acc", { add: { ACC: 2 }, weight: 0 }), true);
  assert.equal(boostMoved(item, "spd", { add: { ACC: 2 }, weight: 10 }), true);
  assert.equal(boostMoved(item, "gone", { add: { ACC: 2 }, weight: 10 }), true);
  assert.equal(boostMoved(undefined, undefined, { add: {}, weight: 0 }), true);
  assert.equal(boostMoved(boost("c_one", 1, [choice("a", { SPD: 1 })]), undefined, { add: { SPD: 1 }, weight: 0 }), false);
});

test("the use route reads what was expected; one it can't read matches nothing", () => {
  const form = { ubItemId: "site:c_speed", requestId: rid(5), players: [{ id: 1 }] };
  const got = (expect?: unknown) => { const r = parseUse(expect === undefined ? form : { ...form, expect }); assert.ok(!("error" in r)); return r.expect; };
  assert.equal(got(), undefined);
  assert.deepEqual(got({ add: { SPD: "2" }, weight: 0 }), { add: { SPD: 2 }, weight: 0 });
  assert.equal(boostMoved(SPD(), undefined, got("junk")!), true);
});

test("the run sends each boost's expected ratings and pounds with its buy and its use", async () => {
  const catalog = store([boost("c_bulk", 5_000, [choice("a", { STR: 2 }, { weight: 10 })])]);
  const { steps } = runSteps(plan(catalog, { STR: 2 }).items, [], [], { c_bulk: "site:c_bulk" });
  assert.equal(steps[0].weight, 10);
  const bodies: Record<string, unknown>[] = [];
  const send: typeof post = async (_slug, _path, body) => { bodies.push(body as Record<string, unknown>); return ok(); };
  assert.equal(await sendRun("expect", 1, steps, openRun(null, "s", 1, () => "id", 1), () => {}, ME, send), null);
  assert.deepEqual(bodies.map((b) => b.expect), [{ add: { STR: 2 }, weight: 10 }, { add: { STR: 2 }, weight: 10 }]);
});

test("a boost picked beside redeemed items carries its pounds too, so the server's check matches", () => {
  const catalog = store([boost("c_bulk", 5_000, [choice("a", { STR: 2 }, { weight: 10 })])]);
  const input = panelInput(mine(catalog, { redeemed: redeemed(grant("ota_xl", "o")), ubIds: { c_bulk: "site:c_bulk", ota: "ub-ota", ota_xl: "ub-ota_xl" } }), { STR: 2, AWR: 7 });
  const first = calcPanel(input);
  assert.ok(first.mixed);
  const picks = Object.fromEntries(first.mixed.steps.map((s, i) => [first.sigs[i], s.shape.kind === "boost" ? "buy:c_bulk" : "redeemed:o"]));
  const step = calcPanel({ ...input, picks }).run.steps.find((s) => s.kind === "boost")!;
  assert.equal(step.weight, 10);
  assert.equal(boostMoved(catalog.items.find((i) => i.key === "c_bulk"), step.choice, { add: step.add!, weight: step.weight ?? 0 }), false);
});

// ---------- failures and lost answers ----------

const ok = (): Reply => ({ ok: true, status: 200, code: "", error: "", errors: [], needsAdmin: false, lost: false, body: {} });
const refused = (code: string, status = 409): Reply => ({ ...ok(), ok: false, status, code, error: "no" });
const lost = (): Reply => ({ ...ok(), ok: false, status: 0, error: "no", lost: true });
function server(...answers: Reply[]) {
  const all: { path: string; body: Record<string, unknown> }[] = [];
  const send: typeof post = async (_slug, path, body) => { all.push({ path, body: body as Record<string, unknown> }); return answers.shift() ?? ok(); };
  return { send, all, paths: () => all.map((x) => x.path) };
}
const oneStep = (): RunStep[] => runSteps(plan(store([SPD()]), { SPD: 2 }).items, [], [], { c_speed: "site:c_speed" }).steps;
const newRun = (steps: RunStep[]): Run => { let n = 0; return openRun(null, runSignature(1, steps), steps.length, () => `id-${++n}`, 1); };

test("bought, then the use refused, lost or forbidden: tapping again buys once, and a lost use keeps its id", async () => {
  for (const [slug, answer] of [["r409", refused("limit")], ["rlost", lost()], ["r403", refused("permission", 403)]] as const) {
    const steps = oneStep(), run = newRun(steps), s = server(ok(), answer);
    assert.equal((await sendRun(slug, 1, steps, run, () => {}, ME, s.send))?.buying, false);
    assert.equal(await sendRun(slug, 1, steps, run, () => {}, ME, s.send), null);
    assert.deepEqual(s.paths(), ["buy", "use", "use"], slug);
    assert.equal(s.all[2].body.requestId, s.all[1].body.requestId);
  }
});

test("a retry refused because the item changed forgets the id: the server had looked for it first", async () => {
  const s = server(lost(), refused("changed"), lost(), refused("changed"));
  await sendUse("ch", "site:c_speed", {}, "one", ME, s.send);
  await sendUse("ch", "site:c_speed", {}, "two", ME, s.send);
  assert.equal(unansweredUse("ch", "site:c_speed", ME), undefined);
  await sendBuy("ch", { key: "c_speed", price: 1 }, "three", ME, s.send);
  await sendBuy("ch", { key: "c_speed", price: 1 }, "four", ME, s.send);
  assert.equal(unansweredBuy("ch", "c_speed", ME), undefined);
});

test("two choices of one held item share one kept-use slot, and each use gets its own id once the first is settled", async () => {
  const catalog = DRILL();
  const p = plan(catalog, { ACC: 2, SPD: 2 }, { held: { c_drill: 2 } });
  const { steps } = runSteps(p.items, [], [held("c_drill", 2)], { c_drill: "site:c_drill" });
  const run = newRun(steps), s = server(lost());
  assert.equal((await sendRun("two", 1, steps, run, () => {}, ME, s.send))?.at, 0);
  assert.equal(unansweredUse("two", "site:c_drill", ME), run.ids[0].use);
  assert.equal(await sendRun("two", 1, steps, run, () => {}, ME, s.send), null);
  assert.deepEqual(s.all.map((x) => [x.body.requestId, x.body.choice]), [[run.ids[0].use, steps[0].choice], [run.ids[0].use, steps[0].choice], [run.ids[1].use, steps[1].choice]]);
});

test("a double tap on a use: one use recorded, the second told it was already sent", async () => {
  const shop = fakes(store([SPD()]));
  shop.P.push({ messageId: "site:p", discordUserId: ME, itemKey: "c_speed", rawName: "SPEED", qty: 1, amount: 5_000, boughtAt: NOW.toISOString() } as PurchaseRow);
  const tap = () => consumeItem(shop.deps, { ...uses({ players: [{ id: 1 }] }, "site:c_speed"), requestId: rid(9) });
  const [a, b] = await Promise.all([tap(), tap()]);
  assert.deepEqual([a.ok, b.ok ? "" : b.code, shop.U.length], [true, "duplicate", 1]);
});

test("a stopped run is kept only while a request of it is unanswered", async () => {
  const steps = oneStep(), run = newRun(steps);
  const refusedServer = server(ok(), refused("limit"));
  await sendRun("kept-no", 1, steps, run, () => {}, ME, refusedServer.send);
  assert.equal(keptRun("kept-no", run, steps, ME), null);
  // so the same plan read again is a new run, with new ids
  assert.notEqual(openRun(keptRun("kept-no", run, steps, ME), run.sig, steps.length, () => "new", 2), run);
  for (const [slug, answers] of [["kept-buy", [lost()]], ["kept-use", [ok(), lost()]]] as const) {
    const r = newRun(steps);
    await sendRun(slug, 1, steps, r, () => {}, ME, server(...answers).send);
    assert.equal(keptRun(slug, r, steps, ME), r, slug);
  }
  assert.equal(keptRun("kept-no", null, steps, ME), null);
});

// ---------- the builder ----------

test("the New item form: a store starts on a fixed boost, an event on a name alone", () => {
  assert.deepEqual([blankItemForm(DEFAULT_CATALOG, true).kind, blankItemForm(DEFAULT_CATALOG, false).kind], ["fixed", "manual"]);
});

test("a blank rating line adds nothing", () => {
  const form = { ...blankItemForm(DEFAULT_CATALOG, true), label: "Speed" };
  const at = { key: "c_speed", prefix: "c_", group: "training", taken: null };
  const blank = newItemOf(form, at);
  assert.deepEqual([blank.item, blank.errors.rows.length], [null, 1]);
  assert.equal(newItemOf({ ...form, rows: [["SPD", 2], ["", 1]] }, at).item, null);
  assert.deepEqual(newItemOf({ ...form, rows: [["SPD", 2]] }, at).item?.add, { SPD: 2 });
  const named = newItemOf({ ...blankItemForm(DEFAULT_CATALOG, false), label: "Shout" }, at).item;
  assert.deepEqual([named?.kind, named && "add" in named], ["manual", false]);
});
