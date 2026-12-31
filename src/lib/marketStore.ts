// Shared play-money trading for the Markets tab (tables from supabase/migrations/0003_markets.sql).
// Server only: everything goes through the service role after checking who the user is.
import { prizeProfit } from "@/lib/prizeProfit";
import { weekTrades } from "@/lib/prizeTrades";
import { currentUser, supabaseAdmin, supabaseConfigured } from "@/lib/supabase/server";
import { getLeagueData, getLeagueRow } from "@/lib/league/load";
import { dataBehind, eaSaysOver, liveWeekCached, PAUSED_STATUS, refreshLiveWeek, type LiveWeek } from "@/lib/eaLive";
import { requestSync } from "@/lib/sync";
import { DEFAULT_ECONOMY, ladderGroup, liquidityFor, MAX_BET_DOLLARS, MAX_BET_TICKETS, pricedP, pricerFor, quoteBuyFloored, quoteBuyP, quoteSellP, type Economy, type Market, type MarketBook, type PriceIndex } from "@/lib/league/marketTypes";
import { after } from "next/server";
import { bookKey, discordLinkOf, discordOfUser, moveTickets, REFUSED, ticketBalance, TICKETS_PER_CONTRACT, type TicketsConfig } from "@/lib/tickets";
import { flagMark, maybeSent } from "@/lib/payoutLines";
import type { Corrected, Correction } from "@/lib/awardFix";
import { propResult } from "@/lib/league/props";
import { isAwardMarket, legacyAwardResult, withAwardPlayers } from "@/lib/league/markets";
import type { LeagueData } from "@/lib/league/types";
import { leagueSettingsById, updateLeagueSettings } from "@/lib/leagueSettings";
import { bookYear, isPrizeBook, isTicketsBook, marketModeOf, openPrizeBooks, PRIZE_UNIT, prizeBook, prizeBookWeek, prizeFor, nextPrize, bookForMarket, gameIdOf, picksBook, prizeRulesOf, rulesForBook, weekStartOf, weekProtected, type MarketMode, type PrizeRules } from "@/lib/marketMode";
import { weekTitle } from "@/lib/league/derive";

export const START_CASH = 1000;
const poolKey = (m: string, o: string) => `${m}|${o}`;
/** [market, outcome] for every pool (outcome ids never contain "|"; market keys don't either). */
const poolPairs = (pools: Map<string, unknown>) => [...pools.keys()].map((k) => { const i = k.lastIndexOf("|"); return [k.slice(0, i), k.slice(i + 1)] as [string, string]; });

let available: { at: number; ok: boolean; why: string } | null = null;
/** True once the markets migration has been run in Supabase. */
export async function marketsShared(): Promise<boolean> {
  return (await marketsStatus()).ok;
}
/** Same, with the reason when it's off (for the diagnostics GET; no secrets). */
export async function marketsStatus(): Promise<{ ok: boolean; why: string }> {
  if (process.env.LOCAL_LEAGUE_DATA) return { ok: false, why: "LOCAL_LEAGUE_DATA is set" };
  if (!supabaseConfigured()) return { ok: false, why: "Supabase URL / anon key not set" };
  if (!process.env.SUPABASE_SERVICE_ROLE_KEY) return { ok: false, why: "SUPABASE_SERVICE_ROLE_KEY not set" };
  if (available && (available.ok || Date.now() - available.at < 60_000)) return available;
  const { error } = await supabaseAdmin().from("market_pools").select("net").limit(1);
  available = { at: Date.now(), ok: !error, why: error ? `${error.code ?? ""} ${error.message}`.trim() : "" };
  if (error) console.warn("markets not shared yet:", available.why);
  return available;
}

/** The signed-in viewer and whether they're in this league (owner or member). */
export async function viewer(slug: string) {
  const row = await getLeagueRow(slug);
  const user = await currentUser().catch(() => null);
  if (!row || !user) return { leagueId: row?.id ?? null, userId: null as string | null, member: false };
  const admin = supabaseAdmin();
  const { data: lg } = await admin.from("leagues").select("id, owner_id").eq("id", row.id).maybeSingle();
  const member = Boolean(lg && (lg.owner_id === user.id || (await admin.from("league_members").select("user_id").eq("league_id", row.id).eq("user_id", user.id).maybeSingle()).data));
  return { leagueId: row.id, userId: user.id, member };
}

/** Is this user the league's owner or a member? */
export async function isMember(leagueId: string, userId: string) {
  const admin = supabaseAdmin();
  const { data: lg } = await admin.from("leagues").select("owner_id").eq("id", leagueId).maybeSingle();
  if (lg?.owner_id === userId) return true;
  const { data } = await admin.from("league_members").select("user_id").eq("league_id", leagueId).eq("user_id", userId).maybeSingle();
  return Boolean(data);
}

export async function loadPools(leagueId: string, season: number, db: Db = supabaseAdmin()) {
  return (await readPools(leagueId, season, db)) ?? new Map<string, { net: number; volume: number }>();
}
/** The same; null when they can't be read. */
async function readPools(leagueId: string, season: number, db: Db) {
  // a season's book can pass 1,000 pools; a failed read leaves the model's prices (logged), never half of them
  const data = await allRows<{ market_key: string; outcome_id: string; net: number; volume: number }>((f, t) => db.from("market_pools").select("market_key, outcome_id, net, volume")
    .eq("league_id", leagueId).eq("season", season).order("market_key").order("outcome_id").range(f, t))
    .catch((e: Error) => { console.error("market pools", leagueId, season, e.message); return null; });
  if (!data) return null;
  const pools = new Map<string, { net: number; volume: number }>();
  for (const r of data) pools.set(poolKey(r.market_key, r.outcome_id), { net: Number(r.net), volume: Number(r.volume) });
  return pools;
}

/** The book with crowd prices. Bets move related prices too: in one-winner markets every
 *  outcome (they always add up to 100¢), in prop ladders the player's other lines. */
export function withCrowd(book: MarketBook, pools: Map<string, { net: number; volume: number }>, prize = false): MarketBook {
  if (!pools.size) return book;
  const markets: Market[] = book.markets.map((m) => {
    const nets = new Map<string, number>();
    for (const o of m.outcomes) { const pool = pools.get(poolKey(m.key, o.id)); if (pool?.net) nets.set(o.id, pool.net); }
    if (!nets.size && !m.outcomes.some((o) => pools.has(poolKey(m.key, o.id)))) return m;
    return {
      ...m,
      outcomes: m.outcomes.map((o) => {
        if (o.state !== "open") return o;
        const pool = pools.get(poolKey(m.key, o.id));
        const net = pool?.net || 0;
        const pr = pricerFor(m, o.id, nets, liquidityFor(m.key, prize));
        const p = pricedP(pr, net);
        // model/net/liq drive the in-browser trade preview (a close approximation; the server quotes exactly)
        const preview = pr.kind === "binary" ? { model: pr.model, net, liq: pr.b } : { model: p, net: 0, liq: pr.b };
        return { ...o, ...preview, volume: pool?.volume || 0, p };
      }),
    };
  });
  return { ...book, markets };
}

type Db = ReturnType<typeof supabaseAdmin>;

/** Everyone's nets in one market (for linked pricing). */
async function marketNets(leagueId: string, book: number, market: string, db: Db = supabaseAdmin()) {
  return (await readNets(leagueId, book, market, db)) ?? new Map<string, number>();
}
/** The same; null (logged) when they can't be read, which is not the same as nobody having bet. */
async function readNets(leagueId: string, book: number, market: string, db: Db) {
  const { data, error } = await db.from("market_pools").select("outcome_id, net").eq("league_id", leagueId).eq("season", book).eq("market_key", market);
  if (error) { console.error("market pools", leagueId, book, market, error.message); return null; }
  const nets = new Map<string, number>();
  for (const r of data || []) nets.set(r.outcome_id, Number(r.net));
  return nets;
}

/** Every row of a query, 1,000 at a time (the API returns at most 1,000 per request). */
export async function allRows<T>(page: (from: number, to: number) => PromiseLike<{ data: T[] | null; error: { message: string } | null }>, max = 100_000): Promise<T[]> {
  const out: T[] = [];
  for (let from = 0; from < max; from += 1000) {
    const { data, error } = await page(from, from + 999);
    if (error) throw new Error(error.message);
    out.push(...(data || []));
    if (!data || data.length < 1000) break;
  }
  return out;
}

export type Result = "won" | "lost" | "void";
/** How one outcome finished, or null while it's still open. Game and prop markets are read
 *  straight from the schedule and box scores, so they settle even after the league has
 *  advanced past their week (when they're no longer in the book). A tied game is void. */
export function outcomeResult(d: LeagueData, book: MarketBook, marketKey: string, outcomeId: string): Result | null {
  // no result until it's known which games were forced or disconnected
  if (d.overlaysUnread) return null;
  const gm = /^game-(\d+)$/.exec(marketKey);
  if (gm) {
    const g = d.games.find((x) => x.id === Number(gm[1]));
    if (g?.forced || g?.disconnect) return "void"; // /set force or disconnect: doesn't count for bets
    if (!g?.final) return null;
    if (g.hs === g.as) return "void";
    return String(g.hs > g.as ? g.home : g.away) === outcomeId ? "won" : "lost";
  }
  const pm = /^props-(\d+)-/.exec(marketKey);
  if (pm) return ((g) => g?.forced || g?.disconnect)(d.games.find((x) => x.id === Number(pm[1]))) ? "void" : propResult(d, Number(pm[1]), outcomeId);
  const mk = book.markets.find((m) => m.key === marketKey);
  // league-wide OPOY/DPOY/OROY/DROY bets from before the awards were split by conference
  if (!mk) return legacyAwardResult(book, marketKey, outcomeId);
  const o = mk?.outcomes.find((x) => x.id === outcomeId);
  // a player bet on for an award who wasn't among the listed contenders loses when the award settles
  if (!o && mk?.settled && isAwardMarket(marketKey)) return "lost";
  return o?.state === "won" ? "won" : o?.state === "lost" ? "lost" : null;
}

/** Settles every open position whose outcome has finished. Cheap when there's nothing to do. */
/** Tags each member whose bet was voided in the Markets #transactions channel (src/lib/discord/voidPosts.ts).
 *  Loaded lazily: voidPosts reads betBoardLoad, which imports this file. */
type VoidedBetRow = { userId: string; book: number; market: string; outcome: string; side: string; amount: number; reason: string };
async function announce(leagueId: string, bets: VoidedBetRow[]) {
  if (!bets.length) return;
  const m = await import("@/lib/discord/voidPosts").catch(() => null);
  await m?.announceVoids(leagueId, bets);
}

/** What a settlement pass did. `unsettled`: markets it should have settled and didn't; null: it couldn't read the
 *  league's economy or the open bets, so it did nothing. */
export type Settled = { n: number; unsettled: string[] | null };
export async function settleFinished(leagueId: string, book: number, d: LeagueData, mb: MarketBook, tickets = false, unit?: number, admin: Db = supabaseAdmin()) {
  return (await settleBook(leagueId, book, d, mb, tickets, unit, admin)).n;
}

/** settleFinished for a caller that has to know what was left. `economy`: one the caller has just read. */
export async function settleBook(leagueId: string, book: number, d: LeagueData, mb: MarketBook, tickets = false, unit?: number, admin: Db = supabaseAdmin(), economy?: Economy): Promise<Settled> {
  // nor as a real result because it couldn't be read which games were forced or disconnected
  if (d.overlaysUnread) { console.error("settle skipped, couldn't read the league's forced results", leagueId, book); return { n: 0, unsettled: null }; }
  // a settled bet can't be settled again, so the house cut is never the default because a read failed
  const read = economy ? { economy, error: null } : await readEconomy(leagueId, admin);
  if (read.error) { console.error("settle skipped, couldn't read the league's economy", leagueId, book, read.error); return { n: 0, unsettled: null }; }
  const eco = read.economy;
  let positions: { market_key: string; outcome_id: string }[];
  try {
    positions = await allRows<{ market_key: string; outcome_id: string }>((f, t) => admin.from("market_positions").select("market_key, outcome_id").eq("league_id", leagueId).eq("season", book)
      .order("user_id").order("market_key").order("outcome_id").order("side").range(f, t));
  } catch (e) { console.error("settle skipped, couldn't read open bets", leagueId, book, (e as Error).message); return { n: 0, unsettled: null }; }
  const unsettled: string[] = [];
  const open = new Map<string, { m: string; o: string }>();
  for (const r of positions) open.set(poolKey(r.market_key, r.outcome_id), { m: r.market_key, o: r.outcome_id });
  let n = 0;
  const voids: VoidedBetRow[] = [];
  for (const { m, o } of open.values()) {
    const res = outcomeResult(d, mb, m, o);
    if (!res) continue;
    // a line settling as void (simmed / forced game, tie): note who gets their stake back, to tag them
    const held = res === "void" ? (await admin.from("market_positions").select("user_id, side, cost").eq("league_id", leagueId).eq("season", book).eq("market_key", m).eq("outcome_id", o)).data || [] : [];
    const winner = res === "void" ? "void" : res === "won" ? "yes" : "no";
    const title = mb.markets.find((x) => x.key === m);
    const label = title?.outcomes.find((x) => x.id === o)?.label || o;
    const { error } = await admin.rpc("market_settle2", {
      p_league: leagueId, p_book: book, p_market: m, p_outcome: o, p_winner: winner,
      p_per_contract: unit ?? (tickets ? TICKETS_PER_CONTRACT : 1), p_tickets: tickets, p_note: `${label}${title ? `, ${title.title}` : ""}`.slice(0, 200),
      ...(eco.cut > 0 ? { p_cut: eco.cut } : {}),
    });
    if (error) { console.error("market settle", m, o, error.message); unsettled.push(m); }
    else {
      n++;
      const gid = gameIdOf(m), g = gid != null ? d.games.find((x) => x.id === gid) : undefined;
      const why = g?.forced || g?.disconnect ? "the game was simmed or forced (/set)" : g?.final && g.hs === g.as ? "the game ended in a tie" : "the line couldn't be graded";
      for (const h of held) if (Number(h.cost) > 0) voids.push({ userId: h.user_id, book, market: m, outcome: o, side: h.side, amount: Number(h.cost), reason: `Voided: ${why}` });
    }
  }
  await announce(leagueId, voids);
  n += await voidPastSeasons(leagueId, book, tickets, admin).catch((e) => { console.error("void past seasons", (e as Error).message); return 0; });
  return { n, unsettled };
}

/** Bets still open in an earlier season's book once the league is in a new season (Fable review, 2026-11-16).
 *  Settlement only reads the current season's data, so anything not settled before the year changed (an
 *  award whose winner was never entered, a market nobody opened after the last sync) could never settle and
 *  its stake stayed locked. The old season's results aren't in the data any more, so those bets are voided:
 *  every stake comes back (Tickets: as a line in the next payouts report; play money: to the wallet). */
async function voidPastSeasons(leagueId: string, book: number, tickets: boolean, admin: Db = supabaseAdmin()) {
  // book kinds (marketMode.ts): play money, Tickets, Option B weekly books; Option B picks have no stakes
  const kindOf = (b: number) => (isPrizeBook(b) ? "prize" : isTicketsBook(b) ? "tickets" : b > 9999 ? "other" : "play");
  const mine = kindOf(book);
  // every page or none: a failed read throws (the callers log it) and the next pass tries again
  const data = await allRows<{ season: number; market_key: string; outcome_id: string }>((f, t) => admin.from("market_positions").select("season, market_key, outcome_id")
    .eq("league_id", leagueId).neq("season", book).order("season").order("user_id").order("market_key").order("outcome_id").order("side").range(f, t));
  const old = new Map<string, { b: number; m: string; o: string }>();
  for (const r of data) {
    const b = Number(r.season);
    if (kindOf(b) !== mine || bookYear(b) >= bookYear(book)) continue; // another kind of book, or not an earlier season
    old.set(`${b}|${r.market_key}|${r.outcome_id}`, { b, m: r.market_key, o: r.outcome_id });
  }
  let n = 0;
  for (const { b, m, o } of old.values()) {
    const { error: e } = await admin.rpc("market_settle2", {
      p_league: leagueId, p_book: b, p_market: m, p_outcome: o, p_winner: "void",
      p_per_contract: mine === "prize" ? PRIZE_UNIT : tickets ? TICKETS_PER_CONTRACT : 1, p_tickets: tickets, p_note: `${bookYear(b)} season ended before this bet settled`,
    });
    if (e) console.error("void past season", b, m, o, e.message); else n++;
  }
  return n;
}

