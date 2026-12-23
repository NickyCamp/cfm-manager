// #market-recap (Nick, 2026-12-07): one summary per finished game week, posted publicly in the Markets
// category: the longest shot that hit, the biggest win and bet, upsets that paid (and who cashed them), the
// week's top results and the most-bet game. Everyone sees who profited from which result, which is the
// league's best check on rigging; the trade log has every detail.
import { supabaseAdmin } from "@/lib/supabase/server";
import { weekTitle } from "@/lib/league/derive";
import { propLabelFromId } from "@/lib/league/props";
import type { MarketBook } from "@/lib/league/marketTypes";
import type { LeagueData } from "@/lib/league/types";
import { allRows, memberNames, outcomeResult } from "@/lib/marketStore";
import { prizeBook, prizeRulesOf, weekProtected, weekStartOf, type MarketMode } from "@/lib/marketMode";
import { prizeProfit } from "@/lib/prizeProfit";
import { weekTrades } from "@/lib/prizeTrades";
import type { Embed } from "@/lib/discord/api";

type T = { id: number; user_id: string; market_key: string; outcome_id: string; side: "yes" | "no"; kind: "buy" | "sell" | "settle"; qty: number; amount: number; price_before: number | null };

/** The book a week's game bets are in, per mode. */
const bookOfWeek = (mode: MarketMode, season: number, week: number) => (mode === "prize" ? prizeBook(season, week) : mode === "tickets" ? season * 10 + 1 : season);

/** Is every game of the week final (or forced/disconnected) and every bet on it settled? */
export async function weekReady(leagueId: string, d: LeagueData, mode: MarketMode, week: number) {
  const gs = d.games.filter((g) => g.stage === 1 && g.week === week && g.home && g.away);
  if (!gs.length || !gs.every((g) => g.final || g.forced || g.disconnect)) return false;
  const { count } = await supabaseAdmin().from("market_positions").select("user_id", { count: "exact", head: true })
    .eq("league_id", leagueId).eq("season", bookOfWeek(mode, d.season.year, week)).or(gameFilter(gs.map((g) => g.id)));
  return !count;
}
const gameFilter = (ids: number[]) => ids.flatMap((id) => [`market_key.eq.game-${id}`, `market_key.like.props-${id}-*`]).join(",");

