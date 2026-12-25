// What an admin takes back off in Madden to undo an applied use: the boost only, as the inverse of the use. "AWR -4 (82 → 78)",
// "Weight -10 lbs, SPD +1, STR -2", "Superstar → Star". Pure.
// Admins type these into Madden, so the before → after numbers are given only when certain, as with the use itself (store/boostText.ts):
//  - the use was applied and no sync has run since: the player stands where the use's own numbers left him;
//  - or a sync has confirmed it and the data is newer than that: today's synced value, minus what the use added.
// Anything else (another use on the player that may or may not be in the data, a cap, a missing value) gives the plain change: "AWR -4".
import type { Player } from "@/lib/league/types";
import { changesOf, isStacked, startsOf } from "@/lib/store/boostText";
import { DEV_STEPS, MAX_RATING, RATING_NAMES } from "@/lib/store/catalogDoc/codes";
import { itemLabel } from "@/lib/store/catalogDoc/lookup";
import type { Catalog } from "@/lib/store/catalogDoc/types";
import { DEV_NAMES, effectOfUse } from "@/lib/store/eligibility";
import type { QueueRow } from "@/lib/store/queueText";
import { snapOf } from "@/lib/store/verify";
import type { UndoLine } from "./rules";

/** The synced league data the undo is worked out against. null: couldn't be read (the plain change is shown). */
export type UndoData = { players: Player[]; pulledAt: string | null } | null;

const WEIGHT = "wt";
const time = (iso: string | null) => (iso ? Date.parse(iso) : NaN);
const signed = (n: number) => (n < 0 ? String(n) : `+${n}`);

/** The other uses on a player that change one of `keys` (all of them when `keys` is null): what could make a number wrong. */
function overlapping(use: QueueRow, playerId: string, others: readonly QueueRow[], keys: string[] | null, catalog: Catalog): QueueRow[] {
  return others.filter((o) => {
    if (o.messageId === use.messageId || o.status === "cancelled" || !o.details.players?.some((p) => p.id === playerId)) return false;
    if (!keys) return effectOfUse(o.itemKey, o.details, catalog)?.kind === "dev";
    const theirs = changesOf(o, playerId, catalog);
    return !theirs || keys.some((k) => theirs[k]);
  });
}

/** Where Madden stands for this use: "as-applied" (no sync since), "synced" (today's data holds it), or null (can't be told). */
function standing(use: QueueRow, others: readonly QueueRow[], data: NonNullable<UndoData>): "as-applied" | "synced" | null {
  const applied = time(use.appliedAt), pulled = time(data.pulledAt);
  if (use.needsReview || Number.isNaN(applied) || Number.isNaN(pulled)) return null;
  if (others.some((o) => o.status === "cancelling")) return null;
  if (use.verifyState === "waiting" && use.verifyChecks === 0 && pulled <= applied) {
    // another one applied or taken off after it has moved the player since
    return others.some((o) => (o.status === "applied" || o.status === "refunded") && !(time(o.appliedAt) <= applied)) ? null : "as-applied";
  }
  if (use.verifyState === "confirmed" && pulled > applied) {
    // every other change to him has to be in today's data too
    const unsure = others.some((o) => (o.status === "applied" && !(o.verifyState === "confirmed" && time(o.appliedAt) < pulled)) || (o.status === "refunded" && !(time(o.appliedAt) < pulled)));
    return unsure ? null : "synced";
  }
  return null;
}

