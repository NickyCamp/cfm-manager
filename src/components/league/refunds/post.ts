// The browser's call to the refunds route.
export type RefundReply = { ok: boolean; error: string; needsAdmin: boolean };

export async function postRefunds(slug: string, body: unknown): Promise<RefundReply> {
  const res = await fetch(`/api/leagues/${encodeURIComponent(slug)}/refunds`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }).catch(() => null);
  if (!res) return { ok: false, error: "Couldn't reach the site. Reload the page to see where things stand before trying again.", needsAdmin: false };
  const j = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  return { ok: res.ok && j.ok === true, error: String(j.error || (res.ok ? "" : "Something went wrong. Try again.")), needsAdmin: j.needsAdmin === true };
}