/** The week's recap embed, or null when nobody bet on that week's games. */
export async function weekRecap(leagueId: string, d: LeagueData, mb: MarketBook, mode: MarketMode, week: number, siteUrl: string, db: ReturnType<typeof supabaseAdmin> = supabaseAdmin()): Promise<Embed | null> {
  const season = d.season.year;
  const gs = d.games.filter((g) => g.stage === 1 && g.week === week && g.home && g.away);
  if (!gs.length) return null;
  const book = bookOfWeek(mode, season, week);
  const trades = await allRows<T>((f, t) => db.from("market_trades").select("id, user_id, market_key, outcome_id, side, kind, qty, amount, price_before")
    .eq("league_id", leagueId).eq("season", book).or(gameFilter(gs.map((g) => g.id))).order("id").range(f, t), 50_000);
  if (!trades.some((t) => t.kind === "buy")) return null;
  // 500 ids at a time: a longer list is too long for one request, and a failed read would count voided bets (the caller tries again next sync)
  const voided = new Set<number>();
  for (let i = 0; i < trades.length; i += 500) {
    const { data: vd, error } = await db.from("market_trade_voids").select("trade_id").in("trade_id", trades.slice(i, i + 500).map((t) => t.id));
    if (error) throw new Error(`recap voids: ${error.message}`);
    for (const v of vd || []) voided.add(Number(v.trade_id));
  }
  const unit = mode === "play" ? 1 : 100;
  const money = (n: number) => (mode === "prize" ? `${Math.round(n).toLocaleString("en-US")} chips` : mode === "tickets" ? `${Math.round(n).toLocaleString("en-US")} Tickets` : `$${n.toLocaleString("en-US", { maximumFractionDigits: 0 })}`);
  const pct = (p: number) => `${Math.round(p * 100)}%`;
  const teams = new Map(d.teams.map((t) => [t.id, t]));
  const gameOf = new Map(gs.map((g) => [g.id, g]));
  const gid = (k: string) => Number(/^(?:game|props)-(\d+)/.exec(k)?.[1] || 0);
  const score = (id: number) => { const g = gameOf.get(id)!; return `${teams.get(g.away)?.abbr} ${g.as}-${g.hs} ${teams.get(g.home)?.abbr}`; };
  const outcomeLabel = (k: string, o: string, side: string) => {
    if (k.startsWith("game-")) { const t = teams.get(Number(o)); return side === "yes" ? `${t?.abbr ?? "?"} to win` : `${t?.abbr ?? "?"} not to win`; }
    const m = mb.markets.find((x) => x.key === k)?.outcomes.find((x) => x.id === o);
    const base = m?.label ?? propLabelFromId(d, o) ?? o;
    return side === "yes" ? base : `No: ${base}`;
  };

  // positions: buys, sells and settlements per member/line/side
  type Pos = { user: string; key: string; o: string; side: string; buyQty: number; buyAmt: number; sold: number; paid: number; settledQty: number; firstPrice: number | null };
  const pos = new Map<string, Pos>();
  for (const t of trades) {
    if (voided.has(Number(t.id))) continue;
    const k = `${t.user_id}|${t.market_key}|${t.outcome_id}|${t.side}`;
    const p = pos.get(k) || { user: t.user_id, key: t.market_key, o: t.outcome_id, side: t.side, buyQty: 0, buyAmt: 0, sold: 0, paid: 0, settledQty: 0, firstPrice: null };
    if (t.kind === "buy") { p.buyQty += Number(t.qty); p.buyAmt += Number(t.amount); if (p.firstPrice == null && t.price_before != null) p.firstPrice = t.side === "yes" ? Number(t.price_before) : 1 - Number(t.price_before); }
    else if (t.kind === "sell") p.sold += Number(t.amount);
    else { p.paid += Number(t.amount); p.settledQty += Number(t.qty); }
    pos.set(k, p);
  }
  const list = [...pos.values()].filter((p) => p.buyQty > 0);
  const net = (p: Pos) => p.paid + p.sold - p.buyAmt;
  const avg = (p: Pos) => p.buyAmt / (p.buyQty * unit);
  const winners = list.filter((p) => p.paid > 0 && p.settledQty > 0 && outcomeResult(d, mb, p.key, p.o) !== "void");
  const names = await memberNames([...new Set(list.map((p) => p.user))], db).catch(() => new Map<string, string>());
  const who = (u: string) => names.get(u) || "Someone";
  const minStake = mode === "play" ? 1 : 100;

  const fields: Embed["fields"] = [];
  const long = winners.filter((p) => p.buyAmt >= minStake).sort((a, b) => avg(a) - avg(b))[0];
  if (long) fields.push({ name: "🎯 Longest shot that hit", value: `**${who(long.user)}**: ${outcomeLabel(long.key, long.o, long.side)} at **${pct(avg(long))}** (${score(gid(long.key))})\n${money(long.buyAmt)} → ${money(long.paid)}`, inline: false });
  const big = [...winners].sort((a, b) => net(b) - net(a))[0];
  if (big && big !== long) fields.push({ name: "💰 Biggest win", value: `**${who(big.user)}**: +${money(net(big))} on ${outcomeLabel(big.key, big.o, big.side)} (${pct(avg(big))})`, inline: false });
  const whale = [...list].sort((a, b) => b.buyAmt - a.buyAmt)[0];
  if (whale) {
    const r = outcomeResult(d, mb, whale.key, whale.o);
    const res = r === "void" ? "void, stake back" : (r === "won") === (whale.side === "yes") ? `won ${money(whale.paid)}` : "lost";
    fields.push({ name: "🐋 Biggest bet", value: `**${who(whale.user)}**: ${money(whale.buyAmt)} on ${outcomeLabel(whale.key, whale.o, whale.side)}: ${res}`, inline: false });
  }

  // upsets: the winner was 35% or less before kickoff (last snapshot, else the first bet's price); who cashed
  const { data: snaps } = await db.from("market_line_snapshots").select("market_key, outcome_id, shown_p").eq("league_id", leagueId).eq("season", season).in("market_key", gs.map((g) => `game-${g.id}`));
  const pre = new Map((snaps || []).map((s) => [`${s.market_key}|${s.outcome_id}`, Number(s.shown_p)]));
  const upsets: string[] = [];
  for (const g of gs) {
    if (!g.final || g.forced || g.disconnect || g.hs === g.as) continue;
    const win = g.hs > g.as ? g.home : g.away;
    const key = `game-${g.id}`;
    const p = pre.get(`${key}|${win}`) ?? list.find((x) => x.key === key && x.o === String(win) && x.side === "yes")?.firstPrice ?? null;
    if (p == null || p > 0.35) continue;
    const cashed = winners.filter((x) => x.key === key).sort((a, b) => net(b) - net(a));
    const t = teams.get(win);
    upsets.push(`**${score(g.id)}**: ${t?.abbr} was ${pct(p)}${t?.user ? ` (${t.user})` : ""}. ${cashed.length ? `Cashed: ${cashed.slice(0, 4).map((x) => `${who(x.user)} +${money(net(x))}`).join(", ")}${cashed.length > 4 ? ` and ${cashed.length - 4} more` : ""}` : "Nobody had it."}`);
  }
  if (upsets.length) fields.push({ name: "💥 Upsets", value: upsets.slice(0, 6).join("\n").slice(0, 1024), inline: false });

  // the week's best results
  const byUser = new Map<string, number>();
  for (const p of list) byUser.set(p.user, (byUser.get(p.user) || 0) + net(p));
  if (mode === "prize") {
    const [{ data: wallets }, { data: lg }, { data: prizes }] = await Promise.all([
      db.from("market_wallets").select("user_id, cash").eq("league_id", leagueId).eq("season", book),
      db.from("leagues").select("prizeWeekStart:settings->prizeWeekStart, prizeRules:settings->prizeRules, prizeWeekProtect:settings->prizeWeekProtect").eq("id", leagueId).maybeSingle(),
      db.from("market_ledger").select("user_id, amount").eq("league_id", leagueId).like("market_key", `prize-${book}%`),
    ]);
    const settings = (lg || {}) as Record<string, unknown>;
    const start = weekStartOf(settings, book, prizeRulesOf(settings));
    const prize = new Map<string, number>();
    for (const r of prizes || []) prize.set(r.user_id, (prize.get(r.user_id) || 0) + Number(r.amount));
    const history = weekProtected(settings, book) ? await weekTrades(leagueId, book, db) : null;
    const top = (wallets || []).map((w) => ({ user: w.user_id, profit: history ? prizeProfit(history.trades.get(w.user_id) || [], history.voids, start) : Math.round(Number(w.cash) - start) })).filter((x) => x.profit > 0).sort((a, b) => b.profit - a.profit).slice(0, 3);
    if (top.length) {
      const nm = await memberNames(top.map((x) => x.user), db).catch(() => names);
      fields.push({ name: "🏆 Top weeks", value: top.map((x, i) => `${["🥇", "🥈", "🥉"][i]} **${nm.get(x.user) || who(x.user)}** +${money(x.profit)} → **${(prize.get(x.user) || 0).toLocaleString("en-US")} Tickets**`).join("\n"), inline: false });
    }
  } else {
    const top = [...byUser.entries()].filter(([, n]) => n > 0).sort((a, b) => b[1] - a[1]).slice(0, 3);
    if (top.length) fields.push({ name: "🏆 Top weeks", value: top.map(([u, n], i) => `${["🥇", "🥈", "🥉"][i]} **${who(u)}** +${money(n)}`).join("\n"), inline: false });
  }

  // most-bet game and totals
  const vol = new Map<number, number>();
  for (const p of list) vol.set(gid(p.key), (vol.get(gid(p.key)) || 0) + p.buyAmt);
  const hot = [...vol.entries()].sort((a, b) => b[1] - a[1])[0];
  if (hot) fields.push({ name: "🔥 Most-bet game", value: `${score(hot[0])}: ${money(hot[1])} bet`, inline: true });
  const total = list.reduce((a, p) => a + p.buyAmt, 0);
  fields.push({ name: "📊 The week", value: `${list.length.toLocaleString("en-US")} bets by ${byUser.size} member${byUser.size === 1 ? "" : "s"} · ${money(total)} wagered`, inline: true });

  return {
    title: `📰 ${season} ${weekTitle(d, 1, week)} recap`, url: `${siteUrl}/markets/activity`, color: 0x7c3aed,
    description: `How the week's bets went. Every bet, cancel and void is in the trade log.`,
    fields: fields.slice(0, 25),
    footer: { text: "Posted when every game of the week is final and settled · admins can void bets with /voidbets" },
  };
}
