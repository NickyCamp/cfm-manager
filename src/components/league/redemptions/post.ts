// The browser's call to the redemption routes.
export type Reply = { ok: boolean; code: string; error: string; errors: string[] };

export async function postRedemption(slug: string, path: "admin" | "redeem" | "use", body: unknown): Promise<Reply> {
  const res = await fetch(`/api/leagues/${encodeURIComponent(slug)}/redemptions/${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }).catch(() => null);
  if (!res) return { ok: false, code: "", error: "Couldn't reach the site. Reload the page to see where things stand before trying again.", errors: [] };
  const j = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  return { ok: res.ok && j.ok === true, code: typeof j.code === "string" ? j.code : "", error: String(j.error || (res.ok ? "" : "Something went wrong. Try again.")), errors: Array.isArray(j.errors) ? j.errors.map(String) : [] };
}
