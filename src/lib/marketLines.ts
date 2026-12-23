// Prop hit-rate tracking (Nick, 2026-12-07; rebuilt on main 2026-12-09 from PR #53, without its admin page):
// - Every game line and player-prop line is snapshotted until betting closes (the model's chance and the
//   price members saw), and its result recorded once the game is final (market_line_snapshots, migration 0015).
// - Prop calibration is rebuilt from those results (league/propCal.ts) and saved in
//   leagues.settings.propCalibration, so new props open nearer to how often that price range really hits.
// Called from the Markets channel sync (every sync and /marketupdate).
import { supabaseAdmin } from "@/lib/supabase/server";
import { marketBook } from "@/lib/league/markets";
import type { Market, MarketBook } from "@/lib/league/marketTypes";
import type { LeagueData } from "@/lib/league/types";
import { buildCalibration } from "@/lib/league/propCal";
import { allRows, outcomeResult } from "@/lib/marketStore";
import { updateLeagueSettings } from "@/lib/leagueSettings";
import { forgetLeagueData } from "@/lib/league/load";

type Snap = { league_id: string; season: number; week: number; game_id: number; market_key: string; outcome_id: string; kind: "game" | "prop"; model_p: number; shown_p: number; hit: boolean | null; updated_at?: string };
const r4 = (x: number) => Math.round(Math.min(0.9999, Math.max(0.0001, x)) * 10000) / 10000;

let missingTable = false;
const tableMissing = (e: { code?: string; message?: string } | null) => Boolean(e && (e.code === "42P01" || e.code === "PGRST205" || (/market_line_snapshots/.test(e.message || "") && /exist|find/i.test(e.message || ""))));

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

/** Records the result of every snapshotted line whose game is final; rebuilds the prop calibration when any changed.
 *  `slug`: the league's, so this instance drops what it holds of the old calibration. */
export async function settleSnapshots(leagueId: string, d: LeagueData, mb: MarketBook = marketBook(d), db: ReturnType<typeof supabaseAdmin> = supabaseAdmin(), slug?: string): Promise<number> {
  // a forced or disconnected game would be graded as a real result
  if (missingTable || d.overlaysUnread) return 0;
  let data: Snap[];
  try {
    data = await allRows<Snap>((f, t) => db.from("market_line_snapshots").select("league_id, season, week, game_id, market_key, outcome_id, kind, model_p, shown_p, hit")
      .eq("league_id", leagueId).eq("season", d.season.year).is("hit", null).order("market_key").order("outcome_id").range(f, t));
  } catch (e) {
    if (tableMissing({ message: (e as Error).message })) missingTable = true;
    else console.error("settle snapshots: couldn't read them", leagueId, (e as Error).message);
    return 0;
  }
  const games = new Map(d.games.map((g) => [g.id, g]));
  const done: Snap[] = [], gone: Snap[] = [];
  for (const r of data) {
    const g = games.get(Number(r.game_id));
    if (!g || !(g.final || g.forced || g.disconnect)) continue;
    const res = outcomeResult(d, mb, r.market_key, r.outcome_id);
    if (!res) continue;
    if (res === "void") gone.push(r);
    else done.push({ ...r, hit: res === "won", updated_at: new Date().toISOString() });
  }
  // a write that fails is logged, and its lines are graded at the next sync
  let saved = 0;
  for (let i = 0; i < done.length; i += 500) {
    const batch = done.slice(i, i + 500);
    const { error } = await db.from("market_line_snapshots").upsert(batch, { onConflict: "league_id,season,market_key,outcome_id" });
    if (error) console.error("settle snapshots: couldn't save results", leagueId, error.message);
    else saved += batch.length;
  }
  // void lines (ties, forced or disconnected games) say nothing about the prices. The key has two columns, so a request is one market's.
  const voided = new Map<string, string[]>();
  for (const r of gone) voided.set(r.market_key, [...(voided.get(r.market_key) || []), r.outcome_id]);
  for (const [market, outcomes] of voided) {
    for (let i = 0; i < outcomes.length; i += 500) {
      const { error } = await db.from("market_line_snapshots").delete().eq("league_id", leagueId).eq("season", d.season.year).eq("market_key", market).in("outcome_id", outcomes.slice(i, i + 500));
      if (error) console.error("settle snapshots: couldn't delete void lines", leagueId, error.message);
    }
  }
  if (saved) await rebuildCalibration(leagueId, db, slug).catch((e) => console.error("prop calibration", (e as Error).message));
  return saved;
}

/** Settled lines of one kind, every season. Throws when they can't all be read: none must not pass for no results. */
export async function settledLines(leagueId: string, kind: "game" | "prop", db: ReturnType<typeof supabaseAdmin> = supabaseAdmin()) {
  return allRows<{ model_p: number; shown_p: number; hit: boolean; season: number; week: number }>((f, t) =>
    db.from("market_line_snapshots").select("model_p, shown_p, hit, season, week").eq("league_id", leagueId).eq("kind", kind).not("hit", "is", null)
      .order("season").order("week").order("market_key").order("outcome_id").range(f, t), 50_000);
}

async function rebuildCalibration(leagueId: string, db: ReturnType<typeof supabaseAdmin>, slug?: string) {
  const rows = await settledLines(leagueId, "prop", db);
  const cal = buildCalibration(rows.map((r) => ({ p: Number(r.model_p), hit: Boolean(r.hit) })));
  const r = await updateLeagueSettings(leagueId, (settings) => { settings.propCalibration = cal; return settings; });
  if (!r.ok) console.error("prop calibration not saved", leagueId, r.error);
  // pages must not show what was read before this write
  if (slug && r.changed) forgetLeagueData(slug, { changed: true });
}
