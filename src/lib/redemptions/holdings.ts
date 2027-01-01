// Where a redemption event stands, what members see of the events, and what they hold. Holdings aren't stored: they are the picked
// option's items minus the uses that aren't cancelled. Pure.
import type { GrantUse, GrantUseStatus, OptionItem, Redemption, RedemptionEvent, SpecialDef } from "./types";

type Closing = Pick<RedemptionEvent, "closesAt" | "useBy" | "useBySuperBowl" | "useByWeek" | "kind">;

/** A special event whose one deadline is a Madden advance: picking closes and unused items expire then. */
export const hasAdvance = (e: Pick<RedemptionEvent, "useBySuperBowl" | "useByWeek" | "kind">): boolean =>
  e.kind !== "wheel" && (Boolean(e.useBySuperBowl) || e.useByWeek != null);

/** When picking closes. null: at an advance that hasn't been stamped yet, whatever `closesAt` holds. */
export const closeTime = (e: Closing): string | null => (hasAdvance(e) ? e.useBy : e.closesAt);

/** "the advance after the Super Bowl" or "the advance out of Week 8 (2028 season)"; null: not an advance event. */
export function advanceWords(e: Pick<RedemptionEvent, "useBySuperBowl" | "useByWeek" | "useBySeason" | "kind">): string | null {
  if (!hasAdvance(e)) return null;
  if (e.useBySuperBowl) return "the advance after the Super Bowl";
  return `the advance out of Week ${e.useByWeek}${e.useBySeason ? ` (${e.useBySeason} season)` : ""}`;
}

/** By the stamped and stored times alone; a draft has a phase too, but only a published event is ever open to members. Whether the
 *  synced data already shows an unstamped advance is asked apart (wheel.ts weekHeld). */
export type EventPhase = "upcoming" | "open" | "closed";
export function eventPhase(e: Closing & Pick<RedemptionEvent, "opensAt">, now: Date): EventPhase {
  const t = now.getTime();
  if (t < Date.parse(e.opensAt)) return "upcoming";
  const close = closeTime(e);
  return close == null || t < Date.parse(close) ? "open" : "closed";
}

export const isPublished = (e: Pick<RedemptionEvent, "publishedAt">): boolean => e.publishedAt != null;

/** Can members pick? Published, and from `opensAt` up to (not including) the close (closeTime). */
export const isOpen = (e: Closing & Pick<RedemptionEvent, "opensAt" | "publishedAt">, now: Date): boolean => isPublished(e) && eventPhase(e, now) === "open";

/** The event's options are locked once anyone has picked. A pick an admin cancelled still counts: the event's history
 *  keeps what was offered. */
export const isLocked = (redemptions: readonly unknown[]): boolean => redemptions.length > 0;

/** A cancelled or refunded use gives the item back; one whose cancel isn't finished ('cancelling') still counts until it is. */
export const countsAsGrantUse = (status: GrantUseStatus): boolean => status !== "cancelled" && status !== "refunded";

/** Past the use-by time nothing new can be used (uses already waiting are still applied). */
export const isExpired = (useBy: string | null, now: Date): boolean => useBy != null && now.getTime() >= Date.parse(useBy);

export type HeldGrant = {
  optionItemId: string;
  grantKey: string;
  label: string;
  special: SpecialDef | null;
  granted: number;
  used: number;
  left: number;
  useBy: string | null;
  expired: boolean;
  /** Past the use-by, but an admin unlocked it. Only set then. */
  unlocked?: boolean;
  /** Past the use-by, but a use refunded after it came back (Nick, 2026-12-25): `left` is then only those units. Only set then. */
  returned?: boolean;
  /** With `returned`: the units left that expired unused (an admin can unlock them). */
  expiredLeft?: number;
  /** A wheel reward wiped by the coin flip: nothing granted. Only set then. */
  busted?: boolean;
};

/** Units of one item that came back after the use-by (`at`): uses made in time and refunded after it, less the uses made after it (they
 *  could only have come from those). A use made after it and refunded counts neither way: its unit is free again, so use and refund cycles
 *  never grow what comes back. */
