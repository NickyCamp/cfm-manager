// What an admin has to do for a use waiting in the store queue (Nick, 2026-12-16, store rebuild phase 5): one plain view of a store_uses
// row that the admin page, the member's "Your uses" list and the #store-queue post all read, so they can't disagree. Pure.
import { ITEM_BY_KEY } from "./items";
import type { Snapshot, VerifyInfo, VerifyState } from "./verify";
import { BULKING_EFFECT, DEV_NAMES, DEV_RULES, STEROID_SHORT, type UseDetails } from "./eligibility";

export type UseStatus = "pending" | "applied" | "cancelling" | "cancelled";

/** The part of a store_uses row the queue shows (camelCased). */
export type QueueRow = {
  messageId: string;
  /** What the member and the admins call it: the message id without "site:". */
  requestId: string;
  discordUserId: string;
  itemKey: string;
  rawName: string;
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
  /** Redeemed items only: did the event's rating caps apply when it was used? Absent (a store use): they did. */
  ratingCapped?: boolean;
};

const plus = (n: number) => (n > 0 ? `+${n}` : String(n));

/** What to do for one player, e.g. "AWR +4 (78 → 82), MCV +3", "Star → Superstar", "+1 THP". */
export function todoFor(itemKey: string, d: UseDetails, playerId: string): string {
  const rule = DEV_RULES[itemKey];
  if (rule) return `Dev: ${DEV_NAMES[rule.from] ?? "?"} → ${DEV_NAMES[rule.to] ?? "?"}`;
  const add = d.add?.[playerId];
  if (add) {
    const from = d.from?.[playerId];
    const parts = Object.entries(add).filter(([, v]) => Number.isFinite(v) && v !== 0).map(([k, v]) => {
      const before = from?.[k];
      return typeof before === "number" ? `${k} ${plus(v)} (${before} → ${before + v})` : `${k} ${plus(v)}`;
    });
    return parts.length ? parts.join(", ") : "no points";
  }
  if (itemKey === "bulking") return `Bulking Diet: ${BULKING_EFFECT}`;
  if (itemKey === "steroid") return `Steroid: ${d.choice && Object.hasOwn(STEROID_SHORT, d.choice) ? STEROID_SHORT[d.choice] : "choice not recorded"}`;
  return "";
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
  players: { name: string; position: string; todo: string }[];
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
};

export function viewOf(row: QueueRow, o: ViewOpts = {}): QueueView {
  const d = row.details || { players: [] };
  const players = (d.players || []).map((p) => ({ name: p.name, position: p.position, todo: todoFor(row.itemKey, d, p.id) }));
  const team = d.team || (d.players || []).map((p) => o.teamOfPlayer?.(p.id)).find(Boolean) || null;
  return {
    requestId: row.requestId, discordUserId: row.discordUserId, member: o.names?.[row.discordUserId] || row.discordUserId,
    team, itemKey: row.itemKey, item: ITEM_BY_KEY.get(row.itemKey)?.label || row.rawName, carried: row.carried,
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
  if (v.status === "cancelling" || v.needsReview) return "Needs an admin to check it";
  return "Waiting for an admin";
}

/** The request id as the member and admins quote it: whatever follows "site:". */
export const requestIdOf = (messageId: string): string => messageId.replace(/^(?:site|grant):/, "");
