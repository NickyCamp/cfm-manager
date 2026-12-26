// What an admin has to do for a use waiting in the store queue (Nick, 2026-12-16, store rebuild phase 5): one plain view of a store_uses
// row that the admin page, the member's "Your uses" list and the #store-queue post all read, so they can't disagree. Pure.
import { boostText } from "./boostText";
import { DEFAULT_CATALOG } from "./catalogDoc/defaults";
import { byKey, choiceShort, chosen, itemLabel } from "./catalogDoc/lookup";
import { DEV_STEPS } from "./catalogDoc/codes";
import type { Catalog } from "./catalogDoc/types";
import type { Snapshot, VerifyInfo, VerifyState } from "./verify";
import { DEV_NAMES, effectOfUse, type UseDetails } from "./eligibility";

/** "refunded": it was applied, then undone in Madden at the member's request (lib/refunds). It counts as no use anywhere. */
export type UseStatus = "pending" | "applied" | "cancelling" | "cancelled" | "refunded";

/** The part of a store_uses row the queue shows (camelCased). */
export type QueueRow = {
  messageId: string;
  /** What the member and the admins call it: the message id without "site:". */
  requestId: string;
  discordUserId: string;
  itemKey: string;
  rawName: string;
  /** A redeemed item's use: the grant it came off (redemption_uses.grant_key). Absent on store rows. */
  grantKey?: string;
  carried: boolean;
  usedAt: string;
  details: UseDetails;
  status: UseStatus;
  needsReview: boolean;
  reviewNote: string | null;
  appliedBy: string | null;
  appliedAt: string | null;
  queueMessageId: string | null;
  /** The #store-completed post (migration 0021). */
  completedMessageId: string | null;
  /** The players before the use was applied (verify.ts), for the check against the synced ratings. */
  before: Snapshot | null;
  /** Was it seen in Madden? null: not applied yet (or applied before checks existed). */
  verifyState: VerifyState | null;
  verifyChecks: number;
  /** The sync (its time) the last check read. */
  verifySyncAt: string | null;
  verifiedAt: string | null;
  verifyNote: string | null;
  /** false: no season rating cap applied to it (a redeemed item in a league with no season calendar, redemptions/cron.ts). Absent: it did. */
  ratingCapped?: boolean;
};

const plus = (n: number) => (n > 0 ? `+${n}` : String(n));

/** What to do for one player in the item's plain effect, e.g. "AWR +4, MCV +3", "Star → Superstar", "+1 THP". "Before → after" numbers
 *  are boostText's alone: the rating saved with an OTA (details.from) still counts a use cancelled since, so it isn't shown. */
export function todoFor(itemKey: string, d: UseDetails, playerId: string, catalog: Catalog = DEFAULT_CATALOG): string {
  // what the item did when it was used, not what it does now
  const effect = effectOfUse(itemKey, d, catalog);
  if (effect?.kind === "dev") return `Dev: ${devWords(effect.from)}`;
  const add = d.add?.[playerId];
  if (add) {
    const parts = Object.entries(add).filter(([, v]) => Number.isFinite(v) && v !== 0).map(([k, v]) => `${k} ${plus(v)}`);
    return parts.length ? parts.join(", ") : "no points";
  }
  if (effect?.kind === "fixed") {
    const choice = chosen(effect, d.choice);
    return `${itemLabel(catalog, itemKey)}: ${choice ? choiceShort(choice) : "choice not recorded"}`;
  }
  // an original item done as written is known by its name; one an admin made says what to do
  if (effect?.kind === "manual" && !byKey(catalog, itemKey)?.builtin) return effect.text;
  return "";
}

/** "Star → Superstar"; an upgrade with several starting traits: "one step up (from Normal or Star)". */
export function devWords(from: readonly (typeof DEV_STEPS)[number][]): string {
  const at = from.map((s) => DEV_STEPS.indexOf(s));
  return at.length === 1 ? `${DEV_NAMES[at[0]] ?? "?"} → ${DEV_NAMES[at[0] + 1] ?? "?"}` : `one step up (from ${at.map((n) => DEV_NAMES[n]).join(" or ")})`;
}

export type QueueView = {
  requestId: string;
  discordUserId: string;
  /** The saved display name, else the Discord id. */
  member: string;
  team: string | null;
  itemKey: string;
  item: string;
  carried: boolean;
  /** `note`: the earlier uses the exact numbers count on (boostText.ts), one sentence per line. `warning`: check Madden before applying. */
  players: { name: string; position: string; todo: string; note?: string; warning?: string }[];
  note: string | null;
  usedAt: string;
  status: UseStatus;
  needsReview: boolean;
  /** Why it needs an admin first (flagged rows). */
  reviewNote: string | null;
  /** Who handled it (a Discord id, or a site user id) and when. */
  by: string | null;
  at: string | null;
  /** The reason given when it was cancelled. */
  reason: string | null;
  /** Cancelled by an admin who settled a cancel that wasn't confirmed, by hand (the item may or may not have gone back through the store). */
  byHand: boolean;
  /** Cancel may be offered: pending, not flagged now, and never flagged before. */
  cancellable: boolean;
  /** Pending and unflagged now, but flagged earlier (an admin settled it): Applied only, the item has to be given back by hand. */
  flaggedBefore: boolean;
  /** Where the check against Madden stands (verify.ts verifyLine words it). */
  verify: VerifyInfo;
  verifyNote: string | null;
};

