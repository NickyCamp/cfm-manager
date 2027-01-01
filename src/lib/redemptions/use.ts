// A member uses a redeemed item: the checks, then one pending redemption_uses row for an admin to apply in Madden. Nothing moves in
// UnbelievaBoat and nothing is charged. It holds the same per-member lock as the store's buy, use and refund (store_locks), so a store
// use and a redeemed one can't both pass the same limit or go on the same player. Pure of I/O: the database and the clock are passed in.
import { isRequestId, oneAtATime } from "@/lib/store/actions";
import type { Catalog } from "@/lib/store/catalogDoc/types";
import { effectOfUse, type PendingUse, type PlayerInfo, type UseDetails } from "@/lib/store/eligibility";
import { devWords } from "@/lib/store/queueText";
import type { Snapshot } from "@/lib/store/verify";
import { isId, NO_EVENT_TEXT, type ErrCode, type Fail, type RedemptionDb } from "./actions";
import { checkGrantUse, type GrantRequest } from "./grantCheck";
import { advanceWords, hasAdvance, holdings, isPublished } from "./holdings";
import { DEFAULT_REDEMPTION_CATALOG } from "./inventory";
import type { RedeemedUse } from "./limitUses";
import { asOfUseBy, wheelCapSeason, weekHeld, type SeasonNow } from "./wheel";

/** What a use's message id starts with in redemption_uses (the store's site uses start "site:"). */
export const GRANT_PREFIX = "grant:";

export type GrantUseRow = {
  messageId: string;
  eventId: string;
  redemptionId: string;
  optionItemId: string;
  discordUserId: string;
  grantKey: string;
  /** What it resolved to (a Dev Increase becomes 'ns', 'sss', ...; an OTA-XL used as an OL-OTA-XL is 'ol_ota_xl'). */
  itemKey: string;
  /** The item's name in the event ("Dev Increase", a custom item's text). */
  rawName: string;
  qty: number;
  usedAt: string;
  details: UseDetails;
  before: Snapshot | null;
};

/** The database side, for one league (db.ts grantUseDb). Methods throw RedemptionsUnavailable when something can't be read. */
export type GrantUseDb = Pick<RedemptionDb, "event" | "activeRedemption" | "usesOf" | "lock" | "unlock"> & {
  /** Is there a use with this message id already? */
  exists(messageId: string): Promise<boolean>;
  /** The member's uses still waiting for an admin: store ones and redeemed ones. */
  pending(discordId: string): Promise<PendingUse[]>;
  /** The member's applied uses, store and redeemed, that the league data doesn't show yet (store/actions.ts StoreDb.applied). */
  applied(discordId: string, syncedAt: string | null): Promise<PendingUse[]>;
  /** The member's redeemed uses that aren't cancelled: what the redemption limits count. */
  limitUses(discordId: string): Promise<RedeemedUse[]>;
  /** "changed": the pick or its item isn't there any more. */
  addUse(row: GrantUseRow): Promise<"ok" | "duplicate" | "changed">;
};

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
  /** The league's season starts (empty: no season calendar). */
  starts: string[];
  /** /redeem only: the item key its confirmation showed. A Dev Increase is worked out from the player again here, and when that now gives
   *  another step, nothing is queued. */
  expectItemKey?: string;
  /** The request is from the site (the calculator sends `expectItemKey` too): its refusals are worded for the page. */
  fromSite?: boolean;
  /** The league's redemption inventory (the built-in one when left out). */
  catalog?: Catalog;
  /** It couldn't be read (grantCheck.ts). */
  catalogUnread?: boolean;
  /** Where the league stands in the synced data, for a use-by that isn't stamped yet. Left out: it couldn't be read: a wheel reward then
   *  goes by the stamped date alone, and nothing of a special event with an advance deadline is used. */
  season?: SeasonNow | null;
  /** The same read from storage now, asked only for a special event with an advance deadline, so a cached copy doesn't let a use through
   *  after the advance. Its answer alone decides then: null refuses the use. Left out: `season` decides. */
  freshSeason?: () => Promise<SeasonNow | null>;
  /** Reads the store's catalog, asked only for a wheel that follows the store's OTA caps (storeCaps.ts). null, a throw or left out: it
   *  couldn't be read, and no OTA of such a wheel is used. */
  storeCatalog?: () => Promise<Catalog | null>;
  /** The league year the last season of `starts` belongs to (the store tracker's), for such a wheel's cap season (wheel.ts
   *  wheelCapSeason). null or left out: the synced league's year (`season`). */
  eaYear?: number | null;
};
export type UseGrantDone = { ok: true; messageId: string; item: string; itemKey: string; details: UseDetails };

