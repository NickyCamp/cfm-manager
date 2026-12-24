// The redemption-only grants: their keys and built-in figures. A "Dev Increase" and the Mini Steroid / Special Bulk are items of the
// redemption inventory (inventory.ts) that an admin can edit; a custom grant is written per event and is in no inventory.
// Pure constants: the store's checks read the figures too (for a redeemed use saved without its effect).
import { RATING_NAMES } from "@/lib/store/catalogDoc/codes";
import type { ItemEffect } from "@/lib/store/catalogDoc/types";
import type { SpecialDef } from "./types";

/** One step up in dev trait on any player: N->S, S->SS or SS->XF, quarterbacks and linemen included. */
export const DEV_STEP_KEY = "dev_step";
export const MINI_OR_BULK_KEY = "special:mini_or_bulk";
export const CUSTOM_KEY = "special:custom";

/** What a granted item can also be used as, by its grant key: one pool, and the member chooses at each use (Nick, 2026-12-24: any redeemed
 *  OTA-XL can be an OL-OTA-XL instead). The use keeps the grant's key, so it comes off that pool; its item key is what it was used as.
 *  Redemptions only: the store never reads this. */
export const GRANT_ALTERNATIVES: Readonly<Record<string, readonly string[]>> = { ota_xl: ["ol_ota_xl"] };
export const alternativesOf = (grantKey: string): readonly string[] => (Object.hasOwn(GRANT_ALTERNATIVES, grantKey) ? GRANT_ALTERNATIVES[grantKey] : []);

/** A Steroid without the Speed, by rating code. */
export const MINI_STEROID = { key: "mini_steroid", label: "Mini Steroid", add: { ACC: 1, AGI: 1, COD: 1, JMP: 1 }, effect: "+1 ACC, AGI, COD, JMP" } as const;
/** A Bulking Diet without the Speed loss. */
export const SPECIAL_BULK = { key: "special_bulk", label: "Special Bulk", weight: 10, add: { STR: 2 }, effect: "+10 lbs, +2 STR" } as const;

type Units = { mini: number; bulk: number };
type Part = { key: string; label: string; add: Record<string, number>; weight?: number };
const BUILT_IN: Part[] = [{ key: "mini", label: MINI_STEROID.label, add: MINI_STEROID.add }, { key: "bulk", label: SPECIAL_BULK.label, add: SPECIAL_BULK.add, weight: SPECIAL_BULK.weight }];
const CODES = Object.keys(RATING_NAMES);
const signed = (n: number) => (n > 0 ? `+${n}` : String(n));

/** "2 × Mini Steroid: +2 ACC, +2 AGI, +2 COD, +2 JMP; 1 × Special Bulk: +10 lbs, +2 STR". `effect`: the item's as it was when used. */
export function unitsText(units: Units, effect?: ItemEffect): string {
  const parts: Part[] = effect?.kind === "fixed" ? effect.choices : BUILT_IN;
  return parts.flatMap((p) => {
    const n = units[p.key as keyof Units] ?? 0;
    if (!(n > 0)) return [];
    // by code order: the database doesn't keep a document's own key order
    const adds = CODES.filter((c) => p.add[c]).map((c) => `${signed(p.add[c] * n)} ${c}`);
    return [`${n} × ${p.label}: ${[...(p.weight ? [`${signed(p.weight * n)} lbs`] : []), ...adds].join(", ")}`];
  }).join("; ");
}

export const CUSTOM_TEXT_MAX = 120;

/** What is saved in the item's `special` column. */
export function specialOf(key: string, text?: string): SpecialDef | null {
  if (key === MINI_OR_BULK_KEY) return { kind: "mini_or_bulk" };
  if (key === CUSTOM_KEY) return { kind: "custom", text: (text || "").trim() };
  return null;
}
