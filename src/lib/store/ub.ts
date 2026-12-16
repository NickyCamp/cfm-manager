// UnbelievaBoat's store, inventory and balance for the site's store (https://api-docs.unbelievaboat.com).
// Tickets stay in UnbelievaBoat: the site reads and moves them there and never keeps a second ledger (PRODUCT.md).
//  - GET   /guilds/{g}/items?limit=100&page=N                  the store's items (page, total_pages, items[{id, name, price}])
//  - GET   /guilds/{g}/users/{u}/inventory?limit=100&page=N     a member's inventory (items[{item_id, name, quantity}]; a row without
//    a name is kept, and named from the store list by item_id)
//  - POST  /guilds/{g}/users/{u}/inventory   {item_id, quantity} add to the inventory
//  - DELETE /guilds/{g}/users/{u}/inventory/{item_id}?quantity=N  take from the inventory (204). The docs page names the query
//    parameter "integer"; the official unb-api client sends it as `quantity`, which is what is used here.
//  - GET/PATCH /guilds/{g}/users/{u}                            balance; PATCH {cash|bank: +/-n, reason}
// 20 requests a second across the token; a 429 says how many milliseconds to wait (retry_after) and is retried.
// The site's app may not have item/inventory permission yet: a 401/403 is a "permission" error, and the store never charges on one.
import type { UbHeld, UbItem } from "./catalog";

const BASE = "https://unbelievaboat.com/api/v1";
const TIMEOUT_MS = 10_000;

export type UbErrorKind = "permission" | "not_found" | "rate" | "client" | "server" | "network";
export class UbError extends Error {
  constructor(public status: number, public kind: UbErrorKind, message: string) { super(message); this.name = "UbError"; }
  /** Did the request maybe go through? (a timeout or a server error: the answer was lost, not refused). */
  get ambiguous(): boolean { return this.kind === "network" || this.kind === "server"; }
}

export const PERMISSION_TEXT = "The store needs UnbelievaBoat inventory access: an admin re-authorizes the app.";

/** A short sentence for a member: what went wrong talking to UnbelievaBoat. */
export function ubMessage(e: unknown): string {
  if (e instanceof UbError) {
    if (e.kind === "permission") return PERMISSION_TEXT;
    if (e.kind === "rate") return "UnbelievaBoat is busy right now. Try again in a few seconds.";
    if (e.kind === "network") return "UnbelievaBoat didn't answer in time.";
    if (e.kind === "not_found") return "UnbelievaBoat couldn't find that (the item or the member).";
    return `UnbelievaBoat said ${e.status}${e.message ? `: ${e.message}` : ""}.`;
  }
  return (e as Error)?.message || "Something went wrong talking to UnbelievaBoat.";
}

/** Everything the store asks of UnbelievaBoat, for one server and balance field (a fake stands in for it in the tests). */
export type UbPort = {
  /** The member's Tickets (the league's balance field). Throws when UnbelievaBoat's answer isn't a number. */
  balance(discordId: string): Promise<number>;
  /** Adds (or with a negative amount, takes) Tickets; returns the balance after, when UnbelievaBoat said. */
  adjust(discordId: string, delta: number, reason: string): Promise<number | undefined>;
  storeItems(): Promise<UbItem[]>;
  inventory(discordId: string): Promise<UbHeld[]>;
  addItem(discordId: string, itemId: string, qty: number): Promise<void>;
  removeItem(discordId: string, itemId: string, qty: number): Promise<void>;
};