const fail = (code: ErrCode, error: string, errors?: string[]): Fail => ({ ok: false, code, error, ...(errors ? { errors } : {}) });
const SENT = "That use was already sent. Reload the page to see where it stands.";

/** /redeem and the site's calculator send `expectItemKey`: each is answered in its own words. */
function stepChanged(itemKey: string, name = "That player", catalog: Catalog = DEFAULT_REDEMPTION_CATALOG, fromSite = false): string {
  const rule = effectOfUse(itemKey, null, catalog);
  const now = rule?.kind === "dev" ? `: it would now be ${devWords(rule.from)}` : "";
  return fromSite ? `${name}'s dev trait changed since this plan was made${now}. Nothing was used.` : `${name}'s dev changed since you checked${now}. Run /redeem use again.`;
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
      // a wheel's week, or a special event's advance, can be over before the cron has stamped the date (wheel.ts asOfUseBy)
      // the fresh read alone decides where it is asked for: a cached copy from before the advance must not stand in for one that failed
      const season = hasAdvance(event) && event.useBy == null && input.freshSeason ? await input.freshSeason() : input.season ?? null;
      if (hasAdvance(event) && weekHeld(event, season, at) === "unknown") {
        return fail("unavailable", `Couldn't read the league data, which says whether ${advanceWords(event)} has happened. Nothing was used. Try again in a minute.`);
      }
      const useBy = asOfUseBy(event, season, at);
      const line = holdings(pick, option.items, await db.usesOf(pick.id), useBy, at).find((h) => h.optionItemId === optionItemId);
      if (!line) return fail("not_held", "You don't hold that item. Reload the page.");
      if (line.busted) return fail("not_held", `Your reward from ${event.title} was wiped by the coin flip, so there's nothing to use.`);
      if (line.expired) return fail("expired", `Your items from ${event.title} expired, so nothing new can be used.`);
      if (line.left < 1) return fail("not_held", `You've used all of your ${line.label}.`);

      const catalog = input.catalog ?? DEFAULT_REDEMPTION_CATALOG;
      const wheel = event.kind === "wheel", storeCaps = wheel && Boolean(event.storeCaps);
      const store = storeCaps ? await Promise.resolve(input.storeCatalog?.()).catch(() => null) : null;
      const capSeason = storeCaps ? wheelCapSeason(event.useBySeason, input.starts, input.eaYear ?? input.season?.year) : undefined;
      const [pending, uses] = await Promise.all([db.pending(discordId), db.limitUses(discordId)]);
      const applied = await db.applied(discordId, input.syncedAt ?? null); // after pending: see StoreDb.applied
      const check = checkGrantUse(line.grantKey, line.label, line.left, { players: input.players, choice: input.choice, note: input.note, units: input.units, as: input.as },
        { roster: input.roster, pending, applied, uses, starts: input.starts, now: at, catalog, catalogUnread: input.catalogUnread, ...(wheel ? { wheel } : {}), ...(storeCaps ? { storeCaps, store, capSeason } : {}) });
      if (!check.ok) return fail(check.code, check.errors[0], check.errors);
      if (input.expectItemKey && check.itemKey !== input.expectItemKey) return fail("changed", stepChanged(check.itemKey, check.details.players[0]?.name, catalog, input.fromSite));

      const details: UseDetails = { ...check.details, ...(input.team ? { team: input.team } : {}), ...(wheel ? { wheel } : {}) };
      const added = await db.addUse({
        messageId, eventId: event.id, redemptionId: pick.id, optionItemId: line.optionItemId, discordUserId: discordId, grantKey: line.grantKey, itemKey: check.itemKey,
        rawName: line.label, qty: check.qty, usedAt: at.toISOString(), details, before: input.before ?? null,
      });
      if (added === "duplicate") return fail("duplicate", SENT);
      if (added === "changed") return fail("changed", "Your pick changed. Reload the page.");
      return { ok: true, messageId, item: line.label, itemKey: check.itemKey, details };
    } finally {
      await db.unlock(discordId, requestId);
    }
  });
}
