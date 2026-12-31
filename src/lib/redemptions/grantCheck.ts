// Can this redeemed item be used on these players, with these details? Pure: the site's page runs it in the browser for quick feedback
// and the server runs it again under the member's lock (use.ts), which has the last word. The items, limits and rating caps are the
// redemption inventory's (inventory.ts); the form each takes is the store's (eligibility.ts, rules.ts). What is only here: the Dev Increase
// (the step is worked out from the player) and the Mini Steroid / Special Bulk.
import { DEV_STEPS } from "@/lib/store/catalogDoc/codes";
import { byKey } from "@/lib/store/catalogDoc/lookup";
import type { Catalog } from "@/lib/store/catalogDoc/types";
import { applyPending, checkUse, devWaitingText, effectOfUse, effectSnapshot, eligiblePlayers, kindOfUse, NOTE_MAX, type PendingUse, type PlayerInfo, type UseDetails, type UseKind, type UseRequest } from "@/lib/store/eligibility";
import { seasonOf } from "@/lib/store/report";
import { otaSeasonCap } from "@/lib/store/rules";
import { builtInFirst, DEFAULT_REDEMPTION_CATALOG, grantLabel, isManualGrant } from "./inventory";
import { redemptionLimitErrors, type RedeemedUse, type Wanted } from "./limitUses";
import { alternativesOf, DEV_STEP_KEY, GRANT_ALTERNATIVES, MINI_OR_BULK_KEY } from "./specials";
import { STORE_CAPS_UNREAD, storeCapped, uncapped } from "./wheel";

export type GrantRequest = UseRequest & {
  /** Mini Steroid / Special Bulk: how many of each, on the one player. */
  units?: { mini: number; bulk: number };
  /** Use the grant as this other item (specials.ts GRANT_ALTERNATIVES: an OTA-XL as an OL-OTA-XL). Left out: the grant's own item. */
  as?: string;
};

export type GrantContext = {
  /** The member's own team's players by id, as the league data has them (waiting uses are added here). */
  roster: Map<number, PlayerInfo>;
  /** The member's uses still waiting for an admin, store and redeemed. */
  pending: PendingUse[];
  /** Uses an admin applied that the league data doesn't show yet (applied since its last sync), store and redeemed: the player already
   *  has them, so they count toward his ratings and dev trait here, and block nothing. */
  applied?: PendingUse[];
  /** The member's redeemed uses (never store ones): what the redemption limits count. */
  uses: RedeemedUse[];
  /** The league's season starts; empty when it has no season calendar (then no season limits and no season rating cap). */
  starts: string[];
  now: Date;
  /** The league's redemption inventory (the built-in one when left out, or when it can't be read: redeeming goes on). */
  catalog?: Catalog;
  /** The league's own couldn't be read and `catalog` is the built-in stand-in, which can't say what else an item may be used as: nothing is. */
  catalogUnread?: boolean;
  /** A wheel reward: no limits apply to it, and no rating caps unless `storeCaps` (wheel.ts). */
  wheel?: boolean;
  /** The wheel follows the store's OTA caps (RedemptionEvent.storeCaps). */
  storeCaps?: boolean;
  /** The league's store catalog, for a `storeCaps` wheel. null or left out: it couldn't be read, and no OTA of the wheel is used. */
  store?: Catalog | null;
  /** The season whose cap such a wheel takes: the one it was posted for (wheel.ts wheelCapSeason). Left out: the season of the use. */
  capSeason?: number;
};

export type GrantCheck =
  | { ok: true; /** The store key it resolved to, or the special's own key. */ itemKey: string; qty: number; details: UseDetails }
  | { ok: false; code: "invalid" | "limit" | "unavailable"; errors: string[] };

const UNREAD_CHOICE_TEXT = "Couldn't read this league's redemption items; try again in a minute.";

export type GrantKind = "dev_step" | "mini_or_bulk" | "custom_grant" | UseKind;
/** The form an item takes. A custom grant, or a key the inventory doesn't know, is one an admin does as written. */
export const grantKind = (grantKey: string, catalog: Catalog = DEFAULT_REDEMPTION_CATALOG): GrantKind => {
  if (isManualGrant(grantKey, catalog)) return "custom_grant";
  const effect = byKey(catalog, grantKey)!.effect;
  if (grantKey === DEV_STEP_KEY && effect.kind === "dev") return "dev_step";
  return grantKey === MINI_OR_BULK_KEY && effect.kind === "fixed" ? "mini_or_bulk" : kindOfUse(grantKey, catalog);
};

/** The items a use of `grantKey` can be used as: its own first, then each alternative the inventory has, turned on, that is spent the same
 *  way (on points). Only an alternative turned off or deleted is dropped: a held item can still be used as itself. */
