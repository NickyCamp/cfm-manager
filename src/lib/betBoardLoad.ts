// Loads the betting leaderboard (src/lib/league/betBoard.ts) for a league: every trade in the league's
// current currency, across every season, plus void corrections and Option B Ticket prizes.
import { supabaseAdmin } from "@/lib/supabase/server";
import { allRows, memberNames } from "@/lib/marketStore";
import { buildBoard, closedBets, type BetBoard, type BoardSort, type ClosedBet, type TradeIn } from "@/lib/league/betBoard";
import { bookYear, gameIdOf, isPrizeBook, isTicketsBook, marketModeOf, prizeBookWeek, unitOf, currencyOf } from "@/lib/marketMode";
import { marketBook } from "@/lib/league/markets";
import { weekTitle } from "@/lib/league/derive";
import { betWords } from "@/lib/discord/betText";
import type { LeagueData } from "@/lib/league/types";

const TTL = 60_000;
const cache = new Map<string, { at: number; bets: ClosedBet[]; prizes: { user: string; season: number; week: number | null; amount: number }[]; names: Map<string, string>; teams: Map<string, string>; tags: Map<string, Set<string>> }>();

async function loadRaw(leagueId: string, slug: string, d: LeagueData) {
  const mode = (await marketModeOf(slug)).mode;
  const key = `${leagueId}|${mode}|${d.pulledAt}`;
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < TTL) return { mode, ...hit };
  const admin = supabaseAdmin();
  const [trades, voids, prizes, mem] = await Promise.all([
    allRows<{ id: number; season: number; user_id: string; market_key: string; outcome_id: string; side: "yes" | "no"; kind: "buy" | "sell" | "settle"; qty: number; amount: number; created_at: string }>((f, t) =>
      admin.from("market_trades").select("id, season, user_id, market_key, outcome_id, side, kind, qty, amount, created_at").eq("league_id", leagueId).order("id").range(f, t)),
    allRows<{ trade_id: number; delta: number }>((f, t) => admin.from("market_trade_voids").select("trade_id, delta").eq("league_id", leagueId).order("trade_id").range(f, t)),
    mode === "prize"
      ? allRows<{ user_id: string; market_key: string; amount: number }>((f, t) => admin.from("market_ledger").select("user_id, market_key, amount").eq("league_id", leagueId).like("market_key", "prize-%").order("id").range(f, t))
      : Promise.resolve([]),
    admin.from("league_members").select("user_id, team_abbr").eq("league_id", leagueId),
  ]);
  const inMode = (b: number) => (mode === "prize" ? isPrizeBook(b) : mode === "tickets" ? isTicketsBook(b) : b <= 9999);
  const games = new Map(d.games.map((g) => [g.id, g]));
  const tr: TradeIn[] = trades.map((t) => ({ id: Number(t.id), book: Number(t.season), user: t.user_id, market: t.market_key, outcome: t.outcome_id, side: t.side, kind: t.kind, qty: Number(t.qty), amount: Number(t.amount), at: t.created_at }));
  const bets = closedBets(tr, new Map(voids.map((v) => [Number(v.trade_id), Number(v.delta)])), {
    unit: unitOf(mode),
    bookInfo: (b) => ({ ok: inMode(b), season: bookYear(b), week: isPrizeBook(b) ? prizeBookWeek(b) : null }),
    // game weeks are known for this season's games only (earlier seasons' futures and games count for season/all)
    weekOfGame: (season, market) => {
      const gid = gameIdOf(market);
      const g = gid != null && season === d.season.year ? games.get(gid) : undefined;
      return g && g.stage === 1 ? g.week : null;
    },
  });
  const pz = prizes.map((p) => {
    const b = Number(String(p.market_key).slice(6));
    return { user: p.user_id, season: bookYear(b), week: isPrizeBook(b) ? prizeBookWeek(b) : null, amount: Number(p.amount) };
  });
  const users = [...new Set([...bets.map((b) => b.user), ...pz.map((p) => p.user)])];
  const names = await memberNames(users);
  const tags = new Map<string, Set<string>>();
  if (users.length) {
    const { data: eas } = await admin.from("ea_connections").select("user_id, persona_name").in("user_id", users);
    for (const e of eas || []) { const s = tags.get(e.user_id) ?? new Set<string>(); s.add(String(e.persona_name || "").toLowerCase()); tags.set(e.user_id, s); }
  }
  const teams = new Map((mem.data || []).map((r) => [r.user_id as string, (r.team_abbr as string) || ""]));
  const v = { at: Date.now(), bets, prizes: pz, names, teams, tags };
  cache.set(key, v);
  return { mode, ...v };
}

export async function getBetBoard(a: { leagueId: string; slug: string; d: LeagueData; sort: BoardSort; season?: number; week?: number | null }): Promise<BetBoard> {
  const raw = await loadRaw(a.leagueId, a.slug, a.d);
  const mb = marketBook(a.d);
  const byKey = new Map(mb.markets.map((m) => [m.key, m]));
  const byTag = new Map(a.d.teams.filter((t) => t.user).map((t) => [t.user.toLowerCase(), t.abbr]));
  return buildBoard({
    bets: raw.bets, prizes: raw.prizes, sort: a.sort, season: a.season ?? a.d.season.year, week: a.week ?? null,
    currency: currencyOf(raw.mode),
    who: (u) => {
      // team: the member's team on the site, else the team whose Madden user is the member's EA gamertag
      const name = raw.names.get(u) || "Member";
      const team = raw.teams.get(u) || byTag.get(name.toLowerCase()) || [...(raw.tags.get(u) ?? [])].map((t) => byTag.get(t)).find(Boolean) || "";
      return { name, team };
    },
    describe: (b) => {
      const m = b.season === a.d.season.year ? byKey.get(b.market) : undefined;
      const label = m?.outcomes.find((o) => o.id === b.outcome)?.label ?? b.outcome;
      if (!m) return { pick: `${b.side === "yes" ? "Yes" : "No"} · ${label}`, where: b.market };
      return betWords(m, b.outcome, label, b.side);
    },
    weekTitle: (season, week) => (season === a.d.season.year ? weekTitle(a.d, 1, week) : week >= 18 ? ["Wild Card", "Divisional", "Conference", "", "Super Bowl"][week - 18] || `Week ${week + 1}` : `Week ${week + 1}`),
  });
}
