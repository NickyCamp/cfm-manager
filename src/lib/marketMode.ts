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
import { discordOf, leagueBySlug } from "@/lib/discord/links";
import { ticketsConfig, type TicketsConfig, type TicketsSetting } from "@/lib/tickets";

export type MarketMode = "tickets" | "prize" | "play";
export type ModeInfo =
  | { mode: "tickets"; tickets: TicketsConfig; payout: TicketsConfig }
  | { mode: "prize"; tickets: null; payout: TicketsConfig | null }
  | { mode: "play"; tickets: null; payout: null };

/** Option B's fresh balance per member per game week. */
export const PRIZE_START = 10_000;
/** Option B contracts pay 100 (same feel as Tickets). */
export const PRIZE_UNIT = 100;
/** Option B: the most one member can win in Tickets in one week. */
export const PRIZE_CAP = 15_000;
export const PRIZE_STEP = 500;

/** Profit needed for prize tier k (k × 500 Tickets): 1,000·k + 100·k² ("harder at the top", Nick 2026-12-06).
 *  +1,100 → 500 · +5,600 → 2,000 · +20,000 → 5,000 · +60,000 → 10,000 · +120,000 → 15,000. */
export const prizeThreshold = (k: number) => 1000 * k + 100 * k * k;
/** Tickets won for a week's profit (balance at the end − 10,000). No profit, no prize; never negative. */
export function prizeFor(profit: number): number {
  let k = 0;
  while ((k + 1) * PRIZE_STEP <= PRIZE_CAP && profit >= prizeThreshold(k + 1)) k++;
  return k * PRIZE_STEP;
}
/** The next tier up from a profit: what it pays and how much more profit it needs. */
export function nextPrize(profit: number): { tickets: number; need: number } | null {
  const now = prizeFor(profit);
  if (now >= PRIZE_CAP) return null;
  const k = now / PRIZE_STEP + 1;
  return { tickets: k * PRIZE_STEP, need: Math.max(0, prizeThreshold(k) - profit) };
}
export const PRIZE_TABLE = Array.from({ length: PRIZE_CAP / PRIZE_STEP }, (_, i) => ({ tickets: (i + 1) * PRIZE_STEP, profit: prizeThreshold(i + 1) }));

// ---------------------------------------------------------------- books
// A book is the int a league's pools/positions/trades/wallets are filed under (column "season").
//   play money: the season (2028) · Tickets: season*10+1 (20281) · Option B: one per game week,
//   (season*100 + week)*10 + 2 (Week 8 = week index 7 → 2028072) · Option B picks: season*10+3.
export const prizeBook = (season: number, week: number) => (season * 100 + week) * 10 + 2;
export const isPrizeBook = (b: number) => b > 999_999 && b % 10 === 2;
export const prizeBookWeek = (b: number) => Math.floor(b / 10) % 100;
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
export async function marketModeOf(slug: string): Promise<ModeInfo> {
  const lg = await leagueBySlug(slug);
  const own = (lg?.settings?.tickets || null) as TicketsSetting | null;
  if (own?.mode === "prize") {
    const guildId = lg ? discordOf(lg)?.guildId : null;
    return { mode: "prize", tickets: null, payout: guildId ? { guildId, field: own.field === "bank" ? "bank" : "cash" } : null };
  }
  const t = await ticketsConfig(slug).catch(() => null);
  return t ? { mode: "tickets", tickets: t, payout: t } : { mode: "play", tickets: null, payout: null };
}

/** What one winning contract pays, and the name of the money, per mode. */
export const unitOf = (mode: MarketMode) => (mode === "play" ? 1 : 100);
export const currencyOf = (mode: MarketMode): "usd" | "tickets" | "chips" => (mode === "tickets" ? "tickets" : mode === "prize" ? "chips" : "usd");