export function grantUseKeys(grantKey: string, catalog: Catalog = DEFAULT_REDEMPTION_CATALOG): string[] {
  if (grantKind(grantKey, catalog) !== "ota") return [grantKey];
  return [grantKey, ...alternativesOf(grantKey).filter((k) => { const i = byKey(catalog, k); return i != null && i.enabled && !i.archived && i.effect.kind === "points"; })];
}

/** What a request asks to use the grant as. Only an item that is some grant's alternative is a choice; anything else (left out, or a value
 *  nothing here offers) is the grant's own item. */
const askedAs = (grantKey: string, as: unknown): string => (typeof as === "string" && Object.values(GRANT_ALTERNATIVES).some((l) => l.includes(as)) ? as : grantKey);

/** The dev upgrade that takes this player one step up (N->S, S->SS or SS->XF, OL and QB versions included); null: none. The built-in
 *  items are looked at first; hidden and deleted ones count. */
export const devStepKey = (p: PlayerInfo, catalog: Catalog = DEFAULT_REDEMPTION_CATALOG): string | null =>
  builtInFirst(catalog).find((i) => i.key !== DEV_STEP_KEY && i.effect.kind === "dev" && eligiblePlayers(i.key, [p], catalog).length === 1)?.key ?? null;

/** Does he have a dev upgrade waiting for an admin, from the store or from a redemption? */
export const devWaiting = (pending: readonly PendingUse[], playerId: number, catalog: Catalog = DEFAULT_REDEMPTION_CATALOG): boolean =>
  pending.some((u) => effectOfUse(u.itemKey, u.details, catalog)?.kind === "dev" && u.details?.players?.some((p) => p.id === String(playerId)));

/** The player as he stands for a redeemed item: the applied uses the data doesn't show yet, then the waiting uses. */
export const grantPlayer = (p: PlayerInfo, pending: readonly PendingUse[], applied: readonly PendingUse[] = [], catalog: Catalog = DEFAULT_REDEMPTION_CATALOG): PlayerInfo =>
  applyPending(p, [...applied, ...pending], catalog);

/** Who the item can go on at all (for the picker). `roster`: as the league data has it. `as`: what the member chose to use it as; left out,
 *  everyone any of its choices takes. */
export function grantPlayers(grantKey: string, roster: readonly PlayerInfo[], pending: readonly PendingUse[], applied: readonly PendingUse[] = [], catalog: Catalog = DEFAULT_REDEMPTION_CATALOG, as?: string): PlayerInfo[] {
  const adjusted = roster.map((p) => grantPlayer(p, pending, applied, catalog));
  const kind = grantKind(grantKey, catalog);
  if (kind === "dev_step") return eligiblePlayers(grantKey, adjusted, catalog).filter((p) => !devWaiting(pending, p.id, catalog));
  if (kind === "dev") return eligiblePlayers(grantKey, adjusted, catalog).filter((p) => !devWaiting(pending, p.id, catalog));
  if (kind === "mini_or_bulk" || kind === "custom_grant") return adjusted;
  const keys = grantUseKeys(grantKey, catalog);
  const ids = new Set((as && keys.includes(as) ? [as] : keys).flatMap((k) => eligiblePlayers(k, adjusted, catalog).map((p) => p.id)));
  return adjusted.filter((p) => ids.has(p.id));
}

const no = (errors: string[], code: "invalid" | "limit" | "unavailable" = "invalid"): GrantCheck => ({ ok: false, code, errors });
const count = (n: unknown): n is number => typeof n === "number" && Number.isInteger(n) && n >= 0;

/**
 * One use of `grantKey` (named `label`) with `left` still held. A custom grant takes a note (and a player, if it is about one); the
 * Mini Steroid / Special Bulk takes one player and how many of each; everything else is the store item's own form, one at a time.
 * A grant used as an alternative (`req.as`) goes by that item's form, rules and limits, and `itemKey` is that item.
 */
