// Buying and using store items from the site (Nick, 2026-12-16, store rebuild phase 2). Tickets and inventories stay in
// UnbelievaBoat (except the items an admin added, which are held on this site: siteHeld.ts); this decides the order of things and what is recorded. Pure of I/O: UnbelievaBoat (UbPort) and the database
// (StoreDb) are passed in, so the tests run it against fakes. The real ones are wired in site.ts.
//
// Every buy or use holds a per-member lock (store_locks, across server instances) from its first read to its last write, so two taps
// can't both pass the same balance, limit or amnesty check.
// Buy: checks first (item in UnbelievaBoat's store, inventory readable, amnesty rule, enough Tickets), then the purchase row is
// written under the request's id (a repeat finds it and does nothing), then Tickets are taken, then the item is added; if adding is
// refused the Tickets go back. Nothing is charged when the store can't be reached or lacks permission.
// Several at once (Nick, 2027-01-01) are one row of qty N until they are confirmed (one charge of N x the price, one add of N, one
// flag for an admin), then N rows of one, so each is held, counted and refunded like a single buy. Their add is proven by an inventory
// that shows exactly N more, whatever UnbelievaBoat answered.
// Use: checks first (held, the member's own player, the item's rules, the season's limits), then the use row (status pending, for an
// admin to apply in Madden), then the item is taken from the inventory; if that is refused the row is removed.
// Refund (Nick, 2026-12-16): of an item bought in the new store. The purchase row is claimed first (refund_state none -> refunding, one
// conditional update, so two taps or two devices refund once), then the item is taken from the inventory and the inventory is read back
// (exactly one fewer), and only then are the Tickets given back. An unknown failure can therefore never give Tickets while the item stays.
//
// The rule for every money or inventory step: when the outcome is unknown (a timeout, a server error, a follow-up read that fails or
// doesn't match), nothing is refunded, retried or removed. The row is kept and flagged for an admin (needs_review), and the member is
// told it needs an admin and not to try again, with the request id. Only a clear refusal (a 4xx) is undone automatically.
import { DEFAULT_CATALOG } from "./catalogDoc/defaults";
import { byKey, CATALOG_UNREAD, forSale, itemLabel } from "./catalogDoc/lookup";
import type { Catalog, CatalogItem } from "./catalogDoc/types";
import { needsUbHeld, siteBalances, siteHeld, siteKeyOfId } from "./siteHeld";
import { heldRows, storeItemFor, type UbHeld } from "./catalog";
import { heldCounts } from "./plan";
import { refundableOf, type SitePurchase } from "./refund";
import { BOOST_MOVED_TEXT, boostMoved, applyPending, checkUse, kindOfUse, type PendingUse, type PlayerInfo, type UseDetails, type BoostExpect, type UseRequest } from "./eligibility";
import { buyRoom, limitErrorForUse } from "./limits";
import { MAX_UNITS, shortOf, unitsOf, type Room } from "./quantity";
import { seasonOf, type StoredPurchase, type StoredUse } from "./report";
import { UbError, ubMessage, type UbPort } from "./ub";
import type { Snapshot } from "./verify";

/** "room": a purchase of several that the limits don't leave room for. Unlike "limit" it is only given after the request id was looked
 *  for, so the page can forget a lost try's id and let the quantity be changed (post.ts). */
export type ErrCode = "room" | "bad" | "unavailable" | "permission" | "not_in_store" | "not_held" | "invalid" | "limit" | "funds" | "duplicate" | "busy" | "ub" | "refund_failed" | "unconfirmed" | "needs_admin" | "not_refundable" | "price_changed" | "changed";

export type Fail = {
  ok: false; code: ErrCode; error: string;
  /** Each thing wrong, for a form. */
  errors?: string[];
  /** The outcome is unknown or needs fixing by hand: the page locks the dialog and the member must not try again. */
  needsAdmin?: true;
};
export type BuyDone = { ok: true; item: string; /** The Tickets paid, for all of them. */ price: number; /** How many, when more than one. */ qty?: number; /** Tickets after, when UnbelievaBoat said. */ balance?: number };
export type RefundDone = { ok: true; item: string; key: string; /** The Tickets given back. */ price: number; /** Tickets after, when UnbelievaBoat said. */ balance?: number; /** When the refunded purchase was made (the chart of that season redraws). */ boughtAt: string };
export type UseDone = { ok: true; item: string; /** The catalog key of the item used. */ key: string; details: UseDetails };

/** A site purchase or use row (store_purchases / store_uses columns, camelCased). */
export type PurchaseRow = { messageId: string; discordUserId: string; itemKey: string; rawName: string; qty: number; amount: number; boughtAt: string; needsReview: boolean; reviewNote: string | null };
export type UseRow = { messageId: string; discordUserId: string; itemKey: string; rawName: string; qty: number; carried: boolean; usedAt: string; details: UseDetails; status: "pending"; needsReview: boolean; reviewNote: string | null; /** The players' ratings before the use (verify.ts), saved with it when migration 0021 is run. */ before?: Snapshot | null };

/** What a row's review note starts with while its request is still going through (an admin must not resolve it yet: resolve.ts). */
export const IN_PROGRESS_NOTE = "request in progress";

/** A row is written flagged "in progress" and unflagged only once the request is confirmed done: a function that is killed or times out
 *  half-way (after the charge, say) leaves a row an admin can find, never a silent one. */
const inProgress = (requestId: string) => ({ needsReview: true, reviewNote: `${IN_PROGRESS_NOTE} (${requestId})` });

