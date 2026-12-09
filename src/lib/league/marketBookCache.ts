// Shares the Markets simulation between server instances (2026-12-09).
//
// marketBook(d) runs the rest of the season 4,000 times (plus 500 per past checkpoint) and keeps the
// result in that instance's memory only, so every fresh Vercel instance paid 1.5–8 s on its first
// Markets view. warmMarketBook() looks in Vercel's Runtime Cache first (shared by every instance in
// the region, no Supabase egress, same cache storageCache.ts uses for data files) and stores what it
// builds there for the next instance.
//
// The entry key is the book's own key (marketBookKey: the data build, games, players, award results,
// suspensions) plus the deploy, so a stored book is only reused for exactly the same data and code.
// The simulation is seeded, so a stored book is the book this instance would have built.

import { createHash } from "crypto";
import { gunzipSync, gzipSync } from "zlib";
import { after } from "next/server";
import { getCache, type RuntimeCache } from "@vercel/functions";
import type { LeagueData } from "./types";
import { hasMarketBook, marketBook, marketBookKey, primeMarketBook } from "./markets";
import type { MarketBook } from "./marketTypes";

const FORMAT = 1; // bump if the stored shape ever changes
const DEPLOY = process.env.VERCEL_GIT_COMMIT_SHA || process.env.VERCEL_DEPLOYMENT_ID || "dev";
const MAX_B64 = 1_900_000; // Runtime Cache items top out at 2 MB

let rc: RuntimeCache | null | undefined;
function shared(): RuntimeCache | null {
  if (rc === undefined) {
    try { rc = process.env.VERCEL ? getCache({ namespace: "market-book" }) : null; } catch { rc = null; }
  }
  return rc;
}

const entryKey = (slug: string, d: LeagueData) =>
  `${slug}:${FORMAT}:${DEPLOY}:${createHash("sha1").update(marketBookKey(d)).digest("hex")}`;

/** Makes sure this instance holds the book for `d`, from the shared cache when another instance built
 *  it already. Call before marketBook(d) on pages and routes; never throws (worst case it builds). */
export async function warmMarketBook(slug: string, d: LeagueData): Promise<void> {
  if (hasMarketBook(d)) return;
  const c = shared();
  const id = entryKey(slug, d);
  if (c) {
    try {
      const v = (await c.get(id)) as { b64?: string } | null;
      if (v && typeof v.b64 === "string") {
        primeMarketBook(d, JSON.parse(gunzipSync(Buffer.from(v.b64, "base64")).toString("utf8")) as MarketBook);
        return;
      }
    } catch (e) {
      console.error("market book cache get", slug, (e as Error).message);
    }
  }
  const book = marketBook(d);
  if (!c) return;
  // Serialize now (callers may decorate the book later), store after the response is sent.
  let b64 = "";
  try { b64 = gzipSync(JSON.stringify(book)).toString("base64"); } catch { return; }
  if (b64.length > MAX_B64) { console.warn("market book too big to share", slug, b64.length); return; }
  const put = () => c.set(id, { b64 }, { ttl: 2 * 86400, name: `market-book:${slug}` }).catch((e: Error) => console.error("market book cache set", slug, e.message));
  try { after(put); } catch { await put(); }
}
