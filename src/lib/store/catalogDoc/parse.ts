// Checks a catalog document before it is saved or served. Pure. Anything unknown or out of range is refused, with every problem named
// in plain words; what comes back is a fresh copy holding only the known fields.
import { OTHER_KEY } from "../items";
import { DEV_STEPS, MAX_RATING, POSITIONS, isRatingCode, type DevStepName } from "./codes";
import { DEFAULT_CATALOG } from "./defaults";
import { SITE_PREFIX } from "./lookup";
import type { Catalog, CatalogGroup, CatalogItem, CatalogLimit, FixedChoice, ItemEffect, LimitCounts, LimitScope, LimitValue } from "./types";

export type ParsedCatalog = { ok: true; catalog: Catalog } | { ok: false; errors: string[] };

// Item and choice keys go into Discord button ids, which are 100 characters at most. With a Discord id of up to 20 digits, a request id
// of 32 hex characters and a player id of up to 10 digits (they are 32-bit numbers), the store's longest buttons are:
//   su|<20>|<32>|<item>|<10>|<choice>   = 69 + item + choice = 97 at most  (storeCommands.ts, use)
//   su|<20>|<32>|<item>|<10>|-|<10>     = 81 + item          = 97 at most  (an OTA on two players)
//   sr|<20>|<32>|<item>|<11 Tickets>    = 69 + item          = 85 at most  (refund)
//   sb|<20>|<32>|<item>|<9 Tickets>     = 67 + item          = 83 at most  (buy)
// /redeem's buttons carry no key (the choice and the key ride on the embed). More than two players won't fit in a button at all.
export const ITEM_KEY_MAX = 16, CHOICE_KEY_MAX = 12;
/** The most players a points item can be split across. */
export const PLAYERS_MAX = 10;
/** Group keys and limit ids go in no button. */
const KEY_MAX = 32;
/** What a league can have of its own. The built-in groups, items and limits are on top of these: one added by a release is merged into a
 *  saved catalog on reading (db.ts), which must not push a full catalog over. */
const MAX = { groups: 20, items: 100, limits: 50, caps: 20, players: PLAYERS_MAX, choices: 10, label: 60, text: 300, price: 100_000_000, weight: 200, count: 999, earlyBuyDays: 30 };
const SCOPES: LimitScope[] = ["season", "cycle", "ever"];
const COUNTS: LimitCounts[] = ["uses", "purchases", "both"];

/** What differs between the two documents checked here: the store's (the default) and the redemption inventory's (redemptions/inventory.ts). */
export type ParseRules = {
  /** The built-in document: its items must stay, and its items, groups and limits don't count toward the maximums. */
  builtIn: Catalog;
  /** What the key of an item an admin added starts with. */
  prefix: string;
  /** Keys the code already uses for something else. */
  reserved: string[];
  /** What the messages call the document, and its built-in items. */
  noun: string;
  originals: string;
  /** Said when a built-in item no longer says it is one. */
  kept(key: string): string;
  /** Anything else an item has to be; null: fine. */
  check?(item: CatalogItem): string | null;
};
export const STORE_RULES: ParseRules = {
  builtIn: DEFAULT_CATALOG, prefix: SITE_PREFIX, reserved: [OTHER_KEY, "dev_step"], noun: "store", originals: "The store's original items",
  kept: (k) => `"${k}" is one of the store's original items, so it stays built-in and held in UnbelievaBoat.`,
};

type Obj = Record<string, unknown>;
const isObj = (x: unknown): x is Obj => typeof x === "object" && x !== null && !Array.isArray(x);
const isInt = (x: unknown, min: number, max: number): x is number => typeof x === "number" && Number.isInteger(x) && x >= min && x <= max;
const shown = (x: unknown) => (typeof x === "string" ? `"${x.slice(0, 40)}"` : JSON.stringify(x)?.slice(0, 40) ?? "nothing");

