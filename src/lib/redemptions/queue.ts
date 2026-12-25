// The admin queue for redeemed items' uses. It is the store's queue (store/queue.ts, queueText.ts) read from redemption_uses, with one
// difference: nothing lives in UnbelievaBoat, so Cancel is a single conditional update that gives the item back to the member (holdings
// are derived from the uses that aren't cancelled). Pure of I/O.
import { isRequestId } from "@/lib/store/actions";
import { boostText } from "@/lib/store/boostText";
import { byKey } from "@/lib/store/catalogDoc/lookup";
import { effectOfUse } from "@/lib/store/eligibility";
import { cleanReason, notActionable, type ApplyDeps, type QueueDb, type QueueFail, type QueueOk } from "@/lib/store/queue";
import { devWords, viewOf, type QueueRow, type QueueView, type ViewOpts } from "@/lib/store/queueText";
import { DEFAULT_REDEMPTION_CATALOG } from "./inventory";
import { alternativesOf, unitsText } from "./specials";
import { GRANT_PREFIX } from "./use";

export type GrantQueueDb = Pick<QueueDb, "get" | "markApplied"> & {
  /** pending -> cancelled, one conditional update, with who, when and the note. True when this call changed it. */
  cancel(messageId: string, by: string, at: string, note: string): Promise<boolean>;
  /** Takes the needs_review flag off (the check against Madden sets it), one conditional update, with the note. True when this call changed it. */
  resolve(messageId: string, note: string): Promise<boolean>;
};
export type GrantQueueDeps = Omit<ApplyDeps, "db" | "prefix" | "label"> & { db: GrantQueueDb };

/** What applyUse (store/queue.ts) is given for a redeemed item's use. */
export const grantApplyDeps = (deps: GrantQueueDeps): ApplyDeps => ({ ...deps, prefix: GRANT_PREFIX, label: "redemption queue" });

/** Cancels a waiting use: the item is the member's again. */
export async function cancelGrantUse(deps: GrantQueueDeps, req: { requestId: string; by: string; reason?: unknown }): Promise<QueueOk | QueueFail> {
  if (!isRequestId(req.requestId) || !req.by) return { ok: false, code: "bad", error: "That request wasn't understood." };
  const messageId = `${GRANT_PREFIX}${req.requestId}`;
  try {
    const row = await deps.db.get(messageId);
    const no = notActionable(row);
    if (no) return no;
    const at = deps.now().toISOString(), reason = cleanReason(req.reason), note = reason ? `cancelled: ${reason}` : "cancelled";
    if (await deps.db.cancel(messageId, req.by, at, note)) {
      deps.log?.(`redemption queue: use ${req.requestId} cancelled by ${req.by}`);
      return { ok: true, outcome: "cancelled", row: { ...row!, status: "cancelled", reviewNote: note, appliedBy: req.by, appliedAt: at } };
    }
    const now = await deps.db.get(messageId).catch(() => null);
    return notActionable(now) ?? { ok: false, code: "handled", error: "That use was just handled. Reload the page." };
  } catch (e) {
    return { ok: false, code: "unavailable", error: (e as Error).message || "The queue couldn't read the database. Try again in a minute." };
  }
}

/** "Mark resolved" on a use flagged for an admin (it never showed up in Madden): the flag comes off; the use stays as it is. */
export async function resolveGrantUse(deps: GrantQueueDeps, req: { requestId: string; by: string; note?: unknown }): Promise<{ ok: true } | QueueFail> {
  if (!isRequestId(req.requestId) || !req.by) return { ok: false, code: "bad", error: "That request wasn't understood." };
  const messageId = `${GRANT_PREFIX}${req.requestId}`;
  const gone = { ok: false as const, code: "handled" as const, error: "That use isn't waiting for an admin any more. Reload the page." };
  try {
    const row = await deps.db.get(messageId);
    if (!row?.needsReview) return gone;
    if (row.discordUserId === req.by) return { ok: false, code: "bad", error: "That's your own request, so another admin has to resolve it." };
    const extra = cleanReason(req.note), note = `resolved by ${req.by} at ${deps.now().toISOString()}${extra ? `: ${extra}` : ""}`;
    if (!(await deps.db.resolve(messageId, note))) return gone;
    deps.log?.(`redemption queue: use ${req.requestId} marked resolved by ${req.by}`);
    return { ok: true };
  } catch (e) {
    return { ok: false, code: "unavailable", error: (e as Error).message || "The queue couldn't read the database. Try again in a minute." };
  }
}

/** One row as the admin page and the member's "Your uses" list show it: the store's view, with what only a redeemed item has. */
export function grantViewOf(row: QueueRow, o: ViewOpts = {}): QueueView {
  const catalog = o.catalog ?? DEFAULT_REDEMPTION_CATALOG;
  const v = viewOf(row, { ...o, catalog });
  const effect = effectOfUse(row.itemKey, row.details, catalog), rule = effect?.kind === "dev" ? effect : null, known = byKey(catalog, row.itemKey)?.label;
  // the name the event gave it, with the item it resolved to when that says more ("Dev Increase (S->SS)"). A grant used as another item
  // is that item first, since that is what the admin applies ("OL-OTA-XL (from OTA-XL)")
  const swapped = row.grantKey != null && alternativesOf(row.grantKey).includes(row.itemKey);
  const item = swapped ? `${known ?? row.itemKey} (from ${row.rawName})` : known && known !== row.rawName ? `${row.rawName} (${known})` : row.rawName;
  const units = row.details.units;
  // a custom grant's text is already the item's name
  const named = effect?.kind === "manual" && effect.text === row.rawName;
  return {
    ...v, item,
    players: v.players.map((p, i) => ({ ...p, todo: units ? boostText(row, row.details.players[i].id, o.others, catalog)?.todo ?? unitsText(units, effect) : rule ? `Dev: ${devWords(rule.from)}` : named ? "" : p.todo })),
  };
}
