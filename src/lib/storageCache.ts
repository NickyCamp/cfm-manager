// Keeps Supabase Storage files in this server's memory so each page view or Discord image doesn't
// download them again (2026-11-24: the free plan's 5 GB of cached egress ran out in under a month,
// mostly the league data files re-downloaded every minute by every server instance).
//
// A file is re-checked at most once a minute with a HEAD request (its Last-Modified, no body), so a
// check costs almost nothing and a new sync, card art upload or video still shows within about a
// minute everywhere. A new version is taken from Vercel's shared Runtime Cache when another instance
// already fetched it (see load()); If-Modified-Since is the fallback.

import { getCache, type RuntimeCache } from "@vercel/functions";

type Entry = { buf: Buffer; type: string; lastModified: string | null; checkedAt: number; bytes: number };

const entries = new Map<string, Entry>();
const pending = new Map<string, Promise<Entry | null>>();
const RECHECK_MS = 60_000;
const MAX_TOTAL_BYTES = 120 * 1024 * 1024; // what one instance may hold; least recently used goes first
const MAX_ITEM_BYTES = 12 * 1024 * 1024; // alert videos are up to 10 MB
let total = 0;

function remember(key: string, e: Entry) {
  const old = entries.get(key);
  if (old) { total -= old.bytes; entries.delete(key); }
  if (e.bytes > MAX_ITEM_BYTES) return;
  entries.set(key, e);
  total += e.bytes;
  for (const [k, v] of entries) {
    if (total <= MAX_TOTAL_BYTES) break;
    entries.delete(k);
    total -= v.bytes;
  }
}

function touch(key: string, e: Entry) {
  entries.delete(key);
  entries.set(key, e);
}

const base = () => process.env.NEXT_PUBLIC_SUPABASE_URL;

/** Where a storage object lives: public buckets by public URL, private ones through the service role. */
function request(bucket: string, path: string, isPublic: boolean): { url: string; headers: Record<string, string> } {
  const p = path.split("/").map(encodeURIComponent).join("/");
  if (isPublic) return { url: `${base()}/storage/v1/object/public/${bucket}/${p}`, headers: {} };
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY || "";
  return { url: `${base()}/storage/v1/object/authenticated/${bucket}/${p}`, headers: { authorization: `Bearer ${key}`, apikey: key } };
}

// Objects this size or smaller also go in Vercel's Runtime Cache, stored as base64 (2 MB item limit).
const SHARED_MAX_BYTES = 1_400_000;

type Shared = { b64: string; type: string };
let runtimeCache: RuntimeCache | null | undefined;
function sharedCache(): RuntimeCache | null {
  // Only on Vercel; elsewhere (local dev, GitHub Actions) the in-memory copy above is enough.
  if (runtimeCache === undefined) {
    try { runtimeCache = process.env.VERCEL ? getCache({ namespace: "storage" }) : null; } catch { runtimeCache = null; }
  }
  return runtimeCache;
}

/** Last-Modified and size without the body (a HEAD request costs no egress). Null if HEAD isn't usable. */
async function head(url: string, headers: Record<string, string>): Promise<{ status: number; lastModified: string | null; length: number | null } | null> {
  try {
    const res = await fetch(url, { method: "HEAD", headers, cache: "no-store" });
    const len = res.headers.get("content-length");
    return { status: res.status, lastModified: res.headers.get("last-modified"), length: len ? Number(len) : null };
  } catch {
    return null;
  }
}

function forget(key: string, hit: Entry | undefined) {
  if (hit && entries.get(key) === hit) { total -= hit.bytes; entries.delete(key); }
}

async function store(key: string, res: Response): Promise<Entry> {
  const buf = Buffer.from(await res.arrayBuffer());
  const e: Entry = { buf, type: (res.headers.get("content-type") || "").split(";")[0], lastModified: res.headers.get("last-modified"), checkedAt: Date.now(), bytes: buf.length };
  remember(key, e);
  return e;
}

