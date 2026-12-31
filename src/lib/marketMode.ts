// How a league's Markets are paid for (Nick, 2026-12-06):
//   Option A "tickets": real league Tickets through UnbelievaBoat (stakes taken when bet, winnings in the
//                       weekly payouts report). See tickets.ts.
//   Option B "prize":   a play balance the site runs: every member gets a fresh 10,000 for each game week
//                       (no carryover). A week's profit (what was WON; unused balance counts for nothing)
//                       converts to a Ticket prize of 500 to 15,000 in steps of 500, capped at 15,000 per
//                       person per week, and goes in the payouts report for admins to issue. Season-long
//                       markets aren't bet in Option B: members make picks, recorded with the odds and time.
//   "play":             plain play money (no Tickets at all), the original mode.
// The commissioner picks on the Markets setup page: leagues.settings.tickets = { enabled, field, mode }.
import type { LeagueData } from "@/lib/league/types";
import { discordOf, leagueBySlug, leagueBySlugStrict } from "@/lib/discord/links";
import { ticketsConfig, type TicketsConfig, type TicketsSetting } from "@/lib/tickets";

export type MarketMode = "tickets" | "prize" | "play";
export type ModeInfo =
  | { mode: "tickets"; tickets: TicketsConfig; payout: TicketsConfig }
  | { mode: "prize"; tickets: null; payout: TicketsConfig | null }
  | { mode: "play"; tickets: null; payout: null };

/** Option B defaults (Nick, 2026-12-06). Admins change them with /prizerules (leagues.settings.prizeRules). */
export const PRIZE_START = 10_000;   // fresh balance per member per game week
export const PRIZE_UNIT = 100;       // what a winning contract pays (same feel as Tickets)
export const PRIZE_CAP = 15_000;     // most one member can win in Tickets in one week
export const PRIZE_STEP = 500;       // prizes come in steps of 500 Tickets

/** How steeply the profit needed per prize step grows (/prizerules scale). */
export type PrizeCurve = "line" | "harder" | "steep";
export const PRIZE_CURVES: Record<PrizeCurve, { label: string; c: number }> = {
  line: { label: "Straight line", c: 0 },
  harder: { label: "Harder at the top", c: 1 },
  steep: { label: "Much harder at the top", c: 2 },
};
/** top = profit needed for the biggest prize (the cap). The scale's shape comes from `curve` and the size
 *  from `top` (Nick, 2026-12-07: +9,000 for 15,000 Tickets, i.e. 7.5·k·(k+10) with "harder at the top",
 *  sized for the 10% price floor and 1,000-per-prop / 2,500-per-game bet limits). top = 0 means the old
 *  sizing, which grows with the weekly balance (+120,000 for 15,000 at 10,000 a week). */
/** Bet limits (Nick, 2026-12-07): every bet at least minBet; at most perProp on any one player-prop line
 *  and perGame on one game altogether (its lines and props), per member per game week. 0 = no limit. */
export type PrizeRules = { start: number; cap: number; curve: PrizeCurve; top: number; minBet: number; perProp: number; perGame: number };
export const PRIZE_TOP = 9_000;
export const PRIZE_LIMITS = { minBet: 100, perProp: 1_000, perGame: 2_500 };
export const DEFAULT_PRIZE_RULES: PrizeRules = { start: PRIZE_START, cap: PRIZE_CAP, curve: "harder", top: PRIZE_TOP, ...PRIZE_LIMITS };

/** The league's Option B rules, defaults filled in. */
export function prizeRulesOf(settings: Record<string, unknown> | null | undefined): PrizeRules {
  const r = (settings?.prizeRules || {}) as Partial<PrizeRules>;
  const start = Number(r.start) > 0 ? Math.round(Number(r.start)) : PRIZE_START;
  const cap = Number(r.cap) >= PRIZE_STEP ? Math.floor(Number(r.cap) / PRIZE_STEP) * PRIZE_STEP : PRIZE_CAP;
  const curve = r.curve && r.curve in PRIZE_CURVES ? r.curve : "harder";
  const top = r.top == null ? PRIZE_TOP : Number(r.top) > 0 ? Math.round(Number(r.top)) : 0;
  const lim = (v: unknown, d: number) => (v == null || v === "" || !Number.isFinite(Number(v)) ? d : Math.max(0, Math.round(Number(v))));
  return { start, cap, curve, top, minBet: lim(r.minBet, PRIZE_LIMITS.minBet), perProp: lim(r.perProp, PRIZE_LIMITS.perProp), perGame: lim(r.perGame, PRIZE_LIMITS.perGame) };
}