/** Each rating (and the weight) before and after the undo, or null when any of them can't be told. */
function exact(use: QueueRow, playerId: string, change: Record<string, number>, keys: string[], others: readonly QueueRow[], data: NonNullable<UndoData>, catalog: Catalog): Record<string, [number, number]> | null {
  const about = overlapping(use, playerId, others, keys, catalog);
  const where = standing(use, about, data);
  if (!where) return null;
  const snap = use.before?.at === "use" ? use.before.players[playerId] : undefined;
  const player = data.players.find((p) => String(p.id) === playerId && !p.gone);
  const now = player ? snapOf(player) : null;
  const starts = where === "as-applied" ? startsOf(use, playerId, others, catalog) : null;
  const out: Record<string, [number, number]> = {};
  for (const key of keys) {
    const n = change[key], rating = key !== WEIGHT;
    if (where === "as-applied") {
      const start = starts?.[key];
      if (start === undefined) return null;
      // at the cap, the amount that landed depends on where he stood
      const after = rating ? Math.min(MAX_RATING, Math.max(0, start + n)) : start + n;
      out[key] = [after, start];
      continue;
    }
    const was = key === WEIGHT ? snap?.wt : snap?.r[key], is = key === WEIGHT ? now?.wt : now?.r[key];
    if (was === undefined || is === undefined) return null;
    if (rating && (was + n > MAX_RATING || was + n < 0)) return null;
    // still showing what the use did (a rise since from progression is kept: only the boost comes off)
    if (n > 0 ? is < was + n : is > was + n) return null;
    if (rating && n > 0 && is >= MAX_RATING && is !== was + n) return null;
    const to = is - n;
    if (rating && (to > MAX_RATING || to < 0)) return null;
    out[key] = [is, to];
  }
  return out;
}

/** A dev upgrade taken back: "Superstar → Star" when certain. */
function devUndo(use: QueueRow, playerId: string, from: readonly (typeof DEV_STEPS)[number][], others: readonly QueueRow[] | undefined, data: UndoData, catalog: Catalog): string {
  const plain = "Dev: one step down";
  const snap = use.before?.at === "use" ? use.before.players[playerId] : undefined;
  const was = from.length === 1 ? DEV_STEPS.indexOf(from[0]) : snap && from.some((s) => DEV_STEPS.indexOf(s) === snap.dev) ? snap.dev : null;
  if (was == null || was < 0 || !others || !data) return plain;
  const where = standing(use, overlapping(use, playerId, others, null, catalog), data);
  if (!where) return plain;
  if (where === "synced" && data.players.find((p) => String(p.id) === playerId && !p.gone)?.dev !== was + 1) return plain;
  return DEV_NAMES[was] && DEV_NAMES[was + 1] ? `${DEV_NAMES[was + 1]} → ${DEV_NAMES[was]}` : plain;
}

/** What to undo for each player of an applied use. `others`: the league's uses, refunded ones included (undefined: couldn't be read). Never throws. */
export function undoLines(use: QueueRow, others: readonly QueueRow[] | undefined, data: UndoData, catalog: Catalog): UndoLine[] {
  return (use.details.players || []).map((p): UndoLine => {
    const who = { name: p.name, position: p.position };
    const fallback = `Undo ${itemLabel(catalog, use.itemKey, use.rawName)}`;
    try {
      const effect = effectOfUse(use.itemKey, use.details, catalog);
      if (effect?.kind === "dev") return { ...who, todo: devUndo(use, p.id, effect.from, others, data, catalog) };
      if (!isStacked(use, catalog)) return { ...who, todo: effect?.kind === "manual" ? `Undo: ${effect.text}` : fallback };
      const change = changesOf(use, p.id, catalog);
      const keys = change ? [WEIGHT, ...Object.keys(RATING_NAMES)].filter((k) => change[k]) : [];
      if (!change || !keys.length) return { ...who, todo: fallback };
      const numbers = others && data ? exact(use, p.id, change, keys, others, data, catalog) : null;
      const todo = keys.map((k) => {
        const head = k === WEIGHT ? `Weight ${signed(-change[k])} lbs` : `${k} ${signed(numbers ? numbers[k][1] - numbers[k][0] : -change[k])}`;
        return numbers ? `${head} (${numbers[k][0]} → ${numbers[k][1]})` : head;
      }).join(", ");
      const snap = use.before?.players[p.id];
      const nearCap = !numbers && keys.some((k) => k !== WEIGHT && change[k] > 0 && (snap?.r[k] ?? 0) + change[k] > MAX_RATING);
      return { ...who, todo, ...(nearCap ? { note: `It reached the ${MAX_RATING} cap: take off only what it added.` } : {}) };
    } catch (e) {
      console.error(`refunds: couldn't word the undo of use ${use.requestId}: ${(e as Error).message}`);
      return { ...who, todo: fallback };
    }
  });
}
