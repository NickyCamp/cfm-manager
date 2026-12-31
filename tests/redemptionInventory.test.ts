// The redemption inventory, separate from the store's: what it starts as, that neither side reads the other's, the copy from the store,
// what happens when it can't be read, and a grant it doesn't know. No network, no database; all ids are made up.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, normalize } from "node:path";
import { copyItem } from "../src/components/league/store/catalogEdit";
import { itemEffect } from "../src/lib/discord/redemptionInfoImage";
import { infoLines } from "../src/lib/discord/redemptionTracker";
import { cleanOptions } from "../src/lib/redemptions/actions";
import { redemptionDb } from "../src/lib/redemptions/db";
import { checkGrantUse, grantKind } from "../src/lib/redemptions/grantCheck";
import {
  DEFAULT_REDEMPTION_CATALOG, grantChoices, grantDescription, isManualGrant, MANUAL_GRANT_TEXT, parseInventory, REDEMPTION_PREFIX,
} from "../src/lib/redemptions/inventory";
import { inventoryOrDefault, inventoryOrNull, loadInventory, saveInventory } from "../src/lib/redemptions/inventoryDb";
import { redemptionLimitErrors } from "../src/lib/redemptions/limitUses";
import { redeemPageCatalog } from "../src/lib/redemptions/site";
import { DEV_STEP_KEY, MINI_OR_BULK_KEY } from "../src/lib/redemptions/specials";
import type { RedemptionEvent } from "../src/lib/redemptions/types";
import { loadCatalog } from "../src/lib/store/catalogDoc/db";
import { DEFAULT_CATALOG } from "../src/lib/store/catalogDoc/defaults";
import { parseCatalog } from "../src/lib/store/catalogDoc/parse";
import type { Catalog, CatalogItem } from "../src/lib/store/catalogDoc/types";

const SPECIALS = [DEV_STEP_KEY, MINI_OR_BULK_KEY];
const item = (c: Catalog, key: string) => c.items.find((i) => i.key === key)!;

// ---------- what a league starts with ----------

test("the built-in redemption inventory is the built-in store's items plus the special items, with no limits and no rating caps", () => {
  const { items, groups, limits, ...rest } = DEFAULT_REDEMPTION_CATALOG;
  const { items: storeItems, groups: storeGroups, limits: storeLimits, ...storeRest } = DEFAULT_CATALOG;
  // a store item added later has to be decided on: this says so. The points items alone differ: no cap per rating or per season
  assert.deepEqual(items.filter((i) => !SPECIALS.includes(i.key)),
    storeItems.map((i) => (i.effect.kind === "points" ? { ...i, effect: { ...i.effect, perAttribute: null, seasonCap: false } } : i)));
  assert.ok(storeItems.some((i) => i.effect.kind === "points" && i.effect.seasonCap && i.effect.perAttribute !== null), "the store keeps its own caps");
  assert.deepEqual(items.filter((i) => SPECIALS.includes(i.key)).map((i) => [i.label, i.effect.kind, i.price]), [["Dev Increase", "dev", 0], ["Mini Steroid / Special Bulk", "fixed", 0]]);
  assert.deepEqual(groups, [...storeGroups, { key: "special", label: "Special items" }]);
  assert.deepEqual(limits, []);
  assert.ok(storeLimits.length > 0);
  assert.deepEqual(rest, storeRest);
  assert.ok(items.every((i) => !storeItems.includes(i)), "copies, not the store's own objects");
  const parsed = parseInventory(structuredClone(DEFAULT_REDEMPTION_CATALOG));
  assert.ok(parsed.ok, parsed.ok ? "" : parsed.errors.join(" "));
});

// ---------- neither reads the other ----------

test("the store's document can't hold a redemption item", () => {
  assert.ok(DEFAULT_CATALOG.items.every((i) => !SPECIALS.includes(i.key) && !i.key.startsWith(REDEMPTION_PREFIX)));
  const withItem = (extra: CatalogItem) => parseCatalog({ ...DEFAULT_CATALOG, groups: DEFAULT_REDEMPTION_CATALOG.groups, items: [...DEFAULT_CATALOG.items, extra] });
  for (const key of SPECIALS) assert.equal(withItem(item(DEFAULT_REDEMPTION_CATALOG, key)).ok, false, key);
  const mine = copyItem(DEFAULT_REDEMPTION_CATALOG, DEFAULT_CATALOG, "steroid", REDEMPTION_PREFIX)!;
  assert.equal(withItem(item(mine.catalog, mine.key)).ok, false);
});

