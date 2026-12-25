// The archetype calculator with redeemed items: where each step of a plan can come from, each source's own rules, the run, and what
// happens when the redeemed items can't be read or an answer never comes back. The real planner, the server's own redemption use and the
// real loader run here, over made-up ids and tables in memory.
import { test } from "node:test";
import assert from "node:assert/strict";
import { loadCalcRedeemed, REDEEMED_UNREAD } from "../src/lib/redemptions/calcLoad";
import { devShape, otaShape, shapeOf, sourcePlan, type CalcGrant, type Redeemed, type ShapeStep, type SourceContext } from "../src/lib/redemptions/calcPlan";
import { DEFAULT_REDEMPTION_CATALOG } from "../src/lib/redemptions/inventory";
import { DEV_STEP_KEY } from "../src/lib/redemptions/specials";
import { useGrant as redeemItem, type GrantUseDb, type GrantUseRow } from "../src/lib/redemptions/use";
import type { RedemptionEvent } from "../src/lib/redemptions/types";
import type { HeldRow } from "../src/lib/store/catalog";
import { DEFAULT_CATALOG } from "../src/lib/store/catalogDoc/defaults";
import type { Catalog } from "../src/lib/store/catalogDoc/types";
import type { PlayerInfo } from "../src/lib/store/eligibility";
import { DEFAULT_SEASON_STARTS } from "../src/lib/store/items";
import { limitRows } from "../src/lib/store/limits";
import { openRun, planDev, planOtas, runSignature, type RunStep } from "../src/lib/store/plan";
import { post, sendRun, unansweredGrant, type Reply } from "../src/lib/store/post";

const STARTS = DEFAULT_SEASON_STARTS; // season 3 began 2026-11-15, cap 91
const NOW = new Date("2026-12-01T12:00:00.000Z");
const ME = "100000000000000001";
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const EVENT = uuid(1), OPTION = uuid(2), PICK = uuid(3);
const UB_IDS = Object.fromEntries(DEFAULT_CATALOG.items.map((i) => [i.key, `ub-${i.key}`]));
const RATINGS = { AWR: 70, CAT: 70, PBK: 70, RBK: 70, PBP: 70 };

const player = (pos = "WR", ratings: Record<string, number> = RATINGS, dev = 0): PlayerInfo => ({ id: 1, name: "Player One", pos, dev, ratings: { ...ratings } });
const grant = (grantKey: string, over: Partial<CalcGrant> = {}): CalcGrant => ({
  eventId: EVENT, optionItemId: uuid(10), grantKey, label: DEFAULT_REDEMPTION_CATALOG.items.find((i) => i.key === grantKey)!.label,
  event: "Holiday", useBy: null, superBowl: true, left: 1, ...over,
});
const redeemed = (items: CalcGrant[], over: Partial<Redeemed> = {}): Redeemed => ({ ok: true, items, catalog: DEFAULT_REDEMPTION_CATALOG, uses: [], starts: STARTS, now: NOW.toISOString(), devWaiting: false, ...over });
const held = (key: string, qty = 1): HeldRow => ({ key, itemId: `ub-${key}`, name: key, qty, carried: false });

/** A store whose admin limits OTAs (either kind) to one a season. */
const LIMITED: Catalog = { ...DEFAULT_CATALOG, limits: [...DEFAULT_CATALOG.limits, { id: "ota_1", label: "OTA", keys: ["ota", "ota_xl"], scope: "season", counts: "uses", limit: 1 }] };

/** The calculator's plan for `increases`, as the panel makes it. */
function plan(increases: Record<string, number>, r: Redeemed, o: { pos?: string; ratings?: Record<string, number>; catalog?: Catalog; held?: HeldRow[]; usedOta?: number } = {}) {
  const catalog = o.catalog ?? DEFAULT_CATALOG, p = player(o.pos, o.ratings ?? RATINGS), rows = o.held ?? [];
  const uses = Array.from({ length: o.usedOta ?? 0 }, () => ({ discordUserId: ME, itemKey: "ota", rawName: "OTA", qty: 1, carried: false, usedAt: NOW.toISOString() }));
  const limits = limitRows(STARTS, NOW, uses, catalog).rows;
  const ctx: SourceContext = { season: 3, player: p, teammates: [], catalog, held: rows, ubIds: UB_IDS, limits, startDay: false, redeemed: r };
  const input = { position: p.pos, ratings: p.ratings, increases, season: 3, held: Object.fromEntries(rows.map((h) => [h.key, h.qty])), limits, catalog };
  const shape = otaShape(input, ctx);
  const steps = shapeOf(shape.plan.items, []);
  return { ctx, input, shape, steps, sources: (picks: Record<number, string> = {}) => sourcePlan(steps, ctx, picks) };
}
const RED = `redeemed:${uuid(10)}`;
const ids = (s: { options: { id: string }[] }) => s.options.map((o) => o.id);

