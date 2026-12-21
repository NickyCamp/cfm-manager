// What a redemption option can grant (Nick, 2026-12-21): any store item, a "Dev Increase", or a special grant that the store doesn't sell.
// Pure; the site and (later) the bot read it.
import { ITEM_BY_KEY, ITEMS } from "@/lib/store/items";
import type { SpecialDef } from "./types";

/** One step up in dev trait on any player: N->S, S->SS or SS->XF, quarterbacks and linemen included. */
export const DEV_STEP_KEY = "dev_step";
export const MINI_OR_BULK_KEY = "special:mini_or_bulk";
export const CUSTOM_KEY = "special:custom";

/** A Steroid without the Speed, by rating code. */
export const MINI_STEROID = { key: "mini_steroid", label: "Mini Steroid", add: { ACC: 1, AGI: 1, COD: 1, JMP: 1 }, effect: "+1 ACC, AGI, COD, JMP" } as const;
/** A Bulking Diet without the Speed loss. */
export const SPECIAL_BULK = { key: "special_bulk", label: "Special Bulk", weight: 10, add: { STR: 2 }, effect: "+10 lbs, +2 STR" } as const;

/** "2 × Mini Steroid: +2 ACC, +2 AGI, +2 COD, +2 JMP; 1 × Special Bulk: +10 lbs, +2 STR". */
export function unitsText(units: { mini: number; bulk: number }): string {
  const parts: string[] = [];
  if (units.mini > 0) parts.push(`${units.mini} × ${MINI_STEROID.label}: ${Object.entries(MINI_STEROID.add).map(([code, n]) => `+${n * units.mini} ${code}`).join(", ")}`);
  if (units.bulk > 0) parts.push(`${units.bulk} × ${SPECIAL_BULK.label}: +${SPECIAL_BULK.weight * units.bulk} lbs, ${Object.entries(SPECIAL_BULK.add).map(([code, n]) => `+${n * units.bulk} ${code}`).join(", ")}`);
  return parts.join("; ");
}

export const CUSTOM_TEXT_MAX = 120;

/** The choices of the editor's item box, in order. */
export const GRANT_CHOICES: { key: string; label: string; group: "Store items" | "Grants" }[] = [
  ...ITEMS.map((i) => ({ key: i.key, label: i.label, group: "Store items" as const })),
  { key: DEV_STEP_KEY, label: "Dev Increase", group: "Grants" },
  { key: MINI_OR_BULK_KEY, label: `${MINI_STEROID.label} / ${SPECIAL_BULK.label}`, group: "Grants" },
  { key: CUSTOM_KEY, label: "Custom (your own text)", group: "Grants" },
];
const CHOICE_BY_KEY = new Map(GRANT_CHOICES.map((c) => [c.key, c]));

export const isGrantKey = (k: unknown): k is string => typeof k === "string" && CHOICE_BY_KEY.has(k);

/** The name a member sees. A custom grant is named by its text. */
export function grantLabel(key: string, text?: string): string {
  if (key === CUSTOM_KEY) return (text || "").trim();
  return CHOICE_BY_KEY.get(key)?.label ?? key;
}

/** What is saved in the item's `special` column. */
export function specialOf(key: string, text?: string): SpecialDef | null {
  if (key === MINI_OR_BULK_KEY) return { kind: "mini_or_bulk" };
  if (key === CUSTOM_KEY) return { kind: "custom", text: (text || "").trim() };
  return null;
}

/** A line under an item saying what it does, when its name doesn't. */
export function grantDescription(key: string): string | undefined {
  if (key === DEV_STEP_KEY) return "One dev trait step on any player on your team: Normal to Star, Star to Superstar, or Superstar to X-Factor.";
  if (key === MINI_OR_BULK_KEY) return `Each one is a ${MINI_STEROID.label} (${MINI_STEROID.effect}) or a ${SPECIAL_BULK.label} (${SPECIAL_BULK.effect}). You pick when you use it.`;
  if (key === CUSTOM_KEY) return "An admin does this one as written.";
  return ITEM_BY_KEY.get(key)?.description;
}
