// The store's requests from the browser, and what happens when an answer never comes back. No server imports: the store's client
// components and the tests use it.

export type Reply = { ok: boolean; status: number; /** The route's error code ("duplicate", "needs_admin", ...), when it sent one. */ code: string; error: string; errors: string[]; /** The outcome is unknown or needs an admin: the dialog locks so it can't be sent again. */ needsAdmin: boolean; /** The route's own answer never arrived (no network, a gateway's timeout page): it may or may not have happened. */ lost: boolean; body: Record<string, unknown> };

export async function post(slug: string, path: "buy" | "use" | "refund" | "resolve" | "queue", body: unknown, area: "store" | "redemptions" = "store"): Promise<Reply> {
  const res = await fetch(`/api/leagues/${slug}/${area}/${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }).catch(() => null);
  if (!res) return { ok: false, status: 0, code: "", error: "Couldn't reach the site. Check your connection and tap again: it won't be done twice.", errors: [], needsAdmin: false, lost: true, body: {} };
  const j = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  // every answer of the routes says ok true or false
  return { ok: res.ok && j.ok === true, status: res.status, code: typeof j.code === "string" ? j.code : "", error: String(j.error || (res.ok ? "" : "Something went wrong. Try again.")), errors: Array.isArray(j.errors) ? j.errors.map(String) : [], needsAdmin: j.needsAdmin === true, lost: typeof j.ok !== "boolean", body: j };
}

/**
 * Buys that haven't been answered, by league and item. A later try for the same item (from the same dialog or a reopened one) sends
 * the same request id, which the server never charges twice. Kept outside the dialog, so closing it doesn't forget; a full reload does.
 */
const unanswered = new Map<string, string>();

/** The request id of this item's buy that has had no answer, if there is one. */
export const unansweredBuy = (slug: string, itemKey: string): string | undefined => unanswered.get(`${slug}/${itemKey}`);

/** Sends one buy. `retry`: an earlier try with this id got no answer. `unsure`: it still isn't known whether that id bought anything. */
export async function sendBuy(slug: string, item: { key: string; price: number }, requestId: string, send: typeof post = post): Promise<{ reply: Reply; retry: boolean; unsure: boolean }> {
  const k = `${slug}/${item.key}`;
  const retry = unanswered.get(k) === requestId;
  unanswered.set(k, requestId); // before sending: a dialog that goes away mid-request must find it
  const reply = await send(slug, "buy", { itemKey: item.key, requestId, price: item.price });
  // Only "bought" and "already sent" settle an id that once had no answer: some refusals (the price changed, no longer sold, a
  // request still going through) come before the server looks for the first try, so they say nothing about it.
  if (reply.ok || reply.code === "duplicate" || (!retry && !reply.lost)) {
    if (unanswered.get(k) === requestId) unanswered.delete(k);
  }
  return { reply, retry, unsure: unanswered.get(k) === requestId };
}
