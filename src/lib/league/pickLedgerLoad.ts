// Server side: a league's pick ownership (picks.ts) from its data, transaction log and settings.
import { getLeagueData, getLeagueHistory } from "./load";
import { leagueBySlugStrict } from "@/lib/discord/links";
import { buildPickLedger, type PickLedger, type PickMove } from "./picks";
import type { TradePicks } from "./history";
import type { LeagueData } from "./types";

/** What the Draft and Trade pages and the trade builder say when there's no ledger. */
export const NO_PICK_TRADES = "Couldn't load pick trades";

/**
 * The league's settings for the ledger (where hand-recorded and approved pick moves are). Throws when they can't be read;
 * null only when there's no such league (or local development, which has no database).
 */
export async function pickSettings(slug: string): Promise<Record<string, unknown> | null> {
  if (process.env.LOCAL_LEAGUE_DATA) return null;
  return (await leagueBySlugStrict(slug))?.settings ?? null;
}

/**
 * A league's pick ledger, or null when it can't be trusted: no league data, no transaction log, or its settings couldn't
 * be read. The log load swallows storage errors and answers null, so a missing log can't be told from a failed load;
 * either way "no trades" would look like a valid ledger, so callers get null and fall back to their untracked /
 * couldn't-load path.
 */
export async function loadPickLedger(slug: string, d?: LeagueData | null, settings?: Record<string, unknown> | null): Promise<PickLedger | null> {
  const [data, hist, read] = await Promise.all([
    d === undefined ? getLeagueData(slug) : Promise.resolve(d),
    getLeagueHistory(slug).catch(() => null),
    settings === undefined
      ? pickSettings(slug).then((s) => ({ s }), (e) => { console.error("pick ledger settings", slug, (e as Error).message); return null; })
      : Promise.resolve({ s: settings }),
  ]);
  if (!data || !hist || !Array.isArray(hist.events) || !read) return null;
  const s = read.s ?? {};
  return buildPickLedger({
    d: data,
    events: hist.events,
    tradePicks: (s.tradePicks as TradePicks | undefined) || {},
    moves: (s.pickMoves as PickMove[] | undefined) || [],
  });
}

/** Each team's held picks for the Trade Tool: team id → [{ y, r, o }]. */
export function ownedPicks(l: PickLedger | null) {
  if (!l) return null;
  const out = new Map<number, { y: number; r: number; o: number; n?: number }[]>();
  for (const p of l.picks.values()) {
    if (!l.years.includes(p.y)) continue;
    out.set(p.owner, [...(out.get(p.owner) || []), { y: p.y, r: p.r, o: p.o, n: p.n }]);
  }
  for (const list of out.values()) list.sort((a, b) => a.y - b.y || a.r - b.r);
  return out;
}