/** The database side. Methods throw StoreUnavailable when a table (or a migration 0019 column) isn't there. */
export type StoreDb = {
  purchases(discordId: string): Promise<StoredPurchase[]>;
  uses(discordId: string): Promise<StoredUse[]>;
  /** The member's site uses still waiting for an admin, redeemed items' included. */
  pending(discordId: string): Promise<PendingUse[]>;
  /** The member's uses, store and redeemed, that an admin applied after the league data was pulled (`syncedAt`) and that aren't confirmed in
   *  Madden: the data doesn't show them yet. `syncedAt` unknown: the ones still being checked. Read after `pending`, so a use applied
   *  between the two reads is counted twice rather than missed. */
  applied(discordId: string, syncedAt: string | null): Promise<PendingUse[]>;
  /** "duplicate": a row with that message id exists already. */
  addPurchase(row: PurchaseRow): Promise<"ok" | "duplicate">;
  addUse(row: UseRow): Promise<"ok" | "duplicate">;
  /** Is there a row with this message id? A repeat of a request that was already sent is told so before anything else is looked at. */
  exists(kind: "purchase" | "use", messageId: string): Promise<boolean>;
  /** True when the row is gone. Only called when it is certain nothing moved in UnbelievaBoat. */
  drop(kind: "purchase" | "use", messageId: string): Promise<boolean>;
  /** Clears the "in progress" mark once the request is confirmed done. False when it couldn't. */
  clearFlag(kind: "purchase" | "use", messageId: string): Promise<boolean>;
  /** The same for a purchase of several: its one row becomes `rows` (the first under its own message id, the rest new), all unflagged, in
   *  ONE write, so it is never half done. False when it couldn't. Without it nothing is bought more than one at a time. */
  splitPurchase?(rows: PurchaseRow[]): Promise<boolean>;
  /** Does the member have a purchase or use marked needs_review (any of this league's rows, whoever's request it was)? Throws StoreUnavailable
   *  when the needs_review columns aren't there: nothing may move then. */
  blocked(discordId: string, exceptPurchase?: string): Promise<boolean>;
  /** Marks the row for an admin (needs_review, with a note). False when it couldn't (the columns aren't there yet, or a database error). */
  flag(kind: "purchase" | "use", messageId: string, note: string): Promise<boolean>;
  /** This member's lock (store_locks): "busy" while another request holds it. Throws StoreUnavailable without the table: no lock, no store. */
  lock(discordId: string, requestId: string): Promise<"ok" | "busy">;
  unlock(discordId: string, requestId: string): Promise<void>;
  /** The member's purchases made by the new store (message id "site:..."), every refund state. Throws StoreUnavailable until migration 0020 is run. */
  sitePurchases(discordId: string): Promise<SitePurchase[]>;
  /** Claims one purchase for a refund: one conditional update, refund_state none -> 'refunding' (flagged "in progress" with `note`), only while the
   *  row isn't refunded, claimed or flagged and its note is still `previousNote` (kept inside the new one). False when someone else got there
   *  first (or the request id was used already). */
  claimRefund(messageId: string, refundRequestId: string, note: string, previousNote: string | null): Promise<boolean>;
  /** Gives the claim back after a clean refusal (nothing moved): refunding -> none, unflagged, the review note back to `previousNote`. False when it couldn't. */
  releaseRefund(messageId: string, refundRequestId: string, previousNote: string | null): Promise<boolean>;
  /** Marks the purchase refunded (state, time, amount, request id) and clears its flag. False when it couldn't. */
  finishRefund(messageId: string, refundRequestId: string, amount: number, at: string): Promise<boolean>;
};
export class StoreUnavailable extends Error {}

export type Deps = {
  ub: UbPort;
  db: StoreDb;
  /** When each season starts (the store tracker's). */
  starts: string[];
  now: () => Date;
  /** Called once something was recorded (the site redraws the tracker's chart). Never throws into the result. */
  recorded?: (kind: "purchase" | "use", at: string) => Promise<void> | void;
  log?: (message: string) => void;
  /** Called when a request is flagged for an admin (a purchase, use or refund whose outcome is unknown): the admins' channel gets a line. Never throws into the result. */
  flagged?: (n: { kind: "purchase" | "use" | "refund"; discordId: string; requestId: string; note: string }) => void;
  /** Whose request this is (set by buyItem, consumeItem and refundItem for flagged()). */
  member?: string;
  /** The league's catalog (catalogDoc/db.ts loadCatalog). null: it couldn't be read, so nothing is bought, used or refunded. Left out: the
   *  built-in one. */
  catalog?: Catalog | null;
  /** The catalog as it is this moment (null: unreadable), read again before an added item is charged for. Left out: `catalog`. */
  reload?: () => Promise<Catalog | null>;
};

/** What the route answers for each kind of failure. */
export function httpStatus(code: ErrCode): number {
  switch (code) {
    case "bad": case "invalid": return 400;
    case "not_held": case "limit": case "room": case "funds": case "duplicate": case "busy": case "needs_admin": case "not_refundable": case "price_changed": case "changed": return 409;
    case "permission": case "unavailable": case "not_in_store": return 503;
    default: return 502;
  }
}

const fail = (code: ErrCode, error: string, errors?: string[]): Fail => ({ ok: false, code, error, ...(errors ? { errors } : {}) });
const failFrom = (e: unknown): Fail => {
  if (e instanceof StoreUnavailable) return fail("unavailable", e.message);
  if (e instanceof UbError && e.kind === "permission") return fail("permission", ubMessage(e));
  return fail("ub", ubMessage(e));
};
/** A failure only an admin can sort out: the page locks the dialog, and the member is told not to try again. */
const adminFail = (code: "unconfirmed" | "refund_failed", what: string, requestId: string): Fail =>
  ({ ok: false, code, needsAdmin: true, error: `${what} This needs an admin: don't try again, and give them this request id: ${requestId}.` });

/** What the member is told while an earlier request of theirs waits for an admin. Nothing is bought or used until an admin resolves it. */
export const NEEDS_ADMIN_TEXT = "A previous store request needs an admin before you can buy or use again. Ask an admin to check it on the admin Store page's \"Needs an admin\" list.";
const blockedFail = (): Fail => ({ ok: false, code: "needs_admin", needsAdmin: true, error: NEEDS_ADMIN_TEXT });

