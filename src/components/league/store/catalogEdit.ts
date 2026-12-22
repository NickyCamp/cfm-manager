// The Store tab's changes to a catalog document, and where each of the parser's messages belongs (pure). The document's rules are in
// lib/store/catalogDoc/parse.ts; nothing here decides what is allowed.
import { OL_POSITIONS, RATING_NAMES } from "@/lib/store/catalogDoc/codes";
import { orderedItems } from "@/lib/store/catalogDoc/lookup";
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
  const base = name.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "").slice(0, max - 4) || "new";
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

// ---------- what an item does ----------

/** The effect an item gets when its kind changes: the saved one when it goes back to that kind, else a plain start. */
export function effectOfKind(kind: EffectKind, item: CatalogItem, saved?: ItemEffect): ItemEffect {
  if (saved?.kind === kind) return saved;
  if (kind === "points") return { kind, points: 7, perAttribute: 4, maxPlayers: 2, attributes: "ota", positions: null, seasonCap: true };
  if (kind === "fixed") return { kind, choices: [{ key: "boost", label: item.label, add: {} }] };
  if (kind === "dev") return { kind, from: ["N"], positions: null, excludePositions: null };
  return { kind, text: item.description || item.label, note: true };
}

export const KIND_NAMES: Record<EffectKind, string> = {
  points: "Points to spend on ratings", fixed: "Fixed rating boost", dev: "Dev trait step", manual: "Admin does it as written",
};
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

export function limitLine(l: CatalogLimit): string {
  const n = l.limit === "season" ? "the season\u2019s number" : Array.isArray(l.limit) ? `${l.limit.map(num).join(", ")} by season` : num(l.limit);
  const per = l.scope === "season" ? "a season" : l.scope === "cycle" ? "a Madden cycle" : "ever";
  return `${n} ${per}, counts ${l.counts === "both" ? "owned at once" : l.counts}`;
}

// ---------- groups ----------

/** Removes a group that no listed item is in (deleted items left in it move to another group), or says why not. */
export function deleteGroup(c: Catalog, key: string): { catalog: Catalog } | { error: string } {
  const label = c.groups.find((g) => g.key === key)?.label || "This group";
  const rest = c.groups.filter((g) => g.key !== key);
  if (inGroup(c, key).length) return { error: `${label} still has items in it. Move them to another group or delete them first.` };
  if (!rest.length) return { error: "The store needs at least one group." };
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
