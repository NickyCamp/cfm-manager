// The exact edits a use that changes numbers asks an admin to make, before → after: OTA points and the fixed boosts (Steroid, Bulking
// Diet, Mini Steroid / Special Bulk, a custom one): "SPD +1 (94 → 95)". Pure. An admin types these into Madden, so they are given only when certain: the use's own snapshot (taken when it was
// used), plus the other uses on the player that are certainly not in it yet. Anything that can't be told gives null, and the post keeps the
// item's plain effect (an OTA: "AWR +4"). The check against Madden takes the same starting values when they are certain (startsOf); its own
// "at least" floor for the rest (verify.ts) is not a total and isn't used here.
import { MINI_STEROID, SPECIAL_BULK } from "../redemptions/specials";
import { MAX_RATING, RATING_NAMES } from "./catalogDoc/codes";
import { andWords, chosen, itemLabel } from "./catalogDoc/lookup";
import type { Catalog } from "./catalogDoc/types";
import { cleanAdd, effectOfUse, type UseDetails } from "./eligibility";
import type { QueueRow } from "./queueText";
import { readAt, riseOf } from "./verify";

/** Is this use a fixed boost (so its numbers need the other uses)? */
export function isBoost(row: Pick<QueueRow, "itemKey" | "details">, catalog: Catalog): boolean {
  return Boolean(row.details.units) || effectOfUse(row.itemKey, row.details, catalog)?.kind === "fixed";
}

