// The archetype calculator with redeemed items: where each step of a plan can come from, each source's own rules, the run, and what
// happens when the redeemed items can't be read or an answer never comes back. The real planner, the server's own redemption use and the
// real loader run here, over made-up ids and tables in memory.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { loadCalcRedeemed, REDEEMED_UNREAD } from "../src/lib/redemptions/calcLoad";
import { calcPanel, PENDING_UNREAD_TEXT, type PanelInput } from "../src/lib/redemptions/calcPanel";
import { devShape, otaShape, redeemedKinds, shapeOf, sourcePlan, type CalcGrant, type Redeemed, type ShapeStep, type SourceContext } from "../src/lib/redemptions/calcPlan";
import { redeemedUses } from "../src/lib/redemptions/limitUses";
import { parseGrantUse } from "../src/lib/redemptions/site";
import { DEFAULT_REDEMPTION_CATALOG } from "../src/lib/redemptions/inventory";
import { DEV_STEP_KEY } from "../src/lib/redemptions/specials";
import { useGrant as redeemItem, type GrantUseDb, type GrantUseRow } from "../src/lib/redemptions/use";
import type { RedemptionEvent } from "../src/lib/redemptions/types";
import type { HeldRow } from "../src/lib/store/catalog";
import { DEFAULT_CATALOG } from "../src/lib/store/catalogDoc/defaults";
import type { Catalog } from "../src/lib/store/catalogDoc/types";
import { applyPending, checkUse, RATING_KEY, type PendingUse, type PlayerInfo } from "../src/lib/store/eligibility";
import { DEFAULT_SEASON_STARTS } from "../src/lib/store/items";
import { limitRows } from "../src/lib/store/limits";
import { openRun, planDev, planOtas, runSignature, runSteps, type RunStep } from "../src/lib/store/plan";
import { post, sendGrantUse, sendRun, stopSummary, unansweredGrant, type Reply } from "../src/lib/store/post";
import { loadCalcMine, type CalcMine, type CalcMineDeps } from "../src/lib/store/site";
import { RATING_KEYS } from "../src/lib/league/ratings";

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
  assert.ok(none.steps.every((s) => !s.chosen));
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
  // nothing is picked for him, also on the step no redeemed item fits
  assert.deepEqual(none.steps.map((s) => s.chosen), [null, null]);
  assert.deepEqual(none.run, []);
  assert.equal(none.complete, false);

  const red = sourcePlan(steps, ctx, { 0: RED })!;
  assert.equal(red.steps[1].deferred, true);
  assert.equal(red.complete, true);
  assert.deepEqual(red.run.map((s) => [s.key, s.grant?.optionItemId]), [["ns", uuid(10)]]);

  assert.equal(sourcePlan(steps, ctx, { 0: "buy:ns" })!.complete, false);
  const store = sourcePlan(steps, ctx, { 0: "buy:ns", 1: "buy:sss" })!;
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
    for (const table of ["redemption_events", "redemptions", "redemption_uses", "store_uses", "redemption_unlocks", "redemption_catalogs"]) {
      assert.deepEqual(await load({ [table]: "57014" }), { ok: false, error: REDEEMED_UNREAD }, table);
    }
    assert.deepEqual(await loadCalcRedeemed("L", ME, { playerId: 1, starts: STARTS, now: NOW }, () => { throw new Error("no client"); }), { ok: false, error: REDEEMED_UNREAD });
    // a read that never answers doesn't hold the store's data up
    const hang = () => { const q: Record<string, unknown> = {}; for (const m of ["select", "eq", "not", "order", "range"]) q[m] = () => q; q.then = () => {}; return { from: () => q } as never; };
    assert.deepEqual(await loadCalcRedeemed("L", ME, { playerId: 1, starts: STARTS, now: NOW, waitMs: 20 }, hang), { ok: false, error: REDEEMED_UNREAD });
  } finally { console.error = quiet; }
});

// ---------- the panel: nothing is picked for the member ----------

