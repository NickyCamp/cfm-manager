// Loads one game's wagers for /stakes (Nick, 2026-12-10): its game line and every player prop, in the league's
// current currency, open bets included. Past games work too: bets are never deleted, so any game of the current
// season can be looked up by team and week.
import { supabaseAdmin } from "@/lib/supabase/server";
import { allRows, memberNames } from "@/lib/marketStore";
import { stakeBets, summarizeStakes, type StakeBet, type StakesSummary } from "@/lib/league/gameStakes";
import type { TradeIn } from "@/lib/league/betBoard";
import { bookYear, isPrizeBook, isTicketsBook, marketModeOf, unitOf, currencyOf } from "@/lib/marketMode";
import { describer } from "@/lib/betBoardLoad";
import { floatersOf } from "@/lib/floaters";
import { leagueSettingsById } from "@/lib/leagueSettings";
import type { LeagueData } from "@/lib/league/types";

export type GameStake = StakeBet & { name: string; team: string; pick: string; where: string };
export type GameStakes = { currency: "chips" | "tickets" | "usd"; bets: GameStake[]; summary: StakesSummary };

export async function getGameStakes(a: { leagueId: string; slug: string; d: LeagueData; gameId: number }): Promise<GameStakes> {
  const g = a.d.games.find((x) => x.id === a.gameId);
  if (!g) throw new Error("that game isn't in this season's schedule");
  const mode = (await marketModeOf(a.slug)).mode;
  const admin = supabaseAdmin();
  const gid = a.gameId;
  // same market keys /voidbets uses: the game line, the props, and one prop market per player
  const onGame = `market_key.eq.game-${gid},market_key.eq.props-${gid},market_key.like.props-${gid}-*`;
  const rows = await allRows<{ id: number; season: number; user_id: string; market_key: string; outcome_id: string; side: "yes" | "no"; kind: "buy" | "sell" | "settle"; qty: number; amount: number; created_at: string }>((f, t) =>
    admin.from("market_trades").select("id, season, user_id, market_key, outcome_id, side, kind, qty, amount, created_at").eq("league_id", a.leagueId).or(onGame).order("id").range(f, t));
  // this league's current currency only (a league that switched modes keeps its old bets in other books), and
  // this season only (game ids can repeat across seasons)
  const inMode = (b: number) => (mode === "prize" ? isPrizeBook(b) : mode === "tickets" ? isTicketsBook(b) : b <= 9999);
  const trades: TradeIn[] = rows
    .filter((t) => inMode(Number(t.season)) && bookYear(Number(t.season)) === a.d.season.year)
    .map((t) => ({ id: Number(t.id), book: Number(t.season), user: t.user_id, market: t.market_key, outcome: t.outcome_id, side: t.side, kind: t.kind, qty: Number(t.qty), amount: Number(t.amount), at: t.created_at }));

  const voids = new Map<number, number>();
  const ids = trades.filter((t) => t.kind !== "settle").map((t) => t.id);
  for (let i = 0; i < ids.length; i += 500) {
    const { data } = await admin.from("market_trade_voids_live").select("trade_id, delta").in("trade_id", ids.slice(i, i + 500));
    for (const r of data || []) voids.set(Number(r.trade_id), Number(r.delta));
  }
  const bets = stakeBets(trades, voids, unitOf(mode), bookYear);
  const summary = summarizeStakes(bets, { away: g.away, home: g.home });

  // who: the member's name, and their team (site team, else the team whose Madden user is their EA gamertag; floaters tagged)
  const users = [...new Set(bets.map((b) => b.user))];
  const [names, mem, eas, floaters] = await Promise.all([
    memberNames(users),
    users.length ? admin.from("league_members").select("user_id, team_abbr").eq("league_id", a.leagueId).in("user_id", users) : Promise.resolve({ data: [] as { user_id: string; team_abbr: string | null }[] }),
    users.length ? admin.from("ea_connections").select("user_id, persona_name").in("user_id", users) : Promise.resolve({ data: [] as { user_id: string; persona_name: string | null }[] }),
    leagueSettingsById(a.leagueId).then((s) => new Set(Object.keys(floatersOf(s)))).catch(() => new Set<string>()),
  ]);
  const siteTeam = new Map((mem.data || []).map((r) => [r.user_id, r.team_abbr || ""]));
  const byTag = new Map(a.d.teams.filter((t) => t.user).map((t) => [t.user.toLowerCase(), t.abbr]));
  const tags = new Map<string, string[]>();
  for (const e of eas.data || []) tags.set(e.user_id, [...(tags.get(e.user_id) ?? []), String(e.persona_name || "").toLowerCase()]);
  const who = (u: string) => {
    const name = names.get(u) || "Member";
    const team = siteTeam.get(u) || byTag.get(name.toLowerCase()) || (tags.get(u) ?? []).map((t) => byTag.get(t)).find(Boolean) || (floaters.has(u) ? "Floater" : "");
    return { name, team };
  };
  const describe = describer(a.d);
  const out: GameStake[] = bets.map((b) => ({ ...b, ...who(b.user), ...describe(b) }));
  return { currency: currencyOf(mode), bets: out, summary };
}