/** Does this use change numbers that stack (OTA points or a fixed boost), so its "before → after" needs the other uses? */
export function isStacked(row: Pick<QueueRow, "itemKey" | "details">, catalog: Catalog): boolean {
  return isBoost(row, catalog) || effectOfUse(row.itemKey, row.details, catalog)?.kind === "points";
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
export function changesOf(use: QueueRow, playerId: string, catalog: Catalog): Record<string, number> | null {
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
/** The order uses were made in. */
export const inOrder = (a: QueueRow, b: QueueRow) => time(a.usedAt) - time(b.usedAt) || a.messageId.localeCompare(b.messageId);
/** A rating kept within 0 to the highest there is (the weight isn't). */
export const bounded = (key: string, v: number) => (key === WEIGHT ? v : Math.min(MAX_RATING, Math.max(0, v)));
/** Is `a` known to have been applied no later than `b`? */
const appliedBy = (a: QueueRow, b: string | null) => a.status === "applied" && time(a.appliedAt) <= time(b);

/**
 * How an earlier use stands to `use`'s snapshot: "held" (already in it), "add" (goes on top of it), null (can't be told). One answer for all the
 * earlier use changes, ratings and weight.
 */
function standsAs(use: QueueRow, o: QueueRow, playerId: string, change: Record<string, number>): "held" | "add" | null {
  if (o.status === "pending" ? o.needsReview : o.status !== "applied" || (o.verifyState !== "waiting" && o.verifyState !== "confirmed")) return null;
  if (o.status === "applied" && o.verifyState === "confirmed") {
    if (!o.verifiedAt) return null;
    // held only when a check had read it in Madden before this use's snapshot (whatever has moved since: progression, regression). Values
    // never show it: another use's rise reads the same. Not verifySyncAt: that is stamped after the upload, so it can be older than the data
    if (time(o.verifiedAt) + SNAPSHOT_LAG_MS <= time(use.usedAt)) return "held";
    // on top only when the sync that showed it is after this use; otherwise it may or may not be in the snapshot
    if (!(time(o.verifySyncAt) > time(use.usedAt))) return null;
  } else if (o.status === "applied" && o.verifyChecks > 0) return null; // a sync looked for it and didn't show it
  // it goes on top when both were made on the same synced values: waiting, not looked for yet, or first seen by a sync after this use
  const moved = Object.keys(change).some((key) => {
    const base = snapshotValue(o, playerId, key);
    return base === undefined || base !== snapshotValue(use, playerId, key);
  });
  // an applied use's record needs the earlier one to have been applied first
  return moved || (use.status === "applied" && !appliedBy(o, use.appliedAt)) ? null : "add";
}

const signed = (n: number) => (n < 0 ? String(n) : `+${n}`);

/** One rating (or the weight) a use changes for a player: by how much, from what and to what. */
type Step = { key: string; n: number; start: number; after: number };

/** What a waiting use's numbers count on that the synced data doesn't show yet, so the admin does things in order. Nothing: undefined. */
function noteOf(row: QueueRow, onTop: readonly { o: QueueRow }[], catalog: Catalog): string | undefined {
  if (row.status !== "pending") return undefined;
  const names = (list: QueueRow[]) => andWords(list.map((o) => `${itemLabel(catalog, o.itemKey, o.rawName)} (request id ${o.requestId.slice(0, 8)}…)`));
  const waiting = onTop.map((x) => x.o).filter((o) => o.status === "pending");
  // applied, and no sync has looked for it: never to be applied again
  const unseen = onTop.map((x) => x.o).filter((o) => o.status === "applied" && o.verifyState === "waiting");
  const lines = [
    ...(waiting.length ? [`Includes ${names(waiting)} waiting before it: apply ${waiting.length === 1 ? "that one" : "those"} first.`] : []),
    ...(unseen.length ? [`Includes ${names(unseen)} applied before it, not in a sync yet.`] : []),
  ];
  return lines.join("\n") || undefined;
}

/** The certain numbers of one player of a use, and the earlier uses they count on. null: they can't be told. Throws on a row it can't read. */
function stackOf(row: QueueRow, playerId: string, others: readonly QueueRow[] | undefined, catalog: Catalog): { steps: Step[]; onTop: { o: QueueRow }[] } | null {
  // nothing is typed in for a cancelled use (or one whose cancel isn't confirmed)
  if (!others || !isStacked(row, catalog) || (row.status !== "pending" && row.status !== "applied")) return null;
  // never seen in Madden: the numbers from when it was used may be long out of date
  if (row.verifyState === "not_matched") return null;
  const change = changesOf(row, playerId, catalog);
  if (!change) return null;
  const theirsOf = others.filter((o) => o.messageId !== row.messageId && o.status !== "cancelled" && o.details.players?.some((p) => p.id === playerId));
  // a refunded one was taken back off in Madden (when: its appliedAt). Unless this use's values were synced after that, they may still hold it
  const pulled = time(row.before?.at === "use" ? readAt(row.before, playerId) ?? null : null);
  for (const o of theirsOf) {
    if (o.status !== "refunded" || pulled > time(o.appliedAt)) continue;
    const gone = changesOf(o, playerId, catalog);
    if (!gone || Object.keys(gone).some((k) => change[k])) return null;
  }
  const rest = theirsOf.filter((o) => o.status !== "refunded").sort(inOrder).map((o) => ({ o, change: changesOf(o, playerId, catalog) }));
  // an earlier boost that doesn't say what it did leaves every number after it unknown
  if (rest.some((x) => !x.change && inOrder(x.o, row) < 0)) return null;
  const keys = [WEIGHT, ...Object.keys(RATING_NAMES)].filter((k) => change[k]);
  // a change with no rating behind its code, or no number, would be left out of the line
  if (Object.keys(change).some((k) => !keys.includes(k))) return null;
  /** What goes on top of the snapshot, in the order made. */
  const onTop: { o: QueueRow; change: Record<string, number> }[] = [];
  for (const x of rest) {
    const theirs = x.change ?? {};
    if (!keys.some((k) => theirs[k])) continue;
    // this one's values were read again (follow.ts) after that one was applied, and a check has seen it: it is in them, whichever came first
    const read = row.before?.players[playerId]?.read;
    if (read && x.o.status === "applied" && x.o.verifyState === "confirmed" && time(x.o.appliedAt) < time(read)) continue;
    if (inOrder(x.o, row) > 0) {
      // a later one done in Madden ahead of this one: the player no longer stands where this use's numbers say
      if (x.o.status === "applied" && (row.status === "pending" || !(time(x.o.appliedAt) >= time(row.appliedAt)))) return null;
      continue;
    }
    const how = standsAs(row, x.o, playerId, theirs);
    if (!how) return null;
    if (how === "add") onTop.push({ o: x.o, change: theirs });
  }

  const steps: Step[] = [];
  for (const key of keys) {
    const own = snapshotValue(row, playerId, key);
    if (own === undefined) return null;
    const start = onTop.reduce((v, x) => bounded(key, v + (x.change[key] ?? 0)), own);
    steps.push({ key, n: change[key], start, after: bounded(key, start + change[key]) });
  }
  return steps.length ? { steps, onTop } : null;
}

/** Where each rating a use changes (and the weight, "wt") stands before it, when certain: what boostText's numbers start from, for the check
 *  against Madden. null: can't be told. Never throws. */
export function startsOf(row: QueueRow, playerId: string, others: readonly QueueRow[] | undefined, catalog: Catalog): Record<string, number> | null {
  try {
    const stack = stackOf(row, playerId, others, catalog);
    return stack && Object.fromEntries(stack.steps.map((s) => [s.key, s.start]));
  } catch (e) {
    console.error(`store verify: couldn't work out use ${row.requestId}'s starting ratings: ${(e as Error).message}`);
    return null;
  }
}

/**
 * "SPD +1 (94 → 95), ACC +1 (95 → 96)" for one player of an OTA's or a fixed boost's use (`todo`; a Mini Steroid / Special Bulk says how
 * many of each first), and `note`: the earlier uses those numbers count on. null: the plain effect is to be shown.
 * `others`: the league's uses that aren't cancelled, store and redeemed (undefined: couldn't be read). Never throws.
 */
export function boostText(row: QueueRow, playerId: string, others: readonly QueueRow[] | undefined, catalog: Catalog): { todo: string; note?: string } | null {
  try {
    const stack = stackOf(row, playerId, others, catalog);
    if (!stack) return null;
    const { steps, onTop } = stack;
    const out = steps.map(({ key, n, start, after }) => {
      const landed = after - start;
      if (key === WEIGHT) return `Weight ${signed(n)} lbs (${start} → ${after})`;
      return `${key} ${n > 0 ? signed(landed) : landed} (${start} → ${after})${n > 0 && landed < n ? ` (capped at ${MAX_RATING})` : ""}`;
    });
    const { units } = row.details;
    const many = units ? partsOf(row.itemKey, row.details, catalog).flatMap((p) => { const n = units[p.key as keyof typeof units] ?? 0; return n > 0 ? [`${n}× ${p.label}`] : []; }) : [];
    const note = noteOf(row, onTop, catalog);
    return { todo: `${many.length ? `${many.join(", ")}: ` : ""}${out.join(", ")}`, ...(note ? { note } : {}) };
  } catch (e) {
    console.error(`queue text: couldn't word use ${row.requestId}, so the plain effect is shown: ${(e as Error).message}`);
    return null;
  }
}

/** The other uses the rows' numbers depend on: read only when there is an OTA or a fixed boost among them. Undefined (nothing to read, or the read
 *  failed, which is logged): the posts keep the plain effect. */
export async function othersFor(rows: readonly QueueRow[], catalog: Catalog, load: () => Promise<QueueRow[]>): Promise<QueueRow[] | undefined> {
  if (!rows.some((r) => isStacked(r, catalog))) return undefined;
  try { return await load(); } catch (e) {
    console.error(`queue text: couldn't read the other uses, so the plain effect is shown: ${(e as Error).message}`);
    return undefined;
  }
}
