// Can this redeemed item be used on these players, with these details? Pure: the site's page runs it in the browser for quick feedback
// and the server runs it again under the member's lock (use.ts), which has the last word. The rules are the store's (eligibility.ts,
// limits.ts, rules.ts); what is new here is the Dev Increase (the step is worked out from the player) and the Mini Steroid / Special Bulk.
import { DEFAULT_CATALOG } from "@/lib/store/catalogDoc/defaults";
import { orderedItems } from "@/lib/store/catalogDoc/lookup";
import type { Catalog } from "@/lib/store/catalogDoc/types";
import { applyPending, checkUse, devWaitingText, effectOfUse, eligiblePlayers, kindOfUse, NOTE_MAX, type PendingUse, type PlayerInfo, type UseDetails, type UseKind, type UseRequest } from "@/lib/store/eligibility";
import { limitErrorForUse } from "@/lib/store/limits";
import { seasonOf, type StoredUse } from "@/lib/store/report";
import { CUSTOM_KEY, DEV_STEP_KEY, MINI_OR_BULK_KEY } from "./specials";

export type GrantRequest = UseRequest & { /** Mini Steroid / Special Bulk: how many of each, on the one player. */ units?: { mini: number; bulk: number } };

export type GrantContext = {
  /** The member's own team's players by id, as the league data has them (waiting uses are added here). */
  roster: Map<number, PlayerInfo>;
  /** The member's uses still waiting for an admin, store and redeemed. */
  pending: PendingUse[];
  /** Redeemed dev steps an admin applied that the league data doesn't show yet (applied since its last sync): the player already
   *  has the step, so it raises his dev trait here, and the next one is the step after it. */
  applied?: PendingUse[];
  /** The member's uses that count toward the limits (store uses and counted grants). Only read when `counts`. */
  uses: StoredUse[];
  /** The store's season starts. Only needed when `counts` or `capped`. */
  starts: string[];
  now: Date;
  /** The event's two switches as they apply now (both off in a league with the store off). */
  counts: boolean;
  capped: boolean;
  /** The league's catalog (the built-in one when left out, or when it can't be read: redeeming goes on). */
  catalog?: Catalog;
};

export type GrantCheck =
  | { ok: true; /** The store key it resolved to, or the special's own key. */ itemKey: string; qty: number; details: UseDetails }
  | { ok: false; code: "invalid" | "limit"; errors: string[] };

export type GrantKind = "dev_step" | "mini_or_bulk" | "custom_grant" | UseKind;
export const grantKind = (grantKey: string, catalog: Catalog = DEFAULT_CATALOG): GrantKind =>
  grantKey === DEV_STEP_KEY ? "dev_step" : grantKey === MINI_OR_BULK_KEY ? "mini_or_bulk" : grantKey === CUSTOM_KEY ? "custom_grant" : kindOfUse(grantKey, catalog);

/** The store dev upgrade that takes this player one step up (N->S, S->SS or SS->XF, OL and QB versions included); null: none. The
 *  original items are looked at first; hidden and deleted ones count, since a Dev Increase isn't a sale. */
export const devStepKey = (p: PlayerInfo, catalog: Catalog = DEFAULT_CATALOG): string | null => {
  const ordered = orderedItems(catalog);
  return [...ordered.filter((i) => i.builtin), ...ordered.filter((i) => !i.builtin)]
    .find((i) => i.effect.kind === "dev" && eligiblePlayers(i.key, [p], catalog).length === 1)?.key ?? null;
};

/** Does he have a dev upgrade waiting for an admin, from the store or from a redemption? */
export const devWaiting = (pending: readonly PendingUse[], playerId: number, catalog: Catalog = DEFAULT_CATALOG): boolean =>
  pending.some((u) => effectOfUse(u.itemKey, u.details, catalog)?.kind === "dev" && u.details?.players?.some((p) => p.id === String(playerId)));

/** The player as he stands for a redeemed item: the applied dev steps the data doesn't show yet, then the waiting uses. */
export const grantPlayer = (p: PlayerInfo, pending: readonly PendingUse[], applied: readonly PendingUse[] = [], catalog: Catalog = DEFAULT_CATALOG): PlayerInfo =>
  applyPending(p, [...applied, ...pending], catalog);

