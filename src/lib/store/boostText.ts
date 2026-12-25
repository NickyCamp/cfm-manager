// The exact edits a fixed boost (Steroid, Bulking Diet, Mini Steroid / Special Bulk, a custom one) asks an admin to make, before → after:
// "SPD +1 (94 → 95)". Pure. An admin types these into Madden, so they are given only when certain: the use's own snapshot (taken when it was
// used), plus the other uses on the player that are certainly not in it yet. Anything that can't be told gives null, and the post keeps the
// item's plain effect. The check against Madden's "at least" floor (verify.ts) is not a total and isn't used here.
import { MINI_STEROID, SPECIAL_BULK } from "../redemptions/specials";
import { MAX_RATING, RATING_NAMES } from "./catalogDoc/codes";
import { chosen } from "./catalogDoc/lookup";
import type { Catalog } from "./catalogDoc/types";
import { cleanAdd, effectOfUse, type UseDetails } from "./eligibility";
import type { QueueRow } from "./queueText";
import { riseOf } from "./verify";

/** Is this use a fixed boost (so its numbers need the other uses)? */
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

/** The weight's key among a player's changes (no rating code is spelled like it). */
const WEIGHT = "wt";

/** What a use changes for one player: each rating by code, and the weight. null: a boost that doesn't say (no choice recorded). */
function changesOf(use: QueueRow, playerId: string, catalog: Catalog): Record<string, number> | null {
  const out = cleanAdd(riseOf(use.itemKey, use.details, playerId, catalog));
  const lbs = poundsOf(use.itemKey, use.details, catalog);
  if (lbs) out[WEIGHT] = lbs;
  return !Object.keys(out).length && isBoost(use, catalog) ? null : out;
}

/** A player's synced value when the use was made (nothing from a snapshot taken at Applied, which may already hold it). */
function snapshotValue(use: QueueRow, playerId: string, key: string): number | undefined {
  const snap = use.before?.at === "use" ? use.before.players[playerId] : undefined;
  return key === WEIGHT ? snap?.wt : snap?.r[key];
}

/** A snapshot can be read from league data this much older than the use: the site keeps it in memory (a minute, twice over). */
const SNAPSHOT_LAG_MS = 5 * 60_000;
const time = (iso: string | null) => (iso ? Date.parse(iso) : NaN);
const inOrder = (a: QueueRow, b: QueueRow) => time(a.usedAt) - time(b.usedAt) || a.messageId.localeCompare(b.messageId);
const bounded = (key: string, v: number) => (key === WEIGHT ? v : Math.min(MAX_RATING, Math.max(0, v)));
/** Is `a` known to have been applied no later than `b`? */
const appliedBy = (a: QueueRow, b: string | null) => a.status === "applied" && time(a.appliedAt) <= time(b);

/**
 * Where `key` stands when `use` is applied: its own snapshot value, plus every other use on the player that goes before it and is certainly not
 * in that value. null: not certain. `others`: the other uses on the player that aren't cancelled, in the order made, with what each changes.
 */
function startOf(use: QueueRow, playerId: string, key: string, own: number, others: readonly { o: QueueRow; change: Record<string, number> }[]): number | null {
  let value = own;
  for (const { o, change } of others) {
    const rise = change[key];
    if (!rise) continue;
    if (inOrder(o, use) > 0) {
      // a later one done in Madden ahead of this one: the player no longer stands where this use's numbers say
      if (o.status === "applied" && (use.status === "pending" || !(time(o.appliedAt) >= time(use.appliedAt)))) return null;
      continue;
    }
    if (o.status === "pending" ? o.needsReview : o.status !== "applied" || (o.verifyState !== "waiting" && o.verifyState !== "confirmed")) return null;
    const base = snapshotValue(o, playerId, key);
    if (base === undefined) return null;
    const result = bounded(key, ((key === WEIGHT ? undefined : o.details.from?.[playerId]?.[key]) ?? base) + rise);
    // seen in Madden by a sync before this use's snapshot: `own` holds it, whatever has moved it since (progression, regression). A sync
    // only moments before the use may not be in the snapshot yet, so then the values below decide
    if (o.status === "applied" && o.verifyState === "confirmed" && time(o.verifySyncAt) + SNAPSHOT_LAG_MS <= time(use.usedAt)) continue;
    if (base === own) {
      // made on the same synced value, so not in `own`: it goes on top. An applied use's record needs it to have been applied first
      if (use.status === "applied" && !appliedBy(o, use.appliedAt)) return null;
      value = bounded(key, value + rise);
      continue;
    }
    // applied before this use was made, and `own` is exactly what it leaves: synced, not yet checked
    if (appliedBy(o, use.usedAt) && result === own) continue;
    return null;
  }
  return value;
}

