// A league's own catalog through the store's paths: it reaches buying, using, the checks, the guide and Discord; hidden and deleted items
// aren't sold but held ones are used; a catalog that can't be read stops only buying, using and refunding; saving is guarded by a version,
// and only the commissioner can do it. No network, no database; all ids are made up.
import { test } from "node:test";
import assert from "node:assert/strict";
import type { SupabaseClient } from "@supabase/supabase-js";
import { DEFAULT_SEASON_STARTS } from "../src/lib/store/items";
import { DEFAULT_CATALOG, parseCatalog, type Catalog } from "../src/lib/store/catalogDoc";
import { catalogOrDefault, loadCatalog, saveCatalog } from "../src/lib/store/catalogDoc/db";
import { CATALOG_UNREAD } from "../src/lib/store/catalogDoc/lookup";
import { buyItem, consumeItem, refundItem, type Deps, type StoreDb, type UseRow, type PurchaseRow } from "../src/lib/store/actions";
import { heldRows, storeItemFor, type UbHeld, type UbItem } from "../src/lib/store/catalog";
import { catalogFor } from "../src/lib/store/site";
import { buildStoreInfo, guideText, infoHashes, partText, uncappedNote } from "../src/lib/store/info";
import { perRatingText } from "../src/lib/store/plan";
import { todoFor } from "../src/lib/store/queueText";
import { getStoreCatalog, putStoreCatalog, type CatalogApiDeps } from "../src/lib/store/catalogApi";
import { checkGrantUse, grantPlayers } from "../src/lib/redemptions/grantCheck";
import { _test as tracker } from "../src/lib/discord/storeTracker";
import { storeAutocomplete, storeCmd, type StoreEnv, type StorePort } from "../src/lib/discord/storeCommands";
import type { Interaction } from "../src/lib/discord/handlers";
import type { PlayerInfo } from "../src/lib/store/eligibility";
import type { Purchase } from "../src/lib/store/parse";
import type { UbPort } from "../src/lib/store/ub";

const ME = "100000000000000001";
const STARTS = DEFAULT_SEASON_STARTS; // season 3 began 2026-11-15
const NOW = new Date("2026-12-01T12:00:00.000Z");
const RID = "11111111-2222-3333-4444-555555555555";
const LEAGUE = "league-1";

const player = (id: number, pos: string, ratings: Record<string, number> = {}): PlayerInfo => ({ id, name: `Player ${id}`, pos, dev: 0, ratings });
const roster = (...ps: PlayerInfo[]) => new Map(ps.map((p) => [p.id, p] as const));

/** A copy of the built-in catalog, changed and put through the parser like a saved one. */
function custom(change: (c: Catalog) => void): Catalog {
  const doc = structuredClone(DEFAULT_CATALOG) as Catalog;
  change(doc);
  const r = parseCatalog(doc);
  assert.ok(r.ok, r.ok ? "" : r.errors.join(" "));
  return r.catalog;
}
const item = (c: Catalog, key: string) => c.items.find((i) => i.key === key)!;

/** OTA: 17,000 Tickets, 9 points, up to 3 players, 1 a season. The Steroid's choices are its own. */
const LEAGUE_CATALOG = custom((c) => {
  const ota = item(c, "ota");
  ota.price = 17_000;
  if (ota.effect.kind === "points") { ota.effect.points = 9; ota.effect.maxPlayers = 3; }
  const steroid = item(c, "steroid");
  if (steroid.effect.kind === "fixed") steroid.effect.choices = [{ key: "arm", label: "+2 Throw Power", add: { THP: 2 } }, { key: "legs", label: "+1 Speed", add: { SPD: 1 } }];
  c.limits.push({ id: "ota_one", label: "OTA", keys: ["ota"], scope: "season", counts: "uses", limit: 1 });
});

// ---------- fakes ----------

const STORE: UbItem[] = [{ id: "u-ota", name: "OTA", price: 17_000 }, { id: "u-st", name: "Steroid", price: 40_000 }];