const mine = (o: Partial<CalcMine> = {}): CalcMine => ({
  balance: 100_000, held: [], ubIds: UB_IDS, player: player(), catalog: DEFAULT_CATALOG, teammates: [], limits: limitRows(STARTS, NOW, [], DEFAULT_CATALOG).rows, startDay: false,
  buyReady: true, siteBuyReady: true, useReady: true, pendingRead: true, grantReady: true, blocked: false, needsAccess: false, problems: [], ...o,
});
/** The calculator's inputs for `add` points per rating (and a dev trait) on the panel's player. */
function panelInput(m: CalcMine, add: Record<string, number>, o: Partial<PanelInput> = {}): PanelInput {
  const original = RATING_KEYS.map(() => 50), target = [...original];
  for (const [code, key] of Object.entries(RATING_KEY)) {
    const i = RATING_KEYS.indexOf(key as (typeof RATING_KEYS)[number]);
    if (typeof m.player.ratings[code] === "number") original[i] = target[i] = m.player.ratings[code];
    if (add[code]) target[i] += add[code];
  }
  return { mine: m, p: { pos: m.player.pos, ratings: original, dev: m.player.dev }, ratings: target, dev: m.player.dev, labels: {}, season: 3, cap: 91, ...o };
}
const panel = (m: CalcMine, add: Record<string, number>, o: Partial<PanelInput> = {}) => calcPanel(panelInput(m, add, o));
/** Picks by step index, keyed the way the panel keys them. */
const picksFor = (input: PanelInput, byStep: Record<number, string>) => {
  const { sigs } = calcPanel(input);
  return Object.fromEntries(Object.entries(byStep).map(([i, id]) => [sigs[Number(i)], id]));
};

test("a step only the store can do is still picked by the member: run stays off until every step is", () => {
  // the redeemed item fits the dev step only; the OTA step has buys alone
  const input = panelInput(mine({ redeemed: redeemed([grant(DEV_STEP_KEY)]) }), { AWR: 4 }, { dev: 1 });
  const none = calcPanel(input);
  assert.deepEqual(none.mixed!.steps.map((s) => [ids(s), s.chosen]), [[["buy:ota", "buy:ota_xl"], null], [["buy:ns", RED], null]]);
  assert.equal(none.canRun, false);

  const devOnly = calcPanel({ ...input, picks: picksFor(input, { 1: RED }) });
  assert.deepEqual(devOnly.blockers, []);
  assert.deepEqual([devOnly.unpicked, devOnly.canRun], [true, false]);

  const both = calcPanel({ ...input, picks: picksFor(input, { 0: "buy:ota", 1: RED }) });
  assert.deepEqual([both.unpicked, both.canRun, both.cost], [false, true, 15000]);
  assert.equal(calcPanel({ ...input, picks: picksFor(input, { 0: "buy:ota", 1: RED }), stale: true }).canRun, false);
});

test("with no redeemed item that fits, the panel is the store's plan, whatever the redeemed side says", () => {
  const rows = [held("ota_xl")], base = mine({ held: rows, balance: 10 });
  const add = { AWR: 7, CAT: 4, PBP: 4 };
  const otas = planOtas({ position: "WR", ratings: base.player.ratings, increases: add, season: 3, held: { ota_xl: 1 }, limits: base.limits, catalog: DEFAULT_CATALOG });
  const run = runSteps(otas.items, [], rows, UB_IDS);
  assert.ok(run.steps.some((s) => s.buy) && run.steps.some((s) => !s.buy), "a held one and a bought one");
  const fmt = (n: number) => n.toLocaleString("en-US");
  const blockers = [`You need ${fmt(otas.cost - 10)} more Tickets (this costs ${fmt(otas.cost)}, you have 10).`];

  const broken = redeemed([grant("ota_xl")], { catalog: null as never }); // the planner throws on it
  const quiet = console.error;
  console.error = () => {};
  try {
    for (const [name, r] of [["none", undefined], ["unread", { ok: false as const, error: REDEEMED_UNREAD }], ["empty", redeemed([])], ["throws", broken]] as const) {
      const got = panel({ ...base, redeemed: r }, add);
      assert.equal(got.mixed, null, name);
      assert.deepEqual(got.run, run, name);
      assert.equal(got.cost, otas.cost, name);
      assert.deepEqual(got.blockers, blockers, name);
      assert.equal(runSignature(1, got.run.steps), runSignature(1, run.steps), name);
      assert.equal(got.redeemedFailed, name === "throws", name);
      assert.equal(got.unpicked, false, name);
    }
  } finally { console.error = quiet; }
});

