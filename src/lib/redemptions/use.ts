// A member uses a redeemed item: the checks, then one pending redemption_uses row for an admin to apply in Madden. Nothing moves in
// UnbelievaBoat and nothing is charged. It holds the same per-member lock as the store's buy, use and refund (store_locks), so a store
// use and a redeemed one can't both pass the same limit or go on the same player. Pure of I/O: the database and the clock are passed in.
import { isRequestId, oneAtATime } from "@/lib/store/actions";
import { DEFAULT_CATALOG } from "@/lib/store/catalogDoc/defaults";
import type { Catalog } from "@/lib/store/catalogDoc/types";
import { effectOfUse, type PendingUse, type PlayerInfo, type UseDetails } from "@/lib/store/eligibility";
import { devWords } from "@/lib/store/queueText";
import type { StoredUse } from "@/lib/store/report";
import type { Snapshot } from "@/lib/store/verify";
import { isId, NO_EVENT_TEXT, type ErrCode, type Fail, type RedemptionDb } from "./actions";
import { checkGrantUse, grantKind, type GrantRequest } from "./grantCheck";
import { holdings, isPublished } from "./holdings";

/** What a use's message id starts with in redemption_uses (the store's site uses start "site:"). */
export const GRANT_PREFIX = "grant:";

export type GrantUseRow = {
  messageId: string;
  eventId: string;
  redemptionId: string;
  optionItemId: string;
  discordUserId: string;
  grantKey: string;
  /** What it resolved to (a Dev Increase becomes 'ns', 'sss', ...). */
  itemKey: string;
  /** The item's name in the event ("Dev Increase", a custom item's text). */
  rawName: string;
  qty: number;
  usedAt: string;
  details: UseDetails;
  before: Snapshot | null;
  /** The event's two switches as they applied at use time. */
  countsLimits: boolean;
  ratingCapped: boolean;
};

/** The database side, for one league (db.ts grantUseDb). Methods throw RedemptionsUnavailable when something can't be read. */
export type GrantUseDb = Pick<RedemptionDb, "event" | "activeRedemption" | "usesOf" | "lock" | "unlock"> & {
  /** Is there a use with this message id already? */
  exists(messageId: string): Promise<boolean>;
  /** The member's uses still waiting for an admin: store ones and redeemed ones. */
  pending(discordId: string): Promise<PendingUse[]>;
  /** The member's redeemed dev steps applied since `syncedAt` and still waiting for the check against Madden (null: all still waiting). */
  appliedDevSteps(discordId: string, syncedAt: string | null): Promise<PendingUse[]>;
  /** The member's uses that count toward the store's limits: store uses and counted grants. */
  limitUses(discordId: string): Promise<StoredUse[]>;
  /** "changed": the pick or its item isn't there any more. */
  addUse(row: GrantUseRow): Promise<"ok" | "duplicate" | "changed">;
};

/** The league's store as it matters here: off (no season limits or rating caps at all), or on with its season starts. */
export type StoreState = { on: boolean; starts: string[] };

export type UseGrantInput = GrantRequest & {
  /** From the session, never the request. */
  discordId: string;
  eventId: unknown;
  optionItemId: unknown;
  requestId: unknown;
  /** The member's own team's players, as the league data has them. */
  roster: Map<number, PlayerInfo>;
  team?: string;
  before?: Snapshot | null;
  /** When the league data the roster comes from was pulled. */
  syncedAt?: string | null;
  store: StoreState;
  /** /redeem only: the item key its confirmation showed. A Dev Increase is worked out from the player again here, and when that now gives
   *  another step, nothing is queued. */
  expectItemKey?: string;
  /** The league's catalog (the built-in one when left out). */
  catalog?: Catalog;
};
export type UseGrantDone = { ok: true; messageId: string; item: string; itemKey: string; details: UseDetails };