/** Could the request have gone through although we got no clear answer (a timeout, a server error, anything unexpected)? */
const unclear = (e: unknown): boolean => !(e instanceof UbError) || e.ambiguous;

/** The id the page makes for one tap on Buy or Use: a retry or double click sends the same one. */
export const isRequestId = (s: unknown): s is string => typeof s === "string" && /^[0-9a-f-]{16,64}$/i.test(s);

// ---------- one at a time per member ----------
// In this server instance a queue (so a double tap waits, then finds its own row); across instances the store_locks row.
const tails = new Map<string, Promise<unknown>>();
export async function oneAtATime<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const before = tails.get(key) ?? Promise.resolve();
  const run = before.catch(() => undefined).then(fn);
  const tail = run.catch(() => undefined);
  tails.set(key, tail);
  try { return await run; } finally { if (tails.get(key) === tail) tails.delete(key); }
}

async function locked<T>(deps: Deps, discordId: string, requestId: string, fn: () => Promise<T>): Promise<T | Fail> {
  let got: "ok" | "busy";
  try { got = await deps.db.lock(discordId, requestId); } catch (e) { return failFrom(e); }
  if (got === "busy") return fail("busy", "Another purchase or use of yours is still going through. Wait a minute, check your items and Tickets, then try again.");
  try { return await fn(); } finally { await deps.db.unlock(discordId, requestId).catch((e) => deps.log?.(`store: couldn't release the lock for request ${requestId}: ${(e as Error).message}`)); }
}

const qtyIn = (inv: UbHeld[], itemId: string) => inv.filter((i) => i.itemId === itemId).reduce((a, i) => a + i.quantity, 0);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function record(deps: Deps, kind: "purchase" | "use", at: string) {
  try { await deps.recorded?.(kind, at); } catch (e) { deps.log?.(`store: the chart wasn't marked to redraw: ${(e as Error).message}`); }
}

/** Keeps the row and marks it for an admin. The log line always has the request id, even when the row couldn't be marked. */
async function flagRow(deps: Deps, kind: "purchase" | "use", messageId: string, requestId: string, note: string) {
  const marked = await deps.db.flag(kind, messageId, note).catch(() => false);
  deps.log?.(`store: NEEDS AN ADMIN, ${kind} request ${requestId}: ${note}${marked ? "" : " (the row couldn't be marked; this log line is the only flag)"}`);
  try { deps.flagged?.({ kind: note.startsWith(REFUND_NOTE) ? "refund" : kind, discordId: deps.member ?? "", requestId, note }); } catch { /* telling the admins must not change the result */ }
}
/** The request is confirmed done: the "in progress" mark comes off. A mark that can't be cleared is only logged: the row stays listed for an admin. */
async function confirmed(deps: Deps, kind: "purchase" | "use", messageId: string, requestId: string) {
  if (!(await deps.db.clearFlag(kind, messageId).catch(() => false))) deps.log?.(`store: ${kind} request ${requestId} is done but its "in progress" mark couldn't be cleared; it stays listed for an admin`);
}
/** What the id of the 2nd and later rows of a purchase of several adds to the first's. No request id may hold it, so no request can ever
 *  name another's row. */
const UNIT_MARK = "--";

/** A purchase is confirmed done: its "in progress" mark comes off; one of several is split into its units in the same write. A split that
 *  fails is tried once more (the same rows under the same member lock: writing them twice changes nothing), then flagged for an admin. */
async function boughtDone(deps: Deps, row: PurchaseRow, requestId: string) {
  if (row.qty === 1) return confirmed(deps, "purchase", row.messageId, requestId);
  const units = Array.from({ length: row.qty }, (_, i): PurchaseRow => ({
    ...row, messageId: i ? `${row.messageId}${UNIT_MARK}${i + 1}` : row.messageId, qty: 1, amount: row.amount / row.qty, needsReview: false, reviewNote: null,
  }));
  const split = () => deps.db.splitPurchase!(units).catch((e) => { deps.log?.(`store: splitting the purchase of request ${requestId} failed: ${(e as Error).message}`); return false; });
  if ((await split()) || (await split())) return;
  await flagRow(deps, "purchase", row.messageId, requestId, `done: ${row.amount} Tickets taken and ${row.qty} x ${row.rawName} given, but the purchase couldn't be split; mark resolved, don't remove`);
}
/** Removes a row after a clear refusal, when nothing moved. A row that can't be removed is flagged instead. */
async function dropRow(deps: Deps, kind: "purchase" | "use", messageId: string, requestId: string, note: string) {
  if (!(await deps.db.drop(kind, messageId).catch(() => false))) await flagRow(deps, kind, messageId, requestId, `${note}; the row couldn't be removed`);
}

type Refund = "refunded" | "not_refunded" | "unknown";
/**
 * Gives `price` back. A clear refusal is tried once more; a timeout or server error is never repeated (the first may have landed): the
 * balance is read and compared with `postBalance` (what it was right after the charge), and anything but an exact match is "unknown".
 */
async function refund(deps: Deps, discordId: string, price: number, label: string, postBalance: number | undefined): Promise<Refund> {
  for (let tries = 0; tries < 2; tries++) {
    try {
      await deps.ub.adjust(discordId, price, `CFM store: refund, ${label} wasn't added`);
      return "refunded";
    } catch (e) {
      if (unclear(e)) {
        const b = await deps.ub.balance(discordId).catch(() => null);
        return b != null && postBalance != null && b === postBalance + price ? "refunded" : "unknown";
      }
      if (tries === 0) await sleep(300);
    }
  }
  return "not_refunded";
}