function lateBack(redemptionId: string, optionItemId: string, uses: readonly GrantUse[], at: number): number {
  let back = 0;
  for (const u of uses) {
    if (u.redemptionId !== redemptionId || u.optionItemId !== optionItemId || !u.usedAt) continue;
    const late = Date.parse(u.usedAt) >= at;
    if (u.status === "refunded") { if (!late && u.refundedAt && Date.parse(u.refundedAt) >= at) back += u.qty; }
    else if (countsAsGrantUse(u.status) && late) back -= u.qty;
  }
  return back;
}

/** One line per item of the picked option (`items`), used-up lines included (`left` 0). A cancelled pick holds nothing. */
export function holdings(redemption: Pick<Redemption, "id" | "status" | "unlocked" | "flip">, items: readonly OptionItem[], uses: readonly GrantUse[], useBy: string | null, now: Date): HeldGrant[] {
  if (redemption.status !== "active") return [];
  const used = new Map<string, number>();
  for (const u of uses) {
    if (u.redemptionId === redemption.id && countsAsGrantUse(u.status)) used.set(u.optionItemId, (used.get(u.optionItemId) ?? 0) + u.qty);
  }
  const expired = isExpired(useBy, now);
  // a wheel reward's coin flip (nothing was used before it: wheelActions.ts flipReward)
  const times = redemption.flip === "doubled" ? 2 : redemption.flip === "busted" ? 0 : 1;
  return items.map((i) => {
    const n = used.get(i.id) ?? 0, granted = i.qty * times, left = Math.max(0, granted - n);
    const line = { optionItemId: i.id, grantKey: i.grantKey, label: i.label, special: i.special, granted, used: n, left, useBy };
    if (redemption.flip === "busted") return { ...line, expired: false, busted: true };
    // an admin's unlock makes an expired item usable again, with no new date
    const lifted = expired && Boolean(redemption.unlocked?.includes(i.id));
    if (!expired || lifted) return { ...line, expired: false, ...(lifted ? { unlocked: true } : {}) };
    // a use refunded after the use-by comes back usable, with no new date, unit by unit: those refunded late, less what was used since
    const back = lateBack(redemption.id, i.id, uses, Date.parse(useBy!));
    if (back > 0 && left > 0) {
      const usable = Math.min(left, back);
      return { ...line, left: usable, expired: false, returned: true, ...(left > usable ? { expiredLeft: left - usable } : {}) };
    }
    return { ...line, expired: true };
  });
}

export type MemberEvent = {
  event: RedemptionEvent;
  phase: EventPhase;
  /** The member's pick and what is left of it; null: they haven't picked. */
  mine: { option: string; redeemedAt: string; held: HeldGrant[]; /** A wheel reward's coin flip. */ flip?: Redemption["flip"] } | null;
};

/** What one member sees: published events that are coming or open, and the ones they picked from (their items). Never a draft, and a wheel
 *  only once they have a reward from it (there is nothing to pick). `picks` and `uses` are that member's own. */
export function memberEvents(events: readonly RedemptionEvent[], picks: readonly Redemption[], uses: readonly GrantUse[], now: Date): MemberEvent[] {
  const out: MemberEvent[] = [];
  for (const event of events) {
    if (!isPublished(event)) continue;
    const wheel = event.kind === "wheel";
    const phase = wheel ? "closed" : eventPhase(event, now);
    const pick = picks.find((r) => r.eventId === event.id && r.status === "active");
    const option = pick && event.options.find((o) => o.id === pick.optionId);
    const mine = pick && option ? { option: option.label, redeemedAt: pick.redeemedAt, held: holdings(pick, option.items, uses, event.useBy, now), ...(pick.flip ? { flip: pick.flip } : {}) } : null;
    if (phase !== "closed" || mine) out.push({ event, phase, mine });
  }
  return out;
}

/** What the league nav and the store page point one member at. "open": an event they can still pick from. "held": items from their own pick that they can
 *  still use. null: nothing. `picks` and `uses` are that member's own. */
export function storeLink(events: readonly RedemptionEvent[], picks: readonly Redemption[], uses: readonly GrantUse[], now: Date): "open" | "held" | null {
  const shown = memberEvents(events, picks, uses, now);
  if (shown.some((e) => e.phase === "open" && !e.mine)) return "open";
  return shown.some((e) => e.mine?.held.some((h) => h.left > 0 && !h.expired)) ? "held" : null;
}