test("uses waiting for an admin that can't be read block every run; a redeemed one needs no UnbelievaBoat", () => {
  const store = panel(mine({ pendingRead: false, useReady: false, grantReady: false, held: [held("ota")] }), { AWR: 4 });
  assert.deepEqual([store.blockers, store.canRun], [[PENDING_UNREAD_TEXT], false]);

  const m = mine({ redeemed: redeemed([grant("ota_xl")]), useReady: false });
  const input = panelInput(m, { AWR: 4 });
  const picks = picksFor(input, { 0: RED });
  assert.deepEqual([calcPanel({ ...input, picks }).blockers, calcPanel({ ...input, picks }).canRun], [[], true]);
  const at = (o: Partial<CalcMine>) => calcPanel({ ...input, mine: { ...m, ...o }, picks });
  assert.deepEqual(at({ pendingRead: false, grantReady: false }).blockers, [PENDING_UNREAD_TEXT]);
  assert.deepEqual(at({ grantReady: false }).blockers, ["Using items from the site isn't switched on yet."]);
  assert.equal(at({ blocked: true }).canRun, true, "a store request that needs an admin doesn't stop a redeemed use");
});

test("the leftover and the wasted points are those of what was picked", () => {
  const mate: PlayerInfo = { ...player("LT"), id: 2, name: "Player Two" };
  const lineman = player("LT");
  // the store's plan is one OL-OTA (12 points); a redeemed OTA (7) does it with nothing left over
  const m = mine({ player: lineman, teammates: [mate], redeemed: redeemed([grant("ota")]) });
  const input = panelInput(m, { PBK: 4, RBK: 3 });
  const exact = calcPanel({ ...input, picks: picksFor(input, { 0: RED }) });
  assert.deepEqual([exact.mixed!.wasted, exact.base.leftover], [0, 0]);
  const spare = calcPanel({ ...input, picks: picksFor(input, { 0: "buy:ol_ota" }) });
  assert.deepEqual([spare.mixed!.wasted, spare.base.leftover], [5, 5]);
  assert.equal(calcPanel(input).base.leftover, 0, "nothing picked: nothing to give yet");

  // and an OTA the plan has nothing left on can leave points when a bigger one is picked
  const small = panelInput(mine({ player: lineman, teammates: [mate], redeemed: redeemed([grant("ota_xl")]) }), { PBK: 4, RBK: 3 });
  const picks = picksFor(small, { 0: "buy:ol_ota" });
  const shared = calcPanel({ ...small, picks, other: { id: "2", add: { PBP: 5 } } });
  assert.deepEqual(shared.blockers, []);
  assert.deepEqual(shared.run.steps[0].second, { id: 2, name: "Player Two", add: { PBP: 5 } });
  assert.deepEqual([shared.mixed!.wasted, shared.canRun], [0, true]);
  assert.deepEqual(shared.sigs, calcPanel(small).sigs, "a second player keeps the picks");
});

test("redeemed OTAs under one limit share it across events", () => {
  const catalog: Catalog = { ...DEFAULT_REDEMPTION_CATALOG, limits: [{ id: "x", label: "OTA-XL", keys: ["ota_xl"], scope: "season", counts: "uses", limit: 1 }] };
  const two = redeemed([grant("ota_xl"), grant("ota_xl", { eventId: uuid(20), optionItemId: uuid(21), event: "Other" })], { catalog });
  assert.deepEqual(Object.values(redeemedKinds(two, "WR", DEFAULT_CATALOG)!.held), [1]);
});

test("a redeemed Dev Increase names the limit of the step it becomes", () => {
  const catalog: Catalog = { ...DEFAULT_REDEMPTION_CATALOG, limits: [{ id: "s", label: "Superstar upgrade", keys: ["sss"], scope: "season", counts: "uses", limit: 1 }] };
  const step = panel(mine({ player: player("WR", RATINGS, 1), redeemed: redeemed([grant(DEV_STEP_KEY)], { catalog }) }), {}, { dev: 2 }).mixed!.steps[0];
  assert.match(step.options.find((o) => o.id === RED)!.rules, /counts toward the redemption Superstar upgrade limit/);
});

// ---------- dev cases ----------

const devCtx = (p: PlayerInfo, r: Redeemed, o: Partial<SourceContext> = {}): SourceContext =>
  ({ season: 3, player: p, teammates: [], catalog: DEFAULT_CATALOG, held: [], ubIds: UB_IDS, limits: [], startDay: false, redeemed: r, ...o });