/** Buys `quantity` (left out: one) of `itemKey` for `discordId`: all of them or none. */
export async function buyItem(deps0: Deps, req: { discordId: string; itemKey: string; requestId: string; quantity?: number; /** The Tickets the member was shown for one (the site's Buy and /store buy send it): another price now charges nothing. */ expectPrice?: number; /** A planned stat upgrade: what the plan showed it adding. */ expect?: BoostExpect & { choice?: string } }): Promise<BuyDone | Fail> {
  const deps: Deps = { ...deps0, member: req.discordId };
  if (deps.catalog === null) return fail("unavailable", CATALOG_UNREAD);
  const catalog = deps.catalog ?? DEFAULT_CATALOG;
  const item = byKey(catalog, req.itemKey);
  if (!item || !isRequestId(req.requestId) || req.requestId.includes(UNIT_MARK) || !req.discordId) return fail("bad", "That isn't an item in the store.");
  const qty = req.quantity ?? 1;
  // a planned stat upgrade is one; the later rows' ids must still be request ids (resolve.ts)
  if (!Number.isInteger(qty) || qty < 1 || (qty > 1 && (req.expect || req.requestId.length > 54))) return fail("bad", "That isn't a quantity the store can sell.");
  if (qty > MAX_UNITS) return fail("limit", `The most in one purchase is ${MAX_UNITS.toLocaleString("en-US")}.`);
  // hidden and deleted items are never sold, whoever asks (held ones can still be used)
  if (!forSale(item)) return fail("limit", `${item.label} is no longer sold.`);
  if (req.expectPrice != null && req.expectPrice !== item.price) return fail("price_changed", `The price changed to ${item.price.toLocaleString("en-US")} Tickets; check and buy again.`);
  const rid = req.requestId, messageId = `site:${rid}`;
  return oneAtATime(`buy:${req.discordId}`, () => locked(deps, req.discordId, rid, async (): Promise<BuyDone | Fail> => {
    const { ub, db } = deps;
    try {
      // under the member's lock no honest request of theirs is still in progress, so a row marked for review is a stuck one: stop before anything moves
      if (await db.blocked(req.discordId)) return blockedFail();
      if (await db.exists("purchase", messageId)) return fail("duplicate", "That purchase was already sent. Reload the page to see where it stands.");
      if (qty > 1 && !db.splitPurchase) return fail("unavailable", "Only one can be bought at a time right now.");
      if (item.holding === "site") return await buySite(deps, catalog, item, req.discordId, rid, qty, req.expect);
      const [found, inv] = await Promise.all([ub.storeItems(), ub.inventory(req.discordId)]); // reading the inventory also proves the app may use it
      const [purchases, uses] = await Promise.all([db.purchases(req.discordId), db.uses(req.discordId)]);
      const ubItem = storeItemFor(req.itemKey, found, catalog);
      if (!ubItem) return fail("not_in_store", `${item.label} isn't in UnbelievaBoat's store yet. Ask an admin to add it.`);
      const room = buyRoom(req.itemKey, purchases, uses, heldCounts([...heldRows(inv, found, catalog), ...siteHeld(purchases, uses, catalog)]), catalog, { starts: deps.starts, now: deps.now() }, qty);
      const checked = await fits(ub, item, qty, room, req.discordId);
      if ("ok" in checked) return checked;
      const { bal } = checked, total = item.price * qty, what = unitsOf(item.label, qty);
      const had = qtyIn(inv, ubItem.id);

      // the purchase row first: a second tap with the same request id stops here, before any Tickets move
      const at = deps.now().toISOString();
      const row: PurchaseRow = { messageId, discordUserId: req.discordId, itemKey: req.itemKey, rawName: ubItem.name, qty, amount: total, boughtAt: at, ...inProgress(rid) };
      if ((await db.addPurchase(row)) === "duplicate") return fail("duplicate", "That purchase was already sent. Reload the page to see where it stands.");
      deps.log?.(`store: buying ${unitsOf(req.itemKey, qty)} for ${req.discordId}, request ${rid}: price ${total}, balance ${bal}`);

      const charged = await charge(deps, req.discordId, what, total, messageId, rid, bal);
      if ("ok" in charged) return charged;
      const after = charged.after;

      // give the item
      const adding = unitsOf(ubItem.name, qty);
      // several are proven by the inventory even when the add was answered with a success: UnbelievaBoat's quantity isn't verified live
      let prove = qty > 1, answered = false;
      try {
        await ub.addItem(req.discordId, ubItem.id, qty);
        answered = true;
      } catch (e) {
        if (unclear(e)) prove = true;
        else {
          const r = await refund(deps, req.discordId, total, what, after);
          if (r === "refunded") {
            await dropRow(deps, "purchase", messageId, rid, "refunded after adding the item was refused");
            const why = e instanceof UbError && e.kind === "permission" ? ubMessage(e) : `The item couldn't be added (${ubMessage(e)}).`;
            return fail(e instanceof UbError && e.kind === "permission" ? "permission" : "ub", `${why} Your Tickets were given back.`);
          }
          await flagRow(deps, "purchase", messageId, rid, `${total} Tickets were taken, adding ${adding} was refused (${ubMessage(e)}) and the refund ${r === "unknown" ? "isn't confirmed" : "failed"}`);
          return adminFail(r === "unknown" ? "unconfirmed" : "refund_failed", "Your Tickets were taken but the item couldn't be added.", rid);
        }
      }
      if (prove) {
        // may have been added: only an inventory that shows exactly as many more is proof; no refund unless it is clearly refused
        const read = () => ub.inventory(req.discordId).then((i) => qtyIn(i, ubItem.id))
          .catch((e) => { deps.log?.(`store: couldn't read the inventory after adding, request ${rid}: ${(e as Error).message}`); return null; });
        let q = await read();
        // the add was answered with a success: one read that fails isn't worth an admin, so it is tried once more
        if (q == null && answered) { await sleep(300); q = await read(); }
        if (q !== had + qty) {
          await flagRow(deps, "purchase", messageId, rid, `${total} Tickets were taken and adding ${adding} wasn't confirmed: held ${had} before, ${q ?? "unreadable"} after`);
          return adminFail("unconfirmed", "Your Tickets were taken but UnbelievaBoat didn't confirm the item was added.", rid);
        }
      }
      await boughtDone(deps, row, rid);
      await record(deps, "purchase", at);
      return { ok: true, item: item.label, price: total, ...(qty > 1 ? { qty } : {}), balance: after ?? (await ub.balance(req.discordId).catch(() => undefined)) };
    } catch (e) {
      return failFrom(e);
    }
  }));
}

