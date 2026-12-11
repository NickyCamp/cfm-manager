// Loads the betting leaderboard (src/lib/league/betBoard.ts) for a league: every trade in the league's
// current currency, across every season, plus void corrections and Option B Ticket prizes.
import { supabaseAdmin } from "@/lib/supabase/server";
import { allRows, memberNames } from "@/lib/marketStore";
import { buildBoard, closedBets, type BetBoard, type BoardSort, type ClosedBet, type TradeIn } from "@/lib/league/betBoard";
import { bookYear, gameIdOf, isPrizeBook, isTicketsBook, marketModeOf, prizeBookWeek, unitOf, currencyOf } from "@/lib/marketMode";
import { marketBook } from "@/lib/league/markets";
import { propLabelFromId, propMarkets } from "@/lib/league/props";
import type { Market } from "@/lib/league/marketTypes";
import { weekTitle } from "@/lib/league/derive";
import { floatersOf } from "@/lib/floaters";
import { leagueSettingsById } from "@/lib/leagueSettings";
import { betWords } from "@/lib/discord/betText";
import type { LeagueData } from "@/lib/league/types";

const TTL = 60_000;
const cache = new Map<string, { at: number; bets: ClosedBet[]; prizes: { user: string; season: number; week: number | null; amount: number }[]; names: Map<string, string>; teams: Map<string, string>; tags: Map<string, Set<string>>; floaters: Set<string> }>();