/** Option B: settles every weekly book of this season that still has open bets (a week's games can finish
 *  after the league has moved on, and bets on next week's games sit in next week's book). */
export async function settlePrizeBooks(leagueId: string, d: LeagueData, mb: MarketBook, admin: Db = supabaseAdmin()) {
  // never throws: the Markets page calls this first, and would lose its whole shared state
  let data: { season: number }[];
  try {
    data = await allRows<{ season: number }>((f, t) => admin.from("market_positions").select("season").eq("league_id", leagueId).gte("season", prizeBook(d.season.year, 0)).lte("season", prizeBook(d.season.year, 99))
      .order("season").order("user_id").order("market_key").order("outcome_id").order("side").range(f, t));
  } catch (e) { console.error("settle prize books skipped, couldn't read open bets", leagueId, (e as Error).message); return 0; }
  const books = new Set(data.map((r) => Number(r.season)).filter(isPrizeBook));
  let n = 0;
  for (const b of books) n += await settleFinished(leagueId, b, d, mb, false, PRIZE_UNIT, admin).catch((e) => { console.error("settle prize book", b, (e as Error).message); return 0; });
  // earlier seasons' weekly books: voided by settleFinished's past-season pass from any current one
  if (!books.size) n += await voidPastSeasons(leagueId, prizeBook(d.season.year, 0), false, admin).catch((e) => { console.error("void past seasons", (e as Error).message); return 0; });
  return n;
}

// ---------------------------------------------------------------- award corrections (Nick, 2026-11-16)
/** Re-pays bets on an award market that already settled against a different winner (the old
 *  formula, or a winner a commissioner since changed). Each settle row gets one correction: a
 *  market_trade_voids row (the trade log shows it) plus, in Tickets leagues, a ledger line for the
 *  payouts report; play money goes straight to the wallet. A bet already corrected once that would
 *  need a second change is counted in `stuck` (fix it by hand).
 *
 *  Each correction is one database transaction (market_correct_award, migration 0031), at most once per settle row, so
 *  running it again can't pay twice. One that didn't answer "ok" is counted in `failed`: run it again. Without the
 *  migration it throws and changes nothing. It also throws when anything the amounts come from can't be read.
 *
 *  A play wallet stops at 0, so the order matters: everything is worked out first, across every market passed, then what
 *  members are owed goes in before anything is taken back. The database keeps both what was asked (`requested`) and
 *  what moved (`delta`); the difference is written off (`writtenOff`), not asked for again. */
export async function correctAwardBets(a: { leagueId: string; book: number; corrections: Correction[]; tickets: boolean; by: string }, admin: Db = supabaseAdmin()): Promise<Corrected> {
  const unit = a.tickets ? TICKETS_PER_CONTRACT : 1;
  const out: Corrected = { fixed: 0, stuck: [], failed: 0, users: new Set<string>(), writtenOff: 0 };
  type Settle = { id: number; user_id: string; outcome_id: string; side: string; qty: number; amount: number };
  const plan: { t: Settle; delta: number; pay: number; cost: number; title: string }[] = [];
  const cents = (x: number) => Math.round(x * 100) / 100;
  /** Corrected before, and now different again: what's left to do by hand, from what actually moved. */
  const stuck = (t: Settle, pay: number, moved: number) => {
    const due = cents(pay - (Number(t.amount) + moved));
    if (Math.abs(due) >= 0.01) out.stuck.push({ userId: t.user_id, trade: Number(t.id), due });
  };
  let eco: Economy | null = null;
  for (const c of a.corrections) {
    const settles = await allRows<Settle>((f, t) =>
      admin.from("market_trades").select("id, user_id, outcome_id, side, qty, amount").eq("league_id", a.leagueId).eq("season", a.book).eq("market_key", c.market).eq("kind", "settle").order("id").range(f, t));
    if (!settles.length) continue;
    // a correction can't be redone, so a failed read never stands in for "no cut set" or "cost nothing"
    if (!eco) {
      const read = await readEconomy(a.leagueId, admin);
      if (read.error) throw new Error(`Couldn't read the league's house cut: ${read.error}`);
      eco = read.economy;
    }
    const cut = Math.max(0, Math.min(eco.cut, 0.5));
    const ids = settles.map((t) => Number(t.id));
    // "*": `requested` only exists once migration 0031 has run
    const vs: { trade_id: number; delta: number; requested?: number | null }[] = [];
    for (let i = 0; i < ids.length; i += 500) {
      const { data, error } = await admin.from("market_trade_voids").select("*").in("trade_id", ids.slice(i, i + 500));
      if (error) throw new Error(`Couldn't read earlier corrections: ${error.message}`);
      vs.push(...(data || []));
    }
    const done = new Map(vs.map((v) => [Number(v.trade_id), { asked: Number(v.requested ?? v.delta), moved: Number(v.delta) }]));
    // what each position cost (for the house cut on a corrected win)
    const cost = new Map<string, number>();
    const ck = (u: string, o: string, side: string) => `${u}|${o}|${side}`;
    const unreadCost = (e: Error): never => { throw new Error(`Couldn't read what those bets cost: ${e.message}`); };
    if (a.tickets) {
      const led = await allRows<{ user_id: string; outcome_id: string; side: string; cost: number }>((f, t) =>
        admin.from("market_ledger").select("user_id, outcome_id, side, cost").eq("league_id", a.leagueId).eq("book", a.book).eq("market_key", c.market).eq("kind", "result").order("id").range(f, t)).catch(unreadCost);
      for (const r of led) cost.set(ck(r.user_id, r.outcome_id, r.side), Number(r.cost) || 0);
    } else {
      const trades = await allRows<{ user_id: string; outcome_id: string; side: string; kind: string; amount: number }>((f, t) =>
        admin.from("market_trades").select("user_id, outcome_id, side, kind, amount").eq("league_id", a.leagueId).eq("season", a.book).eq("market_key", c.market).in("kind", ["buy", "sell"]).order("id").range(f, t)).catch(unreadCost);
      for (const r of trades) { const k = ck(r.user_id, r.outcome_id, r.side); cost.set(k, Math.max(0, (cost.get(k) || 0) + (r.kind === "buy" ? 1 : -1) * Number(r.amount))); }
    }
    for (const t of settles) {
      const won = c.winners.has(t.outcome_id) ? "yes" : "no";
      const paid = cost.get(ck(t.user_id, t.outcome_id, t.side)) || 0;
      let pay = t.side === won ? Number(t.qty) * unit : 0;
      if (pay > paid) pay -= cents((pay - paid) * cut);
      const before = done.get(Number(t.id));
      const delta = cents(pay - (Number(t.amount) + (before?.asked || 0)));
      if (Math.abs(delta) < 0.01) { if (before) out.writtenOff += before.moved - before.asked; continue; }
      if (before) { stuck(t, pay, before.moved); continue; }
      plan.push({ t, delta, pay, cost: paid, title: c.title });
    }
  }
  plan.sort((x, y) => Number(y.delta > 0) - Number(x.delta > 0));
  const owed = new Set<string>(); // play money: members whose payment didn't go through; nothing is taken from them yet
  for (const p of plan) {
    const { t, delta, pay } = p;
    if (delta < 0 && owed.has(t.user_id)) { out.failed++; continue; }
    const reason = `Award correction: ${p.title} went to Madden's winner (${pay > 0 ? "now won" : "now lost"})`.slice(0, 200);
    // the void and the payment together, or neither
    const { data, error } = await admin.rpc("market_correct_award", { p_trade: t.id, p_delta: delta, p_pay: pay, p_cost: p.cost, p_tickets: a.tickets, p_by: a.by.slice(0, 64), p_reason: reason });
    if (error?.code === "42883" || error?.code === "PGRST202") throw new Error("Award corrections need migration 0031 (supabase/migrations/0031_award_correction.sql) run in Supabase first. No settled bet was changed.");
    const r = data as { r: string; moved?: number } | null;
    if (error || !r?.r) {
      console.error("award correction", t.id, error?.message ?? "no answer");
      out.failed++;
      if (delta > 0 && !a.tickets) owed.add(t.user_id);
      continue;
    }
    if (r.r !== "ok" && r.r !== "done") { stuck(t, pay, Number(r.moved ?? 0)); continue; }
    out.writtenOff += Number(r.moved ?? delta) - delta;
    if (r.r === "ok") { out.fixed++; out.users.add(t.user_id); } // "done": another run made this same correction first
  }
  out.writtenOff = cents(out.writtenOff);
  return out;
}

export type SharedFill = { at: number; m: string; o: string; side: "yes" | "no"; qty: number; price: number; kind: "buy" | "sell" | "settle"; amount: number };
export type SharedState = {
  member: boolean;
  signedIn: boolean;
  currency: "usd" | "tickets" | "chips";
  unit: number;                 // what one winning contract pays: $1, or 100 Tickets
  linked?: boolean;             // Tickets: the viewer's Discord account is linked (/connect)
  balanceError?: string;        // Tickets: UnbelievaBoat couldn't be read
  leaderboardFailed?: boolean;  // the leaderboard couldn't be read (so it's empty, and market profit is unknown)
  holdingsFailed?: boolean;     // the viewer's wallet or open bets couldn't be read: what's shown of them isn't the whole story
  pricesError?: string;         // the league's pools couldn't be read, so the prices shown are the simulation's
  cash: number;                 // what the viewer can bet now (Tickets: UnbelievaBoat - open stakes + results not applied yet)
  ticketsBreakdown?: { ub: number; open: number; pending: number };
  caps?: BetCaps;
  economy?: Economy;
  positions: { m: string; o: string; side: "yes" | "no"; qty: number; cost: number }[];
  fills: SharedFill[];
  leaderboard: { name: string; team: string; total: number; you: boolean }[];
  /** Option B: one balance per open game week, the game → book map, and the viewer's season-long picks. */
  prize?: {
    /** unknown "profit": that week's profit and prize couldn't be worked out; "balance": nor could its cash and bets. */
    weeks: { book: number; title: string; start: number; cash: number; inBets: number; profit: number; prize: number; next: { tickets: number; need: number } | null; unknown?: "profit" | "balance" }[];
    rules: PrizeRules;
    bookOfGame: Record<number, number>;
    picks: { m: string; o: string; price: number; at: string }[];
    lastPrizes: { title: string; profit: number; prize: number }[];
  };
};

/** Viewer's wallet and positions plus the league leaderboard.
 *  Play money: cash + open positions at cost. Tickets: net Tickets won or lost in the markets
 *  (the real balance lives in UnbelievaBoat; the viewer's own balance is read from there). */
export async function sharedState(leagueId: string, season: number, userId: string | null, member: boolean, index: PriceIndex, tickets?: TicketsConfig | null, admin: Db = supabaseAdmin(), link: typeof discordOfUser = discordLinkOf): Promise<SharedState> {
  const unit = tickets ? TICKETS_PER_CONTRACT : 1;
  // Only the Tickets leaderboard needs these. A failed read drops the leaderboard, never the page (which would then
  // show a Tickets league as play money).
  const history = (tickets
    ? Promise.all([
        allRows<{ id: number; user_id: string; kind: string; amount: number }>((f, t) => admin.from("market_trades").select("id, user_id, kind, amount").eq("league_id", leagueId).eq("season", season).order("id").range(f, t)),
        voidDeltas(leagueId, admin),
      ])
    : Promise.resolve([[], new Map()] as [{ id: number; user_id: string; kind: string; amount: number }[], Map<number, number>])
  ).catch((e: Error) => { console.error("leaderboard", leagueId, e.message); return null; });
  const unread = (what: string) => (e: Error) => { console.error(what, leagueId, e.message); return null; };
  const [wallets, open, mem, read] = await Promise.all([
    tickets ? Promise.resolve([] as { user_id: string; cash: number }[]) : allRows<{ user_id: string; cash: number }>((f, t) => admin.from("market_wallets").select("user_id, cash")
      .eq("league_id", leagueId).eq("season", season).order("user_id").range(f, t)).catch(unread("market wallets")),
    allRows<{ user_id: string; market_key: string; outcome_id: string; side: "yes" | "no"; qty: number; cost: number }>((f, t) => admin.from("market_positions").select("user_id, market_key, outcome_id, side, qty, cost")
      .eq("league_id", leagueId).eq("season", season).order("user_id").order("market_key").order("outcome_id").order("side").range(f, t)).catch(unread("open bets")),
    admin.from("league_members").select("user_id, team_abbr").eq("league_id", leagueId),
    history,
  ]);
  if (mem.error) console.error("markets teams", leagueId, mem.error.message); // the leaderboard's names go without teams
  const holdingsFailed = !wallets || !open;
  const positions = open ?? [];
  const boardFailed = !read || holdingsFailed; // a total without everyone's wallet and open bets would be wrong
  const [tr, voids] = read ?? [[], new Map<number, number>()];
  const price = (m: string, o: string, side: string) => {
    const x = index[m]?.o[o];
    if (!x) return 0;
    const yes = x[1] === "won" ? 1 : x[1] === "lost" ? 0 : x[0];
    return side === "yes" ? yes : 1 - yes;
  };
  const users = new Set<string>([...(wallets ?? []).map((r) => r.user_id), ...tr.map((r) => r.user_id)]);
  const cash = new Map((wallets ?? []).map((r) => [r.user_id, Number(r.cash)]));
  const flow = new Map<string, number>();   // Tickets: paid back minus paid in
  for (const r of tr) flow.set(r.user_id, (flow.get(r.user_id) || 0) + (r.kind === "buy" ? -1 : 1) * Number(r.amount) + (voids.get(Number(r.id)) || 0));
  const held = new Map<string, number>();
  // Open bets count at what they cost (they can be cancelled for exactly that until kickoff/settlement),
  // so a big bet that moves the price can't show a paper profit. Finished outcomes count at their payout.
  for (const r of positions) {
    const x = index[r.market_key]?.o[r.outcome_id];
    const v = !x || x[1] === "open" ? Number(r.cost) : Number(r.qty) * price(r.market_key, r.outcome_id, r.side) * unit;
    held.set(r.user_id, (held.get(r.user_id) || 0) + v);
  }
  const ids = boardFailed ? [] : [...users];
  const names = await memberNames(ids, admin);
  const team = new Map((mem.data || []).map((r) => [r.user_id, r.team_abbr || ""]));
  const leaderboard = ids
    .map((id) => ({
      name: names.get(id) || "Member", team: team.get(id) || "", you: id === userId,
      total: Math.round((tickets ? (flow.get(id) || 0) + (held.get(id) || 0) : (cash.get(id) ?? START_CASH) + (held.get(id) || 0)) * 100) / 100,
    }))
    .sort((a, b) => b.total - a.total);

  let fills: SharedFill[] = [];
  if (userId) {
    const { data: mine, error } = await admin.from("market_trades").select("market_key, outcome_id, side, kind, qty, amount, created_at")
      .eq("league_id", leagueId).eq("season", season).eq("user_id", userId).order("created_at", { ascending: false }).limit(30);
    if (error) console.error("markets recent activity", leagueId, error.message);
    fills = (mine || []).map((t) => ({
      at: Date.parse(t.created_at), m: t.market_key, o: t.outcome_id, side: t.side, qty: Number(t.qty), kind: t.kind, amount: Number(t.amount),
      price: Number(t.qty) ? Math.round((Number(t.amount) / Number(t.qty) / unit) * 100) : 0,
    }));
  }

  // an unread wallet is shown as unknown (holdingsFailed), never as the starting balance
  let viewerCash = !wallets ? 0 : userId ? (cash.get(userId) ?? START_CASH) : START_CASH;
  let linked: boolean | undefined;
  let balanceError: string | undefined;
  let ticketsBreakdown: SharedState["ticketsBreakdown"];
  if (tickets) {
    viewerCash = 0;
    if (userId) {
      // unread isn't "not linked": `linked` stays unsaid, and the balance says it couldn't be checked
      const d = await link(userId).catch((e: Error) => { console.error("linked account", e.message); return undefined; });
      linked = d === undefined ? undefined : Boolean(d);
      if (d === undefined) balanceError = "Couldn't check your Tickets balance right now.";
      if (d) {
        try {
          const b = await ticketsAvailable(leagueId, userId, tickets, d.id, admin);
          viewerCash = b.available; ticketsBreakdown = { ub: b.ub, open: b.open, pending: b.pending };
        } catch (e) { balanceError = "Couldn't check your Tickets balance right now."; console.error("ticket balance", (e as Error).message); }
      }
    }
  }
  return {
    member,
    signedIn: Boolean(userId),
    currency: tickets ? "tickets" : "usd",
    unit,
    linked,
    balanceError,
    cash: viewerCash,
    ticketsBreakdown,
    caps: await betCaps(leagueId, Boolean(tickets), admin),
    economy: await readEconomy(leagueId, admin).then((r) => r.economy, () => DEFAULT_ECONOMY),
    positions: positions.filter((r) => r.user_id === userId).map((r) => ({ m: r.market_key, o: r.outcome_id, side: r.side, qty: Number(r.qty), cost: Number(r.cost) })),
    fills,
    leaderboard,
    leaderboardFailed: boardFailed,
    holdingsFailed,
  };
}

