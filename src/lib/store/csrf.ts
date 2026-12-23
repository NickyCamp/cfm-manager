// The store's POST routes move Tickets, and the sign-in routes start a session, so a request must come from the site's own pages:
// an Origin header (browsers always send it on a cross-site POST and a page can't forge it) that names this site. Pure.

type Headers = { get(name: string): string | null };

/** Hosts this site answers on: the request's own host(s) and the configured APP_URL's. */
function originIsMine(headers: Headers, appUrl?: string): boolean {
  const origin = headers.get("origin");
  if (!origin) return false;
  let host: string;
  try { host = new URL(origin).host.toLowerCase(); } catch { return false; }
  const mine = new Set<string>();
  for (const h of [headers.get("host"), headers.get("x-forwarded-host")]) for (const x of (h || "").split(",")) if (x.trim()) mine.add(x.trim().toLowerCase());
  if (appUrl) { try { mine.add(new URL(appUrl).host.toLowerCase()); } catch { /* not a URL */ } }
  return mine.has(host);
}

/** A JSON request whose Origin names this site. */
export function isSameOriginJson(headers: Headers, appUrl?: string): boolean {
  if (!(headers.get("content-type") || "").toLowerCase().startsWith("application/json")) return false;
  return originIsMine(headers, appUrl);
}

/** The same for any content type (a plain form post): the browser's own Sec-Fetch-Site when it sends one, else the Origin. */
export function isSameOrigin(headers: Headers, appUrl?: string): boolean {
  const site = headers.get("sec-fetch-site");
  return site ? site === "same-origin" : originIsMine(headers, appUrl);
}