test("a redeemed item that fits a step is offered beside the store's, nothing is picked, and picking it runs it", () => {
  const p = plan({ AWR: 7 }, redeemed([grant("ota_xl", { event: "Chrimmy Stimmy" })]));
  assert.equal(p.shape.swapped, false, "the store's own plan");
  const none = p.sources()!;
  assert.equal(none.complete, false);
  assert.equal(none.steps[0].picker, true);
  assert.equal(none.steps[0].chosen, null);
  assert.deepEqual(none.run, []);
  assert.deepEqual(ids(none.steps[0]), ["buy:ota_xl", RED]);
  assert.equal(none.steps[0].options[0].name, "Buy OTA-XL · 18,000 Tickets");
  assert.equal(none.steps[0].options[1].name, "OTA-XL · Chrimmy Stimmy · use by the Super Bowl advance");

  const picked = p.sources({ 0: RED })!;
  assert.equal(picked.complete, true);
  assert.equal(picked.cost, 0);
  assert.deepEqual(picked.blockers, []);
  assert.deepEqual(picked.run, [{ kind: "ota", key: "ota_xl", label: "OTA-XL (Chrimmy Stimmy)", price: 0, buy: false, ubItemId: null, grant: { eventId: EVENT, optionItemId: uuid(10), event: "Chrimmy Stimmy" }, add: { AWR: 7 } }]);

  const bought = p.sources({ 0: "buy:ota_xl" })!;
  assert.equal(bought.cost, 18000);
  assert.deepEqual(bought.run.map((s) => [s.buy, s.ubItemId, s.grant]), [[true, "ub-ota_xl", undefined]]);
});

test("a held store item is a source too", () => {
  const p = plan({ AWR: 7 }, redeemed([grant("ota_xl")]), { held: [held("ota_xl")] });
  assert.deepEqual(ids(p.sources()!.steps[0]), ["held:ota_xl", "buy:ota_xl", RED]);
  const run = p.sources({ 0: "held:ota_xl" })!.run;
  assert.deepEqual(run.map((s) => [s.buy, s.ubItemId]), [[false, "ub-ota_xl"]]);
});