/** The refusal when `qty` of an item don't fit its limits (`room`) or the member's Tickets, else the balance they were judged by. */
async function fits(ub: UbPort, item: CatalogItem, qty: number, room: Room, discordId: string): Promise<Fail | { bal: number }> {
  const refuse = (code: "limit" | "funds", error: string) => fail(code === "limit" && qty > 1 ? "room" : code, error);
  // a full limit is said without asking for the balance
  if (room.room < 1) return refuse("limit", room.block!);
  const bal = await ub.balance(discordId);
  const short = shortOf(item.label, item.price, qty, bal, room);
  return short ? refuse(short.code, short.error) : { bal };
}

/** Takes the price of a purchase whose row is already written (`price`: all of it; `what`: "OTA", "3 x OTA"). A failure is the answer to
 *  give; else the balance after, when it was said. */
async function charge(deps: Deps, discordId: string, what: string, price: number, messageId: string, rid: string, bal: number): Promise<Fail | { after: number | undefined }> {
  const { ub } = deps;
  let after: number | undefined;
  try {
    after = await ub.adjust(discordId, -price, `CFM store: ${what}`);
  } catch (e) {
    if (!unclear(e)) { await dropRow(deps, "purchase", messageId, rid, `the charge was refused (${ubMessage(e)})`); return failFrom(e); }
    // a timeout or server error: only an exact balance of "before minus the price" shows it went through; anything else is unknown
    const b = await ub.balance(discordId).catch(() => null);
    if (b !== bal - price) {
      await flagRow(deps, "purchase", messageId, rid, `the charge of ${price} wasn't confirmed: balance was ${bal} before and ${b ?? "unreadable"} after`);
      return adminFail("unconfirmed", "UnbelievaBoat didn't confirm whether your Tickets were taken.", rid);
    }
    after = b;
  }

  // the balance came back negative: it changed between the check and the charge (a spend outside the site); put it back
  if (after != null && after < 0) {
    const r = await refund(deps, discordId, price, what, after);
    if (r === "refunded") { await dropRow(deps, "purchase", messageId, rid, "refunded after the balance went negative"); return fail("funds", `Your balance changed while buying and you didn't have enough Tickets. Nothing was bought and your ${price.toLocaleString("en-US")} Tickets were given back.`); }
    await flagRow(deps, "purchase", messageId, rid, `the balance went to ${after} after the charge and the refund ${r === "unknown" ? "isn't confirmed" : "failed"}`);
    return adminFail(r === "unknown" ? "unconfirmed" : "refund_failed", "Your balance went negative while buying.", rid);
  }
  return { after };
}

/** Buying an item an admin added: the Tickets are taken and the purchase row is the item (nothing goes into UnbelievaBoat's inventory).
 *  Under the member's lock, after the needs_review and repeat checks. */
async function buySite(deps: Deps, catalog: Catalog, item: CatalogItem, discordId: string, rid: string, qty: number, expect?: BoostExpect & { choice?: string }): Promise<BuyDone | Fail> {
  const { ub, db } = deps, messageId = `site:${rid}`;
  // what is held comes from these rows, refunds included: without them (migration 0020) the item can't be held, so it isn't sold
  const rows = await db.sitePurchases(discordId);
  const [purchases, uses] = await Promise.all([db.purchases(discordId), db.uses(discordId)]);
  let held = siteHeld(rows, uses, catalog);
  if (needsUbHeld(item.key, catalog)) {
    const [found, inv] = await Promise.all([ub.storeItems(), ub.inventory(discordId)]);
    held = [...held, ...heldRows(inv, found, catalog)];
  }
  const room = buyRoom(item.key, purchases, uses, heldCounts(held), catalog, { starts: deps.starts, now: deps.now() }, qty);
  const checked = await fits(ub, item, qty, room, discordId);
  if ("ok" in checked) return checked;
  const { bal } = checked, total = item.price * qty;

  const at = deps.now().toISOString();
  const row: PurchaseRow = { messageId, discordUserId: discordId, itemKey: item.key, rawName: item.label, qty, amount: total, boughtAt: at, ...inProgress(rid) };
  if ((await db.addPurchase(row)) === "duplicate") return fail("duplicate", "That purchase was already sent. Reload the page to see where it stands.");
  deps.log?.(`store: buying ${unitsOf(item.key, qty)} (held on the site) for ${discordId}, request ${rid}: price ${total}, balance ${bal}`);

  // Read again now that the row is written, before any Tickets move: an admin may have taken the item out since this request read the
  // catalog. (A save looks for rows again after it writes, catalogDoc/db.ts: either it sees this row, or this read sees its change.)
  const fresh = deps.reload ? await deps.reload().catch(() => null) : catalog;
  const now = fresh ? byKey(fresh, item.key) : undefined;
  const changed = !fresh ? fail("unavailable", CATALOG_UNREAD)
    : !now || !forSale(now) ? fail("limit", `${item.label} is no longer sold.`)
    : now.price !== item.price ? fail("price_changed", `The price changed to ${now.price.toLocaleString("en-US")} Tickets; check and buy again.`)
    : expect && boostMoved(now, expect.choice, expect) ? fail("changed", BOOST_MOVED_TEXT)
    : null;
  if (changed) { await dropRow(deps, "purchase", messageId, rid, "the item changed in the store before the charge"); return changed; }
  const charged = await charge(deps, discordId, unitsOf(item.label, qty), total, messageId, rid, bal);
  if ("ok" in charged) return charged;
  // clearing the mark is what makes the item theirs: a mark that can't be cleared leaves it for an admin
  await boughtDone(deps, row, rid);
  await record(deps, "purchase", at);
  return { ok: true, item: item.label, price: total, ...(qty > 1 ? { qty } : {}), balance: charged.after ?? (await ub.balance(discordId).catch(() => undefined)) };
}

