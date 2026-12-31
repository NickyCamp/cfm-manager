// The redemption inventory (Nick, 2026-12-22): redemption events' own items, limits and rating caps, separate from the store's. Neither
// reads the other's saved document, but for a wheel that follows the store's OTA caps (storeCaps.ts). This module is what a league has until it saves its own (redemption_catalogs, inventoryDb.ts): a
// one-time copy of the built-in store items plus the items only redemptions have, with no limits and no rating caps (members use all
// they're granted; an admin adds their own). Pure; the browser loads it.
import { OTHER_KEY } from "@/lib/store/items";
import { DEV_STEPS } from "@/lib/store/catalogDoc/codes";
import { DEFAULT_CATALOG } from "@/lib/store/catalogDoc/defaults";
import { byKey, choiceShort, listedItems, orderedItems } from "@/lib/store/catalogDoc/lookup";
import { parseCatalog, type ParsedCatalog, type ParseRules } from "@/lib/store/catalogDoc/parse";
import type { Catalog, CatalogItem } from "@/lib/store/catalogDoc/types";
import { CUSTOM_KEY, DEV_STEP_KEY, MINI_OR_BULK_KEY, MINI_STEROID, SPECIAL_BULK } from "./specials";

/** What the key of an item an admin added (or copied from the store) starts with. */
export const REDEMPTION_PREFIX = "r_";

/** The built-in store items that were copied. Listed, so an item the store gains later doesn't turn up here by itself. */
const COPIED = new Set([
  "bulking", "steroid", "ns", "ns_ol", "sss", "sss_ol", "ssxf", "ssxf_ol", "ssxf_qb", "ota", "ota_xl", "ol_ota", "ol_ota_xl",
  "rookie_name", "throwing_motion", "long_snapper", "amnesty",
]);
const SPECIAL_GROUP = "special";
const DEV_STEP_TEXT = "One dev trait step on any player on your team: Normal to Star, Star to Superstar, or Superstar to X-Factor.";
/** What a member is told of a grant that is done as written: a custom one, or one the inventory no longer has. */
export const MANUAL_GRANT_TEXT = "An admin does this one as written.";

const copied = structuredClone(DEFAULT_CATALOG);
const items = copied.items.filter((i) => COPIED.has(i.key))
  .map((i): CatalogItem => (i.effect.kind === "points" ? { ...i, effect: { ...i.effect, perAttribute: null, seasonCap: false } } : i));
const special = (key: string, label: string, description: string | undefined, effect: CatalogItem["effect"], n: number): CatalogItem => ({
  key, label, group: SPECIAL_GROUP, price: 0, ...(description ? { description } : {}), enabled: true, archived: false, order: items.length + n, holding: "site", builtin: true, refundable: false, effect,
});

export const DEFAULT_REDEMPTION_CATALOG: Catalog = {
  ...copied,
  groups: [...copied.groups, { key: SPECIAL_GROUP, label: "Special items" }],
  items: [
    ...items,
    special(DEV_STEP_KEY, "Dev Increase", DEV_STEP_TEXT, { kind: "dev", from: [...DEV_STEPS], positions: null, excludePositions: null }, 0),
    special(MINI_OR_BULK_KEY, `${MINI_STEROID.label} / ${SPECIAL_BULK.label}`, undefined, {
      kind: "fixed", multi: true,
      choices: [
        { key: "mini", label: MINI_STEROID.label, add: { ...MINI_STEROID.add } },
        { key: "bulk", label: SPECIAL_BULK.label, add: { ...SPECIAL_BULK.add }, weight: SPECIAL_BULK.weight, checkWeight: true },
      ],
    }, 1),
  ],
  // the season caps' numbers stay (copied above), for an item an admin turns the season cap on for
  limits: [],
};

const REDEMPTION_RULES: ParseRules = {
  builtIn: DEFAULT_REDEMPTION_CATALOG, prefix: REDEMPTION_PREFIX, reserved: [OTHER_KEY], noun: "redemption inventory", originals: "The built-in items",
  kept: (k) => `"${k}" is one of the built-in items, so it stays built-in.`,
  // the two that have their own form keep their shape; what they give can change
  check: ({ key, effect }) => {
    if (key === DEV_STEP_KEY && effect.kind !== "dev") return "it stays a dev trait step.";
    if (key === MINI_OR_BULK_KEY && !(effect.kind === "fixed" && effect.multi && effect.choices.map((c) => c.key).sort().join() === "bulk,mini")) {
      return `it keeps its two choices, with the keys "mini" and "bulk".`;
    }
    return null;
  },
};
/** A limit here counts uses, whatever it said: redemption items aren't bought. */
export function parseInventory(doc: unknown): ParsedCatalog {
  const parsed = parseCatalog(doc, REDEMPTION_RULES);
  return parsed.ok ? { ok: true, catalog: { ...parsed.catalog, limits: parsed.catalog.limits.map((l) => ({ ...l, counts: "uses" as const })) } } : parsed;
}

// ---------- what an event's option can grant ----------

export type GrantChoice = { key: string; label: string; group: string };

/** The choices of the event editor's item box, in order: what the inventory offers, by group, and the custom one. */
export function grantChoices(catalog: Catalog = DEFAULT_REDEMPTION_CATALOG): GrantChoice[] {
  const offered = listedItems(catalog).filter((i) => i.enabled);
  return [
    ...catalog.groups.flatMap((g) => offered.filter((i) => i.group === g.key).map((i) => ({ key: i.key, label: i.label, group: g.label }))),
    { key: CUSTOM_KEY, label: "Custom (your own text)", group: "Other" },
  ];
}

/** The name a member sees. A custom grant is named by its text. */
export function grantLabel(key: string, catalog: Catalog = DEFAULT_REDEMPTION_CATALOG, text?: string): string {
  if (key === CUSTOM_KEY) return (text || "").trim();
  return byKey(catalog, key)?.label ?? key;
}

/** Is this grant done by an admin as written, with no item behind it (a custom one, or a key the inventory doesn't know)? */
export const isManualGrant = (key: string, catalog: Catalog = DEFAULT_REDEMPTION_CATALOG): boolean => !byKey(catalog, key);

/** A line under an item saying what it does, when its name doesn't. The Mini Steroid / Special Bulk's figures are said from its choices,
 *  after whatever an admin wrote, so an edit shows. */
export function grantDescription(key: string, catalog: Catalog = DEFAULT_REDEMPTION_CATALOG): string | undefined {
  if (isManualGrant(key, catalog)) return MANUAL_GRANT_TEXT;
  const { description, effect } = byKey(catalog, key)!;
  if (key !== MINI_OR_BULK_KEY || effect.kind !== "fixed") return description;
  const each = effect.choices.map((c) => `a ${c.label} (${choiceShort(c)})`).join(" or ");
  return [description, `Each one is ${each}. You pick when you use it.`].filter(Boolean).join(" ");
}

/** The built-in items first: a Dev Increase's step is one of theirs when one fits. */
export const builtInFirst = (catalog: Catalog): CatalogItem[] => {
  const all = orderedItems(catalog);
  return [...all.filter((i) => i.builtin), ...all.filter((i) => !i.builtin)];
};
