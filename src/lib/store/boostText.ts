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
 * How an earlier use stands to `use`'s snapshot: "held" (already in it), "add" (goes on top of it), null (can't be told). One answer for all the
 * earlier use changes, ratings and weight: it was done or it wasn't, so values that say both say nothing.
 */
function standsAs(use: QueueRow, o: QueueRow, playerId: string, change: Record<string, number>): "held" | "add" | null {
  if (o.status === "pending" ? o.needsReview : o.status !== "applied" || (o.verifyState !== "waiting" && o.verifyState !== "confirmed")) return null;
  // seen in Madden by a sync before this use's snapshot: it holds it, whatever has moved since (progression, regression). A sync only
  // moments before the use may not be in the snapshot yet, so then the values below decide
  if (o.status === "applied" && o.verifyState === "confirmed" && time(o.verifySyncAt) + SNAPSHOT_LAG_MS <= time(use.usedAt)) return "held";
  let same = true, done = true;
  for (const [key, rise] of Object.entries(change)) {
    const base = snapshotValue(o, playerId, key), now = snapshotValue(use, playerId, key);
    if (base === undefined || now === undefined) return null;
    same &&= base === now;
    done &&= bounded(key, ((key === WEIGHT ? undefined : o.details.from?.[playerId]?.[key]) ?? base) + rise) === now;
  }
  if (same) {
    // made on the same synced values, so not in this snapshot: it goes on top. Not when a sync before the snapshot already failed to show it
    // (after more than one check, when the first was can't be told)
    if (o.status === "applied" && o.verifyState === "waiting" && o.verifyChecks > 0 && (o.verifyChecks > 1 || time(o.verifySyncAt) + SNAPSHOT_LAG_MS <= time(use.usedAt))) return null;
    // an applied use's record needs the earlier one to have been applied first
    return use.status === "applied" && !appliedBy(o, use.appliedAt) ? null : "add";
  }
  // applied before this use was made, and the snapshot is exactly what it leaves: synced, not yet checked
  return done && appliedBy(o, use.usedAt) ? "held" : null;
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
    const keys = [WEIGHT, ...Object.keys(RATING_NAMES)].filter((k) => change[k]);
    /** What goes on top of the snapshot, in the order made. */
    const onTop: Record<string, number>[] = [];
    for (const x of rest) {
      const theirs = x.change ?? {};
      if (!keys.some((k) => theirs[k])) continue;
      if (inOrder(x.o, row) > 0) {
        // a later one done in Madden ahead of this one: the player no longer stands where this use's numbers say
        if (x.o.status === "applied" && (row.status === "pending" || !(time(x.o.appliedAt) >= time(row.appliedAt)))) return null;
        continue;
      }
      const how = standsAs(row, x.o, playerId, theirs);
      if (!how) return null;
      if (how === "add") onTop.push(theirs);
    }

    const out: string[] = [];
    for (const key of keys) {
      const n = change[key], own = snapshotValue(row, playerId, key);
      if (own === undefined) return null;
      const start = onTop.reduce((v, c) => bounded(key, v + (c[key] ?? 0)), own);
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
