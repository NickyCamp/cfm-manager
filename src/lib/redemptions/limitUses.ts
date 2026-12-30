// The redemption inventory's own limits, counted over a member's redeemed uses only: store uses and purchases never come into it. Pure.
// The arithmetic is the store's (store/limits.ts), run one limit at a time, so that a use known by two keys counts once in each.
import { limitErrorForUse } from "@/lib/store/limits";
import type { Catalog } from "@/lib/store/catalogDoc/types";
import type { StoredUse } from "@/lib/store/report";
import { alternativesOf, DEV_STEP_KEY, MINI_OR_BULK_KEY } from "./specials";

/** A redemption_uses row, as far as the limits need it. */
export type GrantLimitRow = { discord_user_id: string; grant_key: string; item_key: string; raw_name: string; qty: number; used_at: string; details: { units?: { mini?: number; bulk?: number }; /** A wheel reward's use. */ wheel?: boolean } | null };

/** A redeemed use as a limit counts it. `aka`: the grant it came off when that isn't what it was used as, which a limit may name instead. */
export type RedeemedUse = StoredUse & { aka?: string };
/** What one more use would count as: any of these keys. */
export type Wanted = { keys: string[]; qty: number };

/** The rows as uses. A Mini Steroid counts as a Steroid and a Special Bulk as a Bulking Diet (Nick, 2026-12-21); a Dev Increase as the
 *  step it resolved to ('sss', say); an OTA-XL used as an OL-OTA-XL as both. A wheel reward's use counts toward no limit (wheel.ts). */
export function redeemedUses(rows: readonly GrantLimitRow[]): RedeemedUse[] {
  return rows.flatMap((r) => {
    if (r.details?.wheel) return [];
    const use = (itemKey: string, qty: number, aka?: string): RedeemedUse => ({ discordUserId: r.discord_user_id, itemKey, rawName: r.raw_name, qty, carried: false, usedAt: r.used_at, ...(aka ? { aka } : {}) });
    const swapped = (r.grant_key === DEV_STEP_KEY && r.item_key !== DEV_STEP_KEY) || alternativesOf(r.grant_key).includes(r.item_key);
    if (r.item_key !== MINI_OR_BULK_KEY) return [use(r.item_key, Number(r.qty), swapped ? r.grant_key : undefined)];
    const mini = Number(r.details?.units?.mini ?? 0), bulk = Number(r.details?.units?.bulk ?? 0);
    return [...(mini > 0 ? [use("steroid", mini, MINI_OR_BULK_KEY)] : []), ...(bulk > 0 ? [use("bulking", bulk, MINI_OR_BULK_KEY)] : [])];
  });
}

/**
 * Why using `wanted` now would break a limit of the redemption inventory (`catalog`); empty when it wouldn't. With no season started (a
 * league with no season calendar) the season limits are skipped.
 */
export function redemptionLimitErrors(starts: string[], now: Date | string | number, uses: readonly RedeemedUse[], wanted: readonly Wanted[], catalog: Catalog): string[] {
  return catalog.limits.flatMap((l) => {
    const covers = (keys: (string | undefined)[]) => keys.some((k) => k != null && l.keys.includes(k));
    const qty = wanted.reduce((n, w) => n + (covers(w.keys) ? w.qty : 0), 0);
    if (!qty) return [];
    const one = l.keys[0];
    const mine = uses.filter((u) => covers([u.itemKey, u.aka])).map((u) => ({ ...u, itemKey: one }));
    const error = limitErrorForUse(starts, now, mine, one, qty, { ...catalog, limits: [l] }, true);
    return error ? [error] : [];
  });
}
