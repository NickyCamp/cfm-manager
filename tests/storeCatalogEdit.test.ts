// The Store tab's changes to a catalog (components/league/store/catalogEdit.ts): each one leaves a document the parser takes, and the
// parser's messages land on the entry and field they are about. Pure; all names are made up.
import { test } from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_CATALOG } from "../src/lib/store/catalogDoc/defaults";
import { parseCatalog } from "../src/lib/store/catalogDoc/parse";
import { byKey } from "../src/lib/store/catalogDoc/lookup";
import type { Catalog, EffectKind } from "../src/lib/store/catalogDoc/types";
import {
  changeItem, deleteGroup, effectOfKind, forSaving, inGroup, moveItem, newKey, placeProblems, regroup, restoreItem, stable,
} from "../src/components/league/store/catalogEdit";

const keys = (c: Catalog, group: string) => inGroup(c, group).map((i) => i.key);
const valid = (c: Catalog) => { const p = parseCatalog(c); assert.deepEqual(p.ok ? [] : p.errors, []); };
const errorsOf = (c: Catalog) => { const p = parseCatalog(c); assert.equal(p.ok, false); return p.ok ? [] : p.errors; };

test("stable ignores key order and sees a changed value", () => {
  assert.equal(stable({ a: 1, b: { c: 2, d: 3 } }), stable({ b: { d: 3, c: 2 }, a: 1 }));
  assert.notEqual(stable({ a: [1, 2] }), stable({ a: [2, 1] }));
});

test("a new key is made from the name and is never one that is taken", () => {
  assert.equal(newKey("Big Extras!", []), "big_extras");
  assert.equal(newKey("Big Extras", ["big_extras", "big_extras_2"]), "big_extras_3");
  assert.equal(newKey("  ", []), "new");
  assert.ok(newKey("x".repeat(60), []).length <= 32);
  assert.notEqual(newKey("constructor", []), "constructor");
});

test("moving swaps neighbours in the group only, and moving back is no change", () => {
  const [first, second] = keys(DEFAULT_CATALOG, "physical");
  const moved = moveItem(DEFAULT_CATALOG, first, 1);
  assert.deepEqual(keys(moved, "physical"), [second, first]);
  assert.deepEqual(keys(moved, "development"), keys(DEFAULT_CATALOG, "development"));
  assert.equal(stable(moveItem(moved, first, -1)), stable(DEFAULT_CATALOG));
  assert.equal(moveItem(DEFAULT_CATALOG, first, -1), DEFAULT_CATALOG); // already at the top
  valid(moved);
});

test("a regrouped or restored item goes to the end of its group", () => {
  const regrouped = regroup(DEFAULT_CATALOG, "steroid", "training");
  assert.equal(keys(regrouped, "training").at(-1), "steroid");
  const gone = changeItem(DEFAULT_CATALOG, "bulking", { archived: true });
  assert.deepEqual(keys(gone, "physical"), ["steroid"]);
  assert.deepEqual(keys(restoreItem(gone, "bulking"), "physical"), ["steroid", "bulking"]);
  valid(regrouped); valid(gone);
});

test("an emptied description is left out", () => {
  const c = changeItem(DEFAULT_CATALOG, "amnesty", { description: "" });
  assert.equal("description" in byKey(c, "amnesty")!, false);
  valid(c);
});

test("a group with listed items can't be deleted; one with only deleted items can", () => {
  const refused = deleteGroup(DEFAULT_CATALOG, "cap");
  assert.match("error" in refused ? refused.error : "", /still has items/);
  const r = deleteGroup(changeItem(DEFAULT_CATALOG, "amnesty", { archived: true }), "cap");
  assert.ok("catalog" in r);
  assert.equal(r.catalog.groups.some((g) => g.key === "cap"), false);
  assert.equal(byKey(r.catalog, "amnesty")!.group, r.catalog.groups[0].key);
  valid(r.catalog);
});

test("each kind's starting effect is one the parser takes, but for a boost that changes nothing yet", () => {
  const item = byKey(DEFAULT_CATALOG, "rookie_name")!;
  for (const kind of ["points", "dev", "manual"] as EffectKind[]) valid(changeItem(DEFAULT_CATALOG, item.key, { effect: effectOfKind(kind, item) }));
  assert.match(errorsOf(changeItem(DEFAULT_CATALOG, item.key, { effect: effectOfKind("fixed", item) }))[0], /changes nothing/);
  // back to the saved kind: the saved settings
  const saved = byKey(DEFAULT_CATALOG, "ota")!;
  assert.equal(effectOfKind("points", saved, saved.effect), saved.effect);
});

