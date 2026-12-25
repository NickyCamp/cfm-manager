// The exact edits a fixed boost (Steroid, Bulking Diet, Mini Steroid / Special Bulk, a custom one) asks an admin to make, before → after:
// "SPD +1 (94 → 95)". Pure. The "before" is the use's own snapshot (taken when it was used) with the member's earlier uses on the player on top,
// by the check against Madden's own rule (verify.ts earlierRedeemed, standing). Null whenever that can't be told for certain: the post then
// keeps the item's plain effect.
import { MINI_STEROID, SPECIAL_BULK } from "../redemptions/specials";
import { MAX_RATING, RATING_NAMES } from "./catalogDoc/codes";
import { chosen } from "./catalogDoc/lookup";
import type { Catalog } from "./catalogDoc/types";
import { boostOf, effectOfUse, type UseDetails } from "./eligibility";
import type { QueueRow } from "./queueText";
import { earlierRedeemed, riseOf, standing, type EarlierUse } from "./verify";

/** Is this use a fixed boost (so its numbers need the member's other uses)? */
export function isBoost(row: Pick<QueueRow, "itemKey" | "details">, catalog: Catalog): boolean {
  return Boolean(row.details.units) || effectOfUse(row.itemKey, row.details, catalog)?.kind === "fixed";
}

/** A Mini Steroid / Special Bulk's two parts, as the item was when used. */
function partsOf(itemKey: string, details: UseDetails, catalog: Catalog): { key: string; label: string; weight?: number }[] {
  const effect = effectOfUse(itemKey, details, catalog);
  return effect?.kind === "fixed" ? effect.choices : [{ key: "mini", label: MINI_STEROID.label }, { key: "bulk", label: SPECIAL_BULK.label, weight: SPECIAL_BULK.weight }];
}

/** The pounds a use adds (checked against Madden or not). */
function poundsOf(itemKey: string, details: UseDetails, catalog: Catalog): number {
  const { units } = details;
  if (units) return partsOf(itemKey, details, catalog).reduce((n, p) => n + (p.weight ?? 0) * (units[p.key as keyof typeof units] ?? 0), 0);
  const effect = effectOfUse(itemKey, details, catalog);
  return effect?.kind === "fixed" ? chosen(effect, details.choice)?.weight ?? 0 : 0;
}

/**
 * Where a value stands before a use, given what the earlier uses changed it by. Raises only: the check against Madden's rule (standing).
 * With a loss among them (the Bulking Diet's speed) they are added up in order, and only while the synced value hasn't moved between them:
 * once it has, what it already holds can't be told (null).
 */
function startOf(own: number, earlier: readonly EarlierUse[], playerId: string, of: (e: EarlierUse) => { rise: number; from: number | undefined }, max: number): number | null {
  const chain = earlier.map(of).filter((c) => c.rise !== 0);
  if (chain.every((c) => c.rise > 0)) return standing(earlier, playerId, own, (e) => ({ ...of(e), cap: max }));
  if (chain.some((c) => c.from !== own)) return null;
  return chain.reduce((v, c) => Math.min(max, Math.max(0, v + c.rise)), own);
}

const signed = (n: number) => (n < 0 ? String(n) : `+${n}`);

/**
 * "SPD +1 (94 → 95), ACC +1 (95 → 96)" for one player of a fixed boost's use; a Mini Steroid / Special Bulk says how many of each first.
 * `others`: the member's waiting and applied uses, store and redeemed (undefined: couldn't be read). Never throws.
 */
export function boostText(row: QueueRow, playerId: string, others: readonly QueueRow[] | undefined, catalog: Catalog): string | null {
  try {
    if (!others || !isBoost(row, catalog)) return null;
    const { details } = row;
    const add = boostOf(row.itemKey, details, effectOfUse(row.itemKey, details, catalog)), lbs = poundsOf(row.itemKey, details, catalog);
    const codes = Object.keys(RATING_NAMES).filter((c) => add[c]);
    if (!codes.length && !lbs) return null;
    // a snapshot taken at Applied may already hold the use
    const own = row.before?.at === "use" ? row.before.players[playerId] : undefined;
    if (!own) return null;
    const earlier: EarlierUse[] = earlierRedeemed(row, others.filter((o) => o.discordUserId === row.discordUserId))
      .filter((o) => o.details.players?.some((p) => p.id === playerId))
      .map((o) => ({ itemKey: o.itemKey, details: o.details, before: o.before, cap: MAX_RATING }));
    // an earlier boost that doesn't say what it did (no choice recorded) leaves every number after it unknown
    if (earlier.some((e) => isBoost(e, catalog) && !Object.keys(riseOf(e.itemKey, e.details, playerId, catalog)).length && !poundsOf(e.itemKey, e.details, catalog))) return null;

    const out: string[] = [];
    if (lbs) {
      if (!own.wt) return null;
      const start = startOf(own.wt, earlier, playerId, (e) => ({ rise: poundsOf(e.itemKey, e.details, catalog), from: e.before?.players[playerId]?.wt }), Infinity);
      if (start == null) return null;
      out.push(`Weight ${signed(lbs)} lbs (${start} → ${start + lbs})`);
    }
    for (const code of codes) {
      const rating = own.r[code];
      if (typeof rating !== "number") return null;
      const start = startOf(rating, earlier, playerId, (e) => ({
        rise: riseOf(e.itemKey, e.details, playerId, catalog)[code] ?? 0,
        from: e.details.from?.[playerId]?.[code] ?? e.before?.players[playerId]?.r[code],
      }), MAX_RATING);
      if (start == null) return null;
      const after = Math.min(MAX_RATING, Math.max(0, start + add[code])), landed = after - start;
      const capped = add[code] > 0 && landed < add[code];
      out.push(`${code} ${add[code] > 0 ? signed(landed) : landed} (${start} → ${after})${capped ? ` (capped at ${MAX_RATING})` : ""}`);
    }
    const { units } = details;
    const many = units ? partsOf(row.itemKey, details, catalog).flatMap((p) => { const n = units[p.key as keyof typeof units] ?? 0; return n > 0 ? [`${n}× ${p.label}`] : []; }) : [];
    return `${many.length ? `${many.join(", ")}: ` : ""}${out.join(", ")}`;
  } catch { return null; }
}

/** The other uses the rows' numbers stack on: read only for the members with a fixed boost among them. Undefined (nothing to read, or the read
 *  failed, which is logged): the posts keep the plain effect. */
export async function othersFor(rows: readonly QueueRow[], catalog: Catalog, load: (discordIds: string[]) => Promise<QueueRow[]>): Promise<QueueRow[] | undefined> {
  const ids = [...new Set(rows.filter((r) => isBoost(r, catalog)).map((r) => r.discordUserId))];
  if (!ids.length) return undefined;
  try { return await load(ids); } catch (e) {
    console.error(`queue text: couldn't read the earlier uses, so the plain effect is shown: ${(e as Error).message}`);
    return undefined;
  }
}
