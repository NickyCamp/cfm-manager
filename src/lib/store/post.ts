// The store's requests from the browser, and what happens when an answer never comes back. No server imports: the store's client
// components and the tests use it.
import type { Run, RunStep } from "./plan";

export type Reply = { ok: boolean; status: number; /** The route's error code ("duplicate", "needs_admin", ...), when it sent one. */ code: string; error: string; errors: string[]; /** The outcome is unknown or needs an admin: the dialog locks so it can't be sent again. */ needsAdmin: boolean; /** The route's own answer never arrived (no network, a gateway's timeout page): it may or may not have happened. */ lost: boolean; body: Record<string, unknown> };

export async function post(slug: string, path: "buy" | "use" | "refund" | "resolve" | "queue", body: unknown, area: "store" | "redemptions" = "store"): Promise<Reply> {
  const res = await fetch(`/api/leagues/${slug}/${area}/${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }).catch(() => null);
  if (!res) return { ok: false, status: 0, code: "", error: "Couldn't reach the site. Check your connection and tap again: it won't be done twice.", errors: [], needsAdmin: false, lost: true, body: {} };
  const j = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  // every answer of the routes says ok true or false
  return { ok: res.ok && j.ok === true, status: res.status, code: typeof j.code === "string" ? j.code : "", error: String(j.error || (res.ok ? "" : "Something went wrong. Try again.")), errors: Array.isArray(j.errors) ? j.errors.map(String) : [], needsAdmin: j.needsAdmin === true, lost: typeof j.ok !== "boolean", body: j };
}

// ---------- a request that got no answer ----------
// A buy, use or refund keeps its request id, by signed-in user, league and item, until the server says for certain what happened.
// Whatever tries again (the same dialog, a reopened one, the calculator for a buy or a use) sends the same id, which the server never acts on
// twice. It is kept in sessionStorage: a reload (router.refresh() falls back to one when the site can't be reached) must not forget it.
// `viewer`: the signed-in user's id, so another account in the same tab never picks up the id.

type Kind = "buy" | "use" | "refund" | "grant";

const memory = new Map<string, string>(); // for a browser that refuses storage
const slot = (kind: Kind, slug: string, item: string, viewer: string) => `cfm-${kind}:${viewer}:${slug}:${item}`;
/** sessionStorage can be missing, full or refused: the page's own memory still holds the id then. */
function storage<T>(act: (s: Storage) => T): T | undefined {
  try { return act(globalThis.sessionStorage); } catch { return undefined; }
}
function keep(k: string, id: string) { memory.set(k, id); storage((s) => s.setItem(k, id)); }
function forget(k: string) { memory.delete(k); storage((s) => s.removeItem(k)); }
const kept = (k: string): string | undefined => storage((s) => s.getItem(k)) ?? memory.get(k);

/** The request id of this item's buy, use or refund that has had no certain answer, if there is one. A use goes by the held item's id. */
export const unansweredBuy = (slug: string, itemKey: string, viewer: string): string | undefined => kept(slot("buy", slug, itemKey, viewer));
/** Where that buy's quantity is kept, beside its id. */
const qtySlot = (slug: string, itemKey: string, viewer: string) => `${slot("buy", slug, itemKey, viewer)}:qty`;
/** How many the unanswered buy asked for; undefined when there is none. */
export const unansweredBuyQty = (slug: string, itemKey: string, viewer: string): number | undefined => {
  const n = unansweredBuy(slug, itemKey, viewer) === undefined ? 0 : Number(kept(qtySlot(slug, itemKey, viewer)));
  return Number.isInteger(n) && n >= 1 ? n : undefined;
};
export const unansweredUse = (slug: string, ubItemId: string, viewer: string): string | undefined => kept(slot("use", slug, ubItemId, viewer));
export const unansweredRefund = (slug: string, itemKey: string, viewer: string): string | undefined => kept(slot("refund", slug, itemKey, viewer));

// Refusals the server only gives after it has looked for the request id and found nothing (actions.ts buyItem, consumeItem and
// refundItem). The others can come before that look (the price changed, no longer sold or refundable, a request still going through,
// signed out), so after a lost try they say nothing about it.
const AFTER_THE_LOOK: Record<Kind, readonly string[]> = {
  buy: ["funds", "room", "not_in_store", "permission", "ub", "changed"],
  use: ["not_held", "limit", "invalid", "permission", "ub", "changed"],
  refund: ["permission", "ub"],
  // a redeemed item's use (redemptions/use.ts looks for the request id right after it takes the member's lock)
  grant: ["not_found", "not_held", "expired", "limit", "invalid", "changed"],
};

export type Sent = { reply: Reply; /** It was a retry of an unanswered try. */ retry: boolean; /** It still isn't known whether that id did anything. */ unsure: boolean };

/** Sends one request, with the id of an earlier unanswered try when there is one, else `freshId`. */
async function sendKept(kind: Kind, k: string, freshId: string, send: (requestId: string) => Promise<Reply>): Promise<Sent> {
  const earlier = kept(k);
  const requestId = earlier ?? freshId, retry = earlier !== undefined;
  keep(k, requestId); // before sending: a page that goes away mid-request must find it
  const reply = await send(requestId);
  // "needs an admin" is never certain: the charge or the item may be unconfirmed
  // A redeemed use that got a server error isn't certain either: the use may be saved before the failure (a timeout on the write, or
  // letting go of the lock).
  const failed = kind === "grant" && reply.status >= 500;
  const certain = reply.ok || reply.code === "duplicate" || (!reply.lost && !reply.needsAdmin && !failed && (!retry || AFTER_THE_LOOK[kind].includes(reply.code)));
  if (certain && kept(k) === requestId) forget(k);
  return { reply, retry, unsure: kept(k) === requestId };
}

/** `quantity`: how many at once (one isn't sent). `expect`: a planned stat upgrade's choice and what it was shown to add (the server
 *  refuses it if the item changed since). */
export async function sendBuy(slug: string, item: { key: string; price: number; quantity?: number; expect?: Record<string, unknown> }, freshId: string, viewer: string, send: typeof post = post): Promise<Sent> {
  const k = slot("buy", slug, item.key, viewer), q = qtySlot(slug, item.key, viewer);
  // the quantity of the id's first try: a reopened dialog shows it and sends it again
  if (kept(k) === undefined) keep(q, String(item.quantity ?? 1));
  const sent = await sendKept("buy", k, freshId, (requestId) => send(slug, "buy", { itemKey: item.key, requestId, price: item.price, ...(item.quantity && item.quantity > 1 ? { quantity: item.quantity } : {}), ...(item.expect ? { expect: item.expect } : {}) }));
  if (kept(k) === undefined) forget(q);
  return sent;
}

/** `request`: the use form's players, choice and note. A retry sends what the form says now with the earlier id. */
export const sendUse = (slug: string, ubItemId: string, request: Record<string, unknown>, freshId: string, viewer: string, send: typeof post = post): Promise<Sent> =>
  sendKept("use", slot("use", slug, ubItemId, viewer), freshId, (requestId) => send(slug, "use", { ubItemId, requestId, ...request }));

export const sendRefund = (slug: string, refund: { key: string; price: number }, freshId: string, viewer: string, send: typeof post = post): Promise<Sent> =>
  sendKept("refund", slot("refund", slug, refund.key, viewer), freshId, (requestId) => send(slug, "refund", { itemKey: refund.key, requestId, amount: refund.price }));

/** A redeemed item's use is kept by its event's line, apart from every store item's id. */
const grantSlot = (slug: string, grant: { eventId: string; optionItemId: string }, viewer: string) => slot("use", slug, `grant:${grant.eventId}:${grant.optionItemId}`, viewer);
export const unansweredGrant = (slug: string, grant: { eventId: string; optionItemId: string }, viewer: string): string | undefined => kept(grantSlot(slug, grant, viewer));

/** Uses a redeemed item through the redemption route, with the id of an earlier unanswered try of it when there is one. */
export const sendGrantUse = (slug: string, grant: NonNullable<RunStep["grant"]>, request: Record<string, unknown>, freshId: string, viewer: string, send: typeof post = post): Promise<Sent> =>
  sendKept("grant", grantSlot(slug, grant, viewer), freshId, (requestId) => send(slug, "use", { eventId: grant.eventId, optionItemId: grant.optionItemId, requestId, ...request, ...(grant.as ? { as: grant.as } : {}) }, "redemptions"));

// ---------- the calculator's "Buy and use" ----------

/** Has a buy or a use of one of the run's open steps had no certain answer (from here, the store page or before a reload)? */
export const unansweredIn = (slug: string, run: Run, steps: RunStep[], viewer: string): boolean =>
  steps.some((s, i) => (s.buy && !run.bought.has(i) && unansweredBuy(slug, s.key, viewer) !== undefined) || (!run.done.has(i) && s.ubItemId !== null && unansweredUse(slug, s.ubItemId, viewer) !== undefined) || (!run.done.has(i) && s.grant !== undefined && unansweredGrant(slug, s.grant, viewer) !== undefined));

/** What is kept of a run once the items and Tickets are read again: only one with a request still unanswered, which the next tap must
 *  send with the same ids. Any other plan after that is a new run, even one that reads the same as the stopped one. */
export const keptRun = (slug: string, run: Run | null, steps: RunStep[], viewer: string): Run | null =>
  (run && unansweredIn(slug, run, steps, viewer) ? run : null);

export type RunStopped = { at: number; reply: Reply; /** It stopped at a purchase, not a use. */ buying: boolean; /** It still isn't known whether that request did anything. */ unsure: boolean };

/**
 * What the summary of a stopped run says of its steps: done, bought and not used, the one that may have gone through (no certain answer,
 * a server error, or already sent), and the ones that were not done.
 */
export function stopSummary(steps: RunStep[], run: Run, stop: RunStopped): { done: string[]; boughtOnly: string[]; maybe: string | null; notDone: string[] } {
  const maybe = stop.unsure || stop.reply.needsAdmin || stop.reply.status >= 500 || stop.reply.code === "duplicate" ? stop.at : -1;
  return {
    done: steps.filter((_, i) => run.done.has(i)).map((s) => s.label),
    boughtOnly: steps.filter((_, i) => run.bought.has(i) && !run.done.has(i) && i !== maybe).map((s) => s.label),
    maybe: maybe < 0 ? null : steps[maybe].label,
    notDone: steps.filter((_, i) => !run.done.has(i) && i !== maybe).map((s) => s.label),
  };
}

/** The line under a stopped run's reason: what was done, what was bought and not used, what wasn't done, and what to do now. */
export function stopLine(steps: RunStep[], run: Run, stop: RunStopped): string {
  const s = stopSummary(steps, run, stop), code = stop.reply.code;
  const next = code === "duplicate" ? "" : stop.reply.needsAdmin ? " Stop here and give an admin the request id above."
    : code === "price_changed" ? " Close this to see the new price." : code === "changed" ? " Close this to see the plan as it is now." : " Nothing is charged twice if you tap again.";
  return `Done so far: ${s.done.length ? s.done.join(", ") : "nothing"}.`
    + (s.boughtOnly.length ? ` Bought but not used yet: ${s.boughtOnly.join(", ")} (it's in your items).` : "")
    + (s.maybe ? ` ${s.maybe} may have gone through: check ${stop.buying ? "your items and Tickets" : "Your uses"}.` : "")
    + (s.notDone.length ? ` Not done: ${s.notDone.join(", ")}.` : "")
    + next;
}

/**
 * Buys and uses a plan's steps in order for one player, from where `run` got to; the first refusal or lost answer stops it. A redeemed
 * item's step goes to the redemption route, the others to the store's.
 * null: every step is done.
 */
export async function sendRun(slug: string, playerId: number, steps: RunStep[], run: Run, mark: (i: number, at: "buying" | "using" | "done") => void, viewer: string, send: typeof post = post): Promise<RunStopped | null> {
  for (let i = 0; i < steps.length; i++) {
    if (run.done.has(i)) continue;
    const s = steps[i], id = run.ids[i];
    // a stat upgrade is bought and used only while it still does what the plan showed
    const expect = s.kind === "boost" ? { add: s.add ?? {}, weight: s.weight ?? 0 } : undefined;
    if (s.buy && !run.bought.has(i)) {
      mark(i, "buying");
      const { reply, unsure } = await sendBuy(slug, { key: s.key, price: s.price, ...(expect ? { expect: { ...expect, ...(s.choice ? { choice: s.choice } : {}) } } : {}) }, id.buy, viewer, send);
      if (!reply.ok) return { at: i, reply, buying: true, unsure };
      run.bought.add(i);
    }
    mark(i, "using");
    // a shared OTA goes in one request with both players' points (the server checks them together).
    // Through sendUse, so it shares the kept id with the Use dialog: a use lost there isn't sent as a new one here, or the other way round.
    // a stat upgrade goes on the one player with the choice the plan picked: what it raises is the item's, not the request's
    const request = s.kind === "boost"
      ? { players: [{ id: playerId }], ...(s.choice ? { choice: s.choice } : {}), expect }
      : { players: [{ id: playerId, ...(s.add ? { add: s.add } : {}) }, ...(s.second ? [{ id: s.second.id, add: s.second.add }] : [])] };
    // a redeemed dev upgrade says which step it was planned as: the server refuses it if the player's dev trait has moved since
    const { reply, unsure } = s.grant
      ? await sendGrantUse(slug, s.grant, s.kind === "dev" ? { ...request, expectItemKey: s.key } : request, id.use, viewer, send)
      : await sendUse(slug, s.ubItemId ?? "", request, id.use, viewer, send);
    if (!reply.ok) return { at: i, reply, buying: false, unsure };
    run.done.add(i);
    mark(i, "done");
  }
  return null;
}
