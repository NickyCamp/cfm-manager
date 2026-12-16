// Buying and using store items from the site (Nick, 2026-12-16, store rebuild phase 2). Tickets and inventories stay in
// UnbelievaBoat; this decides the order of things and what is recorded. Pure of I/O: UnbelievaBoat (UbPort) and the database
// (StoreDb) are passed in, so the tests run it against fakes. The real ones are wired in site.ts.
//
// Buy: checks first (item exists in UnbelievaBoat's store, inventory readable, amnesty rule, enough Tickets), then the purchase row is
// written under the request's id (a double click or a retry finds it and does nothing), then Tickets are taken, then the item is
// added; if adding fails the Tickets go back. Nothing is charged when the store can't be reached or lacks permission.
// Use: checks first (held, the member's own player, the item's rules, the season's limits), then the use row (status pending,
// for an admin to apply in Madden), then the item is taken from the inventory; if that fails the row is removed.
import { ITEM_BY_KEY } from "./items";
import { heldOf, heldRows, storeItemFor, type UbHeld } from "./catalog";
import { applyPending, checkUse, kindOfUse, type PendingUse, type PlayerInfo, type UseDetails, type UseRequest } from "./eligibility";
import { buyBlock, limitErrorForUse } from "./limits";
import { seasonOf, type StoredPurchase, type StoredUse } from "./report";
import { UbError, ubMessage, type UbPort } from "./ub";

export type ErrCode = "bad" | "unavailable" | "permission" | "not_in_store" | "not_held" | "invalid" | "limit" | "funds" | "duplicate" | "ub" | "refund_failed" | "unconfirmed";

export type Fail = { ok: false; code: ErrCode; error: string; /** Each thing wrong, for a form. */ errors?: string[] };
export type BuyDone = { ok: true; item: string; price: number; /** Tickets after, when UnbelievaBoat said. */ balance?: number };
export type UseDone = { ok: true; item: string; details: UseDetails };

/** A site purchase or use row (store_purchases / store_uses columns, camelCased). */
export type PurchaseRow = { messageId: string; discordUserId: string; itemKey: string; rawName: string; qty: number; amount: number; boughtAt: string };
export type UseRow = { messageId: string; discordUserId: string; itemKey: string; rawName: string; qty: number; carried: boolean; usedAt: string; details: UseDetails; status: "pending" };

/** The database side. Methods throw StoreUnavailable when a table (or the migration 0019 column) isn't there. */
export type StoreDb = {
  purchases(discordId: string): Promise<StoredPurchase[]>;
  uses(discordId: string): Promise<StoredUse[]>;
  /** The member's site uses still waiting for an admin. */
  pending(discordId: string): Promise<PendingUse[]>;
  /** "duplicate": a row with that message id exists already. */
  addPurchase(row: PurchaseRow): Promise<"ok" | "duplicate">;
  addUse(row: UseRow): Promise<"ok" | "duplicate">;
  drop(kind: "purchase" | "use", messageId: string): Promise<void>;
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
};