/** Who the item can go on at all (for the picker). `roster`: as the league data has it. */
export function grantPlayers(grantKey: string, roster: readonly PlayerInfo[], pending: readonly PendingUse[], applied: readonly PendingUse[] = [], catalog: Catalog = DEFAULT_CATALOG): PlayerInfo[] {
  const adjusted = roster.map((p) => grantPlayer(p, pending, applied, catalog));
  const kind = grantKind(grantKey, catalog);
  if (kind === "dev_step") return adjusted.filter((p) => !devWaiting(pending, p.id, catalog) && devStepKey(p, catalog) != null);
  if (kind === "dev") return eligiblePlayers(grantKey, adjusted, catalog).filter((p) => !devWaiting(pending, p.id, catalog));
  if (kind === "mini_or_bulk" || kind === "custom_grant") return adjusted;
  return eligiblePlayers(grantKey, adjusted, catalog);
}

const no = (errors: string[], code: "invalid" | "limit" = "invalid"): GrantCheck => ({ ok: false, code, errors });
const count = (n: unknown): n is number => typeof n === "number" && Number.isInteger(n) && n >= 0;

/**
 * One use of `grantKey` (named `label`) with `left` still held. A custom grant takes a note (and a player, if it is about one); the
 * Mini Steroid / Special Bulk takes one player and how many of each; everything else is the store item's own form, one at a time.
 */
export function checkGrantUse(grantKey: string, label: string, left: number, req: GrantRequest, ctx: GrantContext): GrantCheck {
  const catalog = ctx.catalog ?? DEFAULT_CATALOG;
  const kind = grantKind(grantKey, catalog);
  if (!kind) return no([`${label} can't be used from the site.`]);
  if (left < 1) return no([`You've used all of your ${label}.`]);
  const adjusted = new Map([...ctx.roster].map(([id, p]) => [id, grantPlayer(p, ctx.pending, ctx.applied, catalog)] as const));
  const people: PlayerInfo[] = [];
  for (const w of req.players || []) {
    const p = adjusted.get(Number(w.id));
    if (!p) return no(["That player isn't on your team."]);
    people.push(p);
  }
  const who = (p: PlayerInfo) => `${p.name} (${p.pos})`;
  const listed = people.map((p) => ({ id: String(p.id), name: p.name, position: p.pos }));
  const limit = (itemKey: string, qty = 1) => (ctx.counts ? limitErrorForUse(ctx.starts, ctx.now, ctx.uses, itemKey, qty, catalog) : null);
  const oneOnly = () => (people.length === 1 ? null : no([people.length ? `${label} goes on one player.` : `Pick the player for ${label}.`]));

  if (kind === "custom_grant") {
    if (people.length > 1) return no([`${label} goes on one player at most.`]);
    const note = (req.note || "").trim();
    if (!note) return no([`Say what you want done: ${label} needs a note for the admin.`]);
    if (note.length > NOTE_MAX) return no([`The note is ${note.length} characters; the most is ${NOTE_MAX}.`]);
    return { ok: true, itemKey: grantKey, qty: 1, details: { players: listed, note } };
  }

  if (kind === "mini_or_bulk") {
    const wrong = oneOnly();
    if (wrong) return wrong;
    const mini = req.units?.mini ?? 0, bulk = req.units?.bulk ?? 0;
    if (!count(mini) || !count(bulk) || mini + bulk < 1) return no(["Say how many to use: Mini Steroid, Special Bulk, or some of each."]);
    if (mini + bulk > left) return no([`You have ${left} left, and that is ${mini + bulk}.`]);
    const errors = [mini ? limit("steroid", mini) : null, bulk ? limit("bulking", bulk) : null].filter((e): e is string => e != null);
    if (errors.length) return no(errors, "limit");
    return { ok: true, itemKey: grantKey, qty: mini + bulk, details: { players: listed, units: { mini, bulk } } };
  }

  // the store's items, and the Dev Increase once its step is worked out
  let key = grantKey;
  if (kind === "dev_step" || kind === "dev") {
    const wrong = oneOnly();
    if (wrong) return wrong;
    const p = people[0];
    if (devWaiting(ctx.pending, p.id, catalog)) return no([devWaitingText(who(p))]);
    if (kind === "dev_step") {
      const step = devStepKey(p, catalog);
      if (!step) return no([p.dev >= 3 ? `${who(p)} is already X-Factor.` : `${who(p)}'s dev trait isn't known, so he can't take a ${label}.`]);
      key = step;
    }
  }
  const season = Math.max(1, seasonOf(ctx.now, ctx.starts)); // only the caps read it
  const checked = checkUse(key, season, { players: req.players, choice: req.choice, note: req.note }, adjusted, { capped: ctx.capped }, catalog);
  if (!checked.ok) return no(checked.errors);
  const over = limit(key);
  if (over) return no([over], "limit");
  return { ok: true, itemKey: key, qty: 1, details: checked.details };
}