/** Profit needed for prize step k (k × 500 Tickets). Shape f(k) = k/10 + c·k²/100 ("harder at the top"
 *  c = 1, so f ∝ k·(k+10); a straight line c = 0; "much harder" c = 2).
 *  With `top`, step k needs top · f(k)/f(last step), rounded down to 10: the defaults (+9,000 for 15,000)
 *  give 7.5·k·(k+10): +80 → 500 · +1,500 → 5,000 · +4,500 → 10,000 · +9,000 → 15,000.
 *  Without (top 0) it scales with the weekly balance: start · f(k) (+1,100 → 500 … +120,000 → 15,000). */
const shape = (k: number, r: PrizeRules) => k / 10 + (PRIZE_CURVES[r.curve].c * k * k) / 100;
export const prizeThreshold = (k: number, r: PrizeRules = DEFAULT_PRIZE_RULES) => {
  if (!r.top) return Math.round(r.start * shape(k, r));
  const last = Math.max(1, Math.floor(r.cap / PRIZE_STEP));
  return Math.max(10, Math.floor((r.top * shape(k, r)) / shape(last, r) / 10 + 1e-9) * 10);
};
/** Tickets won for a week's profit (balance at the end − the week's start). No profit, no prize; never negative. */
export function prizeFor(profit: number, r: PrizeRules = DEFAULT_PRIZE_RULES): number {
  let k = 0;
  while ((k + 1) * PRIZE_STEP <= r.cap && profit >= prizeThreshold(k + 1, r)) k++;
  return k * PRIZE_STEP;
}
/** The next step up from a profit: what it pays and how much more profit it needs. */
export function nextPrize(profit: number, r: PrizeRules = DEFAULT_PRIZE_RULES): { tickets: number; need: number } | null {
  const now = prizeFor(profit, r);
  if (now >= r.cap) return null;
  const k = now / PRIZE_STEP + 1;
  return { tickets: k * PRIZE_STEP, need: Math.max(0, prizeThreshold(k, r) - profit) };
}
export const prizeTable = (r: PrizeRules = DEFAULT_PRIZE_RULES) =>
  Array.from({ length: Math.floor(r.cap / PRIZE_STEP) }, (_, i) => ({ tickets: (i + 1) * PRIZE_STEP, profit: prizeThreshold(i + 1, r) }));
export const PRIZE_TABLE = prizeTable();

/** Playoff rounds (Nick, 2026-12-31): fewer games each round, so the profit needed for the top prize shrinks
 *  with the games (Wild Card as normal, +9,000 for 15,000; Divisional +6,000; Conference +3,000; Super Bowl
 *  +1,500) and the per-prop and per-game caps (moneylines included) grow by the same ratio (Divisional ×1.5,
 *  Conference ×3, Super Bowl ×6), never past the weekly balance. Game-week index: 18 Wild Card, 19 Divisional, 20 Conference, 22 Super Bowl. */
export const PLAYOFF_SCALE: Record<number, number> = { 18: 1, 19: 1.5, 20: 3, 22: 6 };
export function rulesForWeek(r: PrizeRules, week: number | null | undefined): PrizeRules {
  const s = week == null ? 1 : PLAYOFF_SCALE[week] ?? 1;
  if (s === 1) return r;
  // never past the weekly balance (Nick, 2026-12-31: Super Bowl per game 10,000, not 15,000)
  const grow = (cap: number) => (cap ? Math.max(cap, Math.min(Math.round(cap * s), r.start)) : 0);
  return { ...r, top: r.top ? Math.round(r.top / s) : 0, perProp: grow(r.perProp), perGame: grow(r.perGame) };
}

/** The balance a weekly book started with. Recorded the first time anyone bets in that week
 *  (settings.prizeWeekStart), so a /prizerules change to the weekly amount applies from the next week nobody
 *  has bet in yet, never halfway through a week. */
export const weekStartOf = (settings: Record<string, unknown> | null | undefined, book: number, r?: PrizeRules) =>
  Number(((settings?.prizeWeekStart || {}) as Record<string, number>)[String(book)]) || (r ?? prizeRulesOf(settings)).start;

/** Does this week use "the first <weekly balance> chips bet carry no downside" (prizeProfit.ts)? Recorded with
 *  the week's start by the first bet, so weeks already being bet on keep the rule they started with. */
