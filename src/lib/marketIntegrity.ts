// Keeping the Markets honest (Nick, 2026-12-07):
// - Hit rates: every game line and player-prop line is snapshotted until betting closes (the model's chance
//   and the price members saw), and its result recorded once the game is final (market_line_snapshots,
//   migration 0015). The admin Integrity page shows how often each price range actually hits.
// - Prop calibration: built from those results (league/propCal.ts) and saved in leagues.settings.propCalibration,
//   so new props open nearer to what's really been hitting.
// - Betting patterns: a member who keeps winning bets on one particular manager's losses (admin page).
// Called from the Markets channel sync (every sync and /marketupdate).
import { supabaseAdmin } from "@/lib/supabase/server";
import { marketBook } from "@/lib/league/markets";
import type { Market, MarketBook } from "@/lib/league/marketTypes";
import type { LeagueData } from "@/lib/league/types";
import { buildCalibration } from "@/lib/league/propCal";
import { allRows, outcomeResult } from "@/lib/marketStore";
import { updateLeagueSettings } from "@/lib/leagueSettings";
import { isPrizeBook, isTicketsBook, prizeBook } from "@/lib/marketMode";
import { weekTitle } from "@/lib/league/derive";

type Snap = { league_id: string; season: number; week: number; game_id: number; market_key: string; outcome_id: string; kind: "game" | "prop"; model_p: number; shown_p: number; hit: boolean | null; updated_at?: string };
const r4 = (x: number) => Math.round(Math.min(0.9999, Math.max(0.0001, x)) * 10000) / 10000;

let missingTable = false;
const tableMissing = (e: { code?: string; message?: string } | null) => Boolean(e && (e.code === "42P01" || e.code === "PGRST205" || /market_line_snapshots/.test(e.message || "") && /exist|find/i.test(e.message || "")));

/** Writes the current chance of every game line and prop line still open for betting. */
export async function snapshotLines(leagueId: string, d: LeagueData, crowd: Market[]): Promise<number> {
  if (missingTable) return 0;
  const model = new Map<string, number>();
  for (const m of marketBook(d).markets) if (m.gameId) for (const o of m.outcomes) model.set(`${m.key}|${o.id}`, o.raw ?? o.p);
  const games = new Map(d.games.map((g) => [g.id, g]));
  const rows: Snap[] = [];
  for (const m of crowd) {
    if (!m.gameId || m.closed || m.settled) continue;
    const g = games.get(m.gameId);
    if (!g || g.final || g.forced || g.disconnect) continue;
    const kind = m.key.startsWith("game-") ? "game" : m.key.startsWith("props-") ? "prop" : null;
    if (!kind) continue;
    for (const o of m.outcomes) {
      if (o.state !== "open") continue;
      const mp = model.get(`${m.key}|${o.id}`) ?? o.raw ?? o.model ?? o.p;
      rows.push({ league_id: leagueId, season: d.season.year, week: g.week, game_id: g.id, market_key: m.key, outcome_id: o.id, kind, model_p: r4(mp), shown_p: r4(o.p), hit: null, updated_at: new Date().toISOString() });
    }
  }
  const db = supabaseAdmin();
  for (let i = 0; i < rows.length; i += 500) {
    const { error } = await db.from("market_line_snapshots").upsert(rows.slice(i, i + 500), { onConflict: "league_id,season,market_key,outcome_id" });
    if (error) { if (tableMissing(error)) { missingTable = true; console.warn("market_line_snapshots missing: run supabase/migrations/0015_market_line_snapshots.sql"); return 0; } throw new Error(error.message); }
  }
  return rows.length;
}

/** Records the result of every snapshotted line whose game is final; rebuilds the prop calibration when any changed. */
export async function settleSnapshots(leagueId: string, d: LeagueData, mb: MarketBook = marketBook(d)): Promise<number> {
  if (missingTable) return 0;
  const db = supabaseAdmin();
  const { data, error } = await db.from("market_line_snapshots").select("league_id, season, week, game_id, market_key, outcome_id, kind, model_p, shown_p, hit")
    .eq("league_id", leagueId).eq("season", d.season.year).is("hit", null).limit(5000);
  if (error) { if (tableMissing(error)) missingTable = true; return 0; }
  const games = new Map(d.games.map((g) => [g.id, g]));
  const done: Snap[] = [], gone: Snap[] = [];
  for (const r of (data || []) as Snap[]) {
    const g = games.get(Number(r.game_id));
    if (!g || !(g.final || g.forced || g.disconnect)) continue;
    const res = outcomeResult(d, mb, r.market_key, r.outcome_id);
    if (!res) continue;
    if (res === "void") gone.push(r);
    else done.push({ ...r, hit: res === "won", updated_at: new Date().toISOString() });
  }
  for (let i = 0; i < done.length; i += 500) await db.from("market_line_snapshots").upsert(done.slice(i, i + 500), { onConflict: "league_id,season,market_key,outcome_id" });
  // void lines (ties, forced or disconnected games) don't say anything about the prices
  for (const r of gone) await db.from("market_line_snapshots").delete().eq("league_id", leagueId).eq("season", r.season).eq("market_key", r.market_key).eq("outcome_id", r.outcome_id);
  if (done.length) await rebuildCalibration(leagueId).catch((e) => console.error("prop calibration", (e as Error).message));
  return done.length;
}