/** Void deltas by trade id (Tickets leaderboard). Throws when they can't all be read. */
export async function voidDeltas(leagueId: string, db: Db = supabaseAdmin()) {
  const rows = await allRows<{ trade_id: number; delta: number }>((f, t) => db.from("market_trade_voids_live").select("trade_id, delta").eq("league_id", leagueId).order("trade_id").range(f, t));
  return new Map(rows.map((r) => [Number(r.trade_id), Number(r.delta)]));
}

/** What a member can bet in Tickets: UnbelievaBoat balance - open stakes + results admins haven't applied yet. */
export async function ticketsAvailable(leagueId: string, userId: string, cfg: TicketsConfig, discordId: string, admin: Db = supabaseAdmin(), balance: typeof ticketBalance = ticketBalance) {
  // a failed read must not pass as "nothing open" or "nothing pending"
  const unread = (e: Error): never => { throw new Error(`Couldn't read open bets and results: ${e.message}`); };
  const [ub, pos, led] = await Promise.all([
    balance(cfg, discordId),
    allRows<{ season: number; cost: number; prepaid: number | null }>((f, t) => admin.from("market_positions").select("season, cost, prepaid").eq("league_id", leagueId).eq("user_id", userId)
      .order("season").order("market_key").order("outcome_id").order("side").range(f, t)).catch(unread),
    allRows<{ amount: number; note: string | null; applied_by: string | null }>((f, t) => admin.from("market_ledger").select("amount, note, applied_by").eq("league_id", leagueId).eq("user_id", userId).is("applied_at", null)
      .order("id").range(f, t)).catch(unread),
  ]);
  // open stakes not yet taken from UnbelievaBoat (bets since 2026-11-14 are taken when placed: prepaid)
  const open = pos.filter((r) => Number(r.season) % 10 === 1).reduce((a, r) => a + Number(r.cost) - Number(r.prepaid ?? 0), 0);
  // Tickets owed to the member that may already be in UnbelievaBoat, or wait for an admin to check, aren't counted.
  // (market_trade2's own balance check does the same once migration 0034 is run.)
  const pending = led.filter((r) => !(Number(r.amount) > 0 && maybeSent(r.note, r.applied_by))).reduce((a, r) => a + Number(r.amount), 0);
  return { ub, open, pending, available: Math.floor(ub - open + pending) };
}

// ---------------------------------------------------------------- bet caps (/betcap, Nick 2026-11-14)
/** A league's bet caps, in its currency (Tickets or dollars); null = no cap. Stored in leagues.settings.betCaps
 *  by /betcap. perBet = the most one bet can stake (default 5,000 Tickets / $50); perUserWeek = the most one
 *  member (Discord user / site account) can bet in one Madden week, all markets together (default none). */
export type BetCaps = { perBet: number | null; perUserWeek: number | null };
export async function betCaps(leagueId: string, tickets: boolean, db: Db = supabaseAdmin()): Promise<BetCaps> {
  return (await readBetCaps(leagueId, tickets, db)).caps;
}
/** The same, saying when the settings couldn't be read (the caps are then the defaults: fine to show, never to bet by). */
export async function readBetCaps(leagueId: string, tickets: boolean, db: Db = supabaseAdmin()): Promise<{ caps: BetCaps; error: string | null }> {
  const { data, error } = await db.from("leagues").select("betCaps:settings->betCaps").eq("id", leagueId).maybeSingle();
  if (error) console.error("bet caps", leagueId, error.message);
  const c = ((data as { betCaps?: unknown } | null)?.betCaps || {}) as { perBet?: number | null; perUserWeek?: number | null };
  return {
    error: error?.message ?? null,
    caps: {
      perBet: c.perBet === undefined ? (tickets ? MAX_BET_TICKETS : MAX_BET_DOLLARS) : c.perBet || null,
      perUserWeek: c.perUserWeek || null,
    },
  };
}

/** The league's economy rules (leagues.settings.economy, set with /economy), defaults filled in. */
export async function economyOf(leagueId: string): Promise<Economy> {
  return (await readEconomy(leagueId, supabaseAdmin())).economy;
}
/** The same, saying when the settings couldn't be read (the economy is then the defaults). */
export async function readEconomy(leagueId: string, db: Db = supabaseAdmin()): Promise<{ economy: Economy; error: string | null }> {
  const { data, error } = await db.from("leagues").select("economy:settings->economy").eq("id", leagueId).maybeSingle();
  const e = ((data as { economy?: unknown } | null)?.economy || {}) as Partial<Economy>;
  return { error: error?.message ?? null, economy: { cut: e.cut ?? DEFAULT_ECONOMY.cut, floor: e.floor ?? DEFAULT_ECONOMY.floor, cashoutFee: e.cashoutFee ?? DEFAULT_ECONOMY.cashoutFee } };
}

/** When the league's current Madden week started, as first seen by the site (leagues.settings.marketWeek).
 *  The first look after an advance records it, so the week's count starts within minutes of the advance.
 *  Throws when it can't be read or recorded: "now" would forget everything already bet this week. */
export async function weekStartedAt(leagueId: string, weekKey: string, update: typeof updateLeagueSettings = updateLeagueSettings): Promise<string> {
  const startedAt = new Date().toISOString();
  // first one to look after an advance records the start; everyone else reads that same time
  const r = await update(leagueId, (settings) => {
    const w = settings.marketWeek as { key?: string; startedAt?: string } | undefined;
    if (w?.key === weekKey && w.startedAt) return null;
    settings.marketWeek = { key: weekKey, startedAt };
    return settings;
  });
  if (!r.ok) throw new Error(r.error || "Couldn't record when the week started.");
  const w = r.settings?.marketWeek as { key?: string; startedAt?: string } | undefined;
  return w?.key === weekKey && w.startedAt ? w.startedAt : startedAt;
}
/** What a member has bet since the week started: stakes placed minus what cancels / cash-outs gave back. */
export async function betThisWeek(leagueId: string, userId: string, since: string, db: Db = supabaseAdmin()) {
  const rows = await allRows<{ kind: string; amount: number }>((f, t) => db.from("market_trades").select("kind, amount")
    .eq("league_id", leagueId).eq("user_id", userId).in("kind", ["buy", "sell"]).gte("created_at", since).order("id").range(f, t));
  return Math.max(0, rows.reduce((a, r) => a + (r.kind === "buy" ? 1 : -1) * Number(r.amount), 0));
}

/** What a trade reaches outside for; tests pass fakes. */
export type TradeDeps = {
  db: () => Db;
  link: typeof discordOfUser;
  balance: typeof ticketBalance;
  move: typeof moveTickets;
  /** How long after a trade starts its database call is given up on (RPC_LIMIT_MS). */
  rpcMs?: number;
};
/** The site's trade route is cut off at 30 s: a database call that hangs is given up on before that, so it still ends
 *  as "unconfirmed" (flagged and said) instead of the function being killed. */
const RPC_LIMIT_MS = 20_000;
const TRADE: TradeDeps = { db: supabaseAdmin, link: (u) => discordLinkOf(u), balance: ticketBalance, move: moveTickets };

/** Does market_trade2 take the weekly cap (migration 0010)? null = not known yet on this server instance. */
let weekCapInDb: boolean | null = null;
/** Does market_trade2 take the Option B game/prop limits (migration 0014)? */
let limitsInDb: boolean | null = null;

/** Futures (season-long markets) cash out at the market price; game and prop bets cancel (Nick, 2026-11-14). */
export const isFutures = (marketKey: string) => !/^(game|props)-/.test(marketKey);

/** Positions a new bet may not sit beside (each is [outcome, side]): the other side of the same line;
 *  in a two-team game, the other team; in a prop ladder, the opposite direction on the player's other lines.
 *  Holding both sides is how a cancel could be turned into a sure profit. */
export function conflictsFor(m: Market, outcome: string, side: "yes" | "no"): [string, string][] {
  const other = side === "yes" ? "no" : "yes";
  const out: [string, string][] = [[outcome, other]];
  if (m.kind === "exclusive" && m.gameId && m.outcomes.length === 2) {
    const o2 = m.outcomes.find((x) => x.id !== outcome);
    if (o2) out.push([o2.id, side]);
  }
  const g = ladderGroup(m.key, outcome);
  if (g) for (const x of m.outcomes) if (x.id !== outcome && ladderGroup(m.key, x.id) === g) out.push([x.id, other]);
  return out;
}

/** One buy (spend up to `amount`: dollars or Tickets) or cancel (`qty` contracts) at the crowd price.
 *  Tickets: nothing moves in UnbelievaBoat; the stake is held against the member's balance on the site,
 *  and results go to the weekly payouts report. Selling: a game/prop bet cancels for what it cost, or what
 *  it's worth now if that's less; a futures bet cashes out at what it's worth now (more or less than the
 *  stake). Retried if someone traded in between.
 *  A stake or trade with no clear answer is never retried or refunded on the spot: the member is told it may have gone
 *  through, and an unconfirmed bet's stake waits on their payouts card for an admin to check. `deps` is for tests. */
