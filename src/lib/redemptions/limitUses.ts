// How a redeemed item's use counts toward the store's season limits, when its event says it does (counts_limits). Pure.
import type { StoredUse } from "@/lib/store/report";
import { MINI_OR_BULK_KEY } from "./specials";

/** A redemption_uses row, as far as the limits need it. */
export type GrantLimitRow = { discord_user_id: string; item_key: string; raw_name: string; qty: number; used_at: string; details: { units?: { mini?: number; bulk?: number } } | null };

/** The rows as store uses. A Mini Steroid counts as the season's Steroid and a Special Bulk as its Bulking Diet (Nick, 2026-12-21);
 *  every other item counts as what it resolved to (a Dev Increase as 'sss', say). */
export function grantLimitUses(rows: readonly GrantLimitRow[]): StoredUse[] {
  return rows.flatMap((r) => {
    const use = (itemKey: string, qty: number): StoredUse => ({ discordUserId: r.discord_user_id, itemKey, rawName: r.raw_name, qty, carried: false, usedAt: r.used_at });
    if (r.item_key !== MINI_OR_BULK_KEY) return [use(r.item_key, Number(r.qty))];
    const mini = Number(r.details?.units?.mini ?? 0), bulk = Number(r.details?.units?.bulk ?? 0);
    return [...(mini > 0 ? [use("steroid", mini)] : []), ...(bulk > 0 ? [use("bulking", bulk)] : [])];
  });
}