/** What the route answers for each kind of failure. */
export function httpStatus(code: ErrCode): number {
  switch (code) {
    case "bad": case "invalid": return 400;
    case "not_held": case "limit": case "funds": case "duplicate": return 409;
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

/** The id the page makes for one tap on Buy or Use: a retry or double click sends the same one. */
export const isRequestId = (s: unknown): s is string => typeof s === "string" && /^[0-9a-f-]{16,64}$/i.test(s);

// ---------- one at a time per member (this server instance; the request id covers the rest) ----------
const tails = new Map<string, Promise<unknown>>();
export async function oneAtATime<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const before = tails.get(key) ?? Promise.resolve();
  const run = before.catch(() => undefined).then(fn);
  const tail = run.catch(() => undefined);
  tails.set(key, tail);
  try { return await run; } finally { if (tails.get(key) === tail) tails.delete(key); }
}

const qtyIn = (inv: UbHeld[], itemId: string) => inv.find((i) => i.itemId === itemId)?.quantity ?? 0;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function record(deps: Deps, kind: "purchase" | "use", at: string) {
  try { await deps.recorded?.(kind, at); } catch (e) { deps.log?.(`store: the chart wasn't marked to redraw: ${(e as Error).message}`); }
}

/** Buys one `itemKey` for `discordId`. */
export async function buyItem(deps: Deps, req: { discordId: string; itemKey: string; requestId: string }): Promise<BuyDone | Fail> {
  const item = ITEM_BY_KEY.get(req.itemKey);
  if (!item || !isRequestId(req.requestId) || !req.discordId) return fail("bad", "That isn't an item in the store.");
  return oneAtATime(`buy:${req.discordId}`, async () => {
    const { ub, db } = deps;
    const messageId = `site:${req.requestId}`;
    try {
      const [found, inv] = await Promise.all([ub.storeItems(), ub.inventory(req.discordId)]); // reading the inventory also proves the app may use it
      const [purchases, uses] = await Promise.all([db.purchases(req.discordId), db.uses(req.discordId)]);
      const ubItem = storeItemFor(req.itemKey, found);
      if (!ubItem) return fail("not_in_store", `${item.label} isn't in UnbelievaBoat's store yet. Ask an admin to add it.`);
      const block = buyBlock(req.itemKey, purchases, uses, heldOf(req.itemKey, heldRows(inv)));
      if (block) return fail("limit", block);
      const bal = await ub.balance(req.discordId);
      if (bal < item.price) return fail("funds", `${item.label} costs ${item.price.toLocaleString("en-US")} Tickets and you have ${bal.toLocaleString("en-US")}.`);

      // the purchase row first: a second tap with the same request id stops here, before any Tickets move
      const at = deps.now().toISOString();
      const row: PurchaseRow = { messageId, discordUserId: req.discordId, itemKey: req.itemKey, rawName: ubItem.name, qty: 1, amount: item.price, boughtAt: at };
      if ((await db.addPurchase(row)) === "duplicate") return fail("duplicate", "That purchase was already sent. Reload the page to see where it stands.");

      // take the Tickets
      let charged = false;
      try {
        await ub.adjust(req.discordId, -item.price, `CFM store: ${item.label}`);
        charged = true;
      } catch (e) {
        // a timeout or a server error may still have taken them: look at the balance before deciding
        if (e instanceof UbError && e.ambiguous) {
          const after = await ub.balance(req.discordId).catch(() => null);
          if (after == null) {
            await db.drop("purchase", messageId).catch(() => undefined);
            deps.log?.(`store: couldn't tell whether the charge for request ${req.requestId} went through`);
            return fail("unconfirmed", "UnbelievaBoat didn't confirm the charge. Check your Tickets balance before trying again; if they were taken and you have no item, tell an admin.");
          }
          charged = after <= bal - item.price;
        }
        if (!charged) { await db.drop("purchase", messageId).catch(() => undefined); return failFrom(e); }
      }

      // give the item
      let added = false, addError: unknown;
      try {
        await ub.addItem(req.discordId, ubItem.id, 1);
        added = true;
      } catch (e) {
        addError = e;
        if (e instanceof UbError && e.ambiguous) added = (await ub.inventory(req.discordId).then((i) => qtyIn(i, ubItem.id) > qtyIn(inv, ubItem.id)).catch(() => false));
      }
      if (!added) {
        // the Tickets go back, one retry
        let refunded = false;
        for (let tries = 0; tries < 2 && !refunded; tries++) {
          try { await ub.adjust(req.discordId, item.price, `CFM store: refund, couldn't add ${item.label}`); refunded = true; }
          catch (e) { if (tries === 0) await sleep(300); else deps.log?.(`store: refund for request ${req.requestId} failed: ${(e as Error).message}`); }
        }
        await db.drop("purchase", messageId).catch(() => undefined);
        if (!refunded) return fail("refund_failed", `${item.price.toLocaleString("en-US")} Tickets were taken but the item couldn't be added, and the Tickets couldn't be given back. Don't try again; tell an admin.`);
        const why = addError instanceof UbError && addError.kind === "permission" ? ubMessage(addError) : `The item couldn't be added (${ubMessage(addError)})`;
        return fail(addError instanceof UbError && addError.kind === "permission" ? "permission" : "ub", `${why} Your Tickets were given back.`);
      }
      await record(deps, "purchase", at);
      const balance = await ub.balance(req.discordId).catch(() => undefined);
      return { ok: true, item: item.label, price: item.price, balance } satisfies BuyDone;
    } catch (e) {
      return failFrom(e);
    }
  });
}

export type UseInput = UseRequest & {
  discordId: string;
  /** The UnbelievaBoat item the member holds and wants to use. */
  ubItemId: string;
  requestId: string;
  /** The members' own team's players (never anyone else's), as the league data has them. */
  roster: Map<number, PlayerInfo>;
};

/** Uses one held item on players of the member's own team. */
export async function consumeItem(deps: Deps, req: UseInput): Promise<UseDone | Fail> {
  if (!isRequestId(req.requestId) || !req.discordId || !req.ubItemId) return fail("bad", "That request wasn't understood.");
  return oneAtATime(`use:${req.discordId}`, async () => {
    const { ub, db } = deps;
    const messageId = `site:${req.requestId}`;
    try {
      const inv = await ub.inventory(req.discordId);
      const row = heldRows(inv).find((h) => h.itemId === req.ubItemId);
      if (!row) return fail("not_held", "You don't hold that item.");
      const now = deps.now(), season = seasonOf(now, deps.starts);
      if (season < 1) return fail("limit", "No season has started yet, so nothing can be used.");
      if (!kindOfUse(row.key)) return fail("invalid", `${ITEM_BY_KEY.get(row.key)?.label || row.name} can't be used from the site.`);
      const [uses, pending] = await Promise.all([db.uses(req.discordId), db.pending(req.discordId)]);

      // the roster as it will be once the waiting uses are applied in Madden
      const adjusted = new Map([...req.roster].map(([id, p]) => [id, applyPending(p, pending)] as const));
      const check = checkUse(row.key, season, { players: req.players, choice: req.choice, note: req.note }, adjusted);
      if (!check.ok) return fail("invalid", check.errors[0], check.errors);
      const limit = limitErrorForUse(deps.starts, now, uses, row.key);
      if (limit) return fail("limit", limit);

      const at = now.toISOString();
      const useRow: UseRow = { messageId, discordUserId: req.discordId, itemKey: row.key, rawName: row.name, qty: 1, carried: row.carried, usedAt: at, details: check.details, status: "pending" };
      if ((await db.addUse(useRow)) === "duplicate") return fail("duplicate", "That use was already sent. Reload the page to see where it stands.");

      let removed = false, removeError: unknown;
      try {
        await ub.removeItem(req.discordId, req.ubItemId, 1);
        removed = true;
      } catch (e) {
        removeError = e;
        if (e instanceof UbError && e.ambiguous) removed = await ub.inventory(req.discordId).then((i) => qtyIn(i, req.ubItemId) < row.qty).catch(() => false);
      }
      if (!removed) {
        await db.drop("use", messageId).catch(() => undefined);
        return failFrom(removeError);
      }
      await record(deps, "use", at);
      return { ok: true, item: ITEM_BY_KEY.get(row.key)?.label || row.name, details: check.details } satisfies UseDone;
    } catch (e) {
      return failFrom(e);
    }
  });
}