/** Settled lines of one kind, every season. */
export async function settledLines(leagueId: string, kind: "game" | "prop") {
  return allRows<{ model_p: number; shown_p: number; hit: boolean; season: number; week: number }>((f, t) =>
    supabaseAdmin().from("market_line_snapshots").select("model_p, shown_p, hit, season, week").eq("league_id", leagueId).eq("kind", kind).not("hit", "is", null).order("season").order("week").range(f, t), 50_000)
    .catch(() => []);
}

async function rebuildCalibration(leagueId: string) {
  const rows = await settledLines(leagueId, "prop");
  const cal = buildCalibration(rows.map((r) => ({ p: Number(r.model_p), hit: Boolean(r.hit) })));
  await updateLeagueSettings(leagueId, (settings) => { settings.propCalibration = cal; return settings; });
}

// ---------------------------------------------------------------- betting patterns

export type Pattern = { userId: string; manager: string; team: string; wins: number; bets: number; won: number; avgPrice: number; games: string[] };

/** Members who keep winning bets on one manager's losses: game-line bets on the team playing a user-run team
 *  that then lost. Flagged at 3 or more such wins in a season. Facts only; admins judge. */
export async function bettingPatterns(leagueId: string, d: LeagueData): Promise<Pattern[]> {
  const season = d.season.year;
  const books = [season * 10 + 1, season]; // Tickets and play money
  const lo = prizeBook(season, 0), hi = prizeBook(season, 99);
  const trades = await allRows<{ id: number; season: number; user_id: string; market_key: string; outcome_id: string; side: string; qty: number; amount: number }>((f, t) =>
    supabaseAdmin().from("market_trades").select("id, season, user_id, market_key, outcome_id, side, qty, amount")
      .eq("league_id", leagueId).eq("kind", "buy").like("market_key", "game-%")
      .or(`season.in.(${books.join(",")}),and(season.gte.${lo},season.lte.${hi})`).order("id").range(f, t), 50_000).catch(() => []);
  if (!trades.length) return [];
  const { data: voids } = await supabaseAdmin().from("market_trade_voids").select("trade_id").eq("league_id", leagueId);
  const voided = new Set((voids || []).map((v) => Number(v.trade_id)));
  const teams = new Map(d.teams.map((t) => [t.id, t]));
  const games = new Map(d.games.map((g) => [g.id, g]));
  const pairs = new Map<string, Pattern & { priceSum: number }>();
  for (const t of trades) {
    if (voided.has(Number(t.id))) continue;
    if (!(isPrizeBook(Number(t.season)) || isTicketsBook(Number(t.season)) || Number(t.season) === season)) continue;
    const g = games.get(Number(t.market_key.slice(5)));
    if (!g?.final || g.forced || g.disconnect || g.hs === g.as) continue;
    // the team this bet is against: Yes on one team = against the other; No on a team = against it
    const backed = t.side === "yes" ? Number(t.outcome_id) : Number(t.outcome_id) === g.home ? g.away : g.home;
    const against = backed === g.home ? g.away : g.home;
    const opp = teams.get(against);
    if (!opp?.user) continue;
    const won = (g.hs > g.as ? g.home : g.away) === backed;
    const k = `${t.user_id}|${opp.user}`;
    const p = pairs.get(k) || { userId: t.user_id, manager: opp.user, team: opp.abbr, wins: 0, bets: 0, won: 0, avgPrice: 0, priceSum: 0, games: [] };
    p.bets++;
    if (won) {
      p.wins++;
      const unit = isPrizeBook(Number(t.season)) || isTicketsBook(Number(t.season)) ? 100 : 1;
      p.won += Math.round(Number(t.qty) * unit - Number(t.amount));
      p.priceSum += Number(t.qty) ? Number(t.amount) / (Number(t.qty) * unit) : 0;
      const label = `${weekTitle(d, 1, g.week)}: ${teams.get(g.away)?.abbr} ${g.as}-${g.hs} ${teams.get(g.home)?.abbr}`;
      if (!p.games.includes(label)) p.games.push(label);
    }
    p.team = opp.abbr;
    pairs.set(k, p);
  }
  return [...pairs.values()].filter((p) => p.wins >= 3)
    .map(({ priceSum, ...p }) => ({ ...p, avgPrice: p.wins ? priceSum / p.wins : 0 }))
    .sort((a, b) => b.wins - a.wins || b.won - a.won);
}