class FakeUb implements UbPort {
  log: string[] = [];
  constructor(public cash: number, public inv: UbHeld[] = []) {}
  async balance() { this.log.push("balance"); return this.cash; }
  async adjust(_id: string, delta: number) { this.log.push("adjust"); this.cash += delta; return this.cash; }
  async storeItems() { this.log.push("storeItems"); return STORE; }
  async inventory() { this.log.push("inventory"); return this.inv.map((i) => ({ ...i })); }
  async addItem(_id: string, itemId: string) { this.log.push("addItem"); this.inv.push({ itemId, name: STORE.find((i) => i.id === itemId)!.name, quantity: 1 }); }
  async removeItem(_id: string, itemId: string, qty: number) { this.log.push("removeItem"); const h = this.inv.find((i) => i.itemId === itemId); if (h) h.quantity -= qty; }
}

function fakeDb(uses: { itemKey: string }[] = []) {
  const purchaseRows: PurchaseRow[] = [], useRows: UseRow[] = [];
  const db: StoreDb = {
    purchases: async () => [],
    uses: async () => uses.map((u) => ({ discordUserId: ME, itemKey: u.itemKey, rawName: u.itemKey, qty: 1, carried: false, usedAt: "2026-11-20T00:00:00.000Z" })),
    pending: async () => [],
    applied: async () => [],
    addPurchase: async (row) => { purchaseRows.push(row); return "ok"; },
    addUse: async (row) => { useRows.push(row); return "ok"; },
    exists: async () => false,
    drop: async () => true,
    blocked: async () => false,
    flag: async () => true,
    clearFlag: async () => true,
    sitePurchases: async () => [],
    claimRefund: async () => true,
    releaseRefund: async () => true,
    finishRefund: async () => true,
    lock: async () => "ok",
    unlock: async () => {},
  };
  return { db, purchaseRows, useRows };
}

const deps = (ub: FakeUb, db: StoreDb, catalog: Catalog | null): Deps => ({ ub, db, starts: STARTS, now: () => NOW, catalog });
const buyReq = (itemKey: string) => ({ discordId: ME, itemKey, requestId: RID });
const spend = (over: Record<string, unknown>) => ({ discordId: ME, requestId: RID, ...over }) as Parameters<typeof consumeItem>[1];

/** store_catalogs: one row per league. `error`: what every call answers instead. */
function fakeClient(o: { row?: { catalog: unknown; version: number }; error?: { code: string; message: string } } = {}) {
  const state = { row: o.row ? { ...o.row } : null as Record<string, unknown> | null, writes: 0 };
  const client = {
    from: () => ({
      select: () => ({ eq: () => ({ maybeSingle: async () => (o.error ? { data: null, error: o.error } : { data: state.row, error: null }) }) }),
      insert: async (row: Record<string, unknown>) => {
        if (o.error) return { error: o.error };
        if (state.row) return { error: { code: "23505", message: "duplicate key" } };
        state.row = row; state.writes++;
        return { error: null };
      },
      update: (values: Record<string, unknown>) => ({ eq: () => ({ eq: (_c: string, version: number) => ({ select: async () => {
        if (o.error) return { data: null, error: o.error };
        if (!state.row || state.row.version !== version) return { data: [], error: null };
        state.row = { ...state.row, ...values }; state.writes++;
        return { data: [{ version: state.row.version }], error: null };
      } }) }) }),
    }),
  };
  return { state, client: () => client as unknown as SupabaseClient };
}

// ---------- the league's catalog reaches the checks and the guide ----------

test("buying charges the league's price and uses its limits", async () => {
  const ub = new FakeUb(20_000), f = fakeDb();
  const r = await buyItem(deps(ub, f.db, LEAGUE_CATALOG), buyReq("ota"));
  assert.ok(r.ok, r.ok ? "" : r.error);
  assert.equal(ub.cash, 3_000);
  assert.equal(f.purchaseRows[0].amount, 17_000);
});