export const weekProtected = (settings: Record<string, unknown> | null | undefined, book: number) =>
  Boolean(((settings?.prizeWeekProtect || {}) as Record<string, boolean>)[String(book)]);

// ---------------------------------------------------------------- books
// A book is the int a league's pools/positions/trades/wallets are filed under (column "season").
//   play money: the season (2028) · Tickets: season*10+1 (20281) · Option B: one per game week,
//   (season*100 + week)*10 + 2 (Week 8 = week index 7 → 2028072) · Option B picks: season*10+3.
export const prizeBook = (season: number, week: number) => (season * 100 + week) * 10 + 2;
export const isPrizeBook = (b: number) => b > 999_999 && b % 10 === 2;
export const prizeBookWeek = (b: number) => Math.floor(b / 10) % 100;
/** The rules for one weekly book: playoff rounds scale (rulesForWeek). */
export const rulesForBook = (r: PrizeRules, b: number) => rulesForWeek(r, isPrizeBook(b) ? prizeBookWeek(b) : null);
export const prizeBookYear = (b: number) => Math.floor(b / 1000);
export const picksBook = (season: number) => season * 10 + 3;
/** The season a book belongs to, whatever its kind. */
export const bookYear = (b: number) => (isPrizeBook(b) ? prizeBookYear(b) : b > 9999 ? Math.floor(b / 10) : b);
export const isTicketsBook = (b: number) => b > 9999 && b <= 999_999 && b % 10 === 1;

/** The game a game/prop market is about, from its key. */
export const gameIdOf = (marketKey: string) => {
  const m = /^(?:game|props)-(\d+)/.exec(marketKey);
  return m ? Number(m[1]) : null;
};

/** Which book a market trades in, or null when it can't be bet (Option B season-long markets: picks only). */
export function bookForMarket(mode: MarketMode, d: LeagueData, marketKey: string): number | null {
  if (mode === "tickets") return d.season.year * 10 + 1;
  if (mode === "play") return d.season.year;
  const gid = gameIdOf(marketKey);
  if (gid == null) return null;
  const g = d.games.find((x) => x.id === gid);
  return g ? prizeBook(d.season.year, g.week) : null;
}

/** Option B books with games open for betting: this week's and next week's (stage 1 only). */
export function openPrizeBooks(d: LeagueData): number[] {
  if (d.season.stage !== 1) return [];
  const weeks = [...new Set(d.games.filter((g) => g.stage === 1 && (g.week === d.season.week || g.week === d.season.week + 1) && g.home && g.away).map((g) => g.week))].sort((a, b) => a - b);
  return weeks.map((w) => prizeBook(d.season.year, w));
}

/** The league's mode. Option A needs UnbelievaBoat set up (else it falls back to play money, as before). */
export async function marketModeOf(slug: string, league: typeof leagueBySlug = leagueBySlug): Promise<ModeInfo> {
  const lg = await league(slug);
  const own = (lg?.settings?.tickets || null) as TicketsSetting | null;
  if (own?.mode === "prize") {
    const guildId = lg ? discordOf(lg)?.guildId : null;
    return { mode: "prize", tickets: null, payout: guildId ? { guildId, field: own.field === "bank" ? "bank" : "cash" } : null };
  }
  const t = await ticketsConfig(slug, { league }).catch(() => null);
  return t ? { mode: "tickets", tickets: t, payout: t } : { mode: "play", tickets: null, payout: null };
}

/** Which books a change that moves money works in (a verified kickoff voids bets). Read once, and it throws when the league
 *  can't be read: marketModeOf alone takes that for play money. `league` is for tests. */
export async function booksOf(slug: string, league: typeof leagueBySlug = leagueBySlugStrict): Promise<{ tickets: boolean; prize: boolean }> {
  const lg = await league(slug);
  if (!lg) throw new Error("couldn't read the league");
  const read = async () => lg;
  return { tickets: Boolean(await ticketsConfig(slug, { strict: true, league: read })), prize: (await marketModeOf(slug, read)).mode === "prize" };
}

/** What one winning contract pays, and the name of the money, per mode. */
export const unitOf = (mode: MarketMode) => (mode === "play" ? 1 : 100);
export const currencyOf = (mode: MarketMode): "usd" | "tickets" | "chips" => (mode === "tickets" ? "tickets" : mode === "prize" ? "chips" : "usd");