export function checkGrantUse(grantKey: string, label: string, left: number, req: GrantRequest, ctx: GrantContext): GrantCheck {
  const own = ctx.catalog ?? DEFAULT_REDEMPTION_CATALOG;
  // the effect saved with the use has the caps of the inventory it goes by (none for an uncapped wheel), so the check against Madden
  // has the same ones
  const storeCaps = Boolean(ctx.wheel && ctx.storeCaps), store = storeCaps ? ctx.store : null;
  const catalog = !ctx.wheel ? own : store ? storeCapped(own, store, ctx.capSeason) : uncapped(own);
  const kind = grantKind(grantKey, catalog);
  if (!kind) return no([`${label} can't be used from the site.`]);
  if (left < 1) return no([`You've used all of your ${label}.`]);
  // never used uncapped by mistake: the caps are the store's or nothing
  if (storeCaps && !store && kind === "ota") return no([STORE_CAPS_UNREAD], "unavailable");
  const asked = askedAs(grantKey, req.as);
  if (asked !== grantKey && ctx.catalogUnread) return no([UNREAD_CHOICE_TEXT], "unavailable");
  if (!grantUseKeys(grantKey, catalog).includes(asked)) return no([`${label} can't be used as ${grantLabel(asked, catalog)}.`]);
  const adjusted = new Map([...ctx.roster].map(([id, p]) => [id, grantPlayer(p, ctx.pending, ctx.applied, catalog)] as const));
  const people: PlayerInfo[] = [];
  for (const w of req.players || []) {
    const p = adjusted.get(Number(w.id));
    if (!p) return no(["That player isn't on your team."]);
    people.push(p);
  }
  const who = (p: PlayerInfo) => `${p.name} (${p.pos})`;
  const listed = people.map((p) => ({ id: String(p.id), name: p.name, position: p.pos }));
  const limits = (wanted: Wanted[]) => redemptionLimitErrors(ctx.starts, ctx.now, ctx.uses, wanted, catalog);
  const oneOnly = () => (people.length === 1 ? null : no([people.length ? `${label} goes on one player.` : `Pick the player for ${label}.`]));

  if (kind === "custom_grant") {
    if (people.length > 1) return no([`${label} goes on one player at most.`]);
    const note = (req.note || "").trim();
    if (!note) return no([`Say what you want done: ${label} needs a note for the admin.`]);
    if (note.length > NOTE_MAX) return no([`The note is ${note.length} characters; the most is ${NOTE_MAX}.`]);
    // what was asked for is saved with the use, as every item's effect is
    return { ok: true, itemKey: grantKey, qty: 1, details: { players: listed, note, effect: effectSnapshot(grantKey, catalog) ?? { kind: "manual", text: label, note: true } } };
  }

  if (kind === "mini_or_bulk") {
    const wrong = oneOnly();
    if (wrong) return wrong;
    const mini = req.units?.mini ?? 0, bulk = req.units?.bulk ?? 0;
    if (!count(mini) || !count(bulk) || mini + bulk < 1) return no(["Say how many to use: Mini Steroid, Special Bulk, or some of each."]);
    if (mini + bulk > left) return no([`You have ${left} left, and that is ${mini + bulk}.`]);
    const errors = limits([{ keys: [grantKey, "steroid"], qty: mini }, { keys: [grantKey, "bulking"], qty: bulk }].filter((w) => w.qty > 0));
    if (errors.length) return no(errors, "limit");
    return { ok: true, itemKey: grantKey, qty: mini + bulk, details: { players: listed, units: { mini, bulk }, effect: effectSnapshot(grantKey, catalog) } };
  }

  // the other items (as what the member chose), and the Dev Increase once its step is worked out
  let key = asked;
  if (kind === "dev_step" || kind === "dev") {
    const wrong = oneOnly();
    if (wrong) return wrong;
    const p = people[0];
    if (devWaiting(ctx.pending, p.id, catalog)) return no([devWaitingText(who(p))]);
    if (kind === "dev_step") {
      if (!eligiblePlayers(grantKey, [p], catalog).length) {
        return no([p.dev >= 3 ? `${who(p)} is already X-Factor.` : DEV_STEPS[p.dev] === undefined ? `${who(p)}'s dev trait isn't known, so he can't take a ${label}.` : `${who(p)} can't take a ${label}.`]);
      }
      key = devStepKey(p, catalog) ?? grantKey;
    }
  }
  const season = seasonOf(ctx.now, ctx.starts); // only the season cap reads it
  const checked = checkUse(key, Math.max(1, season), { players: req.players, choice: req.choice, note: req.note }, adjusted, { seasonCap: season >= 1 }, catalog);
  if (!checked.ok) return no(checked.errors);
  // a use that isn't the grant's own item (a Dev Increase's step, an OTA-XL used as an OL-OTA-XL) counts under both
  const over = limits([{ keys: key === grantKey ? [key] : [key, grantKey], qty: 1 }]);
  if (over.length) return no(over, "limit");
  // a Dev Increase with no item for this step keeps the one step it gives him
  const effect = checked.details.effect;
  const stepped: UseDetails = key === DEV_STEP_KEY && effect?.kind === "dev" ? { ...checked.details, effect: { ...effect, from: [DEV_STEPS[people[0].dev]] } } : checked.details;
  // the store's season cap isn't the inventory's, which the check against Madden reads: the number is saved with the use
  const details: UseDetails = store && season >= 1 && effect?.kind === "points" ? { ...stepped, ratingCap: otaSeasonCap(ctx.capSeason ?? season, catalog) } : stepped;
  return { ok: true, itemKey: key, qty: 1, details };
}