test("using goes by the league's points, players, limit and choices", async () => {
  const held = () => new FakeUb(0, [{ itemId: "u-ota", name: "OTA", quantity: 1 }, { itemId: "u-st", name: "Steroid", quantity: 1 }]);
  const team = roster(player(1, "WR", { AWR: 70, CAT: 70 }), player(2, "WR", { AWR: 70 }), player(3, "WR", { AWR: 70 }), player(4, "WR", { AWR: 70 }));
  const three = { ubItemId: "u-ota", roster: team, players: [{ id: 1, add: { AWR: 3 } }, { id: 2, add: { AWR: 3 } }, { id: 3, add: { AWR: 3 } }] };
  const f = fakeDb();
  const ok = await consumeItem(deps(held(), f.db, LEAGUE_CATALOG), spend(three));
  assert.ok(ok.ok, ok.ok ? "" : ok.error);
  assert.equal(f.useRows[0].details.players.length, 3);
  assert.ok(!(await consumeItem(deps(held(), fakeDb().db, DEFAULT_CATALOG), spend(three))).ok, "the built-in OTA has 7 points and 2 players");
  const four = await consumeItem(deps(held(), fakeDb().db, LEAGUE_CATALOG), spend({ ...three, players: [1, 2, 3, 4].map((id) => ({ id, add: { AWR: 1 } })) }));
  assert.ok(!four.ok && /at most 3 players/.test(four.errors?.join(" ") || four.error));
  const limited = await consumeItem(deps(held(), fakeDb([{ itemKey: "ota" }]).db, LEAGUE_CATALOG), spend(three));
  assert.ok(!limited.ok && limited.code === "limit", "one a season in this league");

  const steroid = (choice: string) => consumeItem(deps(held(), fakeDb().db, LEAGUE_CATALOG), spend({ ubItemId: "u-st", roster: team, players: [{ id: 1 }], choice }));
  assert.ok(!(await steroid("thp")).ok, "not a choice here");
  const arm = await steroid("arm");
  assert.ok(arm.ok, arm.ok ? "" : arm.error);
  if (arm.ok) assert.equal(todoFor("steroid", arm.details, "1", LEAGUE_CATALOG), "Steroid: +2 THP");
});

test("redeeming checks against the document it is given (the league's redemption inventory)", () => {
  const ctx = { roster: roster(player(1, "WR", { AWR: 70 })), pending: [], uses: [], starts: STARTS, now: NOW };
  const nine = { players: [{ id: 1, add: { AWR: 4, CAT: 4, TAK: 1 } }] };
  const team = { ...ctx, roster: roster(player(1, "WR", { AWR: 70, CAT: 70, TAK: 70 })) };
  assert.ok(checkGrantUse("ota", "OTA", 1, nine, { ...team, catalog: LEAGUE_CATALOG }).ok);
  assert.ok(!checkGrantUse("ota", "OTA", 1, nine, team).ok, "the built-in OTA has 7 points");
  const steroid = checkGrantUse("steroid", "Steroid", 1, { players: [{ id: 1 }], choice: "arm" }, { ...ctx, catalog: LEAGUE_CATALOG });
  assert.ok(steroid.ok && steroid.details.choice === "arm");
});

test("the guide says the league's prices, limits, points and choices", () => {
  const info = buildStoreInfo(3, LEAGUE_CATALOG);
  const row = (k: string) => info.groups.flatMap((g) => g.items).find((i) => i.key === k)!;
  assert.equal(row("ota").price, 17_000);
  assert.equal(row("ota").limit.main, "1 per season");
  assert.equal(row("ota").effect, "9 rating points, up to +4 each");
  assert.equal(row("steroid").effect, "+2 THP or +1 SPD");
  assert.equal(info.ota.find((o) => o.key === "ota")!.points, 9);
  const links = { base: "https://site.test", slug: "tst" };
  assert.match(partText("catalog", info, links), /OTA: 17,000 · 1 per season/);
  const built = infoHashes(buildStoreInfo(3), "A", links), mine = infoHashes(info, "A", links);
  assert.notEqual(mine[0], built[0]);
  assert.notEqual(mine[1], built[1]);
  assert.equal(mine[2], built[2], "the ratings card didn't change");
  const amnesty = custom((c) => { c.limits.find((l) => l.id === "amnesty")!.limit = 2; c.startDayCarryback = false; });
  const text = guideText(links, buildStoreInfo(3, amnesty));
  assert.match(text, /Amnesty: 2 per Madden cycle/);
  assert.doesNotMatch(text, /start day/);
});