/** Both tables, and which ones were read. */
function fakeClient(rows: Record<string, unknown>, error: Record<string, { code: string; message: string }> = {}) {
  const read: string[] = [];
  const client = () => ({
    from: (table: string) => {
      read.push(table);
      const q = {
        select: () => q, eq: () => q,
        maybeSingle: async () => (error[table] ? { data: null, error: error[table] } : { data: rows[table] ?? null, error: null }),
        insert: async () => ({ error: error[table] ?? null }),
      };
      return q;
    },
  }) as never;
  return { client, read };
}
const renamed = (c: Catalog, label: string): Catalog => ({ ...c, items: c.items.map((i) => (i.key === "steroid" ? { ...i, label } : i)) });

test("each side loads its own table and never the other's", async () => {
  const { client, read } = fakeClient({
    store_catalogs: { catalog: renamed(DEFAULT_CATALOG, "Store Steroid"), version: 3 },
    redemption_catalogs: { catalog: renamed(DEFAULT_REDEMPTION_CATALOG, "Prize Steroid"), version: 5 },
  });
  const prizes = await inventoryOrDefault("league-a", client);
  assert.deepEqual([item(prizes, "steroid").label, read], ["Prize Steroid", ["redemption_catalogs"]]);
  read.length = 0;
  const store = await loadCatalog("league-a", client);
  assert.ok(store.ok && item(store.catalog, "steroid").label === "Store Steroid");
  assert.ok(store.ok && !store.catalog.items.some((i) => SPECIALS.includes(i.key)));
  assert.deepEqual(read, ["store_catalogs"]);
});

const sources = (dir: string): string[] => readdirSync(dir).flatMap((name) => {
  const path = join(dir, name);
  return statSync(path).isDirectory() ? sources(path) : /\.tsx?$/.test(name) ? [path.replace(/\\/g, "/")] : [];
});
/** The files a file imports at run time (`import type` is erased), by path. */
function imports(file: string): { from: string; names: string }[] {
  return [...readFileSync(file, "utf8").matchAll(/^(?:import|export)\s+(type\s+)?([^;]*?)from\s+"([^"]+)"/gm)].flatMap(([, type, names, spec]) => {
    if (type || !/^[@.]/.test(spec)) return [];
    const base = spec.startsWith("@/") ? `src/${spec.slice(2)}` : normalize(join(dirname(file), spec)).replace(/\\/g, "/");
    const found = [`${base}.ts`, `${base}.tsx`, `${base}/index.ts`].find((p) => existsSync(p));
    return found ? [{ from: found, names }] : [];
  });
}

