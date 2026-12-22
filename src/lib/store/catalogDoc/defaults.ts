// The built-in catalog: what a league's store is until an admin saves its own. Names, prices, groups and descriptions come from
// items.ts (whose name-matching rules stay in code, for reading UnbelievaBoat's log); the effects, limits and caps are written here.
import { DEV_CAP_ITEMS, EARLY_BUY_DAYS, GROUPS, ITEMS, ITEM_BY_KEY, ONE_PER_CYCLE, ONE_PER_SEASON } from "../items";
import { OL_POSITIONS, OTA_ATTRIBUTES, OTA_MAX_PLAYERS } from "./codes";
import type { Catalog, CatalogItem, DevEffect, ItemEffect, ManualEffect, PointsEffect } from "./types";

const points = (n: number, perAttribute: number | null, olOnly: boolean): PointsEffect => ({
  kind: "points", points: n, perAttribute, maxPlayers: OTA_MAX_PLAYERS, attributes: "ota", positions: olOnly ? [...OL_POSITIONS] : null, seasonCap: true,
});
const dev = (from: DevEffect["from"][number], positions: string[] | null, excludePositions: string[] | null): DevEffect => ({ kind: "dev", from: [from], positions, excludePositions });
const manual = (key: string, note: boolean): ManualEffect => ({ kind: "manual", text: ITEM_BY_KEY.get(key)!.description!, note });

const EFFECTS: Record<string, ItemEffect> = {
  // Speed -1 and the weight are part of what the admin does; the Madden check looks for neither
  bulking: { kind: "fixed", choices: [{ key: "bulk", label: "+10 lbs, -1 Speed, +2 Strength", add: { SPD: -1, STR: 2 }, weight: 10 }] },
  steroid: {
    kind: "fixed",
    choices: [
      { key: "thp", label: "+1 Throw Power", add: { THP: 1 } },
      { key: "athletic", label: "+1 Speed, Acceleration, Agility, Change of Direction and Jumping", add: { SPD: 1, ACC: 1, AGI: 1, COD: 1, JMP: 1 } },
    ],
  },

  ns: dev("N", null, [...OL_POSITIONS]),
  ns_ol: dev("N", [...OL_POSITIONS], null),
  sss: dev("S", null, [...OL_POSITIONS]),
  sss_ol: dev("S", [...OL_POSITIONS], null),
  ssxf: dev("SS", null, [...OL_POSITIONS, "QB"]),
  ssxf_ol: dev("SS", [...OL_POSITIONS], null),
  ssxf_qb: dev("SS", ["QB"], [...OL_POSITIONS]),

  ota: points(7, 4, false),
  ota_xl: points(7, null, false),
  ol_ota: points(12, 6, true),
  ol_ota_xl: points(12, null, true),

  rookie_name: manual("rookie_name", true),
  throwing_motion: manual("throwing_motion", true),
  long_snapper: manual("long_snapper", true),
  amnesty: manual("amnesty", false),
};

const items: CatalogItem[] = ITEMS.map((i, order) => ({
  key: i.key, label: i.label, group: i.group, price: i.price, ...(i.description ? { description: i.description } : {}),
  enabled: true, archived: false, order, holding: "ub", builtin: true, refundable: true, effect: EFFECTS[i.key],
}));

const labelOf = (key: string) => ITEM_BY_KEY.get(key)!.label;

export const DEFAULT_CATALOG: Catalog = {
  groups: GROUPS.map((g) => ({ key: g.key, label: g.label })),
  items,
  limits: [
    ...ONE_PER_SEASON.map((k) => ({ id: k, label: labelOf(k), keys: [k], scope: "season" as const, counts: "uses" as const, limit: 1 })),
    { id: "dev_ssxf", label: "SS/XF dev upgrades", keys: DEV_CAP_ITEMS, scope: "season", counts: "uses", limit: "season" },
    // the amnesty can't even be bought while one is bought, used or held this cycle
    ...ONE_PER_CYCLE.map((k) => ({ id: k, label: labelOf(k), keys: [k], scope: "cycle" as const, counts: "both" as const, limit: 1 })),
  ],
  seasonCaps: [85, 88, 91, 95, 99],
  otaAttributes: Object.keys(OTA_ATTRIBUTES),
  earlyBuyDays: EARLY_BUY_DAYS,
  startDayCarryback: true,
};