test("an original item renamed by an admin is found by its new name and its old ones", () => {
  const renamed = custom((c) => { item(c, "ota").label = "Team Training Day"; });
  for (const name of ["Team Training Day", "OTA"]) {
    assert.equal(storeItemFor("ota", [{ id: "x", name, price: 15_000 }], renamed)?.id, "x", name);
    assert.equal(heldRows([{ itemId: "x", name, quantity: 1 }], undefined, renamed)[0]?.key, "ota", name);
  }
});

// ---------- hidden and deleted items ----------

test("a hidden or deleted item isn't sold anywhere; a held one can still be used", async () => {
  for (const change of [(c: Catalog) => { item(c, "ota").enabled = false; }, (c: Catalog) => { item(c, "ota").archived = true; }]) {
    const catalog = custom(change);
    const ub = new FakeUb(100_000), f = fakeDb();
    const bought = await buyItem(deps(ub, f.db, catalog), buyReq("ota"));
    assert.ok(!bought.ok && /no longer sold/.test(bought.error));
    assert.deepEqual(ub.log, [], "refused before UnbelievaBoat is touched");
    assert.equal(f.purchaseRows.length, 0);

    const rows = catalogFor({ held: [], items: STORE, invOk: true, purchases: [], usesList: [], balance: 100_000, buyReady: true, needsAccess: false, blocked: false, starts: STARTS, now: NOW, catalog, catalogOk: true });
    assert.ok(!rows.some((r) => r.key === "ota"), "not on the Store page");
    assert.ok(!buildStoreInfo(3, catalog).groups.some((g) => g.items.some((i) => i.key === "ota")), "not in the guide");

    const holder = new FakeUb(0, [{ itemId: "u-ota", name: "OTA", quantity: 1 }]);
    const used = await consumeItem(deps(holder, fakeDb().db, catalog), spend({ ubItemId: "u-ota", roster: roster(player(1, "WR", { AWR: 70 })), players: [{ id: 1, add: { AWR: 4 } }] }));
    assert.ok(used.ok, used.ok ? "" : used.error);
    assert.ok(grantPlayers("ota", [player(1, "WR", { AWR: 70 })], [], [], catalog).length === 1, "a redeemed one too");
  }
});

// ---------- a catalog that can't be read ----------

test("a read failure stops buying, using and refunding with a plain message", async () => {
  const broken = fakeClient({ error: { code: "57014", message: "timeout" } });
  const loaded = await loadCatalog(LEAGUE, broken.client);
  assert.ok(!loaded.ok && loaded.error === CATALOG_UNREAD);

  const ub = new FakeUb(100_000, [{ itemId: "u-ota", name: "OTA", quantity: 1 }]), f = fakeDb();
  for (const r of [
    await buyItem(deps(ub, f.db, null), buyReq("ota")),
    await consumeItem(deps(ub, f.db, null), spend({ ubItemId: "u-ota", roster: roster(), players: [] })),
    await refundItem(deps(ub, f.db, null), { discordId: ME, itemKey: "ota", requestId: RID, expectAmount: 15_000 }),
  ]) assert.ok(!r.ok && r.code === "unavailable" && r.error === CATALOG_UNREAD);
  assert.deepEqual(ub.log, []);
  const rows = catalogFor({ held: [], items: STORE, invOk: true, purchases: [], usesList: [], balance: 100_000, buyReady: false, needsAccess: false, blocked: false, catalogOk: false });
  assert.ok(rows.length > 0 && rows.every((r) => r.blocked === CATALOG_UNREAD));

  assert.deepEqual(await catalogOrDefault(LEAGUE, broken.client), DEFAULT_CATALOG);
});