export async function placeTrade(args: {
  leagueId: string; book: number; userId: string; market: string; outcome: string; side: "yes" | "no"; kind: "buy" | "sell";
  priced: Market; amount?: number; qty?: number; tickets?: TicketsConfig | null;
  /** The market again with these outcome ids included (award markets: players others have bet on). */
  extend?: (outcomeIds: string[]) => Market | undefined;
  economy?: Economy;
  /** The league's weekly cap per member and when its Madden week started: checked again inside the trade. */
  weekCap?: { cap: number; since: string } | null;
  /** Option B limits on one game and one player prop: checked again inside the trade, under the member's lock. */
  limits?: { gameId: number; gameCap: number | null; propGroup: string | null; propCap: number | null } | null;
  /** Option B: what a contract pays (100) and the balance a member's weekly book starts with (10,000). */
  unit?: number; startCash?: number; weekLabel?: string;
}, deps: TradeDeps = TRADE): Promise<{ ok: true; qty: number; amount: number; before: number; after: number; cashout: boolean; warning?: string } | { ok: false; error: string }> {
  const cashout = args.kind === "sell" && isFutures(args.market);
  const admin = deps.db();
  const started = Date.now(), limit = deps.rpcMs ?? RPC_LIMIT_MS;
  const T = Boolean(args.tickets);
  const unit = args.unit ?? (T ? TICKETS_PER_CONTRACT : 1);
  const whole = unit > 1; // Tickets and Option B chips are whole numbers
  // the house cut, price floor and cash-out fee: never the defaults because a read failed
  let economy = args.economy;
  if (!economy) {
    const read = await readEconomy(args.leagueId, admin);
    if (read.error) {
      console.error("trade refused, couldn't read the league's economy", args.leagueId, read.error);
      return { ok: false, error: "Couldn't read the league's settings just now, so nothing was traded. Try again in a minute." };
    }
    economy = read.economy;
  }
  // Option B: a member's weekly book starts at 10,000 (the table's default is the old 1,000)
  if (args.startCash && !T && args.kind === "buy") {
    const { error } = await admin.from("market_wallets").upsert({ league_id: args.leagueId, season: args.book, user_id: args.userId, cash: args.startCash }, { onConflict: "league_id,season,user_id", ignoreDuplicates: true });
    if (error) {
      console.error("weekly wallet", args.leagueId, args.userId, args.book, error.message);
      return { ok: false, error: "Couldn't set up your weekly balance just now, so no bet was placed. Try again in a minute." };
    }
  }
  // unconfirmed: the database gave no clear answer about a trade of this size, which it may have recorded
  type Out = { ok: true; qty: number; amount: number; before: number; after: number; cashout: boolean; credit: number } | { ok: false; error: string; unconfirmed?: { amount: number; qty: number } };
  /** The bet in words, for the lines an admin has to check. `at`: when the attempt was made. */
  const what = (at: Date) => `${args.side === "yes" ? "Yes" : "No"} · ${args.priced.outcomes.find((o) => o.id === args.outcome)?.label || args.outcome}, ${args.priced.title} [${args.market}] at ${fmtETSec(at)}`;
  /** A member who tries again makes a new attempt, with its own stake or payment. */
  const ONLY = "Only this attempt counts. If the member retried and the bot paid/charged the retry itself, that is a different trade.";
  /** Lines for the payouts report when Tickets couldn't be sent. False when they couldn't be written: the caller says so. */
  const owe = async (lines: { amount: number; note: string; applied_by?: string }[]) => {
    const { error } = await admin.from("market_ledger").insert(lines.map((l) => ({ league_id: args.leagueId, book: args.book, user_id: args.userId, kind: "credit", market_key: args.market, outcome_id: args.outcome, side: args.side, applied_by: null, ...l })));
    if (error) console.error("market ledger fallback not written", args.leagueId, args.userId, lines.map((l) => `${l.amount}: ${l.note}`).join(" | "), error.message);
    return !error;
  };

  // Tickets buys: the stake leaves UnbelievaBoat before the bet is recorded (Nick, 2026-11-14), so it
  // can't be spent elsewhere. Whatever isn't used (whole contracts, or a bet that doesn't go in) goes back.
  let disc: { id: string } | null = null;
  let debited = 0;
  let stakeMove: number | null = null;
  if (T) {
    try { disc = await deps.link(args.userId); }
    catch (e) {
      console.error("trade discord link", args.leagueId, args.userId, (e as Error).message);
      return { ok: false, error: "Couldn't check your Discord link just now, so nothing was traded. Try again in a minute." };
    }
    if (!disc) return { ok: false, error: "Link your Discord first: run /connect in the league's Discord and open the link." };
  }
  if (T && args.kind === "buy") {
    const want = Math.floor(args.amount || 0);
    let b;
    try { b = await ticketsAvailable(args.leagueId, args.userId, args.tickets!, disc!.id, admin, deps.balance); }
    catch (e) { console.error("ticket balance", args.leagueId, args.userId, (e as Error).message); return { ok: false, error: "Couldn't check your Tickets balance just now, so no bet was placed. Try again in a minute." }; }
    const room = Math.floor(Math.min(b.ub, b.available));
    if (want > room) return { ok: false, error: `You have ${Math.max(0, room).toLocaleString("en-US")} Tickets free to bet; that bet is ${want.toLocaleString("en-US")}.` };
    const takenAt = new Date();
    const mv = await deps.move({ cfg: args.tickets!, leagueId: args.leagueId, book: args.book, userId: args.userId, discordId: disc!.id, amount: -want, kind: "bet", reason: `CFM Markets: stake on ${args.market}` }, admin);
    if (!mv.ok) {
      if (REFUSED.test(mv.error ?? "")) return { ok: false, error: `Couldn't take the stake from UnbelievaBoat, so no bet was placed (${mv.error}).` };
      const ref = mv.id ?? `t${Date.now().toString(36)}`;
      const flagged = await owe([{ amount: want, applied_by: flagMark("timeout", ref), note: `Stake UnbelievaBoat didn't confirm, no bet placed: ${what(takenAt)} (stake log ${ref}). Check their UnbelievaBoat balance history at that time: if it was taken, pay it back; if not, nothing is owed. ${ONLY}` }]);
      return { ok: false, error: `UnbelievaBoat didn't give a clear answer, so no bet was placed, but your stake of ${want.toLocaleString("en-US")} Tickets may have gone through. Check your UnbelievaBoat balance before trying again. ${flagged ? "It's flagged for an admin to check." : `It couldn't be flagged, so if your balance went down, tell an admin (stake log ${ref}).`}` };
    }
    // The balance was read before the stake was taken, so two bets sent at the same moment (or Tickets spent
    // in Discord in between) could both pass the check above. UnbelievaBoat reports the balance after the
    // move: if this stake pushed it below zero, the Tickets weren't there. Put the stake back and refuse.
    if (mv.balance != null && mv.balance < 0) {
      const undo = await deps.move({ cfg: args.tickets!, leagueId: args.leagueId, book: args.book, userId: args.userId, discordId: disc!.id, amount: want, kind: "refund", reason: `CFM Markets: stake returned, not enough Tickets for ${args.market}` }, admin);
      let lost = "";
      if (!undo.ok) {
        lost = (await owe([{ amount: want, note: `Stake for a refused bet the bot couldn't send back to UnbelievaBoat (move ${undo.id ?? "?"}: check UnbelievaBoat first, it may have gone through)` }]))
          ? ` Your stake of ${want.toLocaleString("en-US")} Tickets couldn't be sent straight back: it's on the payouts report for an admin to check and pay.`
          : ` Your stake of ${want.toLocaleString("en-US")} Tickets couldn't be sent back or recorded: tell an admin (stake log ${mv.id ?? "?"}).`;
      }
      return { ok: false, error: `You don't have enough Tickets free for that bet (another bet or purchase used them a moment ago). No bet was placed.${lost}` };
    }
    debited = want;
    stakeMove = mv.id;
  }

  // a Ticket cancel / cash-out reads the position first: if the database's answer is lost, this is what it was owed from
  let held: { qty: number; cost: number; prepaid: number } | null = null;
  if (T && args.kind === "sell") {
    const { data, error } = await admin.from("market_positions").select("qty, cost, prepaid").eq("league_id", args.leagueId).eq("season", args.book)
      .eq("user_id", args.userId).eq("market_key", args.market).eq("outcome_id", args.outcome).eq("side", args.side).maybeSingle();
    if (error) {
      console.error("position read", args.leagueId, args.userId, args.market, error.message);
      return { ok: false, error: "Couldn't read your bet just now, so nothing was changed. Try again in a minute." };
    }
    held = data ? { qty: Number(data.qty), cost: Number(data.cost), prepaid: Number(data.prepaid ?? 0) } : null;
  }

  let sentAt = new Date(); // when the database was last asked: the attempt an unclear answer is about
  const attempt = async (): Promise<Out> => {
    for (let n = 0; n < 5; n++) {
      const nets = await marketNets(args.leagueId, args.book, args.market, admin);
      const net = nets.get(args.outcome) || 0;
      const priced = (args.extend && args.extend([...nets.keys(), args.outcome])) || args.priced;
      const pr = pricerFor(priced, args.outcome, nets, liquidityFor(args.market, isPrizeBook(args.book)));
      const eco = economy;
      const q = args.kind === "buy"
        ? quoteBuyFloored(pr, net, args.side, (args.amount || 0) / unit, eco.floor)
        : quoteSellP(pr, net, args.side, Math.floor(args.qty || 0));
      if (q.qty < 1) return { ok: false, error: args.kind === "buy" ? "That's not enough for one contract." : "Nothing to cancel." };
      // futures cash-outs keep the house's cash-out fee
      const value = cashout ? q.amount * (1 - eco.cashoutFee) : q.amount;
      // whole Tickets/chips: a stake rounds up. A futures cash-out's value rounds down. A game/prop cancel rounds
      // up too (Nick, 2026-12-08: cancelling right away gave back 2,411 of a 2,412 stake): the database still
      // caps a cancel at what was paid for those contracts, so rounding up can never return more than the stake.
      const amount = whole
        ? (args.kind === "buy" || !cashout ? Math.ceil((args.kind === "buy" ? q.amount : value) * unit - 1e-6) : Math.floor(value * unit + 1e-6))
        : (args.kind === "buy" ? q.amount : Math.floor(value * 100) / 100);
      const params = {
        p_league: args.leagueId, p_book: args.book, p_user: args.userId, p_market: args.market, p_outcome: args.outcome,
        p_side: args.side, p_kind: args.kind, p_qty: q.qty, p_amount: amount,
        p_expected: Object.fromEntries(nets), p_new_net: q.newNet,
        p_price_before: Math.round(q.before * 10000) / 10000, p_price_after: Math.round(q.after * 10000) / 10000,
        p_tickets: T, p_balance: 0, p_conflicts: args.kind === "buy" ? conflictsFor(priced, args.outcome, args.side) : null,
        ...(cashout ? { p_cashout: true } : {}),
        ...(debited ? { p_prepaid: Math.min(debited, amount) } : {}),
      };
      // the weekly cap is enforced in the database (migration 0010), under the same lock as the trade
      const week = args.kind === "buy" && args.weekCap && weekCapInDb !== false ? { p_week_cap: args.weekCap.cap, p_week_since: args.weekCap.since } : null;
      const L = args.kind === "buy" && args.limits && limitsInDb !== false
        ? { p_game_id: String(args.limits.gameId), p_game_cap: args.limits.gameCap, p_prop_group: args.limits.propGroup, p_prop_cap: args.limits.propCap } : null;
      const missingFn = (e: { code?: string; message: string } | null) => Boolean(e && (e.code === "PGRST202" || /could not find the function/i.test(e.message)));
      const trade = async (p: Record<string, unknown>) => {
        const wait = Math.max(Math.min(3000, limit), started + limit - Date.now());
        sentAt = new Date();
        try { return await admin.rpc("market_trade2", p).abortSignal(AbortSignal.timeout(wait)); }
        catch (e) { return { data: null, error: { code: "", message: (e as Error).message }, status: 0 }; }
      };
      let res = await trade({ ...params, ...(week || {}), ...(L || {}) });
      if (missingFn(res.error) && L) {
        // migration 0014 hasn't been run yet: the caller already checked the limits (outside the lock)
        limitsInDb = false;
        console.warn("market_trade2 has no Option B limit check yet: run supabase/migrations/0014_option_b_limits_in_trade.sql");
        res = await trade({ ...params, ...(week || {}) });
      } else if (!res.error && L) limitsInDb = true;
      if (missingFn(res.error) && week) {
        // migration 0010 hasn't been run yet: the older function (the cap was already checked by the caller)
        weekCapInDb = false;
        console.warn("market_trade2 has no weekly-cap check yet: run supabase/migrations/0010_weekly_cap_in_trade.sql");
        res = await trade(params);
      } else if (!res.error && week) weekCapInDb = true;
      const { data, error, status } = res;
      // Only a 4xx with a code is a clear "no" (nothing was written). A timeout, a network error or a 5xx can come back
      // after the database recorded the trade.
      if (error && error.code && status >= 400 && status < 500 && status !== 408) return { ok: false, error: error.message };
      const r = data as { r: string; amount?: number; credit?: number } | null;
      if (error || !r?.r) {
        console.error("market trade unconfirmed", args.leagueId, args.userId, args.market, args.kind, amount, status, error?.message ?? "no answer");
        return { ok: false, error: "unconfirmed", unconfirmed: { amount, qty: q.qty } };
      }
      if (r.r === "ok") return { ok: true, qty: q.qty, amount: Number(r.amount ?? amount), before: q.before, after: q.after, cashout, credit: Number(r.credit ?? 0) };
      if (r.r === "cash") return { ok: false, error: T ? `You have ${Math.max(0, Number(r.amount || 0)).toLocaleString("en-US")} Tickets free to bet; that bet costs ${amount.toLocaleString("en-US")}.`
        : args.startCash ? `You have ${Math.max(0, Math.floor(Number(r.amount || 0))).toLocaleString("en-US")} left in your ${args.weekLabel ?? "weekly"} balance; that bet costs ${amount.toLocaleString("en-US")}.` : "Not enough cash." };
      if (r.r === "weekcap") {
        const fmtCap = (n: number) => (T ? `${Math.round(n).toLocaleString("en-US")} Tickets` : `$${n.toLocaleString("en-US")}`);
        const used = Number(r.amount || 0), cap = args.weekCap?.cap ?? 0;
        return { ok: false, error: `The most anyone can bet in one week is ${fmtCap(cap)}. You've bet ${fmtCap(used)} this week, so you can bet up to ${fmtCap(Math.max(0, cap - used))} more until the league advances.` };
      }
      if (r.r === "gamecap" || r.r === "propcap") {
        const cap = (r.r === "gamecap" ? args.limits?.gameCap : args.limits?.propCap) ?? 0, used = Math.max(0, Number(r.amount || 0));
        const c = (n: number) => `${Math.round(n).toLocaleString("en-US")} chips`;
        const what = r.r === "gamecap" ? "one game (its lines and props together)" : "one player prop (all its lines together)";
        return { ok: false, error: `The most you can bet on ${what} is ${c(cap)}. You have ${c(used)} on it, so you can bet ${cap - used >= 1 ? `up to ${c(cap - used)} more` : "nothing more"} on it.` };
      }
      if (r.r === "qty") return { ok: false, error: "You don't hold that many contracts." };
      if (r.r === "conflict") return { ok: false, error: "You already have a bet on the other side of this. Cancel it first if you've changed your mind." };
      if (r.r !== "stale") return { ok: false, error: "Trade refused." };
    }
    return { ok: false, error: "Prices are moving fast. Try again." };
  };
  const res = await attempt();

  // No clear answer about the trade: nothing is sent either way, because the stake may be riding on a recorded bet.
  if (!res.ok && res.unconfirmed) {
    const { amount, qty: sold } = res.unconfirmed;
    if (args.kind === "sell") {
      const said = `Couldn't confirm that ${cashout ? "cash-out" : "cancel"}: it may have gone through. Check your open bets before trying again: if it's gone, don't retry.`;
      if (!T) return { ok: false, error: said };
      // what market_trade2 would owe for it (its own sum), flagged for an admin and never paid by itself
      const share = (x: number) => (held && sold < held.qty - 0.0001 ? Math.round((x * sold * 100) / held.qty) / 100 : x);
      const about = held ? Math.floor(Math.max(0, (cashout ? amount : Math.min(share(held.cost), amount)) - share(held.cost) + share(held.prepaid))) : 0;
      const ref = `s${Date.now().toString(36)}`;
      if (about > 0 && (await owe([{ amount: about, applied_by: flagMark("sale", ref), note: `Unconfirmed ${cashout ? "cash-out" : "cancel"} of ${what(sentAt)} (sale ref ${ref}, ${sold} contracts, amount estimated). Check the trade log: if the sale from that time is there, pay it; if the bet is still open, nothing is owed. Pay only if UnbelievaBoat doesn't already show these Tickets coming back. ${ONLY}` }]))) {
        return { ok: false, error: `${said} About ${about.toLocaleString("en-US")} Tickets are flagged for an admin to check.` };
      }
      return { ok: false, error: `${said} If the bet is gone and no Tickets came back, tell an admin.` };
    }
    const look = "Check your open bets before trying again: if it's there, don't retry.";
    if (!debited) return { ok: false, error: `Couldn't confirm that bet: it may have gone through. ${look}` };
    // what the bet would have used waits for an admin to check; the rest is owed either way
    const stake = Math.min(debited, Math.ceil(amount)), rest = debited - stake;
    const ref = stakeMove ?? `t${Date.now().toString(36)}`;
    const flagged = await owe([
      { amount: stake, applied_by: flagMark("stake", ref), note: `Stake for an unconfirmed bet: ${what(sentAt)} (stake log ${ref}). Check the trade log: if the bet from that time is there, nothing is owed; if it isn't, pay this back. ${ONLY}` },
      ...(rest > 0 ? [{ amount: rest, note: `Unused stake from an unconfirmed bet: ${what(sentAt)} (stake log ${ref})` }] : []),
    ]);
    return { ok: false, error: `Couldn't confirm that bet: it may have gone through. Your stake of ${debited.toLocaleString("en-US")} Tickets hasn't been sent back. ${flagged ? "It's flagged for an admin to check." : `It couldn't be flagged either, so tell an admin (stake log ${ref}).`} ${look}` };
  }

  let warning: string | undefined;
  if (T) {
    // give back what the stake didn't use (or all of it if the bet didn't go in), and pay out cancels / cash-outs
    const back = debited ? debited - (res.ok ? Math.ceil(res.amount) : 0) : 0;
    const credit = res.ok && args.kind === "sell" ? Math.floor(res.credit) : 0;
    const total = back + credit;
    if (total > 0) {
      const why = credit ? `CFM Markets: ${cashout ? "cash out" : "cancel"} on ${args.market}` : `CFM Markets: unused stake on ${args.market}`;
      const mv = await deps.move({ cfg: args.tickets!, leagueId: args.leagueId, book: args.book, userId: args.userId, discordId: disc!.id, amount: total, kind: "refund", reason: why }, admin);
      // couldn't send it: put it on the payouts report so an admin pays it
      if (!mv.ok) {
        warning = (await owe([{ amount: total, note: `${credit ? (cashout ? "Cash-out" : "Cancel refund") : "Unused stake"} the bot couldn't send to UnbelievaBoat (move ${mv.id ?? "?"}: check UnbelievaBoat first, it may have gone through)` }]))
          ? `${total.toLocaleString("en-US")} Tickets couldn't be sent back to UnbelievaBoat just now: they're on the payouts report for an admin to check and pay.`
          : `${total.toLocaleString("en-US")} Tickets you're owed couldn't be sent or recorded: tell an admin (refund log ${mv.id ?? "?"}).`;
      }
    }
  }
  if (!res.ok) return warning ? { ok: false, error: `${res.error} ${warning}` } : res;
  return { ok: true, qty: res.qty, amount: res.amount, before: res.before, after: res.after, cashout: res.cashout, ...(warning ? { warning } : {}) };
}

/** Option B: what a member has staked on one game in a weekly book (open bets, at what they cost), and per
 *  player prop (all lines of one player's stat together, keyed like ladderGroup). For the bet limits. */
export async function prizeStakes(leagueId: string, book: number, userId: string, gameId: number) {
  const { data, error } = await supabaseAdmin().from("market_positions").select("market_key, outcome_id, cost")
    .eq("league_id", leagueId).eq("season", book).eq("user_id", userId)
    // prop markets are props-<game>-<category> (pass, run, td…), not props-<game>
    .or(`market_key.eq.game-${gameId},market_key.eq.props-${gameId},market_key.like.props-${gameId}-*`);
  if (error) throw new Error(error.message);
  let game = 0;
  const props = new Map<string, number>();
  for (const r of data || []) {
    const cost = Math.max(0, Number(r.cost) || 0);
    game += cost;
    if (r.market_key.startsWith("props-")) { const g = ladderGroup(r.market_key, r.outcome_id) ?? r.outcome_id; props.set(g, (props.get(g) || 0) + cost); }
  }
  return { game, props };
}

/** What selling a whole position gives back right now: futures cash out at market value; game/prop bets
 *  cancel for what they cost, or their market value if that's less. */
export async function cancelValue(leagueId: string, book: number, m: Market, outcome: string, side: "yes" | "no", pos: { qty: number; cost: number }, tickets: boolean, extend?: (ids: string[]) => Market | undefined, eco?: Economy, unitIn?: number) {
  const nets = await marketNets(leagueId, book, m.key);
  const priced = (extend && extend([...nets.keys(), outcome])) || m;
  const q = quoteSellP(pricerFor(priced, outcome, nets, liquidityFor(m.key, isPrizeBook(book))), nets.get(outcome) || 0, side, Math.floor(pos.qty));
  const u = unitIn ?? (tickets ? TICKETS_PER_CONTRACT : 1);
  if (isFutures(m.key)) return Math.floor((u > 1 ? Math.floor(q.amount * u + 1e-6) : q.amount) * (1 - (eco ?? DEFAULT_ECONOMY).cashoutFee));
  // game/prop cancels round up, capped at the stake (same as placeTrade)
  return Math.min(pos.cost, u > 1 ? Math.ceil(q.amount * u - 1e-6) : q.amount);
}

/** The live price of one side and what each amount would buy right now (Discord's quote step). */
export async function liveQuote(leagueId: string, book: number, m: Market, outcome: string, side: "yes" | "no", amounts: number[], tickets: boolean, extend?: (ids: string[]) => Market | undefined, eco: Economy = DEFAULT_ECONOMY, unitIn?: number) {
  const unit = unitIn ?? (tickets ? TICKETS_PER_CONTRACT : 1);
  const nets = await marketNets(leagueId, book, m.key);
  const priced = (extend && extend([...nets.keys(), outcome])) || m;
  const pr = pricerFor(priced, outcome, nets, liquidityFor(m.key, isPrizeBook(book)));
  const net = nets.get(outcome) || 0;
  const yes = pricedP(pr, net);
  return {
    price: side === "yes" ? yes : 1 - yes,
    buys: amounts.map((amount) => {
      const q = quoteBuyFloored(pr, net, side, amount / unit, eco.floor);
      const pays = q.qty * unit, stake = Math.ceil(q.amount * unit);
      return { amount, qty: q.qty, pays, keep: Math.floor(pays - Math.max(0, pays - stake) * eco.cut), after: side === "yes" ? q.after : 1 - q.after };
    }),
  };
}

/** A "name" that is only the front of the person's email address: what a new profile's display_name starts as
 *  (handle_new_user, migration 0001). Never shown to others. */
const fromEmail = (name: string, email: string | undefined) => Boolean(email) && name.trim().toLowerCase() === email!.split("@")[0].trim().toLowerCase();

/** Display names: the member's EA name, else their profile name when it isn't just the front of their email address (which
 *  takes their account's email; without it the name is left out, and callers say "Member"). A read that fails leaves its
 *  names out (logged), which only costs how someone is shown; `strict` throws instead, for a caller that finds members by name. */
/** Whether a profile name is safe to show (not the email's local part), per user id + name, so pages
 *  don't make one auth call per member on every load. Only answers the auth API gave are kept. */
const nameShowable = new Map<string, { at: number; ok: boolean }>();
const NAME_CHECK_MS = 60 * 60_000;
/** For tests: forget the kept answers. */
export function forgetNameChecks() { nameShowable.clear(); }

export async function memberNames(ids: string[], admin: Db = supabaseAdmin(), strict = false) {
  const names = new Map<string, string>();
  if (!ids.length) return names;
  const [eas, profs] = await Promise.all([
    admin.from("ea_connections").select("user_id, persona_name").in("user_id", ids),
    admin.from("profiles").select("id, display_name").in("id", ids),
  ]);
  const error = eas.error || profs.error;
  if (error) {
    if (strict) throw new Error(`Couldn't read members' names: ${error.message}`);
    console.error("member names", error.message);
  }
  for (const e of eas.data || []) names.set(e.user_id, e.persona_name);
  await Promise.all((profs.data || []).filter((p) => p.display_name && !names.has(p.id)).map(async (p) => {
    const key = `${p.id}\n${p.display_name}`;
    const hit = nameShowable.get(key);
    if (hit && Date.now() - hit.at < NAME_CHECK_MS) {
      if (hit.ok) names.set(p.id, p.display_name);
      return;
    }
    try {
      const { data, error } = await admin.auth.admin.getUserById(p.id);
      if (error) throw new Error(error.message);
      const ok = Boolean(data.user?.email) && !fromEmail(p.display_name, data.user!.email!);
      nameShowable.set(key, { at: Date.now(), ok });
      if (ok) names.set(p.id, p.display_name);
    } catch (e) {
      if (strict) throw new Error(`Couldn't read members' names: ${(e as Error).message}`);
      console.error("member names", (e as Error).message);
    }
  }));
  return names;
}

/** The signed-in person's name for others to see: the one their account gives, else memberNames', else "Member". */
export async function shownName(user: { id: string; email?: string; user_metadata?: Record<string, unknown> }, admin: Db = supabaseAdmin()): Promise<string> {
  const given = [user.user_metadata?.name, user.user_metadata?.full_name].find((n): n is string => typeof n === "string" && Boolean(n.trim()) && !fromEmail(n, user.email));
  return given || (await memberNames([user.id], admin)).get(user.id) || "Member";
}

export type AuditRow = {
  id: number; at: string; user: string; userId: string; market: string; outcome: string; side: "yes" | "no";
  kind: "buy" | "sell" | "settle"; qty: number; amount: number; before: number | null; after: number | null;
  voided?: string;    // why it was voided (placed after the real kickoff)
};
/** The public trade log, newest first. Every trade by every member, never edited (see the migration's trigger). */
export async function auditTrades(leagueId: string, season: number, opts: { market?: string; user?: string; before?: number; limit?: number; prizeSeason?: number } = {}) {
  let q = supabaseAdmin().from("market_trades").select("id, user_id, market_key, outcome_id, side, kind, qty, amount, price_before, price_after, created_at")
    .eq("league_id", leagueId).order("id", { ascending: false }).limit(opts.limit ?? 200);
  // Option B: every weekly book of the season (Nick, 2026-12-06: every transaction stays public)
  q = opts.prizeSeason ? q.gte("season", prizeBook(opts.prizeSeason, 0)).lte("season", prizeBook(opts.prizeSeason, 99)) : q.eq("season", season);
  if (opts.market) q = q.eq("market_key", opts.market);
  if (opts.user) q = q.eq("user_id", opts.user);
  if (opts.before) q = q.lt("id", opts.before);
  const { data, error } = await q;
  if (error) throw new Error(error.message);
  const ids = (data || []).map((r) => Number(r.id));
  const [names, vd] = await Promise.all([
    memberNames([...new Set((data || []).map((r) => r.user_id))]),
    ids.length ? supabaseAdmin().from("market_trade_voids_live").select("trade_id, reason").in("trade_id", ids) : Promise.resolve({ data: [] as { trade_id: number; reason: string }[], error: null }),
  ]);
  // a voided bet must never show as standing
  if (vd.error) throw new Error(vd.error.message);
  const voided = new Map((vd.data || []).map((r) => [Number(r.trade_id), r.reason as string]));
  return (data || []).map((r): AuditRow => ({
    id: Number(r.id), at: r.created_at, user: names.get(r.user_id) || "Member", userId: r.user_id, market: r.market_key, outcome: r.outcome_id,
    side: r.side, kind: r.kind, qty: Number(r.qty), amount: Number(r.amount),
    before: r.price_before == null ? null : Number(r.price_before), after: r.price_after == null ? null : Number(r.price_after),
    voided: voided.get(Number(r.id)),
  }));
}

/** What a markets page needs: the book (with crowd prices once shared trading is on),
 *  the viewer's wallet/leaderboard, and the league id. Settles finished outcomes first. */
export async function marketsForPage(slug: string, book: MarketBook, season: number, index: (b: MarketBook) => PriceIndex, dataWeek?: { stage: number; week: number }, d?: LeagueData, want: [string, string][] = []) {
  const none = { book, shared: null as SharedState | null, leagueId: null as string | null, bookKey: season, tickets: null as TicketsConfig | null, mode: "play" as MarketMode, bookFor: (k: string) => (k ? season : season) };
  if (!(await marketsShared())) return none;
  try {
    // independent lookups: run together instead of one after another
    const [v, mi] = await Promise.all([viewer(slug), marketModeOf(slug)]);
    if (!v.leagueId) return none;
    const tickets = mi.tickets;
    const prize = mi.mode === "prize";
    const key = prize ? (d ? openPrizeBooks(d)[0] ?? prizeBook(season, dataWeek?.week ?? 0) : prizeBook(season, dataWeek?.week ?? 0)) : bookKey(season, Boolean(tickets));
    const bookFor = (k: string) => (prize && d ? bookForMarket("prize", d, k) ?? picksBook(season) : key);
    if (d) {
      // every kind of book settles, so bets placed before a switch between Option A and B still finish
      // one after the other on purpose: both can run the past-season void pass, and settling pays out
      await settlePrizeBooks(v.leagueId, d, book);
      await settleFinished(v.leagueId, prize ? bookKey(season, true) : key, d, book, prize || Boolean(tickets));
    }
    // EA's live "played" flags: use what's cached, refresh in the background (never slows the page)
    const live = liveWeekCached(slug);
    refreshLiveWeek(slug);
    // kickoff times and the open pools are both plain reads after settling: fetch them together
    const [closes, read] = await Promise.all([
      closeTimes(v.leagueId, season),
      prize && d ? readPoolsMany(v.leagueId, openPrizeBooks(d)).then((r) => ({ ...r, record: null })) : bookPools(v.leagueId, key),
    ]);
    const { pools, record, unread } = read;
    const behind = Boolean(live && d && dataBehind(slug, live, d));
    if (behind) after(() => requestSync(slug, { minGapMs: 10 * 60_000, mode: "auto", by: "market-pause" }).then(() => {}, () => {}));
    const closed = applyCloses(book, closes, live, d ? gameRefs(d.games) : null, Date.now(), behind);
    const crowd = withCrowd(d ? withAwardPlayers(closed, d, [...poolPairs(pools), ...want]) : closed, pools, prize);
    const shared = prize && d ? await prizeState(v.leagueId, d, v.userId, v.member, index(crowd)) : await sharedState(v.leagueId, key, v.userId, v.member, index(crowd), tickets);
    if (unread) shared.pricesError = "Couldn't load the league's current prices, so the simulation's are shown. Reload to try again.";
    if (!prize && record) after(() => record(crowd).then(() => {}, () => {}));
    return { book: crowd, shared, leagueId: v.leagueId, bookKey: key, tickets, mode: mi.mode, bookFor };
  } catch (e) {
    console.error("markets shared state", slug, e);
    return none;
  }
}

/** Pools of several books in one map (Option B: this week's and next week's games; market keys never repeat across weeks). */
export async function loadPoolsMany(leagueId: string, books: number[]) {
  return (await readPoolsMany(leagueId, books)).pools;
}
/** The same, saying when a book's pools couldn't be read (that book is then at the model's prices). */
export async function readPoolsMany(leagueId: string, books: number[], db: Db = supabaseAdmin()) {
  const pools = new Map<string, { net: number; volume: number }>();
  let unread = false;
  for (const b of books) {
    const read = await readPools(leagueId, b, db);
    if (!read) unread = true;
    else for (const [k, v] of read) pools.set(k, v);
  }
  return { pools, unread };
}

// ---------------------------------------------------------------- Option B (Nick, 2026-12-06)

/** The viewer's Option B balances: one per open game week (fresh 10,000 each), what's in bets, the profit so
 *  far and the Ticket prize it's worth right now; positions and recent activity across those weeks; picks on
 *  season-long markets; the leaderboard of this week's profit. */
export async function prizeState(leagueId: string, d: LeagueData, userId: string | null, member: boolean, index: PriceIndex, admin: Db = supabaseAdmin(), settingsOf: typeof leagueSettingsById = leagueSettingsById): Promise<SharedState> {
  const books = openPrizeBooks(d);
  const unit = PRIZE_UNIT;
  const read = await settingsOf(leagueId);
  if (!read) console.error("prize rules not read, showing the standard ones", leagueId);
  const settings = read || {};
  const rules = prizeRulesOf(settings);
  const startOf = (b: number) => weekStartOf(settings, b, rules);
  // a read that fails drops the numbers it feeds, never the page (which would then show this league as play money)
  const unread = (what: string) => (e: Error) => { console.error(`prize ${what}`, leagueId, e.message); return null; };
  type Wallet = { season: number; user_id: string; cash: number };
  type Held = { season: number; user_id: string; market_key: string; outcome_id: string; side: "yes" | "no"; qty: number; cost: number };
  const [wallets, open, mem] = await Promise.all([
    !books.length ? Promise.resolve([] as Wallet[]) : allRows<Wallet>((f, t) => admin.from("market_wallets").select("season, user_id, cash").eq("league_id", leagueId).in("season", books)
      .order("season").order("user_id").range(f, t)).catch(unread("wallets")),
    !books.length ? Promise.resolve([] as Held[]) : allRows<Held>((f, t) => admin.from("market_positions").select("season, user_id, market_key, outcome_id, side, qty, cost").eq("league_id", leagueId).in("season", books)
      .order("season").order("user_id").order("market_key").order("outcome_id").order("side").range(f, t)).catch(unread("open bets")),
    admin.from("league_members").select("user_id, team_abbr").eq("league_id", leagueId),
  ]);
  if (mem.error) console.error("prize teams", leagueId, mem.error.message);
  const holdingsFailed = !wallets || !open;
  const positions = open ?? [];
  const price = (m: string, o: string, side: string) => {
    const x = index[m]?.o[o];
    if (!x) return 0;
    const yes = x[1] === "won" ? 1 : x[1] === "lost" ? 0 : x[0];
    return side === "yes" ? yes : 1 - yes;
  };
  // open bets count at cost (they cancel for that until kickoff); finished outcomes at their payout
  const valueOf = (r: { market_key: string; outcome_id: string; side: string; qty: number; cost: number }) => {
    const x = index[r.market_key]?.o[r.outcome_id];
    return !x || x[1] === "open" ? Number(r.cost) : Number(r.qty) * price(r.market_key, r.outcome_id, r.side) * unit;
  };
  const cash = new Map<string, number>(), held = new Map<string, number>(), inBets = new Map<string, number>();
  const k2 = (b: number, u: string) => `${b}|${u}`;
  for (const r of wallets ?? []) cash.set(k2(Number(r.season), r.user_id), Number(r.cash));
  for (const r of positions) {
    const k = k2(Number(r.season), r.user_id);
    held.set(k, (held.get(k) || 0) + valueOf(r));
    inBets.set(k, (inBets.get(k) || 0) + Number(r.cost));
  }
  const history = new Map(await Promise.all(books.filter((b) => weekProtected(settings, b)).map(async (b) => [b, await weekTrades(leagueId, b, admin).catch(unread("week trades"))] as const)));
  const unknown = (b: number) => (holdingsFailed ? "balance" : history.get(b) === null ? "profit" : undefined);
  const profitOf = (b: number, u: string) => {
    const h = history.get(b);
    if (!h) return (cash.get(k2(b, u)) ?? startOf(b)) + (held.get(k2(b, u)) || 0) - startOf(b);
    return prizeProfit(h.trades.get(u) || [], h.voids, startOf(b), positions.filter((r) => Number(r.season) === b && r.user_id === u), valueOf);
  };
  const cur = books[0];
  const boardFailed = holdingsFailed || Boolean(cur && unknown(cur));
  const users = boardFailed ? [] : [...new Set((wallets ?? []).map((r) => r.user_id))];
  const names = await memberNames(users, admin);
  const team = new Map((mem.data || []).map((r) => [r.user_id, r.team_abbr || ""]));
  const leaderboard = users
    .map((id) => ({ name: names.get(id) || "Member", team: team.get(id) || "", you: id === userId, total: cur ? Math.round(profitOf(cur, id)) : 0 }))
    .sort((a, b) => b.total - a.total);

  const weeks = books.map((b) => {
    const why = unknown(b);
    const profit = userId && !why ? Math.round(profitOf(b, userId)) : 0;
    return {
      book: b, title: weekTitle(d, 1, prizeBookWeek(b)), start: startOf(b),
      cash: holdingsFailed ? 0 : userId ? Math.floor(cash.get(k2(b, userId)) ?? startOf(b)) : startOf(b),
      inBets: userId ? Math.round(inBets.get(k2(b, userId)) || 0) : 0,
      profit, prize: why ? 0 : prizeFor(profit, rulesForBook(rules, b)), next: why ? null : nextPrize(profit, rulesForBook(rules, b)),
      ...(why ? { unknown: why as "profit" | "balance" } : {}),
    };
  });
  const bookOfGame: Record<number, number> = {};
  for (const g of d.games) if (g.stage === 1 && books.includes(prizeBook(d.season.year, g.week))) bookOfGame[g.id] = prizeBook(d.season.year, g.week);

  let fills: SharedFill[] = [];
  let picks: { m: string; o: string; price: number; at: string }[] = [];
  let lastPrizes: { title: string; profit: number; prize: number }[] = [];
  if (userId) {
    const [mine, pk, lp] = await Promise.all([
      books.length ? admin.from("market_trades").select("market_key, outcome_id, side, kind, qty, amount, created_at").eq("league_id", leagueId).in("season", books).eq("user_id", userId).order("created_at", { ascending: false }).limit(30) : Promise.resolve({ data: [] as Record<string, unknown>[], error: null }),
      userPicks(leagueId, d.season.year, userId, admin).catch(() => []),
      admin.from("market_ledger").select("market_key, note, amount, created_at").eq("league_id", leagueId).eq("user_id", userId).like("market_key", "prize-%").order("id", { ascending: false }).limit(3),
    ]);
    if (mine.error) console.error("prize recent activity", leagueId, mine.error.message);
    if (lp.error) console.error("prize last prizes", leagueId, lp.error.message);
    fills = ((mine.data || []) as { market_key: string; outcome_id: string; side: "yes" | "no"; kind: "buy" | "sell" | "settle"; qty: number; amount: number; created_at: string }[]).map((t) => ({
      at: Date.parse(t.created_at), m: t.market_key, o: t.outcome_id, side: t.side, qty: Number(t.qty), kind: t.kind, amount: Number(t.amount),
      price: Number(t.qty) ? Math.round((Number(t.amount) / Number(t.qty) / unit) * 100) : 0,
    }));
    picks = pk;
    lastPrizes = (lp.data || []).map((r) => ({ title: String(r.note || "").split(":")[0], profit: 0, prize: Number(r.amount) }));
  }
  const viewerPos = positions.filter((r) => r.user_id === userId);
  return {
    member, signedIn: Boolean(userId), currency: "chips", unit,
    cash: weeks[0]?.cash ?? rules.start,
    caps: { perBet: null, perUserWeek: null },
    economy: await readEconomy(leagueId, admin).then((r) => r.economy, () => DEFAULT_ECONOMY),
    leaderboardFailed: boardFailed, holdingsFailed,
    balanceError: holdingsFailed ? "Couldn't read your weekly balance just now. Reload to try again."
      : !read ? "Couldn't read the league's weekly rules just now, so the standard ones are shown. Reload to try again." : undefined,
    positions: viewerPos.map((r) => ({ m: r.market_key, o: r.outcome_id, side: r.side, qty: Number(r.qty), cost: Number(r.cost) })),
    fills, leaderboard,
    prize: { weeks, rules: books.length ? rulesForBook(rules, books[0]) : rules, bookOfGame, picks, lastPrizes },
  };
}

/** Option B picks on season-long markets (Nick, 2026-12-06): no balance behind them, recorded with the odds
 *  and the time, for a reward worked out later. One live pick per member per market; changing it adds a
 *  new row (the old one stays in the log). Table: supabase/migrations/0012_option_b.sql. */
export async function placePick(a: { leagueId: string; season: number; userId: string; market: string; outcome: string; label: string; price: number }) {
  const { error } = await supabaseAdmin().from("market_picks").insert({ league_id: a.leagueId, season: a.season, user_id: a.userId, market_key: a.market, outcome_id: a.outcome, label: a.label.slice(0, 120), price: Math.round(a.price * 10000) / 10000 });
  if (error) throw new Error(/relation .* does not exist/i.test(error.message) ? "Picks aren't set up yet (run supabase/migrations/0012_option_b.sql)." : error.message);
}
/** The member's live pick per market (their latest). */
export async function userPicks(leagueId: string, season: number, userId: string, db: Db = supabaseAdmin()) {
  const { data, error } = await db.from("market_picks").select("market_key, outcome_id, price, created_at").eq("league_id", leagueId).eq("season", season).eq("user_id", userId).order("id", { ascending: false }).limit(500);
  if (error) { console.error("market picks", leagueId, error.message); return []; }
  const seen = new Set<string>();
  const out: { m: string; o: string; price: number; at: string }[] = [];
  for (const r of data || []) { if (seen.has(r.market_key)) continue; seen.add(r.market_key); out.push({ m: r.market_key, o: r.outcome_id, price: Number(r.price), at: r.created_at }); }
  return out;
}
/** Every pick this season, newest first (public log). */
export async function pickLog(leagueId: string, season: number, market?: string) {
  let q = supabaseAdmin().from("market_picks").select("id, user_id, market_key, outcome_id, label, price, created_at").eq("league_id", leagueId).eq("season", season).order("id", { ascending: false }).limit(500);
  if (market) q = q.eq("market_key", market);
  const { data, error } = await q;
  if (error) throw new Error(error.message);
  const names = await memberNames([...new Set((data || []).map((r) => r.user_id))]);
  return (data || []).map((r) => ({ id: Number(r.id), user: names.get(r.user_id) || "Member", market: r.market_key, outcome: r.outcome_id, label: r.label as string, price: Number(r.price), at: r.created_at as string }));
}

export { gameIdOf };

// ---------------------------------------------------------------- kickoff / close times

export type CloseRow = { id: number; gameId: number; closeAt: string; by: string; kind: "site" | "discord" | "verified" | "cleared"; at: string };

/** Every close time ever set this season, newest first (public log). Removals ("cleared") are in it too. */
export async function closeLog(leagueId: string, season: number, gameId?: number, db: Db = supabaseAdmin()): Promise<CloseRow[]> {
  let q = db.from("market_game_close").select("id, game_id, close_at, set_by_kind, set_by_name, created_at")
    .eq("league_id", leagueId).eq("season", season).order("id", { ascending: false }).limit(500);
  if (gameId) q = q.eq("game_id", gameId);
  const { data, error } = await q;
  if (error) throw new Error(error.message);
  return (data || []).map((r) => ({ id: Number(r.id), gameId: Number(r.game_id), closeAt: r.close_at, by: r.set_by_name, kind: r.set_by_kind, at: r.created_at }));
}
/** The close time in force for each game: the newest row wins, and a game whose newest row is a
 *  removal ("cleared", a postponed game) has none and is left out. Order of `rows` doesn't matter. */
export function closesInForce(rows: CloseRow[]) {
  const newest = new Map<number, CloseRow>();
  for (const r of rows) { const have = newest.get(r.gameId); if (!have || r.id > have.id) newest.set(r.gameId, r); }
  const out = new Map<number, CloseRow>();
  for (const [id, r] of newest) if (r.kind !== "cleared") out.set(id, r);
  return out;
}
/** The close time in force for each game (latest row wins; removed kickoffs have none). For showing: none at all
 *  when they can't be read. A bet asks closeTimeOf, a kickoff setter closeTimesStrict. */
export async function closeTimes(leagueId: string, season: number) {
  return closesInForce(await closeLog(leagueId, season).catch((e: Error) => { console.error("close times", leagueId, e.message); return []; }));
}
/** closeTimes, but throwing when they can't be read: whoever sets or shows kickoffs to be changed must not take
 *  "unread" for "not set" (a passed kickoff could be set again and betting reopened). */
export async function closeTimesStrict(leagueId: string, season: number, db: Db = supabaseAdmin()) {
  return closesInForce(await closeLog(leagueId, season, undefined, db));
}
/** What a kickoff setter or a bet button says when the kickoff can't be read. */
export const KICKOFF_UNREAD = "Couldn't check the kickoff time. Try again.";
/** One game's close time in force. Throws when it can't be read, which is not the same as having none. */
export async function closeTimeOf(leagueId: string, season: number, gameId: number, db: Db = supabaseAdmin()) {
  return closesInForce(await closeLog(leagueId, season, gameId, db)).get(gameId);
}
export async function setCloseTime(leagueId: string, season: number, gameId: number, closeAt: Date, by: { kind: "site" | "discord"; id: string; name: string }) {
  const { error } = await supabaseAdmin().from("market_game_close").insert({
    league_id: leagueId, season, game_id: gameId, close_at: closeAt.toISOString(), set_by_kind: by.kind, set_by_id: by.id, set_by_name: by.name.slice(0, 64),
  });
  if (error) throw new Error(error.message);
}
/** Removes a game's kickoff (it was postponed): logs a "cleared" row, so the game goes back to open until played
 *  or a new kickoff is set. close_at is required by the table but ignored for a removal. */
export async function clearCloseTime(leagueId: string, season: number, gameId: number, by: { kind: "site" | "discord"; id: string; name: string }) {
  const { error } = await supabaseAdmin().from("market_game_close").insert({
    league_id: leagueId, season, game_id: gameId, close_at: new Date().toISOString(), set_by_kind: "cleared", set_by_id: by.id, set_by_name: by.name.slice(0, 64),
  });
  if (error) throw new Error(error.code === "23514" ? "Kickoff removal isn't switched on yet: the database update hasn't been applied." : error.message);
}
/** Why a game's kickoff can't be removed, or "" if it can. A verified kickoff means the game was played
 *  (bets after it were voided), so it stays. */
export function kickoffRemoveProblem(current: CloseRow | undefined, gameFinal: boolean) {
  if (gameFinal) return "That game is already final.";
  if (!current) return "No kickoff is set for that game.";
  if (current.kind === "verified") return "That kickoff was verified, so it can't be removed.";
  return "";
}
/** /verifykickoff remove (admins): any kickoff, verified too, can come off until the game is final; once it's
 *  final, verifying has already voided the late bets and those voids stand (Nick, 2026-12-21). */
export function verifiedRemoveProblem(current: CloseRow | undefined, gameFinal: boolean) {
  if (gameFinal) return "That game is final, so its kickoff stays: the bets placed after it were already voided.";
  if (!current) return "No kickoff is set for that game.";
  return "";
}

/** Is this site user a commissioner here? The person who added the league, a member marked
 *  commissioner, or (Nick, 2026-11-14) anyone who's the league owner or an admin in Madden itself:
 *  matched by the EA name they connected, or the team they run on the site. Follows every sync. */
export async function isCommissioner(leagueId: string, userId: string) {
  const admin = supabaseAdmin();
  const { data: lg } = await admin.from("leagues").select("owner_id, slug").eq("id", leagueId).maybeSingle();
  if (!lg) return false;
  if (lg.owner_id === userId) return true;
  const { data } = await admin.from("league_members").select("role, team_abbr").eq("league_id", leagueId).eq("user_id", userId).maybeSingle();
  if (data?.role === "commissioner") return true;
  if (!data) return false; // must be in the league on the site
  return isMaddenAdmin(lg.slug, userId, data.team_abbr);
}
/** Is this user (a league member) the owner or an admin of the league in Madden? */
export async function isMaddenAdmin(slug: string, userId: string, teamAbbr?: string | null) {
  const d = await getLeagueData(slug).catch(() => null);
  const list = d?.admins || [];
  if (!list.length) return false;
  const norm = (x: string) => x.trim().toLowerCase();
  if (teamAbbr && list.some((a) => a.team && norm(a.team) === norm(teamAbbr))) return true;
  const { data: conns } = await supabaseAdmin().from("ea_connections").select("persona_name").eq("user_id", userId);
  const mine = new Set((conns || []).map((c) => norm(c.persona_name || "")).filter(Boolean));
  return list.some((a) => a.user && mine.has(norm(a.user)));
}
/** Every team a site user runs in this league (abbreviations). Two sources, both counted:
 *  - league_members.team_abbr, when someone has set it by hand in the database (nothing in the app writes it);
 *  - EA itself: each team in the export carries the PSN/Xbox name of the person controlling it (Team.user),
 *    matched against the EA persona names the user connected. Same rule as the card-art lock
 *    (cardArtStore.ts), and it follows every sync.
 *  Before 2026-11-16 only team_abbr was read, so the own-game betting rule and the "two teams' managers"
 *  kickoff rule never matched anyone. Throws if the lookups fail (callers decide whether to refuse). */
export async function teamsOfUser(leagueId: string, userId: string): Promise<string[]> {
  const admin = supabaseAdmin();
  const [mem, lg, conns] = await Promise.all([
    admin.from("league_members").select("team_abbr").eq("league_id", leagueId).eq("user_id", userId).maybeSingle(),
    admin.from("leagues").select("slug").eq("id", leagueId).maybeSingle(),
    admin.from("ea_connections").select("persona_name").eq("user_id", userId),
  ]);
  const failed = mem.error || lg.error || conns.error;
  if (failed) throw new Error(failed.message);
  const out: string[] = [];
  const add = (abbr: string | null | undefined) => { if (abbr && !out.some((x) => x.toLowerCase() === abbr.toLowerCase())) out.push(abbr); };
  add(mem.data?.team_abbr as string | null);
  const names = new Set((conns.data || []).map((c) => String(c.persona_name || "").trim().toLowerCase()).filter(Boolean));
  if (names.size && lg.data?.slug) {
    const d = await getLeagueData(lg.data.slug as string);
    for (const t of d?.teams || []) if (t.user && names.has(t.user.trim().toLowerCase())) add(t.abbr);
  }
  return out;
}
/** The team a site user runs in this league (abbreviation), if any. */
export async function teamOfUser(leagueId: string, userId: string): Promise<string | null> {
  return (await teamsOfUser(leagueId, userId))[0] ?? null;
}
/** Who may set a game's kickoff (Fable's review, 2026-11-14): the two teams' managers or an admin;
 *  once the kickoff in force has passed, only an admin (so nobody can reopen a game that's under way).
 *  Returns "" if allowed, else why not. */
export function kickoffPermission(o: { admin: boolean; userTeam: string | string[] | null; homeAbbr: string; awayAbbr: string; current?: CloseRow; now?: number }) {
  if (o.admin) return "";
  if (o.current && Date.parse(o.current.closeAt) <= (o.now ?? Date.now())) return "Betting on this game has already closed. Only an admin can change its kickoff now.";
  const mine = (Array.isArray(o.userTeam) ? o.userTeam : [o.userTeam || ""]).map((t) => t.toLowerCase()).filter(Boolean);
  if (mine.includes(o.homeAbbr.toLowerCase()) || mine.includes(o.awayAbbr.toLowerCase())) return "";
  return "Only the two teams' managers (or an admin) can set this game's kickoff.";
}

export const fmtET = (iso: string | Date) => new Date(iso).toLocaleString("en-US", { timeZone: "America/New_York", weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }) + " ET";
/** To the second, for telling one attempt at a trade from the next. */
export const fmtETSec = (iso: string | Date) => new Date(iso).toLocaleString("en-US", { timeZone: "America/New_York", month: "short", day: "numeric", hour: "numeric", minute: "2-digit", second: "2-digit" }) + " ET";

type GameRef = { id: number; stage: number; week: number };
export const gameRefs = (games: GameRef[]) => new Map(games.map((g): [number, GameRef] => [g.id, { id: g.id, stage: g.stage, week: g.week }]));

/** Marks game/prop markets closed once their kickoff has passed or EA says the game was played (or the
 *  league advanced past its week). A game missing from `games` is judged by EA's played flags alone.
 *  New-week games stay open in the gap between an EA advance and the sync (Nick, 2026-12-21). */
export function applyCloses(book: MarketBook, closes: Map<number, CloseRow>, live: LiveWeek | null, games: Map<number, GameRef> | null, now = Date.now(), behind = false): MarketBook {
  return {
    ...book,
    markets: book.markets.map((m) => {
      // season-long markets pause while EA has results the data file doesn't (see eaLive.ts dataBehind)
      if (!m.gameId && behind && !m.settled && !m.closed) return { ...m, closed: true, status: PAUSED_STATUS };
      if (!m.gameId || m.settled || m.forced) return m;
      const c = closes.get(m.gameId);
      const game = games?.get(m.gameId);
      if (game ? eaSaysOver(live, game) : Boolean(live?.played.has(m.gameId))) return { ...m, closed: true, status: "Closed: game played, settles at the next sync" };
      if (c && Date.parse(c.closeAt) <= now) return { ...m, closed: true, status: `Closed at kickoff (${fmtET(c.closeAt)})` };
      if (c) return { ...m, status: `Closes ${fmtET(c.closeAt)}` };
      return { ...m, status: "Open until played (no kickoff set)" };
    }),
  };
}

// ---------------------------------------------------------------- house ledger (Nick, 2026-11-14)
export type HouseWeek = { week: string; staked: number; returned: number; paid: number; voids: number; cut: number; net: number };
/** Week by week (Sunday–Saturday, Eastern): what members staked, got back from cancels / cash-outs, were paid
 *  at settlement, and the house cut. net = returned + paid + voids − staked: positive = the markets created
 *  money (members won it from the house), negative = they removed it. Open bets count as staked. */
export async function houseLedger(leagueId: string, book: number, db: Db = supabaseAdmin()): Promise<{ weeks: HouseWeek[]; total: HouseWeek }> {
  const [tr, vd, fees] = await Promise.all([
    allRows<{ kind: string; amount: number; created_at: string }>((f, t) => db.from("market_trades").select("kind, amount, created_at").eq("league_id", leagueId).eq("season", book).order("id").range(f, t)),
    allRows<{ delta: number; created_at: string }>((f, t) => db.from("market_trade_voids_live").select("delta, created_at").eq("league_id", leagueId).order("trade_id").range(f, t)),
    allRows<{ fee: number; created_at: string }>((f, t) => db.from("market_ledger").select("fee, created_at").eq("league_id", leagueId).eq("book", book).gt("fee", 0).order("id").range(f, t)).catch(() => []),
  ]);
  const weekOf = (iso: string) => {
    const et = new Date(new Date(iso).toLocaleString("en-US", { timeZone: "America/New_York" }));
    et.setDate(et.getDate() - et.getDay());
    return `${et.getFullYear()}-${String(et.getMonth() + 1).padStart(2, "0")}-${String(et.getDate()).padStart(2, "0")}`;
  };
  const by = new Map<string, HouseWeek>();
  const row = (w: string) => { if (!by.has(w)) by.set(w, { week: w, staked: 0, returned: 0, paid: 0, voids: 0, cut: 0, net: 0 }); return by.get(w)!; };
  for (const t of tr) { const r = row(weekOf(t.created_at)); const a = Number(t.amount); if (t.kind === "buy") r.staked += a; else if (t.kind === "sell") r.returned += a; else if (t.kind === "settle") r.paid += a; }
  for (const v of vd) row(weekOf(v.created_at)).voids += Number(v.delta);
  for (const f of fees) row(weekOf(f.created_at)).cut += Number(f.fee);
  const weeks = [...by.values()].sort((a, b) => b.week.localeCompare(a.week));
  for (const w of weeks) w.net = w.returned + w.paid + w.voids - w.staked;
  const total = weeks.reduce((t, w) => ({ ...t, staked: t.staked + w.staked, returned: t.returned + w.returned, paid: t.paid + w.paid, voids: t.voids + w.voids, cut: t.cut + w.cut, net: t.net + w.net }), { week: "Total", staked: 0, returned: 0, paid: 0, voids: 0, cut: 0, net: 0 });
  return { weeks, total };
}

export type MoveRow = { id: number; at: string; user: string; amount: number; kind: string; reason: string; status: string; error: string | null };
/** Every Ticket movement the bot made in UnbelievaBoat (stakes taken, cancels / cash-outs / unused stakes returned), newest first. */
export async function ticketMoveRows(leagueId: string, limit = 300): Promise<MoveRow[]> {
  const { data, error } = await supabaseAdmin().from("market_ticket_moves").select("id, user_id, amount, kind, reason, status, error, created_at").eq("league_id", leagueId).order("id", { ascending: false }).limit(limit);
  if (error) throw new Error(error.message);
  const names = await memberNames([...new Set((data || []).map((r) => r.user_id))]);
  return (data || []).map((r) => ({ id: Number(r.id), at: r.created_at, user: names.get(r.user_id) || "Member", amount: Number(r.amount), kind: r.kind, reason: r.reason, status: r.status, error: r.error }));
}

export type LedgerRow = {
  id: number; at: string; userId: string; user: string; kind: "result" | "cancel" | "cashout" | "void" | "credit"; market: string | null; outcome: string | null;
  side: string | null; qty: number | null; cost: number | null; payout: number | null; amount: number; note: string;
  reportKey: string | null; appliedAt: string | null; appliedBy: string | null;
};
/** Tickets owed to (+) or by (-) members, newest first: what the weekly payouts reports are built from. */
export async function ledgerRows(leagueId: string, opts: { unapplied?: boolean; user?: string; limit?: number } = {}): Promise<LedgerRow[]> {
  // paged by id, not by position: a line written or marked between two pages would shift the rest, and one would be
  // missed or counted twice
  const max = opts.limit ?? (opts.unapplied ? 100_000 : 5000); // what's still owed is money: all of it
  const rows: Record<string, unknown>[] = [];
  while (rows.length < max) {
    let q = supabaseAdmin().from("market_ledger").select("id, user_id, kind, market_key, outcome_id, side, qty, cost, payout, amount, note, created_at, report_key, applied_at, applied_by")
      .eq("league_id", leagueId).order("id", { ascending: false });
    if (opts.unapplied) q = q.is("applied_at", null);
    if (opts.user) q = q.eq("user_id", opts.user);
    if (rows.length) q = q.lt("id", Number(rows[rows.length - 1].id));
    const size = Math.min(1000, max - rows.length);
    const { data, error } = await q.range(0, size - 1);
    if (error) throw new Error(error.message);
    rows.push(...(data || []));
    if (!data || data.length < size) break;
  }
  const names = await memberNames([...new Set(rows.map((r) => String(r.user_id)))]);
  const num = (x: unknown) => (x == null ? null : Number(x));
  return rows.map((r) => ({
    id: Number(r.id), at: String(r.created_at), userId: String(r.user_id), user: names.get(String(r.user_id)) || "Member", kind: r.kind as LedgerRow["kind"],
    market: (r.market_key as string) ?? null, outcome: (r.outcome_id as string) ?? null, side: (r.side as string) ?? null,
    qty: num(r.qty), cost: num(r.cost), payout: num(r.payout), amount: Number(r.amount), note: String(r.note || ""),
    reportKey: (r.report_key as string) ?? null, appliedAt: (r.applied_at as string) ?? null, appliedBy: (r.applied_by as string) ?? null,
  }));
}

// ---------------------------------------------------------------- voiding bets placed after the real kickoff

/** An admin's verified kickoff for a finished game: records it, then voids every bet and cancel on the
 *  game's markets placed at or after it. The game must be final (its markets settle first). */
export async function verifyKickoff(a: { leagueId: string; season: number; d: LeagueData; book: MarketBook; gameId: number; kickoff: Date; tickets: boolean; by: { kind: "site" | "discord"; id: string; name: string }; prize?: boolean }, db?: Db) {
  const g = a.d.games.find((x) => x.id === a.gameId);
  if (!g) return { ok: false as const, error: "That game isn't on the schedule." };
  // a forced or disconnected game would be judged as a real result
  if (a.d.overlaysUnread) return { ok: false as const, error: "Couldn't check this game's status. Try again in a minute." };
  const admin = db ?? supabaseAdmin();
  const key = a.prize ? prizeBook(a.season, g.week) : bookKey(a.season, a.tickets);
  if (!g.final) {
    // Not played (or not synced) yet: record the verified kickoff so betting is closed from then on. Bets placed after it
    // can only be reversed once the game has settled, so count them and let the admin run this again after the game is final.
    const { error: pe } = await admin.from("market_game_close").insert({
      league_id: a.leagueId, season: a.season, game_id: a.gameId, close_at: a.kickoff.toISOString(), set_by_kind: "verified", set_by_id: a.by.id, set_by_name: a.by.name.slice(0, 64),
    });
    if (pe) return { ok: false as const, error: pe.message };
    const { count, error: ne } = await admin.from("market_trades").select("id", { count: "exact", head: true })
      .eq("league_id", a.leagueId).eq("season", key).eq("kind", "buy").gte("created_at", a.kickoff.toISOString())
      .or(`market_key.eq.game-${a.gameId},market_key.like.props-${a.gameId}-*`);
    // a failed count isn't "no bets": the admin has to know to run it again
    // `recorded`: the kickoff is on file whatever else went wrong, so the caller still refreshes the game's posts
    if (ne || count == null) return { ok: false as const, recorded: true, error: "The kickoff was recorded, but the bets placed after it couldn't be counted. Run this again once the game is final." };
    return { ok: true as const, voided: [] as { id: number; user_id: string; market_key: string; outcome_id: string; side: string; kind: string; qty: number; amount: number; created_at: string }[], pending: count };
  }
  // the house cut decides what a reversal is: never the default because a read failed
  const { economy, error: ee } = await readEconomy(a.leagueId, admin);
  if (ee) return { ok: false as const, error: "Couldn't read the league's settings, so nothing was voided. Try again in a minute." };
  // A reversal assumes the bet has settled: voided first, a wallet that stops at 0 could keep what it shouldn't.
  const { unsettled } = await settleBook(a.leagueId, key, a.d, a.book, a.tickets, a.prize ? PRIZE_UNIT : undefined, admin, economy);
  if (!unsettled || unsettled.some((m) => gameIdOf(m) === a.gameId)) return { ok: false as const, error: "Couldn't settle this game's bets just now, so nothing was voided. Try again in a minute." };
  const { error: ce } = await admin.from("market_game_close").insert({
    league_id: a.leagueId, season: a.season, game_id: a.gameId, close_at: a.kickoff.toISOString(), set_by_kind: "verified", set_by_id: a.by.id, set_by_name: a.by.name.slice(0, 64),
  });
  if (ce) return { ok: false as const, error: ce.message };
  let late: { id: number; user_id: string; market_key: string; outcome_id: string; side: string; kind: string; qty: number; amount: number; created_at: string }[];
  try {
    late = await allRows<(typeof late)[number]>((f, t) =>
      admin.from("market_trades").select("id, user_id, market_key, outcome_id, side, kind, qty, amount, created_at")
        .eq("league_id", a.leagueId).eq("season", key).eq("kind", "buy").gte("created_at", a.kickoff.toISOString())
        .or(`market_key.eq.game-${a.gameId},market_key.like.props-${a.gameId}-*`).order("id").range(f, t));
  } catch (e) {
    console.error("verified kickoff: late bets unreadable", a.gameId, (e as Error).message);
    return { ok: false as const, recorded: true, error: "The kickoff was recorded, but the bets placed after it couldn't be read, so none were voided. Run this again." };
  }
  const voided: typeof late = [];
  const cut = economy.cut;
  let stopped = "";
  for (const t of late) {
    const res = outcomeResult(a.d, a.book, t.market_key, t.outcome_id);
    if (!res) continue;
    const mine = res === "void" ? "void" : (res === "won") === (t.side === "yes") ? "won" : "lost";
    // a winning bet was paid net of the house cut, so its reversal uses the same net payout
    const per = a.tickets || a.prize ? TICKETS_PER_CONTRACT : 1;
    const gross = Number(t.qty) * per, fee = mine === "won" && t.kind === "buy" ? Math.max(0, gross - Number(t.amount)) * cut : 0;
    const { data, error } = await admin.rpc("market_void_trade", {
      p_trade: t.id, p_result: mine, p_per_contract: Number(t.qty) > 0 ? (gross - fee) / Number(t.qty) : per, p_tickets: a.tickets,
      p_by: a.by.name.slice(0, 64), p_reason: `Placed after the verified kickoff (${fmtET(a.kickoff)})`,
    });
    if (error) { stopped = error.message; break; } // the ones already voided are still announced below
    if (data === "ok") voided.push(t);
  }
  const per = a.tickets || a.prize ? TICKETS_PER_CONTRACT : 1;
  await announce(a.leagueId, voided.map((t) => {
    const res = outcomeResult(a.d, a.book, t.market_key, t.outcome_id);
    const won = res !== "void" && (res === "won") === (t.side === "yes");
    const gross = Number(t.qty) * per, pay = won ? gross - Math.max(0, gross - Number(t.amount)) * cut : res === "void" ? Number(t.amount) : 0;
    const amount = t.kind === "buy" ? Number(t.amount) - pay : pay - Number(t.amount);
    return { userId: t.user_id, book: key, market: t.market_key, outcome: t.outcome_id, side: t.side, amount, reason: `Voided: placed after the verified kickoff (${fmtET(a.kickoff)})` };
  }).filter((v) => Math.abs(v.amount) >= 0.5));
  if (stopped) return { ok: false as const, recorded: true, error: `It stopped partway: ${voided.length} bet${voided.length === 1 ? " was" : "s were"} voided, then: ${stopped}. Run it again for the rest.` };
  return { ok: true as const, voided, pending: 0 };
}

/** The book as everyone sees it right now (kickoff closes + crowd prices), with no viewer. For Discord posts. */
export async function marketsForDiscord(slug: string, book: MarketBook, season: number, dataWeek: { stage: number; week: number }, d?: LeagueData) {
  if (!(await marketsShared())) return null;
  const row = await getLeagueRow(slug);
  if (!row) return null;
  const mi = await marketModeOf(slug);
  const prize = mi.mode === "prize" && Boolean(d);
  const key = bookKey(season, Boolean(mi.tickets));
  const live = liveWeekCached(slug);
  const closes = await closeTimes(row.id, season);
  refreshLiveWeek(slug); // keep EA's live view warm for the Discord posts too
  const closed = applyCloses(book, closes, live, d ? gameRefs(d.games) : null, Date.now(), Boolean(live && d && dataBehind(slug, live, d)));
  const { pools, record } = prize ? { pools: await loadPoolsMany(row.id, openPrizeBooks(d!)), record: null } : await bookPools(row.id, key);
  const crowd = withCrowd(d ? withAwardPlayers(closed, d, poolPairs(pools)) : closed, pools, prize);
  if (record) await record(crowd).catch(() => {});
  return { book: crowd, leagueId: row.id, tickets: Boolean(mi.tickets), mode: mi.mode };
}

// ---------------------------------------------------------------- price history (odds over time)

export type PricePoint = { at: string; prices: Record<string, number>; cause: "sync" | "bet" };
/** Season-long markets get a chart; single-game markets close within days. */
const charted = (m: Market) => !m.gameId;
const pricesOf = (m: Market) => Object.fromEntries(m.outcomes.map((o) => [o.id, Math.round(o.p * 10000) / 10000]));
const moved = (a: Record<string, number>, b: Record<string, number> | undefined) => {
  if (!b) return true;
  const ka = Object.keys(a), kb = Object.keys(b);
  if (ka.length !== kb.length) return true;
  return ka.some((k) => b[k] == null || Math.abs(a[k] - b[k]) >= 0.005);
};
const lastRecorded = new Map<string, number>();

/** Writes the current price of every season-long market that moved since its last row.
 *  Throttled per server instance; called from page loads, so the weekly model moves get caught. */
export async function recordPrices(leagueId: string, book: number, crowd: MarketBook, cause: "sync" | "bet" = "sync", only?: string, admin: Db = supabaseAdmin()) {
  const tk = `${leagueId}:${book}`;
  if (!only && Date.now() - (lastRecorded.get(tk) || 0) < 5 * 60_000) return;
  if (!only) lastRecorded.set(tk, Date.now());
  const { data, error } = await admin.rpc("market_price_latest", { p_league: leagueId, p_book: book });
  if (error) return; // table not created yet
  const last = new Map<string, Record<string, number>>((data || []).map((r: { market_key: string; prices: Record<string, number> }) => [r.market_key, r.prices]));
  const rows = crowd.markets.filter((m) => charted(m) && (!only || m.key === only)).map((m) => ({ m, prices: pricesOf(m) }))
    .filter(({ m, prices }) => moved(prices, last.get(m.key)))
    .map(({ m, prices }) => ({ league_id: leagueId, book, market_key: m.key, prices, cause }));
  if (rows.length) await admin.from("market_price_points").insert(rows);
}

/** A book's pools, and how to record the prices made from them: `record` is null when they couldn't be read. The price history is
 *  append-only, so the model's own prices, shown in their place, must never go into it. */
export async function bookPools(leagueId: string, book: number, db: Db = supabaseAdmin()) {
  const read = await readPools(leagueId, book, db);
  return {
    pools: read ?? new Map<string, { net: number; volume: number }>(),
    unread: !read,
    record: read ? (crowd: MarketBook) => recordPrices(leagueId, book, crowd, "sync", undefined, db) : null,
  };
}

/** After a bet: record that market's new prices. */
export async function recordAfterTrade(leagueId: string, book: number, m: Market, db: Db = supabaseAdmin()) {
  if (!charted(m)) return;
  const nets = await readNets(leagueId, book, m.key, db);
  if (!nets) return;
  const pools = new Map<string, { net: number; volume: number }>();
  for (const [id, net] of nets) pools.set(poolKey(m.key, id), { net, volume: 0 });
  const crowd = withCrowd({ markets: [m] } as unknown as MarketBook, pools);
  await recordPrices(leagueId, book, crowd, "bet", m.key, db);
}

/** The most points one chart draws. */
const PRICE_POINTS = 5000;
/** One market's price history, oldest first (the newest PRICE_POINTS of it). */
export async function priceHistory(leagueId: string, book: number, market: string, db: Db = supabaseAdmin()): Promise<PricePoint[]> {
  return (await priceHistoryOrNull(leagueId, book, market, db)) ?? [];
}
/** priceHistory, but null when it can't be read (logged): a page then says so instead of showing no history. */
export async function priceHistoryOrNull(leagueId: string, book: number, market: string, db: Db = supabaseAdmin()): Promise<PricePoint[] | null> {
  const rows = await allRows<{ prices: Record<string, number>; cause: PricePoint["cause"]; created_at: string }>((f, t) => db.from("market_price_points").select("prices, cause, created_at")
    .eq("league_id", leagueId).eq("book", book).eq("market_key", market).order("id", { ascending: false }).range(f, t), PRICE_POINTS)
    .catch((e: Error) => { console.error("price history", leagueId, market, e.message); return null; });
  return rows && rows.reverse().map((r) => ({ at: r.created_at, prices: r.prices, cause: r.cause }));
}

// ---------------------------------------------------------------- one team's bets (team page Markets tab)

export type TeamBet = {
  market: string; outcome: string; side: "yes" | "no"; user: string;
  qty: number; cost: number; placed: string;          // first bet in this position
  result?: "won" | "lost" | "cancelled"; payout?: number; closedAt?: string;
};

/** Every bet by the member(s) running this team, rebuilt from the public trade log:
 *  open positions, and finished ones (settled, or fully cancelled) with their result. */
export async function teamBets(leagueId: string, book: number, teamAbbr: string, teamUser?: string, admin: Db = supabaseAdmin()): Promise<{ open: TeamBet[]; done: TeamBet[]; members: string[] }> {
  // Throws when something can't be read (the team page then leaves the tab out).
  // The team's member: set on the site (team_abbr), or whose EA name is the team's in-game user.
  const [{ data: mem, error: me }, traders] = await Promise.all([
    admin.from("league_members").select("user_id, team_abbr").eq("league_id", leagueId),
    allRows<{ user_id: string }>((f, t) => admin.from("market_trades").select("user_id").eq("league_id", leagueId).eq("season", book).order("id").range(f, t)),
  ]);
  if (me) throw new Error(me.message);
  const all = [...new Set([...(mem || []).map((r) => r.user_id), ...traders.map((r) => r.user_id)])];
  const allNames = await memberNames(all, admin, true);
  const who = (teamUser || "").trim().toLowerCase();
  const ids = all.filter((id) => (mem || []).some((r) => r.user_id === id && (r.team_abbr || "").toLowerCase() === teamAbbr.toLowerCase())
    || (who && (allNames.get(id) || "").trim().toLowerCase() === who));
  if (!ids.length) return { open: [], done: [], members: [] };
  const names = allNames;
  const data = await allRows<{ user_id: string; market_key: string; outcome_id: string; side: "yes" | "no"; kind: string; qty: number; amount: number; created_at: string }>((f, t) =>
    admin.from("market_trades").select("user_id, market_key, outcome_id, side, kind, qty, amount, created_at")
      .eq("league_id", leagueId).eq("season", book).in("user_id", ids).order("id", { ascending: true }).range(f, t));
  const live = new Map<string, TeamBet>();
  const done: TeamBet[] = [];
  for (const r of data) {
    const k = `${r.user_id}|${r.market_key}|${r.outcome_id}|${r.side}`;
    const qty = Number(r.qty), amount = Number(r.amount);
    let b = live.get(k);
    if (r.kind === "buy") {
      if (!b) { b = { market: r.market_key, outcome: r.outcome_id, side: r.side, user: names.get(r.user_id) || "Member", qty: 0, cost: 0, placed: r.created_at }; live.set(k, b); }
      b.qty += qty; b.cost += amount;
    } else if (b) {
      if (r.kind === "settle") {
        done.push({ ...b, result: amount > 0 ? "won" : "lost", payout: amount, closedAt: r.created_at });
        live.delete(k);
      } else {
        const share = Math.min(1, qty / b.qty);
        const refunded = { ...b, qty, cost: b.cost * share, result: "cancelled" as const, payout: amount, closedAt: r.created_at };
        b.cost -= b.cost * share; b.qty -= qty;
        done.push(refunded);
        if (b.qty < 0.0001) live.delete(k);
      }
    }
  }
  done.sort((a, b) => Date.parse(b.closedAt!) - Date.parse(a.closedAt!));
  return { open: [...live.values()].sort((a, b) => Date.parse(b.placed) - Date.parse(a.placed)), done, members: ids.map((id) => names.get(id) || "Member") };
}

// ---------------------------------------------------------------- /voidbets (Nick, 2026-12-08)
/** Voids every bet on one game (its game line and all its player props, in every book) so members get
 *  their stakes back: for a game that's going to sim, or did. Closes the game's betting first so nothing
 *  new comes in. Open bets are settled as void (stake back to the weekly balance; in a Tickets league, a
 *  line in the payouts report). Bets that already settled are reversed: a win's payout is taken back and
 *  the stake returned, a loss gets its stake back. Every voided bet stays in the public log, marked void. */
export async function voidGameBets(a: { leagueId: string; season: number; gameId: number; by: { kind: "site" | "discord"; id: string; name: string } }) {
  const gid = a.gameId;
  await setCloseTime(a.leagueId, a.season, gid, new Date(), a.by);
  return voidBetsWhere(a.leagueId, {
    markets: `market_key.eq.game-${gid},market_key.eq.props-${gid},market_key.like.props-${gid}-*`,
    reason: `Voided by ${a.by.name.slice(0, 40)}: the game simmed (or won't be played)`,
    by: a.by.name,
  });
}

// ---------------------------------------------------------------- /suspendbet (Nick, 2026-12-08)
/** Voids every player-prop bet on one player in the given games (his week's game): open bets get their stake
 *  back, settled ones are reversed, the same way /voidbets does for a whole game. The player's other bets
 *  (award futures, stat leaders) are left alone. Prop outcome ids are "<player>:<stat>:<line>". */
export async function voidPlayerPropBets(a: { leagueId: string; gameIds: number[]; playerId: number; by: { name: string }; why: string }) {
  if (!a.gameIds.length) return { open: 0, settled: 0, back: [] as { user: string; amount: number }[], tickets: false };
  return voidBetsWhere(a.leagueId, {
    markets: a.gameIds.map((g) => `market_key.like.props-${g}-*`).join(","),
    outcomePrefix: `${a.playerId}:`,
    reason: `Voided by ${a.by.name.slice(0, 40)}: ${a.why}`,
    by: a.by.name,
  });
}

/** Is this player suspended for that week right now? Read straight from the database (not the cached league
 *  data, which can be up to a minute old on another server), so a bet can't slip in after /suspendbet.
 *  Throws when it can't be read, which is not "not suspended". */
export async function suspendedNow(leagueId: string, season: number, week: number, playerId: number, db: Db = supabaseAdmin()): Promise<boolean> {
  const { data, error } = await db.from("leagues").select("suspensions:settings->suspensions").eq("id", leagueId).maybeSingle();
  if (error) throw new Error(error.message);
  const s = (data as { suspensions?: Record<string, Record<string, Record<string, unknown>>> | null } | null)?.suspensions;
  return Boolean(s?.[String(season)]?.[String(week)]?.[String(playerId)]);
}

/** Saves (or lifts) a /suspendbet suspension: settings.suspensions[season][week][player] = { by, at }. */
export async function saveSuspension(leagueId: string, season: number, week: number, playerId: number, by: string | null, update: typeof updateLeagueSettings = updateLeagueSettings) {
  const r = await update(leagueId, (settings) => {
    const all = { ...((settings.suspensions as Record<string, Record<string, Record<string, unknown>>> | undefined) || {}) };
    const yr = { ...(all[String(season)] || {}) };
    const wk = { ...(yr[String(week)] || {}) };
    if (by) wk[String(playerId)] = { by: by.slice(0, 80), at: new Date().toISOString() }; else delete wk[String(playerId)];
    if (Object.keys(wk).length) yr[String(week)] = wk; else delete yr[String(week)];
    if (Object.keys(yr).length) all[String(season)] = yr; else delete all[String(season)];
    if (Object.keys(all).length) settings.suspensions = all; else delete settings.suspensions;
    return settings;
  });
  // /suspendbet must not say suspended or lifted when nothing was saved
  if (!r.ok) throw new Error("the league's settings couldn't be saved");
}

/** Shared by /voidbets and /suspendbet: voids the open bets and reverses the settled ones on the markets
 *  matching `markets` (a PostgREST or-filter on market_key), only outcomes starting with outcomePrefix if given. */
async function voidBetsWhere(leagueId: string, w: { markets: string; outcomePrefix?: string; reason: string; by: string }) {
  const admin = supabaseAdmin();
  const a = { leagueId };
  const onGame = w.markets;
  const reason = w.reason.slice(0, 200);
  const perUser = new Map<string, number>();
  const add = (u: string, n: number) => perUser.set(u, (perUser.get(u) || 0) + n);
  const posts: VoidedBetRow[] = [];
  let open = 0, settled = 0;

  // 1) open bets: settle as void (pays back what they cost)
  const pos = await allRows<{ season: number; user_id: string; market_key: string; outcome_id: string; side: string; cost: number }>((f, t) => {
    let q = admin.from("market_positions").select("season, user_id, market_key, outcome_id, side, cost").eq("league_id", a.leagueId).or(onGame);
    if (w.outcomePrefix) q = q.like("outcome_id", `${w.outcomePrefix}%`);
    // ordered by the whole key: by season alone, pages can repeat one row and skip another
    return q.order("season").order("user_id").order("market_key").order("outcome_id").order("side").range(f, t);
  });
  const outs = new Map<string, { season: number; m: string; o: string }>();
  for (const p of pos) { outs.set(`${p.season}|${p.market_key}|${p.outcome_id}`, { season: Number(p.season), m: p.market_key, o: p.outcome_id }); add(p.user_id, Math.max(0, Number(p.cost) || 0)); if (Number(p.cost) > 0) posts.push({ userId: p.user_id, book: Number(p.season), market: p.market_key, outcome: p.outcome_id, side: p.side, amount: Number(p.cost), reason }); }
  for (const x of outs.values()) {
    const tickets = isTicketsBook(x.season);
    const { data, error } = await admin.rpc("market_settle2", {
      p_league: a.leagueId, p_book: x.season, p_market: x.m, p_outcome: x.o, p_winner: "void",
      p_per_contract: tickets ? TICKETS_PER_CONTRACT : isPrizeBook(x.season) ? PRIZE_UNIT : 1, p_tickets: tickets, p_note: reason, p_cut: 0,
    });
    if (error) throw new Error(error.message);
    open += Number(data) || 0;
  }

  // 2) bets that had already settled for real: reverse each buy/cancel against how its position settled. Step 1's
  // refunds have happened, so they're announced (with whatever was reversed) even when this step stops partway.
  let touched: { season: number }[] = [];
  try {
    const trades = await allRows<{ id: number; season: number; user_id: string; market_key: string; outcome_id: string; side: string; kind: string; qty: number; amount: number }>((f, t) => {
      let q = admin.from("market_trades").select("id, season, user_id, market_key, outcome_id, side, kind, qty, amount").eq("league_id", a.leagueId).or(onGame);
      if (w.outcomePrefix) q = q.like("outcome_id", `${w.outcomePrefix}%`);
      return q.order("id").range(f, t);
    });
    const ids = trades.filter((t) => t.kind !== "settle").map((t) => Number(t.id));
    const done = new Set<number>();
    for (let i = 0; i < ids.length; i += 500) {
      const { data, error } = await admin.from("market_trade_voids").select("trade_id").in("trade_id", ids.slice(i, i + 500));
      // unread isn't "none voided yet": the reversals are worked out from what's left
      if (error) throw new Error(`Couldn't read the bets already voided, so no settled bet was reversed (${error.message})`); // callers add what to do
      for (const r of data || []) done.add(Number(r.trade_id));
    }
    const key = (t: { season: number; user_id: string; market_key: string; outcome_id: string; side: string }) => `${t.season}|${t.user_id}|${t.market_key}|${t.outcome_id}|${t.side}`;
    const cost = new Map<string, number>(), settle = new Map<string, { qty: number; amount: number }>();
    for (const t of trades) {
      const k = key(t);
      if (t.kind === "settle") { const s = settle.get(k) || { qty: 0, amount: 0 }; settle.set(k, { qty: s.qty + Number(t.qty), amount: s.amount + Number(t.amount) }); }
      else if (!done.has(Number(t.id))) cost.set(k, (cost.get(k) || 0) + (t.kind === "buy" ? 1 : -1) * Number(t.amount));
    }
    for (const t of trades) {
      if (t.kind === "settle" || done.has(Number(t.id))) continue;
      const s = settle.get(key(t));
      if (!s) continue; // still open: nothing to reverse (step 1 handled it) — or cancelled in full before the game
      const c = cost.get(key(t)) || 0;
      if (Math.abs(s.amount - c) < 0.01 && s.amount > 0) continue; // already settled as void: the stake came back
      const result = s.amount > 0.005 ? "won" : "lost";
      const per = result === "won" && s.qty > 0 ? s.amount / s.qty : 0;
      const tickets = isTicketsBook(Number(t.season));
      const { data, error } = await admin.rpc("market_void_trade", { p_trade: t.id, p_result: result, p_per_contract: per, p_tickets: tickets, p_by: w.by.slice(0, 64), p_reason: reason });
      if (error) throw new Error(error.message);
      if (data === "ok") {
        settled++;
        const pay = result === "won" ? Number(t.qty) * per : 0;
        const back = t.kind === "buy" ? Number(t.amount) - pay : pay - Number(t.amount);
        add(t.user_id, back);
        if (Math.abs(back) >= 0.5) posts.push({ userId: t.user_id, book: Number(t.season), market: t.market_key, outcome: t.outcome_id, side: t.side, amount: back, reason });
      }
    }
    touched = trades;
  } finally {
    await announce(leagueId, posts);
  }
  const names = await memberNames([...perUser.keys()]);
  const back = [...perUser.entries()].filter(([, n]) => Math.abs(n) >= 0.5)
    .map(([u, n]) => ({ user: names.get(u) || "Member", amount: Math.round(n) })).sort((x, y) => y.amount - x.amount);
  return { open, settled, back, tickets: [...outs.values()].some((x) => isTicketsBook(x.season)) || touched.some((t) => isTicketsBook(Number(t.season))) };
}
