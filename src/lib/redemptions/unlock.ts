// The admin unlock (Nick, 2026-12-25): a redeemed item left unused past its event's use-by can be made usable again by a league admin, with
// no new deadline. One row per item of a pick (redemption_unlocks, migration 0036), which says who and when. Pure of I/O.
import { isId, type ErrCode } from "./actions";
import { advanceWords, hasAdvance, holdings, isExpired } from "./holdings";
import type { GrantUse, Redemption, RedemptionEvent } from "./types";
import { asOfUseBy, weekHeld, type SeasonNow } from "./wheel";

export type UnlockDb = {
  redemption(id: string): Promise<Redemption | null>;
  event(eventId: string): Promise<RedemptionEvent | null>;
  usesOf(redemptionId: string): Promise<GrantUse[]>;
  /** "already": it was unlocked before. */
  addUnlock(row: { redemptionId: string; optionItemId: string; by: string; at: string }): Promise<"ok" | "already">;
};

export type Unlocked = { ok: true; discordId: string; eventId: string; event: string; item: string; left: number };
export type UnlockFail = { ok: false; code: ErrCode; error: string };
const fail = (code: ErrCode, error: string): UnlockFail => ({ ok: false, code, error });

/** The caller has checked the admin. `season`: where the league stands, read only for a use-by that isn't stamped. */
export async function unlockItem(db: UnlockDb, now: Date, input: { redemptionId: unknown; optionItemId: unknown; by: string }, season?: () => Promise<SeasonNow | null>): Promise<Unlocked | UnlockFail> {
  const { redemptionId, optionItemId, by } = input;
  if (!isId(redemptionId) || !isId(optionItemId) || !by) return fail("bad", "That request wasn't understood.");
  const pick = await db.redemption(redemptionId);
  const event = pick && (await db.event(pick.eventId));
  const option = event?.options.find((o) => o.id === pick!.optionId);
  if (!pick || !event || !option || pick.status !== "active") return fail("not_found", "That item doesn't exist any more. Reload the page.");
  // an event whose advance has come is expired before the cron has stamped it, as a use counts it (wheel.ts asOfUseBy)
  const synced = event.useBy == null && (hasAdvance(event) || event.useBySeason != null) && season ? await season() : null;
  const useBy = asOfUseBy(event, synced, now);
  const line = holdings(pick, option.items, await db.usesOf(pick.id), useBy, now).find((h) => h.optionItemId === optionItemId);
  if (!line) return fail("not_found", "That item doesn't exist any more. Reload the page.");
  // a line partly brought back by a late refund still carries the units that expired unused
  const expiredLeft = line.expired ? line.left : line.returned ? line.expiredLeft ?? 0 : 0;
  if (line.left < 1 && expiredLeft < 1) return fail("not_held", "All of that item has been used.");
  if (expiredLeft < 1) {
    if (!isExpired(useBy, now)) {
      // not stamped yet, with no synced data to go by: whether it has expired can't be told
      if (weekHeld(event, synced, now) === "unknown") {
        const what = event.kind === "wheel" ? `Week ${event.useByWeek} has passed` : `${advanceWords(event)} has happened`;
        return fail("unavailable", `Couldn't read the league data, which says whether ${what}. Nothing was unlocked. Try again in a minute.`);
      }
      return fail("changed", "That item hasn't expired, so there is nothing to unlock.");
    }
    return fail("changed", line.unlocked ? "That item is unlocked already." : "None of that item expired unused, so there is nothing to unlock.");
  }
  if ((await db.addUnlock({ redemptionId: pick.id, optionItemId, by, at: now.toISOString() })) === "already") return fail("changed", "That item is unlocked already.");
  return { ok: true, discordId: pick.discordUserId, eventId: event.id, event: event.title, item: line.label, left: line.left + (line.returned ? expiredLeft : 0) };
}