test("on a season's first day a redeemed dev plan has the store's one step", () => {
  const p = player("WR", RATINGS, 1);
  const plan = planDev({ player: p, to: 3, held: {}, limits: [], startDay: true });
  assert.equal(plan.warnings.length, 1);
  const shape = devShape(plan, 3, devCtx(p, redeemed([grant(DEV_STEP_KEY, { left: 2 })]), { startDay: true }));
  assert.deepEqual(shape.steps.map((s) => s.kind === "dev" && [s.from, s.to]), [[1, 2]]);
  assert.equal(shape.warnings.length, 1);
});

test("a redeemed Dev Increase does a step the store's plan is blocked on", () => {
  const catalog: Catalog = { ...DEFAULT_CATALOG, items: DEFAULT_CATALOG.items.map((i) => (i.key === "ns" ? { ...i, enabled: false } : i)) };
  const m = mine({ catalog, redeemed: redeemed([grant(DEV_STEP_KEY)]) });
  const input = panelInput(m, {}, { dev: 1 });
  assert.ok(panel({ ...m, redeemed: undefined }, {}, { dev: 1 }).blockers.length > 0, "the store can't");
  const got = calcPanel({ ...input, picks: picksFor(input, { 0: RED }) });
  assert.deepEqual([ids(got.mixed!.steps[0]), got.blockers, got.canRun], [[RED], [], true]);
});

test("a dev item for another step isn't offered, and none while one waits", () => {
  const steps = (from: number): ShapeStep[] => [{ kind: "dev", key: null, label: "Dev upgrade", price: 0, from, to: from + 1 }];
  const at = (dev: number, r: Redeemed, o: Partial<PlayerInfo> = {}) => sourcePlan(steps(dev), devCtx({ ...player("WR", RATINGS, dev), ...o }, r));
  assert.equal(at(0, redeemed([grant("sss")])), null);
  assert.equal(at(1, redeemed([grant("ns")])), null);
  assert.ok(at(1, redeemed([grant("sss")])));
  assert.ok(at(0, redeemed([grant(DEV_STEP_KEY)], { devWaiting: false })));
  assert.equal(at(0, redeemed([grant(DEV_STEP_KEY)], { devWaiting: true })), null);
  assert.equal(at(0, redeemed([grant(DEV_STEP_KEY)]), { grantDevWaiting: true }), null);
});

// ---------- the plan against the server ----------

type Line = { eventId: string; optionItemId: string; grantKey: string; label: string; qty: number; useBy?: string };
const line = (grantKey: string, over: Partial<Line> = {}): Line => ({ eventId: EVENT, optionItemId: uuid(10), grantKey, label: DEFAULT_REDEMPTION_CATALOG.items.find((i) => i.key === grantKey)!.label, qty: 1, ...over });

/** Both routes over one set of rows: redeemed uses by the server's own code (the request parsed as the site parses it), store uses by
 *  the store's own checks. Waiting uses of both count for both. */