const logLine = (amount: string) => ({
  id: "1700000000000000001", timestamp: NOW.toISOString(), author: { bot: true },
  embeds: [{ author: { name: "Balance updated" }, description: `**User:** <@${ME}>\n**Amount:** Cash: \`${amount}\` | Bank: \`0\`\n**Reason:** buy item (OTA)` }],
});

test("an unreadable catalog leaves new log lines unread, so the next good run reads them with the league's prices", async () => {
  const st = { auditChannelId: "1", trackerChannelId: "2", usesChannelId: "3", seasonStarts: [...STARTS], charts: {}, caughtUp: true };
  const saved: Purchase[] = [];
  let fetched = 0;
  const purchases = (catalog: Catalog) => ({ catalog, fetchPage: async () => { fetched++; return { ok: true, status: 200, data: [logLine("-34,000")] }; }, insert: async (ps: Purchase[]) => { saved.push(...ps); return { ok: true as const, data: ps }; } });
  const uses = { fetchPage: async () => { fetched++; return { ok: true, status: 200, data: [] }; }, insert: async () => ({ ok: true as const, data: [] }) };

  const failed = await tracker.readLogs(st, { ok: false, error: CATALOG_UNREAD }, "test", Date.now() + 60_000, async () => {}, purchases(DEFAULT_CATALOG), uses);
  assert.equal(fetched, 0);
  assert.equal(saved.length, 0);
  assert.ok(!("lastMessageId" in st) && !("lastUseMessageId" in st));
  assert.match(failed.join(" "), /new log lines wait for the next run/);

  await tracker.readLogs(st, { ok: true, catalog: LEAGUE_CATALOG, version: 1, saved: true }, "test", Date.now() + 60_000, async () => {}, purchases(LEAGUE_CATALOG), uses);
  assert.deepEqual(saved.map((p) => [p.itemKey, p.qty]), [["ota", 2]]);
});

test("a changed catalog marks the current chart once, whether or not the save could refresh it", () => {
  const st: { auditChannelId: string; trackerChannelId: string; seasonStarts: string[]; charts: Record<string, never>; dirty?: number[]; catalogHash?: string } = { auditChannelId: "1", trackerChannelId: "2", seasonStarts: [...STARTS], charts: {} };
  const loaded = (catalog: Catalog) => ({ ok: true as const, catalog, version: 1, saved: true });
  tracker.noteCatalog(st, loaded(DEFAULT_CATALOG), NOW);
  tracker.noteCatalog(st, { ok: false, error: CATALOG_UNREAD }, NOW);
  assert.deepEqual([st.dirty, st.catalogHash], [undefined, undefined], "the built-in store changes nothing");
  assert.ok(tracker.catalogChanged(st, loaded(LEAGUE_CATALOG)));
  tracker.noteCatalog(st, loaded(LEAGUE_CATALOG), NOW);
  assert.deepEqual(st.dirty, [3]);
  st.dirty = [];
  assert.ok(!tracker.catalogChanged(st, loaded(LEAGUE_CATALOG)));
  tracker.noteCatalog(st, loaded(LEAGUE_CATALOG), NOW);
  assert.deepEqual(st.dirty, []);
  tracker.noteCatalog(st, loaded(DEFAULT_CATALOG), NOW);
  assert.deepEqual(st.dirty, [3], "and back again");
});

test("a price that changed since it was shown is refused and nothing is charged", async () => {
  const ub = new FakeUb(100_000), f = fakeDb();
  const r = await buyItem(deps(ub, f.db, LEAGUE_CATALOG), { ...buyReq("ota"), expectPrice: 15_000 });
  assert.ok(!r.ok);
  assert.equal(r.code, "price_changed");
  assert.equal(r.error, "The price changed to 17,000 Tickets; check and buy again.");
  assert.deepEqual(ub.log, []);
  assert.deepEqual(f.purchaseRows, []);
  assert.ok((await buyItem(deps(ub, f.db, LEAGUE_CATALOG), { ...buyReq("ota"), expectPrice: 17_000 })).ok);
  assert.equal(ub.cash, 83_000);
});