/**
 * The checks of a use that need no write: the item's rules on the member's own players (the roster as it will be once the waiting
 * uses are applied in Madden, `pending` holding the applied ones the data doesn't show yet too) and the season's limits. consumeItem runs it before anything is recorded; /store use runs it again
 * (read-only) before it shows Confirm, so an ineligible use is refused up front.
 */
export function checkUseRequest(starts: string[], now: Date, key: string, season: number, uses: StoredUse[], pending: PendingUse[], roster: Map<number, PlayerInfo>, req: UseRequest, catalog: Catalog = DEFAULT_CATALOG): { ok: true; details: UseDetails } | Fail {
  const adjusted = new Map([...roster].map(([id, p]) => [id, applyPending(p, pending, catalog)] as const));
  if (req.expect && boostMoved(byKey(catalog, key), req.choice, req.expect)) return fail("changed", BOOST_MOVED_TEXT);
  const check = checkUse(key, season, req, adjusted, {}, catalog);
  if (!check.ok) return fail("invalid", check.errors[0], check.errors);
  const limit = limitErrorForUse(starts, now, uses, key, 1, catalog);
  if (limit) return fail("limit", limit);
  return { ok: true, details: check.details };
}

export type UseInput = UseRequest & {
  discordId: string;
  /** The UnbelievaBoat item the member holds and wants to use. */
  ubItemId: string;
  requestId: string;
  /** The members' own team's players (never anyone else's), as the league data has them. */
  roster: Map<number, PlayerInfo>;
  /** The member's team (abbreviation), kept in the use's details for the admin queue. */
  team?: string;
  /** The players' ratings just before, from the synced league data (verify.ts): kept with the use to check it against Madden after it is applied. */
  before?: Snapshot | null;
  /** When the league data the roster comes from was pulled. */
  syncedAt?: string | null;
};

/** Uses one held item on players of the member's own team. */
export async function consumeItem(deps0: Deps, req: UseInput): Promise<UseDone | Fail> {
  const deps: Deps = { ...deps0, member: req.discordId };
  if (deps.catalog === null) return fail("unavailable", CATALOG_UNREAD);
  const catalog = deps.catalog ?? DEFAULT_CATALOG;
  if (!isRequestId(req.requestId) || !req.discordId || !req.ubItemId) return fail("bad", "That request wasn't understood.");
  const rid = req.requestId, messageId = `site:${rid}`;
  return oneAtATime(`use:${req.discordId}`, () => locked(deps, req.discordId, rid, async (): Promise<UseDone | Fail> => {
    const { ub, db } = deps;
    try {
      if (await db.blocked(req.discordId)) return blockedFail();
      if (await db.exists("use", messageId)) return fail("duplicate", "That use was already sent. Reload the page to see where it stands.");
      const siteKey = siteKeyOfId(req.ubItemId);
      if (siteKey) return await consumeSite(deps, catalog, siteKey, req, messageId);
      const [inv, found] = await Promise.all([ub.inventory(req.discordId), ub.storeItems().catch(() => undefined)]);
      const row = heldRows(inv, found, catalog).find((h) => h.itemId === req.ubItemId);
      if (!row) return fail("not_held", "You don't hold that item.");
      const now = deps.now(), season = seasonOf(now, deps.starts);
      if (season < 1) return fail("limit", "No season has started yet, so nothing can be used.");
      if (!kindOfUse(row.key, catalog)) return fail("invalid", `${itemLabel(catalog, row.key, row.name)} can't be used from the site.`);
      const [uses, pending] = await Promise.all([db.uses(req.discordId), db.pending(req.discordId)]);
      const applied = await db.applied(req.discordId, req.syncedAt ?? null);

      const check = checkUseRequest(deps.starts, now, row.key, season, uses, [...applied, ...pending], req.roster, { players: req.players, choice: req.choice, note: req.note, expect: req.expect }, catalog);
      if (!check.ok) return check;

      const at = now.toISOString();
      const details: UseDetails = { ...check.details, ...(req.team ? { team: req.team } : {}) };
      const useRow: UseRow = { messageId, discordUserId: req.discordId, itemKey: row.key, rawName: row.name, qty: 1, carried: row.carried, usedAt: at, details, status: "pending", ...(req.before ? { before: req.before } : {}), ...inProgress(rid) };
      if ((await db.addUse(useRow)) === "duplicate") return fail("duplicate", "That use was already sent. Reload the page to see where it stands.");
      deps.log?.(`store: using ${row.key} for ${req.discordId}, request ${rid}: held ${row.qty}`);

      const had = qtyIn(inv, req.ubItemId);
      let now2: number | null = null; // the inventory after, when it was read
      try {
        await ub.removeItem(req.discordId, req.ubItemId, 1);
      } catch (e) {
        if (!unclear(e)) { await dropRow(deps, "use", messageId, rid, `taking the item was refused (${ubMessage(e)})`); return failFrom(e); }
        // a timeout or server error: only an inventory that shows exactly one fewer is proof
        now2 = await ub.inventory(req.discordId).then((i) => qtyIn(i, req.ubItemId)).catch(() => null);
        if (now2 !== had - 1) {
          await flagRow(deps, "use", messageId, rid, `taking ${row.name} from the inventory wasn't confirmed: held ${had} before, ${now2 ?? "unreadable"} after`);
          return adminFail("unconfirmed", "UnbelievaBoat didn't confirm the item was taken from your inventory.", rid);
        }
      }
      // it should be exactly one fewer; more means UnbelievaBoat read the quantity differently than we sent it
      if (now2 == null) now2 = await ub.inventory(req.discordId).then((i) => qtyIn(i, req.ubItemId)).catch(() => null);
      if (now2 != null && had - now2 !== 1) await flagRow(deps, "use", messageId, rid, `held ${had} before and ${now2} after using one ${row.name}`);
      else await confirmed(deps, "use", messageId, rid);
      await record(deps, "use", at);
      return { ok: true, item: itemLabel(catalog, row.key, row.name), key: row.key, details };
    } catch (e) {
      return failFrom(e);
    }
  }));
}