const signed = (n: number) => (n < 0 ? String(n) : `+${n}`);

/**
 * "SPD +1 (94 → 95), ACC +1 (95 → 96)" for one player of a fixed boost's use; a Mini Steroid / Special Bulk says how many of each first.
 * `others`: the league's uses that aren't cancelled, store and redeemed (undefined: couldn't be read). Never throws.
 */
export function boostText(row: QueueRow, playerId: string, others: readonly QueueRow[] | undefined, catalog: Catalog): string | null {
  try {
    // nothing is typed in for a cancelled use (or one whose cancel isn't confirmed)
    if (!others || !isBoost(row, catalog) || (row.status !== "pending" && row.status !== "applied")) return null;
    const change = changesOf(row, playerId, catalog);
    if (!change) return null;
    const rest = others
      .filter((o) => o.messageId !== row.messageId && o.status !== "cancelled" && o.details.players?.some((p) => p.id === playerId))
      .sort(inOrder)
      .map((o) => ({ o, change: changesOf(o, playerId, catalog) }));
    // an earlier boost that doesn't say what it did leaves every number after it unknown
    if (rest.some((x) => !x.change && inOrder(x.o, row) < 0)) return null;
    const known = rest.map((x) => ({ o: x.o, change: x.change ?? {} }));

    const out: string[] = [];
    for (const key of [WEIGHT, ...Object.keys(RATING_NAMES)]) {
      const n = change[key];
      if (!n) continue;
      const own = snapshotValue(row, playerId, key);
      if (own === undefined) return null;
      const start = startOf(row, playerId, key, own, known);
      if (start === null) return null;
      const after = bounded(key, start + n), landed = after - start;
      if (key === WEIGHT) out.push(`Weight ${signed(n)} lbs (${start} → ${after})`);
      else out.push(`${key} ${n > 0 ? signed(landed) : landed} (${start} → ${after})${n > 0 && landed < n ? ` (capped at ${MAX_RATING})` : ""}`);
    }
    if (!out.length) return null;
    const { units } = row.details;
    const many = units ? partsOf(row.itemKey, row.details, catalog).flatMap((p) => { const n = units[p.key as keyof typeof units] ?? 0; return n > 0 ? [`${n}× ${p.label}`] : []; }) : [];
    return `${many.length ? `${many.join(", ")}: ` : ""}${out.join(", ")}`;
  } catch (e) {
    console.error(`queue text: couldn't word use ${row.requestId}, so the plain effect is shown: ${(e as Error).message}`);
    return null;
  }
}

/** The other uses the rows' numbers depend on: read only when there is a fixed boost among them. Undefined (nothing to read, or the read
 *  failed, which is logged): the posts keep the plain effect. */
export async function othersFor(rows: readonly QueueRow[], catalog: Catalog, load: () => Promise<QueueRow[]>): Promise<QueueRow[] | undefined> {
  if (!rows.some((r) => isBoost(r, catalog))) return undefined;
  try { return await load(); } catch (e) {
    console.error(`queue text: couldn't read the other uses, so the plain effect is shown: ${(e as Error).message}`);
    return undefined;
  }
}