test("an original item can't be removed from a saved catalog, only archived", () => {
  const doc = structuredClone(DEFAULT_CATALOG) as Catalog;
  doc.items = doc.items.filter((i) => i.key !== "steroid" && i.key !== "bulking");
  doc.limits = doc.limits.filter((l) => !l.keys.includes("steroid") && !l.keys.includes("bulking"));
  const r = parseCatalog(doc);
  assert.ok(!r.ok);
  assert.deepEqual(r.errors, ["The store's original items can't be removed (archive them instead): Bulking Diet, Steroid."]);
  custom((c) => { item(c, "steroid").archived = true; });
});

test("with the built-in names, the words about the OTAs with no limit per rating say XL", () => {
  const spare = DEFAULT_CATALOG.items.flatMap((i) => (i.effect.kind === "points" ? [{ label: i.label, perAttribute: i.effect.perAttribute }] : []));
  assert.ok(spare.some((s) => s.label === "OTA-XL" && s.perAttribute == null));
  assert.match(perRatingText(spare), /^at most \+\d+.* on one rating for each OTA \(the XL ones have no limit\)$/);
  assert.equal(uncappedNote(buildStoreInfo(3).ota), " The XL versions have no cap per rating.");
  assert.equal(perRatingText([{ label: "Camp", perAttribute: 2 }, { label: "Big Camp", perAttribute: null }]), "at most +2 on one rating for each OTA (some have no limit)");
  assert.equal(uncappedNote([{ label: "Camp", perRating: 2 }, { label: "Big Camp", perRating: null }]), " No cap per rating: Big Camp.");
});

test("the tracker counts quantities by the league's price", async () => {
  const st = { auditChannelId: "1", trackerChannelId: "2", seasonStarts: [...STARTS], charts: {} };
  const saved: Purchase[] = [];
  await tracker.readNew(st, Date.now() + 60_000, async () => {}, {
    catalog: LEAGUE_CATALOG,
    fetchPage: async () => ({ ok: true, status: 200, data: [logLine("-34,000")] }),
    insert: async (ps) => { saved.push(...ps); return { ok: true, data: ps }; },
  });
  assert.deepEqual(saved.map((p) => [p.qty, p.priceMismatch]), [[2, false]]);
});

test("no row, or no table yet, is the built-in catalog; a stored document the parser refuses is a failure", async () => {
  for (const o of [{}, { error: { code: "42P01", message: "no table" } }, { error: { code: "PGRST205", message: "not in the schema cache" } }]) {
    const r = await loadCatalog(LEAGUE, fakeClient(o).client);
    assert.ok(r.ok && !r.saved && r.version === 0);
    if (r.ok) assert.deepEqual(r.catalog, DEFAULT_CATALOG);
  }
  const stored = await loadCatalog(LEAGUE, fakeClient({ row: { catalog: LEAGUE_CATALOG, version: 4 } }).client);
  assert.ok(stored.ok && stored.saved && stored.version === 4 && item(stored.catalog, "ota").price === 17_000);
  const bad = await loadCatalog(LEAGUE, fakeClient({ row: { catalog: { nonsense: true }, version: 2 } }).client);
  assert.ok(!bad.ok && bad.version === 2 && bad.errors!.length > 0);
});

// ---------- saving ----------