export const CANCELLED_PREFIX = "cancelled";
/** What the note of a cancel an admin settled by hand starts with ("Mark resolved" on a 'cancelling' use). It isn't "cancelled: <reason>", so it never reads as a reason. */
export const CANCEL_BY_HAND = "cancelled, settled by hand";
export const settledByHand = (row: Pick<QueueRow, "status" | "reviewNote">): boolean => row.status === "cancelled" && Boolean(row.reviewNote?.startsWith(CANCEL_BY_HAND));
/** Was this use ever flagged for an admin? Its note stays after "Mark resolved" (a clean use never has one). Such a use can't be cancelled from the queue:
 *  nobody can say what happened to the member's inventory, so the item is given back by hand. (Same idea as refunds refusing flagged purchases.) */
export const wasFlagged = (row: Pick<QueueRow, "reviewNote">): boolean => Boolean(row.reviewNote && row.reviewNote.trim());
/** Can Cancel be offered for this use? */
export const canCancel = (row: Pick<QueueRow, "status" | "needsReview" | "reviewNote">): boolean => row.status === "pending" && !row.needsReview && !wasFlagged(row);
/** The reason inside a cancelled use's review note ("cancelled: <reason>"), or null. */
export function reasonOf(row: Pick<QueueRow, "status" | "reviewNote">): string | null {
  if (row.status !== "cancelled" || !row.reviewNote) return null;
  const m = /^cancelled(?::\s*([\s\S]*))?$/.exec(row.reviewNote.trim());
  return m?.[1]?.trim() ? m[1].trim() : null;
}

export type ViewOpts = {
  names?: Record<string, string>;
  /** The team of a player id, for rows saved without one. */
  teamOfPlayer?: (playerId: string) => string | undefined;
  /** The league's catalog, for item names (and what a use with nothing stored does). */
  catalog?: Catalog;
  /** The league's uses that aren't cancelled, store and redeemed: what the exact numbers depend on (boostText.ts). Left out:
   *  its plain effect is shown. */
  others?: readonly QueueRow[];
};

/** A waiting use whose synced rating already reads as boosted (follow.ts): its numbers were left as they were. Undefined: nothing to warn of. */
function looksWarning(row: QueueRow, playerId: string): string | undefined {
  if (row.status !== "pending") return undefined;
  // sorted: the database doesn't keep the order they were saved in, and the same warning must read the same
  const seen = Object.entries(row.before?.looks?.[playerId] ?? {}).sort(([a], [b]) => a.localeCompare(b)).map(([key, v]) => (key === "wt" ? `weight ${v} lbs` : `${key} ${v}`));
  return seen.length ? `Check Madden before applying: a sync read ${seen.join(", ")}, which looks already boosted. These numbers were not updated.` : undefined;
}

export function viewOf(row: QueueRow, o: ViewOpts = {}): QueueView {
  const d = row.details || { players: [] };
  const players = (d.players || []).map((p) => {
    const warning = looksWarning(row, p.id);
    return { name: p.name, position: p.position, ...(boostText(row, p.id, o.others, o.catalog ?? DEFAULT_CATALOG) ?? { todo: todoFor(row.itemKey, d, p.id, o.catalog) }), ...(warning ? { warning } : {}) };
  });
  const team = d.team || (d.players || []).map((p) => o.teamOfPlayer?.(p.id)).find(Boolean) || null;
  return {
    requestId: row.requestId, discordUserId: row.discordUserId, member: o.names?.[row.discordUserId] || row.discordUserId,
    team, itemKey: row.itemKey, item: itemLabel(o.catalog ?? DEFAULT_CATALOG, row.itemKey, row.rawName), carried: row.carried,
    players, note: d.note?.trim() || null, usedAt: row.usedAt, status: row.status, needsReview: row.needsReview,
    reviewNote: row.needsReview ? row.reviewNote : null, by: row.appliedBy, at: row.appliedAt, reason: reasonOf(row),
    byHand: settledByHand(row), cancellable: canCancel(row), flaggedBefore: row.status === "pending" && !row.needsReview && wasFlagged(row),
    verify: { state: row.verifyState, checks: row.verifyChecks, syncAt: row.verifySyncAt, note: row.verifyNote }, verifyNote: row.verifyNote,
  };
}

/** The member's own words for where their use stands. */
export function memberStatus(v: Pick<QueueView, "status" | "needsReview" | "reason"> & { verify?: { state: string | null } }): string {
  if (v.status === "applied") return v.verify?.state === "confirmed" ? "Applied, confirmed in Madden" : "Applied";
  if (v.status === "cancelled") return v.reason ? `Cancelled: ${v.reason}` : "Cancelled";
  if (v.status === "refunded") return "Refunded";
  if (v.status === "cancelling" || v.needsReview) return "Needs an admin to check it";
  return "Waiting for an admin";
}

/** The request id as the member and admins quote it: whatever follows "site:". */
export const requestIdOf = (messageId: string): string => messageId.replace(/^(?:site|grant):/, "");