/** Using an item an admin added: the use row is all there is to it (one write, so it is never left half done). Under the member's lock. */
async function consumeSite(deps: Deps, catalog: Catalog, key: string, req: UseInput, messageId: string): Promise<UseDone | Fail> {
  const { db } = deps, id = req.discordId, rid = req.requestId;
  const rows = await db.sitePurchases(id);
  const [uses, pending] = await Promise.all([db.uses(id), db.pending(id)]);
  const applied = await db.applied(id, req.syncedAt ?? null);
  const row = siteHeld(rows, uses, catalog).find((h) => h.key === key);
  if (!row) return fail("not_held", "You don't hold that item.");
  const now = deps.now(), season = seasonOf(now, deps.starts);
  if (season < 1) return fail("limit", "No season has started yet, so nothing can be used.");
  if (!kindOfUse(key, catalog)) return fail("invalid", `${row.name} can't be used from the site.`);
  const check = checkUseRequest(deps.starts, now, key, season, uses, [...applied, ...pending], req.roster, { players: req.players, choice: req.choice, note: req.note, expect: req.expect }, catalog);
  if (!check.ok) return check;

  const at = now.toISOString();
  const details: UseDetails = { ...check.details, ...(req.team ? { team: req.team } : {}) };
  const useRow: UseRow = { messageId, discordUserId: id, itemKey: key, rawName: row.name, qty: 1, carried: false, usedAt: at, details, status: "pending", ...(req.before ? { before: req.before } : {}), needsReview: false, reviewNote: null };
  if ((await db.addUse(useRow)) === "duplicate") return fail("duplicate", "That use was already sent. Reload the page to see where it stands.");
  deps.log?.(`store: using ${key} (held on the site) for ${id}, request ${rid}: held ${row.qty}`);
  await record(deps, "use", at);
  return { ok: true, item: row.name, key, details };
}

/** What a refund's flagged note starts with (the "Needs an admin" list shows these as refunds). */
export const REFUND_NOTE = "refund";

/**
 * Refunds one `itemKey` the member bought in the new store: the item leaves their UnbelievaBoat inventory, then they get the Tickets that
 * purchase cost. For an item held on the site the claim of step 2 is what takes it (siteHeld.ts), and step 3 checks that it wasn't used
 * meanwhile. Which purchase and how many can be refunded is refund.ts; this is the order of things and the failures:
 *  1. checks (needs_review guard, the repeat of a request, what is held and refundable), the balance read for later;
 *  2. the purchase row is claimed (refund_state refunding, flagged "in progress"): two taps or devices can only claim it once;
 *  3. the item is taken (DELETE ...?quantity=1) and the inventory read back: exactly one fewer or nothing is credited;
 *  4. the Tickets are given back, confirmed by the answer or an exact balance;
 *  5. the row is marked refunded.
 * A clean refusal before anything changed gives the claim back. Anything unclear, or the item gone and the Tickets not confirmed, keeps the
 * claim, flags the row for an admin and is never retried.
 */