test("import boundary: redemption code never loads or saves the store's catalog, and store code never touches the redemption inventory", () => {
  const all = sources("src");
  const redemption = all.filter((f) => /lib\/redemptions\/|lib\/discord\/rede|components\/league\/redemptions\/|\/redeem\/|redemptions\//.test(f));
  const store = all.filter((f) => /lib\/store\/|lib\/discord\/store|components\/league\/store\/|leagues\/\[slug\]\/store\/|\/store\/page/.test(f));
  assert.ok(redemption.length > 20 && store.length > 30, `${redemption.length} ${store.length}`);
  for (const f of redemption) {
    const text = readFileSync(f, "utf8");
    assert.ok(!text.includes("store_catalogs"), `${f} names the store's table`);
    for (const i of imports(f)) {
      // one exception (Nick, 2026-12-31): a wheel that follows the store's OTA caps reads them there, and only reads
      if (i.from === "src/lib/store/catalogDoc/db.ts") assert.deepEqual([f, i.names.trim()], ["src/lib/redemptions/storeCaps.ts", "{ loadCatalog }"]);
      // the Store tab's handlers are borrowed for the redemption table: only with the redemption's own dependencies
      if (i.from === "src/lib/store/catalogApi.ts") assert.equal(f, "src/lib/redemptions/inventoryApi.ts");
    }
  }
  for (const f of store) {
    assert.ok(!readFileSync(f, "utf8").includes("redemption_catalogs"), `${f} names the redemption table`);
    for (const i of imports(f)) assert.doesNotMatch(i.from, /lib\/redemptions\/inventory|components\/league\/redemptions\//, f);
  }
});

// ---------- copy from the store ----------

test("an item copied from the store is a new item of its own", () => {
  const store = structuredClone(DEFAULT_CATALOG);
  const made = copyItem(DEFAULT_REDEMPTION_CATALOG, store, "steroid", REDEMPTION_PREFIX)!;
  assert.ok(made.key.startsWith(REDEMPTION_PREFIX));
  const copy = item(made.catalog, made.key);
  assert.deepEqual([copy.label, copy.price, copy.holding, copy.builtin], ["Steroid (copy)", 0, "site", undefined]);
  assert.deepEqual(copy.effect, item(store, "steroid").effect);
  // the store's limit on that item comes with it, as the new item's own
  assert.deepEqual(made.catalog.limits.filter((l) => l.keys.includes(made.key)).map((l) => [l.keys, l.limit]), [[[made.key], 1]]);
  assert.equal(made.catalog.limits.length, DEFAULT_REDEMPTION_CATALOG.limits.length + 1);
  const parsed = parseInventory(made.catalog);
  assert.ok(parsed.ok, parsed.ok ? "" : parsed.errors.join(" "));
  // changing either one doesn't reach the other
  const before = structuredClone(copy.effect);
  (item(store, "steroid").effect as { choices: { label: string }[] }).choices[0].label = "Changed in the store";
  assert.deepEqual(copy.effect, before);
  (copy.effect as { choices: { label: string }[] }).choices[0].label = "Changed here";
  assert.notEqual((item(DEFAULT_CATALOG, "steroid").effect as { choices: { label: string }[] }).choices[0].label, "Changed here");
  assert.equal((item(store, "steroid").effect as { choices: { label: string }[] }).choices[0].label, "Changed in the store");

  const twice = copyItem(made.catalog, DEFAULT_CATALOG, "steroid", REDEMPTION_PREFIX)!;
  assert.notEqual(twice.key, made.key);
  assert.equal(copyItem(DEFAULT_REDEMPTION_CATALOG, store, "c_gone", REDEMPTION_PREFIX), null);
});

test("a limit on a redemption item always counts uses, however it arrives", () => {
  const store = structuredClone(DEFAULT_CATALOG);
  for (const counts of ["purchases", "both"] as const) {
    store.limits = [{ id: "camp", label: "Camp", keys: ["steroid"], scope: "ever", counts, limit: 1 }];
    const made = copyItem(DEFAULT_REDEMPTION_CATALOG, store, "steroid", REDEMPTION_PREFIX)!;
    assert.deepEqual(made.catalog.limits.map((l) => l.counts), ["uses"], counts);
    // and one already in a document is read, and so saved, as uses
    const parsed = parseInventory({ ...made.catalog, limits: made.catalog.limits.map((l) => ({ ...l, counts })) });
    assert.ok(parsed.ok);
    assert.deepEqual(parsed.catalog.limits.map((l) => l.counts), ["uses"], counts);
    const used = [{ discordUserId: "1", itemKey: made.key, rawName: "Steroid", qty: 1, carried: false, usedAt: "2026-12-01T00:00:00Z" }];
    assert.equal(redemptionLimitErrors([], "2026-12-22T00:00:00Z", used, [{ keys: [made.key], qty: 1 }], parsed.catalog).length, 1);
  }
});

// ---------- the Mini Steroid / Special Bulk's figures ----------

test("what a Mini Steroid / Special Bulk gives is said from the item's own figures", () => {
  const edited: Catalog = {
    ...DEFAULT_REDEMPTION_CATALOG,
    items: DEFAULT_REDEMPTION_CATALOG.items.map((i) => (i.key !== MINI_OR_BULK_KEY || i.effect.kind !== "fixed" ? i : {
      ...i, effect: { ...i.effect, choices: i.effect.choices.map((c) => ({ ...c, add: (c.key === "mini" ? { ACC: 2, AGI: 1 } : { STR: 2, SPD: -1 }) as Record<string, number> })) },
    })),
  };
  for (const said of [itemEffect(MINI_OR_BULK_KEY, edited), grantDescription(MINI_OR_BULK_KEY, edited)!]) {
    assert.match(said, /\+2 ACC, \+1 AGI/);
    assert.match(said, /\+10 lbs, -1 SPD, \+2 STR/);
    assert.doesNotMatch(said, /\+-|COD/);
  }
  assert.equal(grantDescription(MINI_OR_BULK_KEY), "Each one is a Mini Steroid (+1 ACC, AGI, COD, JMP) or a Special Bulk (+10 lbs, +2 STR). You pick when you use it.");
});

// ---------- removing an item ----------

/** The redemption_catalogs row, as saveInventory reads and writes it. */
function catalogRow() {
  let row: { catalog: Catalog; version: number } | null = null;
  const client = () => ({
    from: () => {
      let change: typeof row = null, version: number | null = null;
      const q = {
        select: () => (change ? Promise.resolve(row && row.version === version ? ((row = change), { data: [{ version: row!.version }], error: null }) : { data: [], error: null }) : q),
        eq: (col: string, v: number) => { if (col === "version") version = v; return q; },
        maybeSingle: async () => ({ data: structuredClone(row), error: null }),
        insert: async (r: NonNullable<typeof row>) => { row = structuredClone(r); return { error: null }; },
        update: (r: NonNullable<typeof row>) => { change = structuredClone(r); return q; },
      };
      return q;
    },
  }) as never;
  return { client, saved: () => row! };
}

test("an added item that was saved is never dropped, and its key is never used again", async () => {
  const { client, saved } = catalogRow();
  const made = copyItem(DEFAULT_REDEMPTION_CATALOG, DEFAULT_CATALOG, "steroid", REDEMPTION_PREFIX)!;
  assert.ok((await saveInventory("league-a", made.catalog, 0, "admin", client, [made.key])).ok);
  // the editor's "Remove": the item and its limit are left out
  const without = await saveInventory("league-a", DEFAULT_REDEMPTION_CATALOG, 1, "admin", client, []);
  assert.ok(without.ok, without.ok ? "" : without.error);
  for (const c of [saved().catalog, without.ok ? without.catalog : null]) assert.equal(item(c!, made.key)?.archived, true);
  assert.match(without.ok ? without.note ?? "" : "", /kept under Deleted/);
  assert.ok(!grantChoices(saved().catalog).some((c) => c.key === made.key), "not offered to new events");
  assert.equal(isManualGrant(made.key, saved().catalog), false, "events that grant it keep working");
  // a new item on the same key
  const again = await saveInventory("league-a", made.catalog, 2, "admin", client, [made.key]);
  assert.ok(!again.ok && again.code === "invalid" && /was used before/.test(again.error));
  assert.equal(saved().version, 2);
  // saved again as it is, the item is not new
  assert.ok((await saveInventory("league-a", saved().catalog, 2, "admin", client, [])).ok);
  assert.ok((await saveInventory("league-a", made.catalog, 1, "admin", client, [])).ok === false, "an old version is refused");
});

// ---------- the database before and after 0027 ----------

test("saving an event passes its stored switches back, so the function before 0027 doesn't take it for a change", async () => {
  for (const stored of [{ count_limits: true, apply_rating_caps: true }, { count_limits: false, apply_rating_caps: false }]) {
    const sent: Record<string, unknown>[] = [];
    const client = () => ({
      from: () => { const q = { select: () => q, eq: () => q, maybeSingle: async () => ({ data: stored, error: null }) }; return q; },
      // 0024's rule, for an event somebody picked from
      rpc: async (_name: string, args: Record<string, unknown>) => {
        sent.push(args);
        const changed = args.p_event && (args.p_count_limits !== stored.count_limits || args.p_apply_rating_caps !== stored.apply_rating_caps);
        return { data: { status: changed ? "locked" : "ok", id: "e" }, error: null };
      },
    }) as never;
    const fields = { title: "New title", opensAt: "2026-12-24T05:00:00.000Z", closesAt: "2026-12-27T05:00:00.000Z", useBy: null };
    assert.equal((await redemptionDb("league-a", client).saveEvent("e", fields, null, "admin")).status, "ok");
    assert.equal((await redemptionDb("league-a", client).saveEvent(null, fields, [], "admin")).status, "ok");
    assert.deepEqual(sent.map((a) => [a.p_count_limits, a.p_apply_rating_caps]), [[stored.count_limits, stored.apply_rating_caps], [false, false]]);
  }
});

// ---------- the member's page ----------

test("the member's page reads the league's inventory for their history too", async () => {
  const mine = structuredClone(DEFAULT_REDEMPTION_CATALOG);
  const load = async () => mine;
  assert.equal(await redeemPageCatalog([], [{}], load), mine, "uses, and no event left to show");
  assert.equal(await redeemPageCatalog([{}], [], load), mine);
  assert.equal(await redeemPageCatalog([], [], load), DEFAULT_REDEMPTION_CATALOG);
});

// ---------- when it can't be read ----------

test("an inventory that can't be read falls back to the built-in one; redeeming goes on and the store isn't asked", async () => {
  const cases = [
    { code: "42P01", message: "no such table", editor: true },
    { code: "PGRST205", message: "not in the schema cache", editor: true },
    { code: "57014", message: "statement timeout", editor: false },
  ];
  const log = console.error;
  console.error = () => {};
  try {
    for (const { editor, ...error } of cases) {
      const { client, read } = fakeClient({}, { redemption_catalogs: error });
      assert.equal(await inventoryOrDefault("league-a", client), DEFAULT_REDEMPTION_CATALOG, error.code);
      // a use is told the difference: no table is a league with nothing saved, a failed read is not known
      assert.equal(await inventoryOrNull("league-a", client), editor ? DEFAULT_REDEMPTION_CATALOG : null, error.code);
      // a failed read is never offered to the editor as "nothing saved"
      assert.equal((await loadInventory("league-a", client)).ok, editor, error.code);
      assert.ok(read.every((t) => t === "redemption_catalogs"));
    }
    const down = () => { throw new Error("no database"); };
    assert.equal(await inventoryOrDefault("league-a", down), DEFAULT_REDEMPTION_CATALOG);
    const broken = fakeClient({ redemption_catalogs: { catalog: { items: "?" }, version: 2 } }).client;
    assert.equal(await inventoryOrDefault("league-a", broken), DEFAULT_REDEMPTION_CATALOG);
    for (const unread of [down, broken]) assert.equal(await inventoryOrNull("league-a", unread), null);
    const told = await loadInventory("league-a", broken);
    assert.ok(!told.ok && told.version === 2 && told.errors!.length > 0);
    const unmigrated = fakeClient({}, { redemption_catalogs: { code: "42P01", message: "no such table" } }).client;
    const saved = await saveInventory("league-a", DEFAULT_REDEMPTION_CATALOG, 0, "admin", unmigrated);
    assert.ok(!saved.ok && saved.code === "not_ready" && /0027/.test(saved.error));
  } finally { console.error = log; }
});

// ---------- a grant the inventory doesn't know ----------

test("a grant the inventory doesn't know is one an admin does as written, never an error", () => {
  const gone = "c_camp";
  assert.equal(isManualGrant(gone), true);
  assert.equal(grantKind(gone), "custom_grant");
  assert.equal(grantDescription(gone), MANUAL_GRANT_TEXT);
  assert.ok(!grantChoices().some((c) => c.key === gone));
  const ctx = { roster: new Map([[1, { id: 1, name: "Player 1", pos: "WR", dev: 0, ratings: {} }]]), pending: [], uses: [], starts: [], now: new Date("2026-12-22T00:00:00Z") };
  const use = checkGrantUse(gone, "Summer camp", 1, { players: [{ id: 1 }], note: "the camp, please" }, ctx);
  assert.ok(use.ok, use.ok ? "" : use.errors.join(" "));
  if (use.ok) assert.deepEqual([use.itemKey, use.details.effect], [gone, { kind: "manual", text: "Summer camp", note: true }]);

  const event: RedemptionEvent = {
    id: "e", title: "Holiday", opensAt: "2026-12-24T05:00:00.000Z", closesAt: "2026-12-27T05:00:00.000Z", useBy: null, publishedAt: null,
    options: [{ id: "o", label: "Option A", items: [{ id: "i", grantKey: gone, label: "Summer camp", qty: 1, special: null }] }],
  };
  assert.match(infoLines(event, { link: "https://site.test" }).join("\n"), /Summer camp.*an admin does this one as written/);
  // an event that already grants it can still be saved; a new one can't add it
  const raw = [{ items: [{ grantKey: gone, qty: 1 }] }];
  const kept = cleanOptions(raw, DEFAULT_REDEMPTION_CATALOG, event.options);
  assert.ok(kept.ok && kept.value[0].items[0].label === "Summer camp");
  const added = cleanOptions(raw);
  assert.ok(!added.ok && /pick an item/.test(added.errors[0]));
});
