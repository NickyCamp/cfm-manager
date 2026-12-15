// The odds chart for a season-long market, from loading its data to the finished PNG. One place, so the signed
// image route (/api/leagues/<slug>/markets/chart/<key>, the fallback link) and the #market-feed post (which draws
// the chart and attaches it) draw the same picture. See pictures.ts for why Markets pictures are attached files.
import { createHash } from "node:crypto";
import { warmMarketBook } from "@/lib/league/marketBookCache";
import { marketBook } from "@/lib/league/markets";
import type { Checkpoint, Market } from "@/lib/league/marketTypes";
import type { LeagueData } from "@/lib/league/types";
import { marketsForDiscord, priceHistory } from "@/lib/marketStore";
import { bookKey } from "@/lib/tickets";
import type { FileUpload } from "./api";
import { leagueBySlug } from "./links";
import { renderOddsChart } from "./oddsChartImage";
import { drawPng } from "./pictures";

/** What drawing a chart needs beyond the league data and the market: the price history's book, the week labels and the league's name. */
export type OddsChartContext = { leagueId: string | null; book: number | null; checkpoints: Checkpoint[]; leagueName: string };

/** Season-long markets get a chart; single-game markets close within days. */
export const chartable = (m: Market) => !m.gameId;

/**
 * Loads the markets the way the Discord posts see them (crowd prices, closes applied) and the chart context.
 * Needs EA's live week only through marketsForDiscord, which reads its cache and refreshes it in the background
 * with its own 8 s timeout: an EA login failure never holds a chart up.
 */
export async function oddsChartSource(slug: string, d: LeagueData): Promise<{ markets: Market[]; ctx: OddsChartContext }> {
  await warmMarketBook(slug, d);
  const raw = marketBook(d);
  const view = await marketsForDiscord(slug, raw, d.season.year, d.season, d);
  const book = view?.book ?? raw;
  const lg = await leagueBySlug(slug).catch(() => null);
  return { markets: book.markets, ctx: { leagueId: view?.leagueId ?? null, book: view ? bookKey(d.season.year, view.tickets) : null, checkpoints: book.checkpoints, leagueName: lg?.name || slug.toUpperCase() } };
}

/** The chart for one market: its recorded price history (none if the lookup fails: the model's weekly chances are drawn instead). */
export async function drawOddsChart(d: LeagueData, m: Market, ctx: OddsChartContext): Promise<Response> {
  const points = ctx.leagueId && ctx.book != null ? await priceHistory(ctx.leagueId, ctx.book, m.key).catch(() => []) : [];
  return renderOddsChart(d, m, points, ctx.checkpoints, ctx.leagueName);
}

/** Changes only when the chart would look different (a price moves a whole point, or the market settles),
 *  so a repost of an unchanged chart reuses the copy Discord and Vercel's CDN already have instead of
 *  re-running the chart function (each render was ~4–5s of CPU). */
export const chartVersion = (m: Market) =>
  createHash("sha1").update(JSON.stringify([m.settled, m.outcomes.map((o) => [o.id, o.state, Math.round(o.p * 100)])])).digest("base64url").slice(0, 10);

/** The (unsigned) link to the chart route: the fallback when a chart can't be drawn into the post. */
export const oddsChartImageUrl = (appUrl: string, slug: string, m: Market, week: string) =>
  `${appUrl}/api/leagues/${encodeURIComponent(slug)}/markets/chart/${encodeURIComponent(m.key)}?w=${encodeURIComponent(week)}&v=${chartVersion(m)}`;

/** Distinct, Discord-safe file names for a set of markets ("odds-div-afc-east.png"). */
export function oddsChartFilenames(markets: Market[]): string[] {
  const seen = new Set<string>();
  return markets.map((m, i) => {
    let name = `odds-${m.key.replace(/[^A-Za-z0-9_-]+/g, "-")}.png`;
    if (seen.has(name)) name = `odds-${i}-${name.slice(5)}`;
    seen.add(name);
    return name;
  });
}

/** Resolves to the work's result, or to undefined (after `onLate`) if it hasn't come back in `ms`. The timer never outlives the call. */
export async function within<T>(work: Promise<T | undefined>, ms: number, onLate: () => void): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<undefined>((r) => { timer = setTimeout(() => { onLate(); r(undefined); }, ms); });
  try { return await Promise.race([work, late]); } finally { clearTimeout(timer); }
}

/**
 * Draws the charts for `markets`, at most `limit` at a time, and returns the file for each one it could draw
 * (same order as `markets`; undefined where drawing failed, took longer than `eachMs`, or `deadline` had passed
 * before it started: the caller keeps the link for those). Never throws.
 */
export async function drawOddsCharts(d: LeagueData, markets: Market[], ctx: OddsChartContext, o: { deadline: number; limit?: number; eachMs?: number }): Promise<(FileUpload | undefined)[]> {
  const names = oddsChartFilenames(markets);
  const out: (FileUpload | undefined)[] = markets.map(() => undefined);
  let next = 0;
  const worker = async () => {
    for (let i = next++; i < markets.length; i = next++) {
      if (Date.now() > o.deadline) { console.error(`${names[i]} not drawn: out of time, the link stays`); continue; }
      out[i] = await within(drawPng(() => drawOddsChart(d, markets[i], ctx), names[i]), o.eachMs ?? 20_000, () => console.error(`${names[i]} picture took too long, the link stays`));
    }
  };
  await Promise.all(Array.from({ length: Math.min(o.limit ?? 3, markets.length) }, worker));
  return out;
}