export async function refundItem(deps0: Deps, req: { discordId: string; itemKey: string; requestId: string; /** The Tickets the member was shown (the confirmation): compared with what the server would refund, never trusted. */ expectAmount: number }): Promise<RefundDone | Fail> {
  const deps: Deps = { ...deps0, member: req.discordId };
  if (deps.catalog === null) return fail("unavailable", CATALOG_UNREAD);
  const catalog = deps.catalog ?? DEFAULT_CATALOG;
  const item = byKey(catalog, req.itemKey);
  if (item && !item.refundable) return fail("not_refundable", `${item.label} can't be refunded here. Ask an admin.`);
  if (!item || !isRequestId(req.requestId) || !req.discordId || !Number.isInteger(req.expectAmount) || req.expectAmount <= 0) return fail("bad", "That isn't an item in the store.");
  const rid = req.requestId, ref = `site:${rid}`, id = req.discordId;
  return oneAtATime(`refund:${id}`, () => locked(deps, id, rid, async (): Promise<RefundDone | Fail> => {
    const { ub, db } = deps;
    try {
      // under the member's lock no honest request of theirs is still in progress, so a flagged row is a stuck one: stop before anything moves
      if (await db.blocked(id)) return blockedFail();
      const rows = await db.sitePurchases(id); // throws StoreUnavailable until migration 0020 is run
      if (rows.some((r) => r.refundRequestId === ref)) return fail("duplicate", "That refund was already sent. Reload the page to see where it stands.");
      const onSite = item.holding === "site";
      // an item held on the site is never looked for in UnbelievaBoat
      const [found, inv] = onSite ? [undefined, []] as const : await Promise.all([ub.storeItems(), ub.inventory(id)]); // reading the inventory also proves the app may use it
      const uses = await db.uses(id);
      const held = onSite ? siteHeld(rows, uses, catalog) : heldRows([...inv], found, catalog);
      const can = refundableOf(req.itemKey, held, rows, uses);
      const purchase = can.purchase;
      if (!purchase) return fail("not_refundable", `You can't refund ${item.label}. ${can.why ?? ""}`.trim());
      // the old "Extra OTA" rows are never taken; the new store's own item first when the member holds it
      const mine = held.filter((h) => h.key === req.itemKey && !h.carried);
      const target = mine.find((h) => h.itemId === (found && storeItemFor(req.itemKey, found, catalog)?.id)) ?? mine[0];
      if (!target) return fail("not_refundable", `You can't refund ${item.label}. You don't hold one.`);
      const price = purchase.amount, had = onSite ? target.qty : qtyIn([...inv], target.itemId);
      // the confirmation showed another amount (a different purchase would be refunded now): nothing has moved, the member looks again
      if (price !== req.expectAmount) return fail("not_refundable", `The refund changed since you looked: it is now ${price.toLocaleString("en-US")} Tickets, not ${req.expectAmount.toLocaleString("en-US")}. Reload and try again.`);
      const bal = await ub.balance(id);

      // claim the purchase: one conditional update, so a second tap (or another device) finds it taken and refunds nothing
      const startedAt = deps.now().toISOString();
      const before = purchase.reviewNote; // an earlier note (a refund that was marked "not refunded") is kept inside the claim's, and put back on release
      if (!(await db.claimRefund(purchase.messageId, ref, `${IN_PROGRESS_NOTE} (${rid}), refund started ${startedAt}`, before))) {
        return fail("not_refundable", `That ${item.label} was just refunded, or another refund of it is going through. Reload the page to see where it stands.`);
      }
      deps.log?.(`store: refunding ${req.itemKey} for ${id}, request ${rid}: purchase ${purchase.messageId}, price ${price}, held ${had}, balance ${bal}`);
      const flagIt = (note: string) => flagRow(deps, "purchase", purchase.messageId, rid, `${REFUND_NOTE} (request ${rid}): ${note}${before ? ` (earlier note: ${before})` : ""}`);
      const giveBack = () => db.releaseRefund(purchase.messageId, ref, before).catch(() => false);

      // the member lock may have run out under a slow request: if anything else of theirs is waiting for an admin now, undo the claim and stop
      let others: boolean;
      try { others = await db.blocked(id, purchase.messageId); } catch (e) {
        if (await giveBack()) return failFrom(e);
        await flagIt("couldn't check the member's other requests after the claim, and the claim couldn't be released");
        return adminFail("unconfirmed", "The refund couldn't be started, and it couldn't be cleared.", rid);
      }
      if (others) {
        if (await giveBack()) return blockedFail();
        await flagIt("another request of the member's is waiting for an admin, and the claim couldn't be released");
        return adminFail("unconfirmed", "The refund couldn't be started, and it couldn't be cleared.", rid);
      }

      // take the item first: whatever goes wrong after this, Tickets are never given while the item stays
      if (onSite) {
        // the claimed purchase no longer counts, so the item is gone. Read again: below zero means it was used meanwhile (a use that
        // outran the member's lock), and nothing may be credited
        const left = await Promise.all([db.sitePurchases(id), db.uses(id)]).then(([p, u]) => siteBalances(p, u).get(req.itemKey) ?? 0).catch(() => null);
        if (left == null || left < 0) {
          if (await giveBack()) return fail("not_refundable", `That ${item.label} couldn't be refunded just now. Reload the page to see where it stands.`);
          await flagIt(`${left == null ? "what is held couldn't be read" : "the item was used"} after the claim, and the claim couldn't be released; no Tickets were given back`);
          return adminFail("unconfirmed", "The refund couldn't be finished, so no Tickets were given back.", rid);
        }
      } else {
        let removeErr: unknown = null;
        try {
          await ub.removeItem(id, target.itemId, 1);
        } catch (e) {
          if (!unclear(e)) {
            // refused: nothing moved, so the claim is given back
            if (await giveBack()) return failFrom(e);
            await flagIt(`taking the item was refused (${ubMessage(e)}) and the claim couldn't be released`);
            return adminFail("unconfirmed", "UnbelievaBoat refused to take the item, and the refund couldn't be cleared.", rid);
          }
          removeErr = e;
        }
        // exactly one fewer, or no Tickets: the quantity parameter of the delete isn't verified live, and a timeout may have landed
        const now2 = await ub.inventory(id).then((i) => qtyIn(i, target.itemId)).catch(() => null);
        if (now2 !== had - 1) {
          await flagIt(`taking ${target.name} ${removeErr ? "wasn't confirmed" : "didn't remove exactly one"}: held ${had} before, ${now2 ?? "unreadable"} after; no Tickets were given back`);
          return adminFail("unconfirmed", "UnbelievaBoat didn't confirm exactly one item was taken from your inventory, so no Tickets were given back.", rid);
        }
      }

      // the item is gone: give the Tickets back
      let after: number | undefined;
      try {
        after = await ub.adjust(id, price, `CFM store: refund ${item.label}`);
      } catch (e) {
        if (!unclear(e)) {
          await flagIt(`item removed, ${price} Tickets not given back (UnbelievaBoat refused: ${ubMessage(e)})`);
          return adminFail("refund_failed", "Your item was taken but the Tickets couldn't be given back.", rid);
        }
        // a timeout or server error: only an exact balance of "before plus the price" shows it landed
        const b = await ub.balance(id).catch(() => null);
        if (b !== bal + price) {
          await flagIt(`item removed, ${price} Tickets not confirmed: balance was ${bal} before and ${b ?? "unreadable"} after`);
          return adminFail("unconfirmed", "Your item was taken but UnbelievaBoat didn't confirm the Tickets were given back.", rid);
        }
        after = b;
      }

      const at = deps.now().toISOString();
      if (!(await db.finishRefund(purchase.messageId, ref, price, at).catch(() => false))) {
        await flagIt(`done: item removed and ${price} Tickets given back, but the purchase couldn't be marked refunded`);
      }
      await record(deps, "purchase", purchase.boughtAt);
      return { ok: true, item: item.label, key: req.itemKey, price, boughtAt: purchase.boughtAt, balance: after ?? (await ub.balance(id).catch(() => undefined)) };
    } catch (e) {
      return failFrom(e);
    }
  }));
}