function bothRoutes(o: { lines?: Line[]; roster?: PlayerInfo[]; catalog?: Catalog } = {}) {
  const lines = o.lines ?? [], roster = new Map((o.roster ?? [player()]).map((p) => [p.id, p] as const));
  const rows: GrantUseRow[] = [], waiting: PendingUse[] = [], calls: string[] = [];
  const events = (id: string): RedemptionEvent | null => {
    const own = lines.filter((l) => l.eventId === id);
    return own.length ? {
      id, title: "Holiday", opensAt: "2026-11-20T00:00:00.000Z", closesAt: "2026-11-25T00:00:00.000Z", useBy: own[0].useBy ?? null, publishedAt: "2026-11-19T00:00:00.000Z",
      options: [{ id: OPTION, label: "A", items: own.map((l) => ({ id: l.optionItemId, grantKey: l.grantKey, label: l.label, qty: l.qty, special: null })) }],
    } : null;
  };
  const db: GrantUseDb = {
    event: async (id) => events(id),
    activeRedemption: async (eventId) => ({ id: `pick-${eventId}`, eventId, discordUserId: ME, optionId: OPTION, status: "active", redeemedAt: "2026-11-21T00:00:00.000Z" }),
    usesOf: async (pick) => rows.filter((r) => r.redemptionId === pick).map((r) => ({ redemptionId: r.redemptionId, optionItemId: r.optionItemId, qty: r.qty, status: "pending" as const })),
    lock: async () => "ok", unlock: async () => {},
    exists: async (id) => rows.some((r) => r.messageId === id),
    pending: async () => waiting, applied: async () => [],
    limitUses: async () => redeemedUses(rows.map((r) => ({ discord_user_id: ME, grant_key: r.grantKey, item_key: r.itemKey, raw_name: r.rawName, qty: r.qty, used_at: r.usedAt, details: r.details }))),
    addUse: async (row) => { rows.push(row); waiting.push({ itemKey: row.itemKey, details: row.details, grant: true }); return "ok"; },
  };
  const good: Reply = { ok: true, status: 200, code: "", error: "", errors: [], needsAdmin: false, lost: false, body: {} };
  const send: typeof post = async (_slug, path, body, area = "store") => {
    calls.push(`${area}/${path}`);
    const b = body as Record<string, unknown>;
    if (area === "redemptions") {
      const form = parseGrantUse(b)!;
      const r = await redeemItem(db, () => NOW, { ...form, fromSite: true, discordId: ME, roster, starts: STARTS, catalog: o.catalog });
      return r.ok ? good : { ...good, ok: false, status: 409, code: r.code, error: r.error };
    }
    if (path === "buy") return good;
    const key = String(b.ubItemId).slice(3), players = b.players as { id: number; add?: Record<string, number> }[];
    const c = checkUse(key, 3, { players }, new Map([...roster].map(([id, p]) => [id, applyPending(p, waiting)] as const)));
    if (!c.ok) return { ...good, ok: false, status: 409, code: "invalid", error: c.errors[0] };
    waiting.push({ itemKey: key, details: c.details });
    return good;
  };
  return { rows, waiting, calls, send };
}
let ids9 = 900;
const newId = () => uuid(++ids9);
const runOn = (server: ReturnType<typeof bothRoutes>, slug: string, steps: RunStep[]) => {
  const run = openRun(null, slug, steps.length, newId, 1);
  return sendRun(slug, 1, steps, run, () => {}, ME, server.send).then((stop) => ({ stop, run }));
};

test("plan and server agree: two lines under one limit", async () => {
  const catalog: Catalog = { ...DEFAULT_REDEMPTION_CATALOG, limits: [{ id: "x", label: "OTA-XL", keys: ["ota_xl"], scope: "season", counts: "uses", limit: 1 }] };
  const other = { eventId: uuid(20), optionItemId: uuid(21) };
  const p = plan({ AWR: 14 }, redeemed([grant("ota_xl"), grant("ota_xl", other)], { catalog }));
  const both = p.sources({ 0: RED, 1: `redeemed:${uuid(21)}` })!;
  assert.deepEqual([both.complete, Boolean(both.steps[1].options.find((o) => o.id === `redeemed:${uuid(21)}`)!.disabled)], [false, true]);
  const mixed = p.sources({ 0: RED, 1: "buy:ota_xl" })!;
  const server = bothRoutes({ lines: [line("ota_xl"), line("ota_xl", other)], catalog });
  assert.equal((await runOn(server, "limit", mixed.run)).stop, null);
  assert.equal(server.rows.length, 1);
  // and the second redeemed one is what the server would have refused
  const second = { ...mixed.run[0], grant: { ...mixed.run[0].grant!, ...other } };
  assert.equal((await runOn(server, "limit2", [second])).stop?.reply.code, "limit");
});

test("plan and server agree: a redeemed dev step, and a dev trait that moved since the plan was made", async () => {
  const got = panelInput(mine({ redeemed: redeemed([grant(DEV_STEP_KEY)]) }), {}, { dev: 2 });
  const run = calcPanel({ ...got, picks: picksFor(got, { 0: RED }) }).run.steps;
  assert.deepEqual(run.map((s) => s.key), ["ns"]);
  const lines = [line(DEV_STEP_KEY)];
  const same = bothRoutes({ lines });
  assert.equal((await runOn(same, "dev", run)).stop, null);
  assert.equal(same.rows[0].itemKey, "ns");

  const moved = bothRoutes({ lines, roster: [player("WR", RATINGS, 1)] });
  const { stop } = await runOn(moved, "moved", run);
  assert.equal(stop?.reply.code, "changed");
  assert.match(stop!.reply.error, /dev trait changed since this plan was made.*Nothing was used\.$/);
  assert.doesNotMatch(stop!.reply.error, /\/redeem/);
  assert.deepEqual([moved.rows.length, moved.waiting.length], [0, 0]);
  assert.equal(unansweredGrant("moved", run[0].grant!, ME), undefined);
});