const fail = (code: ErrCode, error: string, errors?: string[]): Fail => ({ ok: false, code, error, ...(errors ? { errors } : {}) });
const SENT = "That use was already sent. Reload the page to see where it stands.";

/** Only /redeem sends `expectItemKey`, so this is said in Discord's words. */
function stepChanged(itemKey: string, name = "That player", catalog: Catalog = DEFAULT_CATALOG): string {
  const rule = effectOfUse(itemKey, null, catalog);
  return `${name}'s dev changed since you checked${rule?.kind === "dev" ? `: it would now be ${devWords(rule.from)}` : ""}. Run /redeem use again.`;
}

export async function useGrant(db: GrantUseDb, now: () => Date, input: UseGrantInput): Promise<UseGrantDone | Fail> {
  const { discordId, eventId, optionItemId, requestId } = input;
  if (!discordId || !isId(eventId) || !isId(optionItemId) || !isRequestId(requestId)) return fail("bad", "That request wasn't understood.");
  const messageId = `${GRANT_PREFIX}${requestId}`;
  return oneAtATime(`use:${discordId}`, async (): Promise<UseGrantDone | Fail> => {
    if ((await db.lock(discordId, requestId)) !== "ok") return fail("busy", "Another purchase or use of yours is still going through. Wait a minute and try again.");
    try {
      if (await db.exists(messageId)) return fail("duplicate", SENT);
      const event = await db.event(eventId);
      if (!event || !isPublished(event)) return fail("not_found", NO_EVENT_TEXT);
      const pick = await db.activeRedemption(event.id, discordId);
      const option = pick && event.options.find((o) => o.id === pick.optionId);
      if (!pick || !option) return fail("not_held", "You don't hold that item. Reload the page.");
      const at = now();
      const line = holdings(pick, option.items, await db.usesOf(pick.id), event.useBy, at).find((h) => h.optionItemId === optionItemId);
      if (!line) return fail("not_held", "You don't hold that item. Reload the page.");
      if (line.expired) return fail("expired", `Your items from ${event.title} expired, so nothing new can be used.`);
      if (line.left < 1) return fail("not_held", `You've used all of your ${line.label}.`);

      const counts = input.store.on && event.countLimits, capped = input.store.on && event.applyRatingCaps;
      const catalog = input.catalog ?? DEFAULT_CATALOG;
      const kind = grantKind(line.grantKey, catalog);
      const [pending, uses, applied] = await Promise.all([
        db.pending(discordId),
        counts ? db.limitUses(discordId) : Promise.resolve([] as StoredUse[]),
        kind === "dev" || kind === "dev_step" ? db.appliedDevSteps(discordId, input.syncedAt ?? null) : Promise.resolve([] as PendingUse[]),
      ]);
      const check = checkGrantUse(line.grantKey, line.label, line.left, { players: input.players, choice: input.choice, note: input.note, units: input.units },
        { roster: input.roster, pending, applied, uses, starts: input.store.starts, now: at, counts, capped, catalog });
      if (!check.ok) return fail(check.code, check.errors[0], check.errors);
      if (input.expectItemKey && check.itemKey !== input.expectItemKey) return fail("changed", stepChanged(check.itemKey, check.details.players[0]?.name, catalog));

      const details: UseDetails = { ...check.details, ...(input.team ? { team: input.team } : {}) };
      const added = await db.addUse({
        messageId, eventId: event.id, redemptionId: pick.id, optionItemId: line.optionItemId, discordUserId: discordId, grantKey: line.grantKey, itemKey: check.itemKey,
        rawName: line.label, qty: check.qty, usedAt: at.toISOString(), details, before: input.before ?? null, countsLimits: counts, ratingCapped: capped,
      });
      if (added === "duplicate") return fail("duplicate", SENT);
      if (added === "changed") return fail("changed", "Your pick changed. Reload the page.");
      return { ok: true, messageId, item: line.label, itemKey: check.itemKey, details };
    } finally {
      await db.unlock(discordId, requestId);
    }
  });
}
