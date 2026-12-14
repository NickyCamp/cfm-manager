// Shared by the cap-backtest scripts: read-only loads from the public league-data storage.
import { gunzipSync } from "zlib";
import type { LeagueData } from "../../src/lib/league/types";
import type { LeagueHistory } from "../../src/lib/league/history";
import { attachExtensions, attachRestructures } from "../../src/lib/league/history";

const BASE = (process.env.SUPABASE_URL || "https://kdidrydhstmrdaulbbev.supabase.co") + "/storage/v1/object/public/league-data";

export async function get<T>(slug: string, file: string): Promise<T> {
  const r = await fetch(`${BASE}/${slug}/${file}`);
  if (!r.ok) throw new Error(`${slug}/${file}: ${r.status}`);
  const b = Buffer.from(await r.arrayBuffer());
  return JSON.parse((b[0] === 0x1f && b[1] === 0x8b ? gunzipSync(b) : b).toString("utf8")) as T;
}

/** A league's data and log, loaded the way the site loads them (restructures and extensions attached; screens are the caller's call). */
export async function loadLeague(slug: string): Promise<{ d: LeagueData; h: LeagueHistory }> {
  const [d, h] = await Promise.all([get<LeagueData>(slug, "data.json.gz"), get<LeagueHistory>(slug, "history.json.gz")]);
  attachRestructures(d, h);
  attachExtensions(d, h);
  return { d, h };
}

export const fmt = (n: number) => `$${(n / 1e6).toFixed(2)}M`;
export const pct = (x: number) => `${(x * 100).toFixed(1)}%`;

export type Miss = { p: number; a: number };
/** Dollar-weighted miss, bias and median miss for (projected, actual) pairs. */
export function stats(rows: Miss[]) {
  const tot = rows.reduce((s, r) => s + r.a, 0);
  const abs = rows.map((r) => Math.abs(r.p - r.a) / r.a).sort((x, y) => x - y);
  return {
    n: rows.length,
    miss: tot ? rows.reduce((s, r) => s + Math.abs(r.p - r.a), 0) / tot : 0,
    bias: tot ? rows.reduce((s, r) => s + r.p - r.a, 0) / tot : 0,
    median: abs.length ? abs[abs.length >> 1] : 0,
  };
}