test("plan and server agree: no store item past the cap after an uncapped redeemed OTA", async () => {
  const p = player("WR", { AWR: 86 });
  const steps: ShapeStep[] = [4, 4].map((n) => ({ kind: "ota", key: "ota", label: "OTA", price: 15000, add: { AWR: n } }));
  const got = sourcePlan(steps, devCtx(p, redeemed([grant("ota", { left: 2 })])), { 0: RED, 1: RED })!;
  assert.deepEqual(ids(got.steps[1]), [RED]);
  const server = bothRoutes({ lines: [line("ota", { qty: 2 })], roster: [p] });
  assert.equal((await runOn(server, "cap", got.run)).stop, null);
  assert.equal(server.rows.length, 2);
  const store: RunStep = { kind: "ota", key: "ota", label: "OTA", price: 0, buy: false, ubItemId: "ub-ota", add: { AWR: 4 } };
  assert.equal((await runOn(server, "cap2", [store])).stop?.reply.code, "invalid");
});

test("plan and server agree: a redeemed OTA shared with a second player", async () => {
  const mate: PlayerInfo = { ...player(), id: 2, name: "Player Two" };
  const steps: ShapeStep[] = [{ kind: "ota", key: "ota", label: "OTA", price: 15000, add: { AWR: 4 } }];
  const got = sourcePlan(steps, devCtx(player(), redeemed([grant("ota")]), { teammates: [mate] }), { 0: RED }, { player: mate, add: { CAT: 3 } })!;
  assert.deepEqual([got.blockers, got.wasted], [[], 0]);
  const server = bothRoutes({ lines: [line("ota")], roster: [player(), mate] });
  assert.equal((await runOn(server, "share", got.run)).stop, null);
  assert.deepEqual(server.rows[0].details.add, { "1": { AWR: 4 }, "2": { CAT: 3 } });
});

test("a store buy, then a redeemed item that has expired: only the first is spent and nothing after it is sent", async () => {
  const bought: RunStep = { kind: "ota", key: "ota", label: "OTA", price: 15000, buy: true, ubItemId: "ub-ota", add: { CAT: 4 } };
  const server = bothRoutes({ lines: [line("ota_xl", { useBy: "2026-11-30T00:00:00.000Z" })] });
  const { stop, run } = await runOn(server, "expired", [bought, redeemStep, bought]);
  assert.deepEqual([stop?.at, stop?.reply.code, stop?.unsure], [1, "expired", false]);
  assert.deepEqual(server.calls, ["store/buy", "store/use", "redemptions/use"]);
  assert.deepEqual([[...run.bought], [...run.done], server.rows.length], [[0], [0], 0]);
});

// ---------- retries ----------

const answer = (status: number, code: string): Reply => ({ ok: false, status, code, error: "no", errors: [], needsAdmin: false, lost: false, body: {} });
const lost: Reply = { ...answer(0, ""), lost: true };

test("after a lost answer, only a refusal made after the server looked for the id forgets it", async () => {
  const try_ = async (slug: string, ...replies: Reply[]) => {
    for (const r of replies) await sendGrantUse(slug, redeemStep.grant!, {}, newId(), ME, async () => r);
    return unansweredGrant(slug, redeemStep.grant!, ME) !== undefined;
  };
  for (const code of ["not_held", "expired", "limit"]) assert.equal(await try_(`lost-${code}`, lost, answer(409, code)), false, code);
  for (const [status, code] of [[409, "busy"], [401, ""], [503, "unavailable"]] as const) assert.equal(await try_(`kept-${status}`, lost, answer(status, code)), true, String(status));
  assert.equal(await try_("first-busy", answer(409, "busy")), false);
});

