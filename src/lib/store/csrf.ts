// The store's POST routes move Tickets, so a request must come from the site's own pages: JSON, and an Origin header (browsers always
// send it on a cross-site POST and a page can't forge it) that names this site. Pure.

/** Hosts this site answers on: the request's own host(s) and the configured APP_URL's. */
export function isSameOriginJson(headers: { get(name: string): string | null }, appUrl?: string): boolean {
  if (!(headers.get("content-type") || "").toLowerCase().startsWith("application/json")) return false;
  const origin = headers.get("origin");
  if (!origin) return false;
  let host: string;
  try { host = new URL(origin).host.toLowerCase(); } catch { return false; }
  const mine = new Set<string>();
  for (const h of [headers.get("host"), headers.get("x-forwarded-host")]) for (const x of (h || "").split(",")) if (x.trim()) mine.add(x.trim().toLowerCase());
  if (appUrl) { try { mine.add(new URL(appUrl).host.toLowerCase()); } catch { /* not a URL */ } }
  return mine.has(host);
}