export function parseCatalog(input: unknown, rules: ParseRules = STORE_RULES): ParsedCatalog {
  const { builtIn, prefix, reserved, noun } = rules;
  const BUILTIN = new Map(builtIn.items.map((i) => [i.key, i]));
  const BUILTIN_GROUPS = new Set(builtIn.groups.map((g) => g.key));
  const BUILTIN_LIMITS = new Set(builtIn.limits.map((l) => l.id));
  const errors: string[] = [];
  const bad = (message: string) => { errors.push(message); };

  const fields = (o: Obj, allowed: string[], where: string) => {
    for (const k of Object.keys(o)) if (!allowed.includes(k)) bad(`${where}: "${k}" isn't a setting the ${noun} knows.`);
  };
  const text = (x: unknown, where: string, what: string, max = MAX.label): string => {
    if (typeof x !== "string" || !x.trim()) { bad(`${where}: ${what} is missing.`); return ""; }
    if (x.trim().length > max) bad(`${where}: ${what} is too long (at most ${max} characters).`);
    return x.trim();
  };
  const whole = (x: unknown, min: number, max: number, where: string, what: string): number => {
    if (!isInt(x, min, max)) { bad(`${where}: ${what} must be a whole number from ${min} to ${max} (got ${shown(x)}).`); return min; }
    return x;
  };
  const flag = (x: unknown, where: string, what: string): boolean => {
    if (typeof x !== "boolean") bad(`${where}: ${what} must be true or false.`);
    return x === true;
  };
  const list = (x: unknown, where: string, what: string, min: number, max: number): unknown[] => {
    if (!Array.isArray(x)) { bad(`${where}: ${what} must be a list.`); return []; }
    if (x.length < min) bad(`${where}: ${what} needs at least ${min}.`);
    if (x.length > max) bad(`${where}: ${what} can have at most ${max}.`);
    return x.slice(0, max);
  };
  /** At most `max` of the league's own entries in a list; the built-in ones don't count. */
  const own = (x: unknown, where: string, what: string, min: number, max: number, field: "key" | "id", builtin: { has(k: string): boolean; size: number }): unknown[] => {
    if (!Array.isArray(x)) return list(x, where, what, min, max);
    if (x.filter((e) => !(isObj(e) && builtin.has(e[field] as string))).length > max) bad(`${where}: ${what} can have at most ${max} of your own.`);
    return list(x, where, what, min, max + builtin.size);
  };
  /** `known`: a built-in item's key, which needn't follow the rule (the redemption inventory's "special:..." one). */
  const key = (x: unknown, where: string, seen: Set<string>, max = KEY_MAX, known = false): string => {
    if (typeof x !== "string" || (!known && (!/^[a-z0-9_]+$/.test(x) || x.length > max || x in Object.prototype))) {
      bad(`${where}: the key ${shown(x)} isn't allowed (use lowercase letters, numbers and _, at most ${max}).`);
      return "";
    }
    if (seen.has(x)) bad(`${where}: the key "${x}" is used twice.`);
    seen.add(x);
    return x;
  };
  /** A list of known values with no repeats. */
  const picks = (x: unknown, where: string, what: string, noun: string, known: (v: string) => boolean): string[] => {
    const out: string[] = [];
    for (const v of list(x, where, what, 1, 100)) {
      if (typeof v !== "string" || !known(v)) bad(`${where}: ${shown(v)} isn't a known ${noun}.`);
      else if (out.includes(v)) bad(`${where}: ${noun} ${v} is listed twice.`);
      else out.push(v);
    }
    return out;
  };
  const positions = (x: unknown, where: string, what: string): string[] | null => (x === null ? null : picks(x, where, what, "position", (v) => POSITIONS.includes(v)));

  const choice = (x: unknown, where: string, seen: Set<string>): FixedChoice => {
    const c = isObj(x) ? x : (bad(`${where}: each choice must be an object.`), {} as Obj);
    fields(c, ["key", "label", "add", "weight", "checkWeight"], where);
    const add: Record<string, number> = {};
    if (!isObj(c.add)) bad(`${where}: say which ratings it changes.`);
    else for (const [code, n] of Object.entries(c.add)) {
      if (!isRatingCode(code)) bad(`${where}: "${code}" isn't a rating code the ${noun} knows.`);
      else if (!isInt(n, -MAX_RATING, MAX_RATING) || n === 0) bad(`${where}: the change to ${code} must be a whole number from -${MAX_RATING} to ${MAX_RATING}, not 0.`);
      else add[code] = n;
    }
    const weight = c.weight === undefined ? undefined : whole(c.weight, 1, MAX.weight, where, "weight");
    if (isObj(c.add) && !Object.keys(c.add).length && weight === undefined) bad(`${where}: it changes nothing.`);
    const checkWeight = c.checkWeight === undefined ? undefined : flag(c.checkWeight, where, "checkWeight");
    return {
      key: key(c.key, where, seen, CHOICE_KEY_MAX), label: text(c.label, where, "the choice's name", 100), add,
      ...(weight === undefined ? {} : { weight }), ...(checkWeight === undefined ? {} : { checkWeight }),
    };
  };

  const effect = (x: unknown, where: string): ItemEffect | null => {
    if (!isObj(x)) { bad(`${where}: say what the item does.`); return null; }
    switch (x.kind) {
      case "points": {
        fields(x, ["kind", "points", "perAttribute", "maxPlayers", "attributes", "positions", "seasonCap"], where);
        return {
          kind: "points",
          points: whole(x.points, 1, MAX_RATING, where, "points"),
          perAttribute: x.perAttribute === null ? null : whole(x.perAttribute, 1, MAX_RATING, where, "points per rating"),
          maxPlayers: whole(x.maxPlayers, 1, MAX.players, where, "players it can be split across"),
          attributes: x.attributes === "ota" ? "ota" : picks(x.attributes, where, "ratings", "rating code", isRatingCode),
          positions: positions(x.positions, where, "positions"),
          seasonCap: flag(x.seasonCap, where, "seasonCap"),
        };
      }
      case "fixed": {
        fields(x, ["kind", "choices", "multi"], where);
        const seen = new Set<string>();
        const choices = list(x.choices, where, "choices", 1, MAX.choices).map((c, i) => choice(c, `${where}, choice ${i + 1}`, seen));
        return { kind: "fixed", choices, ...(x.multi === undefined ? {} : { multi: flag(x.multi, where, "multi") }) };
      }
      case "dev": {
        fields(x, ["kind", "from", "positions", "excludePositions"], where);
        const only = positions(x.positions, where, "positions"), never = positions(x.excludePositions, where, "excluded positions");
        if (only?.length && only.every((p) => never?.includes(p))) bad(`${where}: every position it is for is also excluded.`);
        return { kind: "dev", from: picks(x.from, where, "starting traits", "dev step", (v) => (DEV_STEPS as readonly string[]).includes(v)) as DevStepName[], positions: only, excludePositions: never };
      }
      case "manual": {
        fields(x, ["kind", "text", "note"], where);
        return { kind: "manual", text: text(x.text, where, "what the admin does", MAX.text), note: x.note === undefined ? true : flag(x.note, where, "note") };
      }
      default:
        bad(`${where}: ${shown(x.kind)} isn't a kind of effect (points, fixed, dev or manual).`);
        return null;
    }
  };

  if (!isObj(input)) return { ok: false, errors: ["The catalog isn't a catalog document."] };
  fields(input, ["groups", "items", "limits", "seasonCaps", "otaAttributes", "earlyBuyDays", "startDayCarryback", "cycleStart"], "The catalog");

  const groupKeys = new Set<string>();
  const groups: CatalogGroup[] = own(input.groups, "The catalog", "groups", 1, MAX.groups, "key", BUILTIN_GROUPS).map((x, i) => {
    const g = isObj(x) ? x : {};
    const where = `Group ${typeof g.label === "string" && g.label.trim() ? `"${g.label.trim()}"` : i + 1}`;
    fields(g, ["key", "label"], where);
    return { key: key(g.key, where, groupKeys), label: text(g.label, where, "the name") };
  });

  const itemKeys = new Set<string>();
  const items: CatalogItem[] = [];
  for (const [i, x] of own(input.items, "The catalog", "items", 0, MAX.items, "key", BUILTIN).entries()) {
    const it = isObj(x) ? x : {};
    const where = `Item ${typeof it.label === "string" && it.label.trim() ? `"${it.label.trim()}"` : i + 1}`;
    fields(it, ["key", "label", "group", "price", "description", "enabled", "archived", "order", "holding", "builtin", "refundable", "effect"], where);
    const k = key(it.key, where, itemKeys, ITEM_KEY_MAX, typeof it.key === "string" && BUILTIN.has(it.key));
    if (reserved.includes(k)) bad(`${where}: the key "${k}" is taken by the ${noun} itself.`);
    if (typeof it.group !== "string" || !groupKeys.has(it.group)) bad(`${where}: there is no group ${shown(it.group)}.`);
    const price = whole(it.price, 0, MAX.price, where, "price");
    if (it.holding !== "ub" && it.holding !== "site") bad(`${where}: holding must be "ub" or "site".`);
    const description = it.description === undefined || it.description === "" ? undefined : text(it.description, where, "the description", MAX.text);
    if (it.builtin !== undefined) flag(it.builtin, where, "builtin");
    const e = effect(it.effect, where);

    // the original items' keys stay theirs: UnbelievaBoat's names are matched to them. Anything else about them may change; they are archived, never removed (below).
    const home = BUILTIN.get(k), original = home !== undefined;
    if (home) {
      if (it.builtin !== true || it.holding !== home.holding) bad(`${where}: ${rules.kept(k)}`);
    } else if (k) {
      if (it.builtin === true || it.holding === "ub") bad(`${where}: a new item is held on the site, not in UnbelievaBoat, and isn't built-in.`);
      // so it never clashes with a built-in item added later, and so its key alone says where it is held
      if (!k.startsWith(prefix)) bad(`${where}: a new item's key starts with "${prefix}".`);
    }

    if (!e) continue;
    const other = rules.check?.({ key: k, effect: e } as CatalogItem);
    if (other) bad(`${where}: ${other}`);
    items.push({
      key: k, label: text(it.label, where, "the name"), group: String(it.group), price, ...(description ? { description } : {}),
      enabled: flag(it.enabled, where, "enabled"), archived: it.archived === undefined ? false : flag(it.archived, where, "archived"), order: whole(it.order, 0, MAX.price, where, "order"),
      holding: it.holding === "ub" ? "ub" : "site", ...(original ? { builtin: true } : {}), refundable: flag(it.refundable, where, "refundable"), effect: e,
    });
  }
  // the original items stay in the document: UnbelievaBoat's names, members' held items and the old logs are read through them.
  // (An added item may go only if nobody ever bought it, which can't be seen from the document: saving checks that, db.ts.)
  const missing = Array.isArray(input.items) ? builtIn.items.filter((i) => !itemKeys.has(i.key)).map((i) => i.label) : [];
  if (missing.length) bad(`${rules.originals} can't be removed (archive them instead): ${missing.join(", ")}.`);

  const limitIds = new Set<string>();
  const limits: CatalogLimit[] = own(input.limits, "The catalog", "limits", 0, MAX.limits, "id", BUILTIN_LIMITS).map((x, i) => {
    const l = isObj(x) ? x : {};
    const where = `Limit ${typeof l.label === "string" && l.label.trim() ? `"${l.label.trim()}"` : i + 1}`;
    fields(l, ["id", "label", "keys", "scope", "counts", "limit"], where);
    const id = key(l.id, where, limitIds);
    const keys: string[] = [];
    if (!Array.isArray(l.keys) || !l.keys.length) bad(`${where}: pick at least one item for it.`);
    else for (const v of l.keys) {
      if (typeof v !== "string" || !itemKeys.has(v)) bad(`${where}: there is no item ${shown(v)}.`);
      else if (keys.includes(v)) bad(`${where}: item ${v} is listed twice.`);
      else keys.push(v);
    }
    const scope = SCOPES.find((v) => v === l.scope);
    if (!scope) bad(`${where}: it is per season, per cycle or ever.`);
    const counts = l.counts === undefined ? "uses" : COUNTS.find((v) => v === l.counts);
    if (!counts) bad(`${where}: it counts uses, purchases or both.`);
    let limit: LimitValue = "season";
    if (Array.isArray(l.limit)) limit = list(l.limit, where, "the limit's list of seasons", 1, MAX.caps).map((n, s) => whole(n, 1, MAX.count, where, `season ${s + 1}'s limit`));
    else if (l.limit !== "season") limit = whole(l.limit, 1, MAX.count, where, "the limit");
    return { id, label: text(l.label, where, "the name"), keys, scope: scope ?? "season", counts: counts ?? "uses", limit };
  });

  const seasonCaps = list(input.seasonCaps, "Season rating caps", "the list", 1, MAX.caps).map((x, i) => whole(x, 1, MAX_RATING, "Season rating caps", `season ${i + 1}'s cap`));
  seasonCaps.forEach((cap, i) => { if (i && cap < seasonCaps[i - 1]) bad(`Season rating caps: season ${i + 1}'s cap (${cap}) is lower than season ${i}'s (${seasonCaps[i - 1]}).`); });

  const otaAttributes = picks(input.otaAttributes, "OTA ratings", "the list", "rating code", isRatingCode);
  const earlyBuyDays = whole(input.earlyBuyDays, 0, MAX.earlyBuyDays, "Early buys", "the number of days");
  const startDayCarryback = input.startDayCarryback === undefined ? true : flag(input.startDayCarryback, "Start day", "startDayCarryback");
  let cycleStart: string | undefined;
  if (input.cycleStart !== undefined && input.cycleStart !== "") {
    if (typeof input.cycleStart === "string" && /^\d{4}-\d{2}-\d{2}/.test(input.cycleStart) && Number.isFinite(Date.parse(input.cycleStart))) cycleStart = input.cycleStart;
    else bad(`Cycle start: ${shown(input.cycleStart)} isn't a date.`);
  }

  if (errors.length) return { ok: false, errors };
  return { ok: true, catalog: { groups, items, limits, seasonCaps, otaAttributes, earlyBuyDays, startDayCarryback, ...(cycleStart ? { cycleStart } : {}) } };
}