async function loadRaw(leagueId: string, slug: string, d: LeagueData, fresh = false) {
  const mode = (await marketModeOf(slug)).mode;
  const key = `${leagueId}|${mode}|${d.pulledAt}`;
  const hit = cache.get(key);
  if (hit && !fresh && Date.now() - hit.at < TTL) return { mode, ...hit };
  const admin = supabaseAdmin();
  const [trades, voids, prizes, mem] = await Promise.all([
    allRows<{ id: number; season: number; user_id: string; market_key: string; outcome_id: string; side: "yes" | "no"; kind: "buy" | "sell" | "settle"; qty: number; amount: number; created_at: string }>((f, t) =>
      admin.from("market_trades").select("id, season, user_id, market_key, outcome_id, side, kind, qty, amount, created_at").eq("league_id", leagueId).order("id").range(f, t)),
    allRows<{ trade_id: number; delta: number }>((f, t) => admin.from("market_trade_voids_live").select("trade_id, delta").eq("league_id", leagueId).order("trade_id").range(f, t)),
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
  const floaters = new Set(Object.keys(floatersOf(await leagueSettingsById(leagueId).catch(() => null))));
  const v = { at: Date.now(), bets, prizes: pz, names, teams, tags, floaters };
  cache.set(key, v);
  return { mode, ...v };
}

/** Plain-words pick + where for a closed bet. This week's markets come from the market book; earlier weeks'
 *  game lines and props this season are rebuilt from the schedule (the book only holds this and next week). */
export function describer(d: LeagueData) {
  const byKey = new Map(marketBook(d).markets.map((m) => [m.key, m]));
  const teams = new Map(d.teams.map((t) => [t.id, t]));
  const games = new Map(d.games.map((g) => [g.id, g]));
  const built = new Map<string, Market | undefined>();
  const rebuild = (key: string): Market | undefined => {
    if (built.has(key)) return built.get(key);
    let m: Market | undefined;
    const gid = gameIdOf(key);
    const g = gid != null ? games.get(gid) : undefined;
    const h = g && teams.get(g.home), a = g && teams.get(g.away);
    if (g && h && a) {
      const wk = weekTitle(d, g.stage, g.week);
      if (key.startsWith("game-")) {
        m = { key, gameId: g.id, cat: "games", title: `${a.name} at ${h.name}`, subtitle: `${wk} · who wins?`, kind: "exclusive", settled: true, status: "Settled",
          outcomes: [{ id: String(a.id), label: a.name }, { id: String(h.id), label: h.name }] } as unknown as Market;
      } else {
        try { m = propMarkets(d, [g], wk, { keepSuspended: true }).find((x) => x.key === key); } catch { m = undefined; }
      }
    }
    built.set(key, m);
    return m;
  };
  return (b: ClosedBet) => {
    // a suspended player's lines are gone from this week's book (/suspendbet): rebuild them to name the bet
    const inBook = byKey.get(b.market);
    const m = b.season === d.season.year ? (inBook?.outcomes.some((o) => o.id === b.outcome) ? inBook : rebuild(b.market) ?? inBook) : undefined;
    const label = m?.outcomes.find((o) => o.id === b.outcome)?.label ?? propLabelFromId(d, b.outcome) ?? b.outcome;
    if (!m) return { pick: `${b.side === "yes" ? "Yes" : "No"} · ${label}`, where: b.market };
    return betWords(m, b.outcome, label, b.side);
  };
}
const weekName = (d: LeagueData) => (season: number, week: number) =>
  season === d.season.year ? weekTitle(d, 1, week) : week >= 18 ? ["Wild Card", "Divisional", "Conference", "", "Super Bowl"][week - 18] || `Week ${week + 1}` : `Week ${week + 1}`;

export async function getBetBoard(a: { leagueId: string; slug: string; d: LeagueData; sort: BoardSort; season?: number; week?: number | null }): Promise<BetBoard> {
  const raw = await loadRaw(a.leagueId, a.slug, a.d);
  const byTag = new Map(a.d.teams.filter((t) => t.user).map((t) => [t.user.toLowerCase(), t.abbr]));
  return buildBoard({
    bets: raw.bets, prizes: raw.prizes, sort: a.sort, season: a.season ?? a.d.season.year, week: a.week ?? null,
    currency: currencyOf(raw.mode),
    who: (u) => {
      // team: the member's team on the site, else the team whose Madden user is the member's EA gamertag
      const name = raw.names.get(u) || "Member";
      // floaters (no team, bragging rights only) are tagged "Floater"
      const team = raw.teams.get(u) || byTag.get(name.toLowerCase()) || [...(raw.tags.get(u) ?? [])].map((t) => byTag.get(t)).find(Boolean) || (raw.floaters.has(u) ? "Floater" : "");
      return { name, team };
    },
    describe: describer(a.d),
    weekTitle: weekName(a.d),
  });
}

export type MySettled = ClosedBet & { pick: string; where: string };

/** /bets show:settled (Nick, 2026-12-08): one member's settled bets for a week (week index) or a whole season
 *  (week null). Cancelled bets aren't listed; voided ones are (stake back). Option B: the week's Ticket prize too. */
export async function getMySettledBets(a: { leagueId: string; slug: string; d: LeagueData; userId: string; season: number; week: number | null }) {
  const raw = await loadRaw(a.leagueId, a.slug, a.d);
  const describe = describer(a.d);
  const bets: MySettled[] = raw.bets
    .filter((b) => b.user === a.userId && b.settled && b.season === a.season && (a.week == null || b.week === a.week))
    .sort((x, y) => (x.week ?? 99) - (y.week ?? 99) || x.at.localeCompare(y.at))
    .map((b) => ({ ...b, ...describe(b) }));
  const prize = raw.prizes.filter((p) => p.user === a.userId && p.season === a.season && (a.week == null || p.week === a.week)).reduce((s, p) => s + p.amount, 0);
  return { bets, prize, currency: currencyOf(raw.mode), weekTitle: weekName(a.d) };
}

/** #previous-week-payouts in Option B (Nick, 2026-12-08: "every user who placed a bet have a message with the bets
 *  they placed and results"): every member's settled bets for one game week (week index), by member. */
export async function getWeekSettledBets(a: { leagueId: string; slug: string; d: LeagueData; season: number; week: number }) {
  const raw = await loadRaw(a.leagueId, a.slug, a.d, true); // right after settling: never from the cache
  const describe = describer(a.d);
  const by = new Map<string, MySettled[]>();
  for (const b of raw.bets) {
    if (!b.settled || b.season !== a.season || b.week !== a.week) continue;
    const list = by.get(b.user) ?? [];
    list.push({ ...b, ...describe(b) });
    by.set(b.user, list);
  }
  for (const list of by.values()) list.sort((x, y) => x.at.localeCompare(y.at));
  return by;
}

/** One bet in plain words ("Eagles to beat the Steelers" · "Week 9 · Steelers at Eagles"), for void posts. */
export function describeBet(d: LeagueData, b: { book: number; market: string; outcome: string; side: "yes" | "no" }) {
  return describer(d)({ user: "", book: b.book, season: bookYear(b.book), week: null, market: b.market, outcome: b.outcome, side: b.side, staked: 0, net: 0, price: 0, settled: true, voided: true, at: "" });
}