test("each step goes by its source's rules: a store OTA counts toward the store's season limit, a redeemed one doesn't", () => {
  // two OTAs' worth on one rating, and the store allows one this season: with a redeemed OTA-XL it can be done
  const p = plan({ AWR: 8 }, redeemed([grant("ota_xl")]), { catalog: LIMITED });
  assert.equal(p.shape.swapped, true);
  assert.equal(p.steps.length, 2);
  const none = p.sources()!;
  assert.ok(none.steps.every((s) => s.picker && !s.chosen));
  assert.deepEqual(none.blockers, []);

  const redStep = none.steps.findIndex((s) => s.options.some((o) => o.id === RED)), other = 1 - redStep;
  const buy = none.steps[other].options.find((o) => o.type === "buy")!;
  const mixed = p.sources({ [redStep]: RED, [other]: buy.id })!;
  assert.equal(mixed.complete, true);
  assert.deepEqual(mixed.blockers, []);
  assert.equal(mixed.run.filter((s) => s.grant).length, 1);
  assert.equal(mixed.run.filter((s) => s.buy).length, 1);
  assert.match(mixed.steps[redStep].chosen!.rules, /^Redemption rules: no season cap.*not counted toward store limits/);
  assert.match(mixed.steps[other].chosen!.rules, /^Store rules: season 3 cap 91.*counts toward the store's OTA limit/);

  // the store step used up the store's one: the other step can't be a store item too, and the redeemed one still can be
  const first = p.sources({ [other]: buy.id })!;
  const onRed = first.steps[redStep].options;
  assert.match(onRed.find((o) => o.type === "buy")!.disabled!, /No OTA is left this season|Only/);
  assert.equal(onRed.find((o) => o.id === RED)!.disabled, undefined);

  // already used in the store this season: every store source is out, the redeemed one isn't
  const full = plan({ AWR: 4 }, redeemed([grant("ota_xl")]), { catalog: LIMITED, usedOta: 1 });
  const only = full.sources()!.steps[0];
  assert.match(only.options.find((o) => o.type === "buy")!.disabled!, /No OTA is left this season/);
  assert.equal(only.options.find((o) => o.id === RED)!.disabled, undefined);
  assert.equal(full.sources({ 0: RED })!.complete, true);
});

test("a redeemed OTA has no season cap where the store's has one", () => {
  const p = plan({ AWR: 4 }, redeemed([grant("ota_xl")]), { ratings: { AWR: 89 } });
  assert.equal(p.shape.swapped, true);
  assert.deepEqual(p.shape.plan.blockers, []);
  const step = p.sources()!.steps[0];
  assert.deepEqual(ids(step), [RED], "no store item takes AWR to 93 in season 3");
});

test("a redemption limit holds redeemed steps only", () => {
  const catalog: Catalog = { ...DEFAULT_REDEMPTION_CATALOG, limits: [{ id: "x", label: "OTA-XL", keys: ["ota_xl"], scope: "season", counts: "uses", limit: 1 }] };
  const p = plan({ AWR: 14 }, redeemed([grant("ota_xl", { left: 2 })], { catalog }));
  assert.equal(p.steps.length, 2);
  const one = p.sources({ 0: RED })!;
  assert.match(one.steps[1].options.find((o) => o.id === RED)!.disabled!, /OTA-XL/);
  assert.equal(one.steps[1].options.find((o) => o.type === "buy")!.disabled, undefined);
});

test("one redeemed item left can't be picked for two steps", () => {
  const p = plan({ AWR: 14 }, redeemed([grant("ota_xl")]));
  const one = p.sources({ 0: RED, 1: RED })!;
  assert.equal(one.steps[0].chosen!.id, RED);
  assert.equal(one.steps[1].chosen, null);
  assert.equal(one.steps[1].options.find((o) => o.id === RED)!.disabled, "Another step uses it.");
  assert.equal(one.complete, false);
});

test("a redeemed OTA-XL is used as an OL-OTA-XL on a lineman, and the server takes it", async () => {
  const p = plan({ PBK: 10 }, redeemed([grant("ota_xl")]), { pos: "LT" });
  const step = p.sources()!.steps[0];
  assert.equal(step.options.find((o) => o.id === RED)!.name, "OTA-XL as OL-OTA-XL · Holiday · use by the Super Bowl advance");
  const run = p.sources({ 0: RED })!.run;
  assert.deepEqual([run[0].key, run[0].grant!.as], ["ol_ota_xl", "ol_ota_xl"]);

  const server = redeemServer({ pos: "LT" });
  assert.equal(await sendRun("as", 1, run, openRun(null, runSignature(1, run), 1, server.newId, 1), () => {}, ME, server.send), null);
  assert.deepEqual(server.rows.map((r) => [r.grantKey, r.itemKey, r.details.add]), [["ota_xl", "ol_ota_xl", { "1": { PBK: 10 } }]]);

  // on anyone else it is an OTA-XL, never the OL one
  const wr = plan({ AWR: 7 }, redeemed([grant("ota_xl")])).sources()!.steps[0].options.find((o) => o.id === RED)!;
  assert.deepEqual([wr.key, wr.grant!.as], ["ota_xl", undefined]);
});

test("redeemed items are used before buying when they need fewer Tickets than the store's plan", () => {
  // twelve points over three ratings: one OL-OTA to buy, or two redeemed OTAs that cost nothing
  const p = plan({ PBK: 4, RBK: 4, PBP: 4 }, redeemed([grant("ota", { left: 2 })]), { pos: "LT" });
  assert.equal(p.shape.swapped, true);
  assert.equal(p.steps.length, 2);
  assert.equal(p.sources({ 0: RED, 1: RED })!.cost, 0);
  assert.equal(planOtas(p.input).cost, 15000);
});

test("no redeemed item that fits: the store's plan, unchanged", () => {
  for (const r of [redeemed([]), redeemed([grant("ol_ota")]), redeemed([grant(DEV_STEP_KEY)])]) {
    const p = plan({ AWR: 8 }, r, { held: [held("ota")] });
    assert.equal(p.shape.swapped, false);
    assert.deepEqual(p.shape.plan, planOtas(p.input));
    assert.equal(p.sources(), null);
  }
  // used up by the redemption limit: not a fit either
  const catalog: Catalog = { ...DEFAULT_REDEMPTION_CATALOG, limits: [{ id: "x", label: "OTA-XL", keys: ["ota_xl"], scope: "season", counts: "uses", limit: 1 }] };
  const uses = [{ discordUserId: ME, itemKey: "ota_xl", rawName: "OTA-XL", qty: 1, carried: false, usedAt: NOW.toISOString() }];
  assert.equal(plan({ AWR: 7 }, redeemed([grant("ota_xl")], { catalog, uses })).sources(), null);
});

test("a redeemed dev upgrade goes on the first dev step only, and then the later ones wait", () => {
  const p = player("WR", RATINGS, 0);
  const ctx: SourceContext = { season: 3, player: p, teammates: [], catalog: DEFAULT_CATALOG, held: [], ubIds: UB_IDS, limits: [], startDay: false, redeemed: redeemed([grant(DEV_STEP_KEY, { left: 3 })]) };
  const devs = devShape(planDev({ player: p, to: 2, held: {}, limits: [] }), 2, ctx);
  const steps: ShapeStep[] = devs.steps;
  assert.deepEqual(steps.map((s) => s.kind === "dev" && [s.from, s.to]), [[0, 1], [1, 2]]);
  const none = sourcePlan(steps, ctx)!;
  assert.deepEqual(ids(none.steps[0]), ["buy:ns", RED]);
  assert.deepEqual(ids(none.steps[1]), ["buy:sss"]);
  // the first is picked; the second has no redeemed item that fits, so it is the store's as before
  assert.deepEqual(none.steps.map((s) => [s.picker, s.chosen?.id ?? null]), [[true, null], [false, "buy:sss"]]);
  assert.equal(none.complete, false);

  const red = sourcePlan(steps, ctx, { 0: RED })!;
  assert.equal(red.steps[1].deferred, true);
  assert.equal(red.complete, true);
  assert.deepEqual(red.run.map((s) => [s.key, s.grant?.optionItemId]), [["ns", uuid(10)]]);

  const store = sourcePlan(steps, ctx, { 0: "buy:ns" })!;
  assert.equal(store.complete, true);
  assert.deepEqual(store.run.map((s) => [s.key, s.buy, Boolean(s.grant)]), [["ns", true, false], ["sss", true, false]]);

  // one waiting already: nothing redeemed can go on his dev trait
  const waiting = { ...ctx, redeemed: redeemed([grant(DEV_STEP_KEY)], { devWaiting: true }) };
  assert.equal(sourcePlan(devShape(planDev({ player: p, to: 2, held: {}, limits: [] }), 2, waiting).steps, waiting), null);
});

// ---------- the run ----------

/** The redemption route as the browser sees it: the server's own code over a use table in memory. */
function redeemServer(o: { pos?: string; qty?: number } = {}) {
  const rows: GrantUseRow[] = [], seen: string[] = [];
  const event: RedemptionEvent = {
    id: EVENT, title: "Holiday", opensAt: "2026-11-20T00:00:00.000Z", closesAt: "2026-11-25T00:00:00.000Z", useBy: null, publishedAt: "2026-11-19T00:00:00.000Z",
    options: [{ id: OPTION, label: "Option A", items: [{ id: uuid(10), grantKey: "ota_xl", label: "OTA-XL", qty: o.qty ?? 1, special: null }] }],
  };
  const db: GrantUseDb = {
    event: async () => event,
    activeRedemption: async () => ({ id: PICK, eventId: EVENT, discordUserId: ME, optionId: OPTION, status: "active", redeemedAt: "2026-11-21T00:00:00.000Z" }),
    usesOf: async () => rows.map((r) => ({ redemptionId: r.redemptionId, optionItemId: r.optionItemId, qty: r.qty, status: "pending" as const })),
    lock: async () => "ok", unlock: async () => {},
    exists: async (id) => rows.some((r) => r.messageId === id),
    pending: async () => [], applied: async () => [], limitUses: async () => [],
    addUse: async (row) => { rows.push(row); return "ok"; },
  };
  /** How the next answers go wrong after the server has done its work: "lost" (no answer), "500" (the route's own failure). */
  const fail: ("lost" | "500" | "ok")[] = [];
  const send: typeof post = async (_slug, path, body, area) => {
    assert.deepEqual([path, area], ["use", "redemptions"]);
    const b = body as Record<string, unknown>;
    seen.push(String(b.requestId));
    const r = await redeemItem(db, () => NOW, { ...(b as object), discordId: ME, eventId: b.eventId, optionItemId: b.optionItemId, requestId: b.requestId, players: b.players as { id: number; add: Record<string, number> }[], roster: new Map([[1, player(o.pos)]]), starts: STARTS });
    const reply: Reply = { ok: r.ok, status: r.ok ? 200 : 409, code: r.ok ? "" : r.code, error: r.ok ? "" : r.error, errors: [], needsAdmin: false, lost: false, body: {} };
    const how = fail.shift();
    if (how === "lost") return { ...reply, ok: false, status: 0, code: "", error: "Couldn't reach the site.", lost: true };
    if (how === "500") return { ...reply, ok: false, status: 500, code: "", error: "Something went wrong." };
    return reply;
  };
  let n = 500;
  return { rows, seen, send, fail, newId: () => uuid(++n) };
}
const redeemStep: RunStep = { kind: "ota", key: "ota_xl", label: "OTA-XL (Holiday)", price: 0, buy: false, ubItemId: null, add: { AWR: 7 }, grant: { eventId: EVENT, optionItemId: uuid(10) } };

for (const how of ["lost", "500"] as const) {
  test(`a redeemed use whose answer was ${how === "lost" ? "lost" : "a server error"} is never used twice`, async () => {
    const server = redeemServer({ qty: 3 });
    server.fail.push(how);
    const run = openRun(null, "s", 1, server.newId, 1);
    assert.equal((await sendRun(how, 1, [redeemStep], run, () => {}, ME, server.send))?.at, 0);
    assert.equal(server.rows.length, 1, "it did go through");
    assert.equal(unansweredGrant(how, redeemStep.grant!, ME), server.seen[0]);
    // a new plan (a reload, or the dialog reopened after a change) sends the same id, which the server never acts on twice
    const stop = await sendRun(how, 1, [redeemStep], openRun(null, "other", 1, server.newId, 2), () => {}, ME, server.send);
    assert.equal(stop?.reply.code, "duplicate");
    assert.equal(server.rows.length, 1);
    assert.equal(server.seen[1], server.seen[0]);
    assert.equal(unansweredGrant(how, redeemStep.grant!, ME), undefined);
  });
}

test("two units of one line in a run are two requests; a mixed run goes in order and stops at the first failure", async () => {
  const server = redeemServer({ qty: 2 });
  const calls: string[] = [], done: string[] = [];
  const send: typeof post = async (slug, path, body, area = "store") => {
    calls.push(`${area}/${path}`);
    if (area === "redemptions") return server.send(slug, path, body, area);
    return { ok: true, status: 200, code: "", error: "", errors: [], needsAdmin: false, lost: false, body: {} };
  };
  const bought: RunStep = { kind: "ota", key: "ota", label: "OTA", price: 15000, buy: true, ubItemId: "ub-ota", add: { CAT: 4 } };
  const steps = [redeemStep, bought, { ...redeemStep, add: { AWR: 7 } }, redeemStep, bought];
  const run = openRun(null, "mixed", steps.length, server.newId, 1);
  const stop = await sendRun("mix", 1, steps, run, (i, at) => done.push(`${i}:${at}`), ME, send);
  // the fourth step asks for a third unit of a line that has two
  assert.equal(stop?.at, 3);
  assert.equal(stop?.reply.code, "not_held");
  assert.deepEqual([...run.done], [0, 1, 2]);
  assert.deepEqual(calls, ["redemptions/use", "store/buy", "store/use", "redemptions/use", "redemptions/use"]);
  assert.equal(new Set(server.rows.map((r) => r.messageId)).size, 2);
});

// ---------- loading ----------

type Row = Record<string, unknown>;
/** The reads the loader makes, over rows in memory. `errors`: a table (or "table:column" for a select naming it) that fails with a code. */
function fakeClient(tables: Record<string, Row[]>, errors: Record<string, string> = {}) {
  const from = (table: string) => {
    const tests: ((r: Row) => boolean)[] = [];
    let cols = "", window: [number, number] | null = null;
    const run = () => {
      const bad = errors[table] ?? Object.entries(errors).find(([k]) => k.startsWith(`${table}:`) && cols.includes(k.slice(table.length + 1)))?.[1];
      if (bad) return { data: null, error: { code: bad, message: `made to fail (${table})` } };
      let hit = (tables[table] ?? []).filter((r) => tests.every((t) => t(r)));
      if (window) hit = hit.slice(window[0], window[1] + 1);
      return { data: structuredClone(hit), error: null };
    };
    const q = {
      select: (list: string) => { cols = list; return q; },
      eq: (col: string, v: unknown) => { tests.push((r) => r[col] === v); return q; },
      gt: () => q,
      not: (col: string, op: string, v: string | null) => { tests.push((r) => (op === "is" ? r[col] != null : !String(v).slice(1, -1).split(",").includes(String(r[col])))); return q; },
      order: () => q,
      range: (a: number, b: number) => { window = [a, b]; return q; },
      maybeSingle: async () => { const r = run(); return { data: r.data?.[0] ?? null, error: r.error }; },
      then: (done: (x: ReturnType<typeof run>) => unknown) => Promise.resolve(run()).then(done),
    };
    return q;
  };
  return () => ({ from }) as never;
}

/** One event per case, each with one OTA-XL the member picked. */
function world() {
  const event = (n: number, title: string, useBy: string | null) => ({
    id: uuid(n), league_id: "L", title, opens_at: "2026-11-20T00:00:00.000Z", closes_at: "2026-11-25T00:00:00.000Z", use_by: useBy, published_at: "2026-11-19T00:00:00.000Z",
    redemption_options: [{ id: uuid(n + 100), position: 1, label: "A", redemption_option_items: [{ id: uuid(n + 200), position: 1, grant_key: "ota_xl", label: "OTA-XL", qty: 2, special: null }, { id: uuid(n + 300), position: 2, grant_key: "amnesty", label: "Amnesty", qty: 1, special: null }] }],
  });
  const past = "2026-11-28T00:00:00.000Z", events = [event(1, "Current", "2026-12-31T00:00:00.000Z"), event(2, "Expired", past), event(3, "Unlocked", past), event(4, "Returned", past)];
  return {
    redemption_events: events,
    redemptions: [1, 2, 3, 4].map((n) => ({ id: uuid(n + 400), league_id: "L", event_id: uuid(n), discord_user_id: ME, option_id: uuid(n + 100), status: "active", redeemed_at: "2026-11-21T00:00:00.000Z" })),
    redemption_unlocks: [{ league_id: "L", redemption_id: uuid(403), option_item_id: uuid(203) }],
    // used before the use-by and refunded after it: that one comes back
    redemption_uses: [{ league_id: "L", message_id: "grant:a", discord_user_id: ME, redemption_id: uuid(404), option_item_id: uuid(204), grant_key: "ota_xl", item_key: "ota_xl", raw_name: "OTA-XL", qty: 1, status: "refunded", used_at: "2026-11-22T00:00:00.000Z", applied_at: "2026-11-29T00:00:00.000Z", details: null }],
    store_uses: [],
  };
}
const load = (errors: Record<string, string> = {}, tables = world()) => loadCalcRedeemed("L", ME, { playerId: 1, starts: STARTS, now: NOW }, fakeClient(tables, errors));

test("expired items aren't offered; unlocked and returned ones are, and only what a plan can use", async () => {
  const r = await load();
  assert.ok(r.ok);
  assert.deepEqual(r.items.map((i) => [i.event, i.grantKey, i.left, Boolean(i.unlocked), Boolean(i.returned)]), [
    ["Current", "ota_xl", 2, false, false],
    ["Unlocked", "ota_xl", 2, true, false],
    ["Returned", "ota_xl", 1, false, true],
  ]);
  assert.equal(r.devWaiting, false);
});

test("the newer columns and table (migration 0036) missing: redeemed items still load", async () => {
  const r = await load({ "redemption_events:use_by_super_bowl": "42703", redemption_unlocks: "42P01" });
  assert.ok(r.ok);
  assert.deepEqual(r.items.map((i) => i.event), ["Current", "Returned"]);
});

test("redeemed items that can't be read are said so, and the store plan goes on as before", async () => {
  const quiet = console.error;
  console.error = () => {};
  try {
    for (const table of ["redemption_events", "redemptions", "redemption_uses", "store_uses"]) {
      assert.deepEqual(await load({ [table]: "57014" }), { ok: false, error: REDEEMED_UNREAD }, table);
    }
    assert.deepEqual(await loadCalcRedeemed("L", ME, { playerId: 1, starts: STARTS, now: NOW }, () => { throw new Error("no client"); }), { ok: false, error: REDEEMED_UNREAD });
    // a read that never answers doesn't hold the store's data up
    const hang = () => { const q: Record<string, unknown> = {}; for (const m of ["select", "eq", "not", "order", "range"]) q[m] = () => q; q.then = () => {}; return { from: () => q } as never; };
    assert.deepEqual(await loadCalcRedeemed("L", ME, { playerId: 1, starts: STARTS, now: NOW, waitMs: 20 }, hang), { ok: false, error: REDEEMED_UNREAD });
  } finally { console.error = quiet; }
});