test("Try the rest again after a try the server never got, and a busy one, leaves exactly one use", async () => {
  const server = bothRoutes({ lines: [line("ota_xl", { qty: 2 })] });
  const run = openRun(null, "retry", 1, newId, 1);
  const go = (send: typeof post) => sendRun("retry", 1, [redeemStep], run, () => {}, ME, send);
  assert.equal((await go(async () => lost))?.unsure, true);
  assert.equal((await go(async () => answer(409, "busy")))?.unsure, true);
  assert.equal(await go(server.send), null);
  assert.equal(server.rows.length, 1);
});

test("a use lost in the calculator isn't used again from the Redeem page", async () => {
  const server = redeemServer({ qty: 2 });
  server.fail.push("lost");
  await sendRun("dialog", 1, [redeemStep], openRun(null, "s", 1, server.newId, 1), () => {}, ME, server.send);
  // what the Use dialog sends
  const { reply } = await sendGrantUse("dialog", { eventId: EVENT, optionItemId: uuid(10) }, { players: [{ id: 1, add: { AWR: 7 } }] }, server.newId(), ME, server.send);
  assert.equal(reply.code, "duplicate");
  assert.deepEqual([server.seen[1], server.rows.length], [server.seen[0], 1]);
  const dialog = readFileSync("src/components/league/redemptions/HeldGrants.tsx", "utf8");
  assert.match(dialog, /sendGrantUse\(/);
  assert.doesNotMatch(dialog, /postRedemption\(slug, "use"/);
});

test("a stopped run doesn't call a step that may have gone through not done", () => {
  const steps = [{ ...redeemStep, label: "A" }, { ...redeemStep, label: "B" }, { ...redeemStep, label: "C" }];
  const run = openRun(null, "sum", 3, newId, 1);
  run.done.add(0);
  const of = (reply: Reply, unsure = false) => stopSummary(steps, run, { at: 1, reply, buying: false, unsure });
  for (const [reply, unsure] of [[lost, true], [answer(500, ""), true], [answer(409, "duplicate"), false], [answer(503, ""), false]] as const) {
    assert.deepEqual(of(reply, unsure), { done: ["A"], boughtOnly: [], maybe: "B", notDone: ["C"] });
  }
  assert.deepEqual(of(answer(409, "limit")), { done: ["A"], boughtOnly: [], maybe: null, notDone: ["B", "C"] });
  run.bought.add(1);
  assert.deepEqual(of(lost, true).boughtOnly, []);
  assert.deepEqual(of(answer(409, "limit")).boughtOnly, ["B"]);
  assert.doesNotMatch(readFileSync("src/app/l/[slug]/archetypes/StorePlan.tsx", "utf8"), /&apos;s cap of \$\{/);
});

// ---------- the calculator's data ----------

test("redeemed items that can't be loaded leave the calculator its store items and Tickets", async () => {
  const state = {
    held: [held("ota")], items: null, invOk: true, pending: [], purchases: [], usesList: [], refundsOn: false, refunds: [], balance: 42_000, season: 3, now: NOW,
    buyReady: true, useReady: true, pendingRead: true, grantReady: true, blocked: false, needsAccess: false, problems: [], starts: STARTS, catalog: DEFAULT_CATALOG, catalogOk: true, siteReady: true,
  };
  const deps = {
    setup: async () => ({ lg: { id: "L", slug: "as" }, cfg: {}, starts: STARTS }),
    league: async () => ({ players: [{ id: 1, first: "Player", last: "One", pos: "WR", dev: 0, team: 1, ratings: [] }] }),
    catalog: async () => DEFAULT_CATALOG,
    gate: async () => ({ ok: true, setup: {}, who: { discordId: ME }, season: 3, cap: 91 }),
    member: async () => state,
    roster: async () => ({ team: null, players: [] }),
    redeemed: (_l: string, _d: string, o: { playerId: number; starts: string[] }) => loadCalcRedeemed("L", ME, { ...o, now: NOW }, fakeClient(world(), { redemption_catalogs: "57014" })),
  } as unknown as CalcMineDeps;
  const quiet = console.error;
  console.error = () => {};
  try {
    const r = await loadCalcMine("as", 1, deps);
    assert.ok(r.ok);
    assert.deepEqual(r.mine.redeemed, { ok: false, error: REDEEMED_UNREAD });
    assert.deepEqual([r.mine.balance, r.mine.held.map((h) => h.key), r.mine.pendingRead, r.mine.grantReady], [42_000, ["ota"], true, true]);
  } finally { console.error = quiet; }
});