async function load(key: string, bucket: string, path: string, isPublic: boolean, hit: Entry | undefined): Promise<Entry | null> {
  const { url, headers } = request(bucket, path, isPublic);

  // 2026-11-28: the in-memory copy alone still let ~750 full league-data downloads a day through,
  // because every new Vercel instance starts empty. So first ask (HEAD, no body) which version is
  // current, then take that version from Vercel's Runtime Cache, shared by all instances: Supabase sends
  // each version of a file about once instead of once per instance.
  const h = await head(url, headers);
  if (h && (h.status === 400 || h.status === 404)) { forget(key, hit); return null; }
  if (h && h.status === 200 && h.lastModified) {
    if (hit && hit.lastModified === h.lastModified) {
      hit.checkedAt = Date.now();
      touch(key, hit);
      return hit;
    }
    if (h.length !== null && h.length <= SHARED_MAX_BYTES) {
      // Vercel's Runtime Cache (shared by every instance in the region), keyed by the file's version.
      // 2026-11-28: Next's fetch cache (force-cache) didn't share anything here: every new instance
      // still downloaded, so this uses the Runtime Cache API directly.
      const shared = sharedCache();
      const sk = `${key}@${h.lastModified}`;
      if (shared) {
        try {
          const v = (await shared.get(sk)) as Shared | null;
          if (v && typeof v.b64 === "string") {
            const buf = Buffer.from(v.b64, "base64");
            const e: Entry = { buf, type: v.type, lastModified: h.lastModified, checkedAt: Date.now(), bytes: buf.length };
            remember(key, e);
            return e;
          }
        } catch (err) {
          console.error("runtime cache get", key, (err as Error).message);
        }
      }
      // The version in the query keeps Supabase's CDN from answering with its copy of the previous version.
      const res = await fetch(`${url}?v=${encodeURIComponent(h.lastModified)}`, { headers, cache: "no-store" });
      if (res.ok) {
        const e = await store(key, res);
        // Supabase's CDN can hand back a copy whose Last-Modified doesn't match HEAD's (after two uploads close
        // together, eml27's history file was re-downloaded on every check for hours, 2026-11-30, though the bytes
        // were the newest). Same size as HEAD reported = take it as that version; a different size means an
        // older copy, which stays out of the shared cache and is fetched again on the next check.
        if (e.lastModified !== h.lastModified && h.length === e.bytes) e.lastModified = h.lastModified;
        if (shared && e.lastModified === h.lastModified) {
          const v: Shared = { b64: e.buf.toString("base64"), type: e.type };
          await shared.set(sk, v, { ttl: 7 * 86400, name: key }).catch((err: Error) => console.error("runtime cache set", key, err.message));
        }
        return e;
      }
    }
  }

  // Fallback (HEAD unusable, or the file is too big for the shared cache): conditional GET as before.
  const hh: Record<string, string> = { ...headers };
  if (hit?.lastModified) hh["if-modified-since"] = hit.lastModified;
  const res = await fetch(url, { headers: hh, cache: "no-store" });
  if (res.status === 304 && hit) {
    hit.checkedAt = Date.now();
    touch(key, hit);
    return hit;
  }
  if (res.status === 400 || res.status === 404) {
    // Gone (or never there). Storage answers a missing object with 400 on some routes.
    forget(key, hit);
    return null;
  }
  if (!res.ok) throw new Error(`storage ${res.status} for ${bucket}/${path}`);
  return store(key, res);
}

/**
 * A storage object's bytes, from memory when checked in the last minute. Returns null when the
 * object doesn't exist. If storage can't be reached, the last copy is used rather than failing.
 * `now`: ask storage this time, and throw if it can't be reached (a copy that's still current isn't downloaded again).
 */
export async function storageObject(bucket: string, path: string, opts: { public?: boolean; now?: boolean } = {}): Promise<{ buf: Buffer; type: string; lastModified: string | null } | null> {
  if (!base()) return null;
  const key = `${bucket}/${path}`;
  const hit = entries.get(key);
  if (opts.now) return load(key, bucket, path, opts.public ?? false, hit);
  if (hit && Date.now() - hit.checkedAt < RECHECK_MS) { touch(key, hit); return hit; }
  let p = pending.get(key);
  if (!p) {
    p = load(key, bucket, path, opts.public ?? false, hit).catch((e) => {
      console.error("storage cache", key, (e as Error).message);
      return hit ?? null;
    }).finally(() => pending.delete(key));
    pending.set(key, p);
  }
  return p;
}

/** Forgets a cached object on this instance (after an upload or delete here, so it shows at once). */
export function forgetStorageObject(bucket: string, path: string) {
  const key = `${bucket}/${path}`;
  const hit = entries.get(key);
  if (hit) { total -= hit.bytes; entries.delete(key); }
}