test("a picked cycle start is saved as Eastern midnight", () => {
  assert.equal(forSaving({ ...DEFAULT_CATALOG, cycleStart: "2026-12-01" }).cycleStart, "2026-12-01T05:00:00.000Z");
  assert.equal(forSaving({ ...DEFAULT_CATALOG, cycleStart: "2026-07-01" }).cycleStart, "2026-07-01T04:00:00.000Z");
  assert.equal(forSaving(DEFAULT_CATALOG), DEFAULT_CATALOG);
});

test("the parser's messages land on their entry and field", () => {
  let c = changeItem(DEFAULT_CATALOG, "ota", { price: NaN });
  c = changeItem(c, "bulking", { label: "" });
  c = { ...c, limits: c.limits.map((l, i) => (i === 0 ? { ...l, keys: [] } : l)), seasonCaps: [90, 80], earlyBuyDays: 99, groups: c.groups.map((g) => (g.key === "cap" ? { ...g, label: "" } : g)) };
  const p = placeProblems(errorsOf(c), c);
  assert.deepEqual(p.items.ota.map((x) => x.field), ["price"]);
  assert.doesNotMatch(p.items.ota[0].text, /got null/);
  assert.deepEqual(p.items.bulking.map((x) => x.field), ["label"]);
  assert.deepEqual(p.limits[DEFAULT_CATALOG.limits[0].id].map((x) => x.field), ["keys"]);
  assert.deepEqual(p.groups.cap.map((x) => x.field), ["label"]);
  assert.equal(p.seasonCaps.length, 1);
  assert.equal(p.earlyBuy.length, 1);
});

test("a choice's problems name the choice, so two alike are told apart", () => {
  const c = changeItem(DEFAULT_CATALOG, "steroid", { effect: { kind: "fixed", choices: [{ key: "a", label: "", add: { THP: 1 } }, { key: "a", label: "", add: {} }] } });
  const errors = errorsOf(c);
  assert.deepEqual(errors, [
    `Item "Steroid", choice 1: the choice's name is missing.`,
    `Item "Steroid", choice 2: it changes nothing.`,
    `Item "Steroid", choice 2: the key "a" is used twice.`,
    `Item "Steroid", choice 2: the choice's name is missing.`,
  ]);
  const placed = placeProblems(errors, c).items.steroid;
  assert.ok(placed.every((x) => x.field === "choices"));
  assert.equal(placed[0].text, "Choice 1: the choice's name is missing.");
  assert.equal(new Set(placed.map((x) => x.text)).size, 4);
  // the list of choices as a whole is still the item's
  const none = changeItem(DEFAULT_CATALOG, "steroid", { effect: { kind: "fixed", choices: [] } });
  assert.deepEqual(placeProblems(errorsOf(none), none).items.steroid.map((x) => x.field), ["choices"]);
});

test("a weight check left without a weight is dropped on saving, and only then", () => {
  const c = changeItem(DEFAULT_CATALOG, "steroid", { effect: { kind: "fixed", choices: [{ key: "a", label: "A", add: { THP: 1 }, checkWeight: true }, { key: "b", label: "B", add: {}, weight: 10, checkWeight: true }] } });
  const sent = byKey(forSaving(c), "steroid")!.effect;
  assert.ok(sent.kind === "fixed");
  assert.deepEqual(sent.choices.map((x) => x.checkWeight), [undefined, true]);
  valid(forSaving(c));
});

test("the effect's messages name their field", () => {
  const item = byKey(DEFAULT_CATALOG, "ns")!;
  const dev = changeItem(DEFAULT_CATALOG, "ns", { effect: { kind: "dev", from: [], positions: [], excludePositions: null } });
  assert.deepEqual(placeProblems(errorsOf(dev), dev).items.ns.map((x) => x.field).sort(), ["from", "positions"]);
  const pts = changeItem(DEFAULT_CATALOG, "ns", { effect: { kind: "points", points: 0, perAttribute: 0, maxPlayers: 0, attributes: [], positions: null, seasonCap: true } });
  assert.deepEqual(placeProblems(errorsOf(pts), pts).items.ns.map((x) => x.field), ["points", "perAttribute", "maxPlayers", "attributes"]);
  const boost = changeItem(DEFAULT_CATALOG, "ns", { effect: { kind: "fixed", choices: [{ key: "", label: "", add: { SPD: NaN }, weight: 999 }] } });
  assert.ok(placeProblems(errorsOf(boost), boost).items.ns.every((x) => x.field === "choices"), item.key);
});