test("a saved catalog from before a built-in item existed still loads, with the item added; saving still needs it", async () => {
  const older = structuredClone(LEAGUE_CATALOG) as Catalog;
  const group = item(older, "steroid").group;
  const gone = older.items.filter((i) => i.group === group).map((i) => i.key);
  older.items = older.items.filter((i) => i.group !== group);
  older.groups = older.groups.filter((g) => g.key !== group);
  older.limits = older.limits.flatMap((l) => { const keys = l.keys.filter((k) => !gone.includes(k)); return keys.length ? [{ ...l, keys }] : []; });
  assert.ok(!parseCatalog(older).ok);

  const loaded = await loadCatalog(LEAGUE, fakeClient({ row: { catalog: older, version: 3 } }).client);
  assert.ok(loaded.ok, loaded.ok ? "" : loaded.errors?.join(" "));
  assert.deepEqual([loaded.version, loaded.saved], [3, true]);
  assert.equal(item(loaded.catalog, "ota").price, 17_000, "the league's own settings stay");
  assert.ok(loaded.catalog.groups.some((g) => g.key === group));
  const last = Math.max(...older.items.map((i) => i.order));
  for (const key of gone) {
    assert.ok(item(loaded.catalog, key).order > last);
    const limitsOf = (c: Catalog) => c.limits.filter((l) => l.keys.includes(key)).map((l) => l.id);
    assert.deepEqual(limitsOf(loaded.catalog), limitsOf(DEFAULT_CATALOG));
  }

  // one key alone, with its limit id still there: the key goes back into it
  const one = structuredClone(DEFAULT_CATALOG) as Catalog;
  const shared = one.limits.find((l) => l.id === "dev_ssxf")!;
  const key = shared.keys[0];
  one.items = one.items.filter((i) => i.key !== key);
  one.limits = one.limits.flatMap((l) => { const keys = l.keys.filter((k) => k !== key); return keys.length ? [{ ...l, keys }] : []; });
  const back = await loadCatalog(LEAGUE, fakeClient({ row: { catalog: one, version: 1 } }).client);
  assert.ok(back.ok, back.ok ? "" : back.errors?.join(" "));
  assert.deepEqual([...back.catalog.limits.find((l) => l.id === "dev_ssxf")!.keys].sort(), [...DEFAULT_CATALOG.limits.find((l) => l.id === "dev_ssxf")!.keys].sort());

  const f = api();
  const put = await putStoreCatalog("tst", { catalog: one, version: 0 }, f.d);
  assert.equal(put.status, 400);
  assert.match(String(put.body.error), /original items can't be removed/);
  assert.equal(f.db.state.writes, 0);
});

test("saving is guarded by the version and refuses a bad document", async () => {
  const db = fakeClient();
  const first = await saveCatalog(LEAGUE, LEAGUE_CATALOG, 0, "admin", db.client);
  assert.ok(first.ok && first.version === 1);
  const again = await saveCatalog(LEAGUE, LEAGUE_CATALOG, 0, "admin", db.client);
  assert.ok(!again.ok && again.code === "conflict", "someone saved first");
  const second = await saveCatalog(LEAGUE, DEFAULT_CATALOG, 1, "admin", db.client);
  assert.ok(second.ok && second.version === 2);
  const stale = await saveCatalog(LEAGUE, LEAGUE_CATALOG, 1, "admin", db.client);
  assert.ok(!stale.ok && stale.code === "conflict" && /Reload/.test(stale.error));
  assert.equal(db.state.writes, 2);
  const invalid = await saveCatalog(LEAGUE, { items: [] }, 2, "admin", db.client);
  assert.ok(!invalid.ok && invalid.code === "invalid" && invalid.errors!.length > 0);
  const missing = await saveCatalog(LEAGUE, DEFAULT_CATALOG, 0, "admin", fakeClient({ error: { code: "PGRST205", message: "no table" } }).client);
  assert.ok(!missing.ok && missing.code === "not_ready" && /0025/.test(missing.error));
});

function api(o: { userId?: string | null; admin?: boolean; refreshThrows?: boolean } = {}) {
  const db = fakeClient();
  const calls = { load: 0, save: 0, refresh: 0 };
  const d: CatalogApiDeps = {
    viewer: async () => ({ userId: o.userId === undefined ? "user-1" : o.userId, leagueId: LEAGUE }),
    isAdmin: async () => o.admin ?? true,
    discordId: async () => ME,
    load: async (id) => { calls.load++; return loadCatalog(id, db.client); },
    save: async (id, doc, version, by) => { calls.save++; return saveCatalog(id, doc, version, by, db.client); },
    refresh: () => { calls.refresh++; if (o.refreshThrows) throw new Error("Discord is down"); },
  };
  return { d, calls, db };
}

test("only the commissioner reads or saves the store's settings", async () => {
  for (const [o, status] of [[{ userId: null }, 401], [{ admin: false }, 403]] as const) {
    const f = api(o);
    assert.equal((await getStoreCatalog("tst", f.d)).status, status);
    assert.equal((await putStoreCatalog("tst", { catalog: DEFAULT_CATALOG, version: 0 }, f.d)).status, status);
    assert.deepEqual(f.calls, { load: 0, save: 0, refresh: 0 });
    assert.equal(f.db.state.writes, 0);
  }
});

test("a commissioner saves; a guide refresh that fails doesn't fail the save", async () => {
  const f = api({ refreshThrows: true });
  const got = await getStoreCatalog("tst", f.d);
  assert.deepEqual([got.status, got.body.version, got.body.saved], [200, 0, false]);
  const put = await putStoreCatalog("tst", { catalog: LEAGUE_CATALOG, version: 0 }, f.d);
  assert.deepEqual([put.status, put.body.ok, put.body.version], [200, true, 1]);
  assert.equal(f.calls.refresh, 1);
  assert.equal((await putStoreCatalog("tst", { catalog: LEAGUE_CATALOG, version: 0 }, f.d)).status, 409);
  assert.equal((await putStoreCatalog("tst", { catalog: {}, version: 1, saved: true }, f.d)).status, 400);
  assert.equal((await putStoreCatalog("tst", { catalog: LEAGUE_CATALOG }, f.d)).status, 400);
  assert.equal(f.calls.refresh, 1, "only a save refreshes the guide");
});

// ---------- Discord ----------

function discord(catalog: Catalog | null) {
  const port = {
    who: async () => ({ ok: true, who: { discordId: ME, userId: "u", leagueId: LEAGUE, team: "TST", players: [] } }),
    catalog: async () => catalog,
  } as unknown as StorePort;
  const env: StoreEnv = { port, newId: () => "abcdef0123456789abcdef0123456789", slugFor: async () => "tst", base: "https://site.test" };
  return env;
}
const slash = (sub: string, options: { name: string; value?: string; focused?: boolean }[]): Interaction => ({
  type: 2, id: "1", application_id: "2", token: "t", guild_id: "300000000000000001", member: { user: { id: ME, username: "member" } },
  data: { name: "store", options: [{ type: 1, name: sub, options: options.map((o) => ({ type: 3, ...o })) }] },
});

test("/store goes by the league's catalog: what it offers, and nothing when it can't be read", async () => {
  const hidden = custom((c) => { item(c, "ota").enabled = false; });
  const buy = await storeCmd(slash("buy", [{ name: "item", value: "ota" }]), "tst", discord(hidden));
  assert.match(JSON.stringify(buy), /no longer sold/);
  const box = await storeAutocomplete(slash("buy", [{ name: "item", value: "ota", focused: true }]), "tst", discord(hidden), "server");
  assert.ok(!box.some((c) => c.value === "ota") && box.some((c) => c.value === "ota_xl"));
  const priced = await storeAutocomplete(slash("buy", [{ name: "item", value: "ota", focused: true }]), "tst", discord(LEAGUE_CATALOG), "server");
  assert.match(priced.find((c) => c.value === "ota")!.name, /17,000/);
  const choices = await storeAutocomplete(slash("use", [{ name: "item", value: "steroid" }, { name: "choice", value: "", focused: true }]), "tst", discord(LEAGUE_CATALOG), "server");
  assert.deepEqual(choices.map((c) => c.value), ["arm", "legs"]);
  assert.match(JSON.stringify(await storeCmd(slash("buy", [{ name: "item", value: "ota" }]), "tst", discord(null))), /couldn't be read/);
});