export type UbHttp = { fetchFn?: typeof fetch; sleep?: (ms: number) => Promise<void>; token?: string; maxWaitMs?: number };
const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** One request, retried while UnbelievaBoat says 429 (waiting retry_after, at most `maxWaitMs` each time). Throws UbError. */
export async function ubRequest(path: string, init: RequestInit = {}, o: UbHttp = {}): Promise<Record<string, unknown>> {
  const doFetch = o.fetchFn ?? fetch, sleep = o.sleep ?? wait, token = o.token ?? process.env.UNBELIEVABOAT_TOKEN ?? "";
  if (!token) throw new UbError(0, "client", "UnbelievaBoat isn't set up for the site (no token)");
  for (let attempt = 0; ; attempt++) {
    let res: Response, text: string;
    try {
      res = await doFetch(`${BASE}${path}`, {
        ...init,
        headers: { Authorization: token, "content-type": "application/json", ...(init.headers || {}) },
        cache: "no-store",
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      text = await res.text();
    } catch (e) {
      throw new UbError(0, "network", (e as Error).message || "no answer");
    }
    let j: Record<string, unknown> = {};
    try { j = text ? JSON.parse(text) : {}; } catch { /* not JSON (a 204 has no body) */ }
    if (res.ok) return j;
    const msg = String(j.message || text || "").slice(0, 160);
    if (res.status === 429) {
      const ms = typeof j.retry_after === "number" ? j.retry_after : 1000;
      if (attempt >= 3 || ms > (o.maxWaitMs ?? 8000)) throw new UbError(429, "rate", msg);
      await sleep(Math.max(ms, 50));
      continue; // refused, not done: safe to send again
    }
    if (res.status === 401 || res.status === 403) throw new UbError(res.status, "permission", msg);
    if (res.status === 404) throw new UbError(404, "not_found", msg);
    throw new UbError(res.status, res.status >= 500 ? "server" : "client", msg);
  }
}

/** Every page of a listing (100 at a time, at most 20 pages). */
async function pages<T>(path: string, o: UbHttp, pick: (raw: Record<string, unknown>) => T | null): Promise<T[]> {
  const out: T[] = [];
  for (let page = 1; page <= 20; page++) {
    const j = await ubRequest(`${path}${path.includes("?") ? "&" : "?"}limit=100&page=${page}`, {}, o);
    const items = Array.isArray(j.items) ? (j.items as Record<string, unknown>[]) : [];
    for (const it of items) { const x = pick(it); if (x) out.push(x); }
    const total = Number(j.total_pages ?? 1);
    if (!items.length || page >= total) break;
  }
  return out;
}

/** A number UnbelievaBoat sent (a number, or a whole-number string), else null: never NaN. */
function numberOf(v: unknown): number | null {
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  if (typeof v === "string" && /^-?\d+$/.test(v.trim())) return Number(v);
  return null;
}

/** The real thing, for one league's server. */
export function makeUbPort(cfg: { guildId: string; field: "cash" | "bank" }, o: UbHttp = {}): UbPort {
  const g = encodeURIComponent(cfg.guildId), u = (id: string) => `/guilds/${g}/users/${encodeURIComponent(id)}`;
  return {
    async balance(discordId) {
      const j = await ubRequest(u(discordId), {}, o);
      const n = numberOf(j[cfg.field]);
      if (n == null) throw new UbError(0, "client", `UnbelievaBoat sent a ${cfg.field} balance the store couldn't read`);
      return n;
    },
    async adjust(discordId, delta, reason) {
      const j = await ubRequest(u(discordId), { method: "PATCH", body: JSON.stringify({ [cfg.field]: Math.round(delta), reason: reason.slice(0, 200) }) }, o);
      return numberOf(j[cfg.field]) ?? undefined;
    },
    storeItems() {
      return pages(`/guilds/${g}/items`, o, (r) => {
        if (typeof r.id !== "string" || typeof r.name !== "string") return null;
        const price = Number(r.price);
        return { id: r.id, name: r.name, price: Number.isFinite(price) ? price : null };
      });
    },
    inventory(discordId) {
      return pages(`${u(discordId)}/inventory`, o, (r) => {
        // a row is kept whenever it has an id: the item's name comes from the store's own list (catalog.ts heldRows), not from this row
        if (typeof r.item_id !== "string") return null;
        return { itemId: r.item_id, name: typeof r.name === "string" ? r.name : "", quantity: numberOf(r.quantity) ?? 0 };
      });
    },
    async addItem(discordId, itemId, qty) {
      await ubRequest(`${u(discordId)}/inventory`, { method: "POST", body: JSON.stringify({ item_id: itemId, quantity: qty }) }, o);
    },
    async removeItem(discordId, itemId, qty) {
      await ubRequest(`${u(discordId)}/inventory/${encodeURIComponent(itemId)}?quantity=${qty}`, { method: "DELETE" }, o);
    },
  };
}
