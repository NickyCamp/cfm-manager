// The Store tab's changes to a catalog document, and where each of the parser's messages belongs (pure). The document's rules are in
// lib/store/catalogDoc/parse.ts; nothing here decides what is allowed.
import { MAX_RATING, OL_POSITIONS, RATING_NAMES } from "@/lib/store/catalogDoc/codes";
import { DEFAULT_CATALOG } from "@/lib/store/catalogDoc/defaults";
import { orderedItems, SITE_PREFIX } from "@/lib/store/catalogDoc/lookup";
import { ITEM_KEY_MAX } from "@/lib/store/catalogDoc/parse";
import type { Catalog, CatalogItem, CatalogLimit, EffectKind, FixedChoice, ItemEffect } from "@/lib/store/catalogDoc/types";
import { easternMidnight } from "@/lib/store/time";

/** Equal for two documents that say the same, whatever order their keys are in. */
export function stable(x: unknown): string {
  return JSON.stringify(x, (_k, v) => (v && typeof v === "object" && !Array.isArray(v)
    ? Object.fromEntries(Object.entries(v as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
    : v));
}

/** A new key made from a name: lowercase letters, numbers and _, not one already taken. */
export function newKey(name: string, taken: string[], max = 32): string {
  const base = name.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+/, "").slice(0, max - 4).replace(/_+$/, "") || "new";
  let key = base;
  for (let n = 2; taken.includes(key) || key in Object.prototype; n++) key = `${base}_${n}`;
  return key;
}

// ---------- items ----------

export const changeItem = (c: Catalog, key: string, patch: Partial<CatalogItem>): Catalog =>
  ({ ...c, items: c.items.map((i) => (i.key === key ? withoutEmptyDescription({ ...i, ...patch }) : i)) });
function withoutEmptyDescription(i: CatalogItem): CatalogItem {
  return i.description ? i : without(i, "description");
}
/** A copy without one optional setting. */
export function without<T extends object>(o: T, key: keyof T): T {
  const copy = { ...o };
  delete copy[key];
  return copy;
}

/** A group's items that aren't deleted, in order. */
export const inGroup = (c: Catalog, group: string): CatalogItem[] => orderedItems(c).filter((i) => !i.archived && i.group === group);

/** Swaps an item with the one above (-1) or below (1) it in its group. */
export function moveItem(c: Catalog, key: string, dir: -1 | 1): Catalog {
  const item = c.items.find((i) => i.key === key);
  if (!item) return c;
  const group = inGroup(c, item.group);
  const other = group[group.findIndex((i) => i.key === key) + dir];
  if (!other) return c;
  const order = orderedItems(c).map((i) => i.key);
  const a = order.indexOf(key), b = order.indexOf(other.key);
  [order[a], order[b]] = [order[b], order[a]];
  return { ...c, items: c.items.map((i) => ({ ...i, order: order.indexOf(i.key) })) };
}

const last = (c: Catalog) => Math.max(0, ...c.items.map((i) => (Number.isFinite(i.order) ? i.order : 0))) + 1;
/** Into another group, at its end. */
export const regroup = (c: Catalog, key: string, group: string): Catalog => changeItem(c, key, { group, order: last(c) });
export const restoreItem = (c: Catalog, key: string): Catalog => changeItem(c, key, { archived: false, order: last(c) });

// ---------- items the league adds (held on the site) ----------
// `prefix`: what an added item's key starts with (the store's "c_"; the redemption inventory has its own).

/** A free key for a new item, made from its name. */
export const newItemKey = (name: string, c: Catalog, prefix = SITE_PREFIX): string =>
  prefix + newKey(name, c.items.filter((i) => i.key.startsWith(prefix)).map((i) => i.key.slice(prefix.length)), ITEM_KEY_MAX - prefix.length);

/** Why a new item can't take `key`, or null: items in the draft have their keys, and so does every saved one, removed from the draft or
 *  not (members' records of it would be read as the new item). Saving also refuses a key somebody bought (catalogDoc/db.ts). */
export function keyTaken(key: string, draft: Catalog, saved: Catalog | null): string | null {
  if (saved?.items.some((i) => i.key === key)) return `${key} was used before; pick another key.`;
  return draft.items.some((i) => i.key === key) ? "Another item has that key." : null;
}

/** The added items the saved document doesn't have: what the save says is new. */
export const addedKeys = (draft: Catalog, saved: Catalog | null, prefix = SITE_PREFIX): string[] =>
  draft.items.filter((i) => i.key.startsWith(prefix) && !saved?.items.some((s) => s.key === i.key)).map((i) => i.key);

/** `add`: a fixed boost's ratings and amounts, when picked in the New item form. */
export type NewItem = { key: string; label: string; group: string; price: number; kind: EffectKind; add?: Record<string, number> };

/** The "New item" form: a store starts on a fixed boost (the calculator plans it); an event's item can be a name alone, for the admin
 *  to do. rows: a fixed boost's lines. */
export type NewItemForm = { label: string; /** The key after the prefix when typed by hand; null: made from the name. */ key: string | null; group: string; price: number; kind: EffectKind; rows: [string, number][] };
export const blankItemForm = (c: Catalog, sold: boolean): NewItemForm => ({ label: "", key: null, group: c.groups[0]?.key ?? "", price: sold ? 1_000 : 0, kind: sold ? "fixed" : "manual", rows: [["", 1]] });

/** What's wrong with each part of the form, and what submitting it adds: nothing while anything is wrong (a blank rating line included).
 *  `key` and `group` are the ones it would be added with; `taken`: why that key can't be used. */
export function newItemOf(form: NewItemForm, at: { key: string; prefix: string; group: string; taken: string | null }) {
  const errors = {
    label: form.label.trim() ? [] : ["Give it a name."],
    key: at.key === at.prefix ? ["Give it a key."] : at.taken ? [at.taken] : [],
    price: Number.isInteger(form.price) && form.price >= 0 ? [] : ["The price is a whole number of Tickets."],
    rows: form.kind === "fixed" ? [ratingRowsError(form.rows)].filter((x): x is string => x != null) : [],
  };
  const item: NewItem | null = Object.values(errors).some((e) => e.length) ? null
    : { key: at.key, label: form.label, group: at.group, price: form.price, kind: form.kind, ...(form.kind === "fixed" ? { add: Object.fromEntries(form.rows) } : {}) };
  return { errors, item };
}

/** Adds an item at the end of its group. A fixed boost takes the ratings picked with it; anything else starts plain and the item's
 *  editor sets it up. */
export function addItem(c: Catalog, n: NewItem): Catalog {
  const base = { key: n.key, label: n.label.trim(), group: n.group, price: n.price, enabled: true, archived: false, order: last(c), holding: "site" as const, refundable: true };
  const plain = effectOfKind(n.kind, { ...base, effect: { kind: "manual", text: "", note: true } });
  const effect: ItemEffect = plain.kind === "fixed" && n.add ? { ...plain, choices: [{ ...plain.choices[0], add: n.add }] } : plain;
  return { ...c, items: [...c.items, { ...base, effect }] };
}

/**
 * A copy of `key` from another document (the store's) as a new item of this one, independent of it: its own key, a copy of its effect,
 * and copies of the limits on that item alone, counting uses (the copy isn't bought). Null when `from` has no such item.
 */
export function copyItem(c: Catalog, from: Catalog, key: string, prefix: string, saved: Catalog | null = null): { catalog: Catalog; key: string } | null {
  const source = from.items.find((i) => i.key === key);
  if (!source) return null;
  const item = without(structuredClone(source), "builtin");
  const newOne = newItemKey(item.label, { ...c, items: [...c.items, ...(saved?.items ?? [])] }, prefix);
  const label = c.items.some((i) => i.label === item.label) ? `${item.label.slice(0, 53)} (copy)` : item.label;
  const group = c.groups.find((g) => g.key === item.group)?.key ?? c.groups[0].key;
  const limits = [...c.limits];
  for (const l of from.limits.filter((l) => l.keys.length === 1 && l.keys[0] === key)) {
    limits.push({ ...structuredClone(l), id: newKey(l.id, limits.map((x) => x.id)), label, keys: [newOne], counts: "uses" });
  }
  const copy: CatalogItem = { ...item, key: newOne, label, group, price: 0, holding: "site", refundable: false, enabled: true, archived: false, order: last(c) };
  return { catalog: { ...c, items: [...c.items, copy], limits }, key: newOne };
}

/** Takes an added item out altogether, with its place in the limits (a limit left with no item goes too). Saving keeps one somebody
 *  bought, as deleted (catalogDoc/db.ts). A built-in item stays. */
export function removeItem(c: Catalog, key: string, prefix = SITE_PREFIX): Catalog {
  if (!key.startsWith(prefix)) return c;
  const limits = c.limits.flatMap((l) => {
    if (!l.keys.includes(key)) return [l];
    const keys = l.keys.filter((k) => k !== key);
    return keys.length ? [{ ...l, keys }] : [];
  });
  return { ...c, items: c.items.filter((i) => i.key !== key), limits };
}

/**
 * The built-in store again. Added items that were saved are deleted rather than dropped (members may hold them), with the limits they
 * had; ones never saved just go.
 */
export function resetToBuiltIn(current: Catalog, saved: Catalog | null, base: Catalog = DEFAULT_CATALOG, prefix = SITE_PREFIX): Catalog {
  const was = new Set((saved?.items ?? current.items).map((i) => i.key));
  const mine = current.items.filter((i) => i.key.startsWith(prefix) && was.has(i.key));
  if (!mine.length) return base;
  const keys = new Set(mine.map((i) => i.key)), groups = new Set(base.groups.map((g) => g.key));
  let order = Math.max(0, ...base.items.map((i) => i.order));
  const items = mine.map((i) => ({ ...i, archived: true, group: groups.has(i.group) ? i.group : base.groups[0].key, order: ++order }));
  const kept = (l: CatalogLimit | undefined) => (l?.keys ?? []).filter((k) => keys.has(k));
  const builtIn = base.limits.map((l) => ({ ...l, keys: [...l.keys, ...kept(current.limits.find((x) => x.id === l.id))] }));
  const added = current.limits.flatMap((l) => (base.limits.some((x) => x.id === l.id) || !kept(l).length ? [] : [{ ...l, keys: kept(l) }]));
  return { ...base, items: [...base.items, ...items], limits: [...builtIn, ...added] };
}

// ---------- what an item does ----------

/** The effect an item gets when its kind changes: the saved one when it goes back to that kind, else a plain start. */
export function effectOfKind(kind: EffectKind, item: CatalogItem, saved?: ItemEffect): ItemEffect {
  if (saved?.kind === kind) return saved;
  if (kind === "points") return { kind, points: 7, perAttribute: 4, maxPlayers: 2, attributes: "ota", positions: null, seasonCap: true };
  if (kind === "fixed") return { kind, choices: [{ key: "boost", label: item.label, add: {} }] };
  if (kind === "dev") return { kind, from: ["N"], positions: null, excludePositions: null };
  return { kind, text: item.description || item.label, note: true };
}

/** In the order the pickers list them. */
export const KIND_NAMES: Record<EffectKind, string> = {
  fixed: "Fixed rating boost", points: "Points to spend on ratings", dev: "Dev trait step", manual: "Admin does it as written (not checked)",
};

/** What is wrong with the ratings picked in the New item form, or null. */
export function ratingRowsError(rows: [string, number][]): string | null {
  const ok = rows.length > 0 && rows.every(([code, n]) => code !== "" && Number.isInteger(n) && n !== 0 && Math.abs(n) <= MAX_RATING);
  return ok ? null : "Pick a rating and how much it changes (not 0) on each line.";
}
const TRAITS = ["Normal", "Star", "Superstar", "X-Factor"];
export const DEV_STEP_NAMES = { N: `${TRAITS[0]} to ${TRAITS[1]}`, S: `${TRAITS[1]} to ${TRAITS[2]}`, SS: `${TRAITS[2]} to ${TRAITS[3]}` };

const who = (positions: string[] | null) =>
  positions == null ? "" : positions.length && positions.every((p) => OL_POSITIONS.includes(p)) ? ", offensive line only" : `, ${positions.join(", ")} only`;

/** One line saying what an item does. */
export function effectLine(e: ItemEffect): string {
  if (e.kind === "points") return `${num(e.points)} points${e.perAttribute == null ? "" : `, at most ${num(e.perAttribute)} on one rating`}${who(e.positions)}`;
  if (e.kind === "fixed") {
    return e.choices.map((c) => [...(c.weight ? [`+${c.weight} lbs`] : []), ...Object.entries(c.add).map(([code, n]) => `${n > 0 ? "+" : ""}${num(n)} ${code}`)].join(", ") || "nothing yet").join(" or ");
  }
  if (e.kind === "dev") return `${e.from.map((f) => DEV_STEP_NAMES[f]).join(" or ")}${who(e.positions)}${e.excludePositions?.length && e.positions == null ? `, not ${e.excludePositions.join(", ")}` : ""}`;
  return "An admin does it as written";
}
const num = (n: number) => (Number.isFinite(n) ? String(n) : "?");

/** Every rating code, in code order, with its name. */
export const RATING_OPTIONS = Object.keys(RATING_NAMES).sort().map((code) => ({ value: code, label: `${RATING_NAMES[code]} (${code})` }));

// ---------- limits ----------

/** `counts`: say what it counts too (only where items are bought). */
export function limitLine(l: CatalogLimit, counts = true): string {
  const n = l.limit === "season" ? "the season\u2019s number" : Array.isArray(l.limit) ? `${l.limit.map(num).join(", ")} by season` : num(l.limit);
  const per = l.scope === "season" ? "a season" : l.scope === "cycle" ? "a Madden cycle" : "ever";
  return counts ? `${n} ${per}, counts ${l.counts === "both" ? "owned at once" : l.counts}` : `${n} ${per}`;
}

// ---------- groups ----------

/** Removes a group that no listed item is in (deleted items left in it move to another group), or says why not. */
export function deleteGroup(c: Catalog, key: string, name = "store"): { catalog: Catalog } | { error: string } {
  const label = c.groups.find((g) => g.key === key)?.label || "This group";
  const rest = c.groups.filter((g) => g.key !== key);
  if (inGroup(c, key).length) return { error: `${label} still has items in it. Move them to another group or delete them first.` };
  if (!rest.length) return { error: `The ${name} needs at least one group.` };
  return { catalog: { ...c, groups: rest, items: c.items.map((i) => (i.group === key ? { ...i, group: rest[0].key } : i)) } };
}

// ---------- saving ----------

/** What is sent: a date picked for the cycle start becomes midnight Eastern, like the season starts, and a choice with no weight loses
 *  the weight check (the editor keeps it while the weight box is empty). */
export function forSaving(doc: Catalog): Catalog {
  const c = withoutIdleWeightChecks(doc);
  const day = c.cycleStart;
  return day && /^\d{4}-\d{2}-\d{2}$/.test(day) && day >= "2000" ? { ...c, cycleStart: easternMidnight(`${day}T12:00:00Z`) } : c;
}

function withoutIdleWeightChecks(c: Catalog): Catalog {
  const idle = (x: FixedChoice) => x.weight === undefined && x.checkWeight !== undefined;
  if (!c.items.some((i) => i.effect.kind === "fixed" && i.effect.choices.some(idle))) return c;
  return {
    ...c,
    items: c.items.map((i) => (i.effect.kind === "fixed" ? { ...i, effect: { ...i.effect, choices: i.effect.choices.map((x) => (idle(x) ? without(x, "checkWeight") : x)) } } : i)),
  };
}

// ---------- where a problem belongs ----------

export type Problem = { field: string; text: string };
export type Placed = {
  /** By item key, group key and limit id. */
  items: Record<string, Problem[]>; groups: Record<string, Problem[]>; limits: Record<string, Problem[]>;
  seasonCaps: string[]; ota: string[]; earlyBuy: string[]; cycleStart: string[];
};

// [what the message starts with or says, the field it is about]. "" : the whole entry.
const ITEM_FIELDS: [RegExp, string][] = [
  [/^the name /, "label"], [/^the description /, "description"], [/^price /, "price"], [/^points per rating /, "perAttribute"], [/^points /, "points"],
  [/^players it can be split across /, "maxPlayers"], [/^ratings |known rating code|^rating code/, "attributes"],
  [/^excluded positions |every position it is for/, "excludePositions"], [/^positions |known position|^position /, "positions"],
  [/^starting traits |dev step/, "from"], [/^what the admin does /, "text"],
  [/^choices /, "choices"],
];
const LIMIT_FIELDS: [RegExp, string][] = [[/^the name /, "label"], [/^pick at least one item|no item|^item /, "keys"], [/limit/, "limit"]];

/** Sorts the parser's messages ('Item "OTA": price must be ...') by the entry and field they name. What names none is left to the list. */
export function placeProblems(errors: string[], c: Catalog): Placed {
  const out: Placed = { items: {}, groups: {}, limits: {}, seasonCaps: [], ota: [], earlyBuy: [], cycleStart: [] };
  const where = (noun: string, label: string, i: number) => `${noun} ${label.trim() ? `"${label.trim()}"` : i + 1}`;
  const sentence = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
  // 'Item "X": ...', or for one of its choices 'Item "X", choice 2: ...'
  const place = (into: Record<string, Problem[]>, key: string, error: string, entry: string, fields: [RegExp, string][]) => {
    if (!error.startsWith(entry)) return;
    const tail = error.slice(entry.length);
    const choice = /^, (choice \d+): /.exec(tail);
    if (!choice && !tail.startsWith(": ")) return;
    const rest = tidy(tail.slice(choice ? choice[0].length : 2));
    const field = choice ? "choices" : fields.find(([re]) => re.test(rest))?.[1] ?? "";
    (into[key] ??= []).push({ field, text: choice ? `${sentence(choice[1])}: ${rest}` : sentence(rest) });
  };
  for (const e of errors) {
    c.items.forEach((x, i) => place(out.items, x.key, e, where("Item", x.label, i), ITEM_FIELDS));
    c.groups.forEach((x, i) => place(out.groups, x.key, e, where("Group", x.label, i), [[/^the name /, "label"]]));
    c.limits.forEach((x, i) => place(out.limits, x.id, e, where("Limit", x.label, i), LIMIT_FIELDS));
    const after = (prefix: string, into: string[]) => { if (e.startsWith(prefix)) into.push(tidy(e.slice(prefix.length))); };
    after("Season rating caps: ", out.seasonCaps);
    after("OTA ratings: ", out.ota);
    after("Early buys: ", out.earlyBuy);
    after("Cycle start: ", out.cycleStart);
  }
  return out;
}
/** An empty number box reaches the parser as "got null". */
export const tidy = (message: string): string => message.replace(" (got null)", "");
