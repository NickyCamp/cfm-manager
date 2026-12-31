// Betting from Discord (Nick, 2026-11-13): every bet line in the Markets channels has
// Yes / No buttons (custom_id "mk|<market>|<outcome>|<side>").
// Since 2026-11-14 a tap first answers privately with the LIVE price (the channel messages can
// lag a bet or two behind the site) and what each amount buys, with quick-amount buttons
// ("mkq|…|<amount>") and "Other amount…" ("mko|…"), which opens the amount box ("mkb|…").
// The tap also refreshes the message it came from. Bets are always filled at the live price.
import { leagueForGuild } from "./links";
import { executePick, executeTrade, type TradeResult } from "@/lib/marketTrade";
import { bookForMarket, marketModeOf, PRIZE_UNIT, prizeBookWeek, prizeRulesOf, rulesForBook, weekStartOf } from "@/lib/marketMode";
import { ladderGroup } from "@/lib/league/marketTypes";
import { weekTitle } from "@/lib/league/derive";
import { userForDiscord } from "@/lib/tickets";
import type { Interaction } from "./handlers";
import type { Embed } from "./api";
import { supabaseAdmin } from "@/lib/supabase/server";
import { getLeagueData } from "@/lib/league/load";
import { awardWho, marketBook, searchAwardPlayers, withAwardPlayers } from "@/lib/league/markets";
import { betThisWeek, closeTimeOf, economyOf, fmtET, KICKOFF_UNREAD, liveQuote, prizeStakes, readBetCaps, ticketsAvailable, weekStartedAt } from "@/lib/marketStore";
import { discordOfUser } from "@/lib/tickets";
import { bookKey } from "@/lib/tickets";
import { payoutButton } from "./payouts";
import { dataBehind, liveWeek } from "@/lib/eaLive";
import { isLeagueAdmin, notAdmin } from "./admin";

export type ComponentInteraction = Interaction & {
  data?: { custom_id?: string; values?: string[]; components?: { components?: { custom_id: string; value: string }[] }[] };
  message?: { content?: string; embeds?: Embed[]; components?: { components?: { custom_id?: string; options?: { label: string; value: string }[] }[] }[] };
};

export type BetReply = { content: string; components?: unknown[] };
/** A "Bet placed" reply with a button to undo it (Nick, 2026-11-14). The reply is private, so only the
 *  bettor sees the button; it cancels (game/prop bets) or cashes out (futures) just the contracts this
 *  bet bought ("mkc|market|outcome|side|qty"). */
function placed(text: string, market: string, outcome: string, side: string, qty: number): BetReply {
  const fut = !/^(game|props)-/.test(market);
  return { content: `${text}\n-# This message disappears when you leave the channel. To ${fut ? "cash out" : "cancel"} later, tap 🎟️ My bets in the channel or use /bets.`, components: [{ type: 1, components: [{ type: 2, style: 4, label: fut ? "Cash out this bet" : "Cancel this bet", custom_id: `mkc|${market}|${outcome}|${side}|${qty}`.slice(0, 100) }] }] };
}

type OkTrade = Extract<TradeResult, { ok: true }>;
/** An amount in the trade's own money: Tickets (Option A), chips (Option B) or dollars (play money). */
const fmtR = (r: OkTrade, n: number) => (r.currency === "tickets" ? `${Math.round(n).toLocaleString("en-US")} Tickets` : r.currency === "chips" ? `${Math.round(n).toLocaleString("en-US")} chips` : `$${n.toFixed(2)}`);
const warned = (r: OkTrade) => (r.warning ? `\n⚠️ ${r.warning}` : "");
/** The "Bet placed" text, the same for every way of betting from Discord. */
function placedText(r: OkTrade, side: "yes" | "no", asked?: number) {
  const week = r.weekLabel ? ` from your ${r.weekLabel} balance` : "";
  return `✅ Bet placed: ${r.qty} **${side === "yes" ? "Yes" : "No"}** · ${r.outcomeLabel} for **${fmtR(r, r.amount)}**${week} (avg ${Math.round((r.amount / r.qty / r.unit) * 100)}%). Pays **${fmtR(r, r.qty * r.unit)}** if right, locked in (the house keeps a cut of the profit). The price moved ${Math.round(r.before * 100)}% → ${Math.round(r.after * 100)}%.${asked != null && asked - r.amount >= 1 ? `\n-# Bets buy whole contracts, so ${Math.round(asked - r.amount).toLocaleString("en-US")} of the ${Math.round(asked).toLocaleString("en-US")} wasn't needed and wasn't spent.` : ""}${warned(r)}`;
}

/** "1000", "1,000", "1k", "2.5k", "1m" → Tickets; anything else (negative, words) → NaN. */
export function parseAmount(raw: string): number {
  const m = /^\s*(\d{1,3}(?:,\d{3})+|\d+(?:\.\d+)?)\s*([km])?\s*$/i.exec(raw);
  if (!m) return NaN;
  const n = Number(m[1].replace(/,/g, "")) * (m[2]?.toLowerCase() === "k" ? 1_000 : m[2]?.toLowerCase() === "m" ? 1_000_000 : 1);
  return Math.floor(n);
}

/** The amount box Discord shows when a Yes/No button is tapped (must answer within 3 seconds, so no lookups). */
export function betModal(i: ComponentInteraction) {
  const [, market, outcome, side, team] = String(i.data?.custom_id || "").split("|");
  const what = (i.message?.content || "").match(/\*\*(.+?)\*\*/)?.[1] || "this line";
  const title = (team ? `${team} to win` : `${side === "no" ? "No" : "Yes"} · ${what}`).slice(0, 45);
  return {
    type: 9,
    data: {
      custom_id: `mkb|${market}|${outcome}|${side}`.slice(0, 100),
      title,
      components: [{ type: 1, components: [{ type: 4, custom_id: "amount", style: 1, label: "How much to bet", placeholder: "e.g. 1000 or 2.5k", required: true, min_length: 1, max_length: 9 }] }],
    },
  };
}

/** Places the bet from the amount box. Returns the private reply text. */
export async function placeFromModal(i: ComponentInteraction): Promise<string | BetReply> {
  const [, market, outcome, sideRaw] = String(i.data?.custom_id || "").split("|");
  const side = sideRaw === "no" ? "no" : "yes";
  const raw = i.data?.components?.[0]?.components?.find((c) => c.custom_id === "amount")?.value || "";
  const amount = parseAmount(raw);
  if (!(amount > 0)) return "Enter an amount, e.g. 1000 or 2.5k.";
  if (!i.guild_id) return "Bet from the league's Discord server.";
  const lg = await leagueForGuild(i.guild_id);
  if (!lg) return "This server isn't linked to a league (/link).";
  const discordId = i.member?.user.id || i.user?.id || "";
  const userId = discordId ? await userForDiscord(discordId) : null;
  if (!userId) return "Link your Discord to your CFM Manager account first: run /connect and open the link it gives you.";
  // The game-winner message's "Yes" button carries the team as the outcome.
  const r = await executeTrade({ slug: lg.slug, leagueId: lg.id, userId, market, outcome, side, kind: "buy", amount });
  if (!r.ok) return r.error;
  return placed(placedText(r, side, amount), market, outcome, side, r.qty);
}

/** "Cancel #n" / "Cash out #n" from /bets (custom_id "mkc|<market>|<outcome>|<side>") sells the whole position;
 *  "Cancel this bet" on a bet confirmation adds "|<qty>" and sells just those contracts. */
export async function cancelFromButton(i: ComponentInteraction): Promise<string> {
  const [, market, outcome, sideRaw, qtyRaw] = String(i.data?.custom_id || "").split("|");
  const side = sideRaw === "no" ? "no" : "yes";
  const only = Number(qtyRaw) > 0 ? Math.floor(Number(qtyRaw)) : 0; // "Cancel this bet": just that bet's contracts
  if (!i.guild_id) return "Cancel from the league's Discord server.";
  const lg = await leagueForGuild(i.guild_id);
  if (!lg) return "This server isn't linked to a league (/link).";
  const discordId = i.member?.user.id || i.user?.id || "";
  const userId = discordId ? await userForDiscord(discordId) : null;
  if (!userId) return "Link your Discord to your CFM Manager account first: run /connect.";
  const d = await getLeagueData(lg.slug);
  if (!d) return "No league data yet.";
  const mi = await marketModeOf(lg.slug);
  const book = bookForMarket(mi.mode, d, market);
  if (book == null) return "That bet isn't open any more.";
  const { data } = await supabaseAdmin().from("market_positions").select("qty").eq("league_id", lg.id).eq("season", book)
    .eq("user_id", userId).eq("market_key", market).eq("outcome_id", outcome).eq("side", side).maybeSingle();
  if (!data) return "That bet isn't open any more.";
  const held = Math.floor(Number(data.qty));
  const r = await executeTrade({ slug: lg.slug, leagueId: lg.id, userId, market, outcome, side, kind: "sell", qty: only ? Math.min(only, held) : held });
  if (!r.ok) return r.error;
  return `${r.cashout ? "💵 Cashed out" : "↩️ Cancelled"} ${r.qty} **${side === "yes" ? "Yes" : "No"}** · ${r.outcomeLabel}: **${fmtR(r, r.amount)}** back${r.weekLabel ? ` to your ${r.weekLabel} balance` : ""}.${warned(r)}`;
}

/** Applied / Undo on a #previous-week-payouts card: the server's admin role only. */
export async function payoutFromButton(i: ComponentInteraction) {
  if (!(await isLeagueAdmin(i))) return { type: 4, data: { content: notAdmin(i), flags: 1 << 6 } };
  const lg = i.guild_id ? await leagueForGuild(i.guild_id) : null;
  if (!lg) return { type: 4, data: { content: "This server isn't linked to a league.", flags: 1 << 6 } };
  const who = i.member?.user;
  const cid = String(i.data?.custom_id || "");
  const cfg = /^mp[uxr]\|/.test(cid) ? null : (await marketModeOf(lg.slug)).payout; // these never send
  return payoutButton(lg.id, cid, who?.global_name || who?.username || "Admin", i.message?.embeds || [], cfg, { adminId: who?.id, channelId: i.channel_id });
}

// ---------------------------------------------------------------- #futures pickers (Nick, 2026-11-14)

/** A team/player picked from a #futures menu ("mksel|<market>…"): opens the same amount box as a Yes button. */
export function selectModal(i: ComponentInteraction) {
  const market = String(i.data?.custom_id || "").split("|")[1];
  const outcome = i.data?.values?.[0] || "";
  const label = i.message?.components?.flatMap((r) => r.components || []).flatMap((c) => c.options || []).find((o) => o.value === outcome)?.label || "";
  return betModal({ ...i, data: { ...i.data, custom_id: `mk|${market}|${outcome}|yes|${label}`.slice(0, 100) } } as ComponentInteraction);
}

/** "Any other player…" on an award ("mkany|<market>"): asks for a name and an amount. */
export function anyPlayerModal(i: ComponentInteraction) {
  const market = String(i.data?.custom_id || "").split("|")[1];
  const title = (i.message?.content || "").match(/\*\*(.+?)\*\*/)?.[1] || "this award";
  return {
    type: 9,
    data: {
      custom_id: `mkp|${market}`,
      title: clip(`Any player · ${title}`, 45),
      components: [
        { type: 1, components: [{ type: 4, custom_id: "player", style: 1, label: "Player (first and last name)", placeholder: "e.g. Josh Allen", required: true, min_length: 2, max_length: 60 }] },
        { type: 1, components: [{ type: 4, custom_id: "amount", style: 1, label: "How much to bet", placeholder: "e.g. 1000 or 2.5k", required: true, min_length: 1, max_length: 9 }] },
      ],
    },
  };
}
const clip = (t: string, n: number) => (t.length > n ? `${t.slice(0, n - 1)}…` : t);

/** Places an "Any other player" award bet. Returns the private reply text. */
export async function placeAnyPlayer(i: ComponentInteraction): Promise<string | BetReply> {
  const market = String(i.data?.custom_id || "").split("|")[1];
  const field = (id: string) => i.data?.components?.flatMap((r) => r.components || []).find((c) => c.custom_id === id)?.value || "";
  const name = field("player").trim();
  const amount = parseAmount(field("amount"));
  if (!(amount > 0)) return "Enter an amount, e.g. 1000 or 2.5k.";
  if (!i.guild_id) return "Bet from the league's Discord server.";
  const lg = await leagueForGuild(i.guild_id);
  if (!lg) return "This server isn't linked to a league (/link).";
  const discordId = i.member?.user.id || i.user?.id || "";
  const userId = discordId ? await userForDiscord(discordId) : null;
  if (!userId) return "Link your Discord to your CFM Manager account first: run /connect and open the link it gives you.";
  const d = await getLeagueData(lg.slug);
  if (!d) return "No league data yet.";
  const found = searchAwardPlayers(d, market, name, 6);
  if (!found.length) return `No eligible player matches "${name}" for this award (it needs ${awardWho(d, market)}).`;
  const full = (p: (typeof found)[number]) => `${p.first} ${p.last}`.toLowerCase();
  const exact = found.filter((p) => full(p) === name.toLowerCase());
  const pick = exact.length === 1 ? exact[0] : found.length === 1 ? found[0] : null;
  if (!pick) {
    const teams = new Map(d.teams.map((t) => [t.id, t.abbr]));
    return `More than one player matches "${name}". Try again with the full name:\n${found.map((p) => `• ${p.first} ${p.last} (${p.pos}, ${teams.get(p.team) ?? "FA"})`).join("\n")}`;
  }
  const r = await executeTrade({ slug: lg.slug, leagueId: lg.id, userId, market, outcome: String(pick.id), side: "yes", kind: "buy", amount });
  if (!r.ok) return r.error;
  return placed(`✅ Bet placed: ${r.qty} **Yes** · ${r.outcomeLabel} for **${fmtR(r, r.amount)}**. Pays **${fmtR(r, r.qty * r.unit)}** if he wins it. The price moved ${Math.round(r.before * 100)}% → ${Math.round(r.after * 100)}%.${warned(r)}`, market, String(pick.id), "yes", r.qty);
}

// ---------------------------------------------------------------- live quote step (Nick, 2026-11-14)

/** What was tapped: a Yes/No button ("mk|market|outcome|side[|team]") or a #futures menu pick ("mksel|market…"). */
function tapped(i: ComponentInteraction) {
  const cid = String(i.data?.custom_id || "");
  const comps = i.message?.components?.flatMap((r) => r.components || []) || [];
  if (cid.startsWith("mksel|")) {
    const market = cid.split("|")[1];
    const outcome = i.data?.values?.[0] || "";
    const opt = comps.flatMap((c) => c.options || []).find((o) => o.value === outcome) as { label: string; value: string; description?: string } | undefined;
    return { market, outcome, side: "yes" as const, team: opt?.label || "", shown: Number(/(\d+)%/.exec(opt?.description || "")?.[1] ?? NaN) };
  }
  const [, market, outcome, sideRaw, team] = cid.split("|");
  const label = (comps.find((c) => c.custom_id === cid) as { label?: string } | undefined)?.label || "";
  return { market, outcome, side: (sideRaw === "no" ? "no" : "yes") as "yes" | "no", team: team || "", shown: Number(/(\d+)%\s*$/.exec(label)?.[1] ?? NaN) };
}

const short = (n: number) => (n >= 1000 && n % 1000 === 0 ? `${n / 1000}k` : n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n));

/** The private reply to a bet tap: live price, what each amount buys, quick-amount buttons. Also refreshes the tapped message. */
export async function quoteReply(i: ComponentInteraction): Promise<{ content: string; components?: unknown[] }> {
  const t = tapped(i);
  if (!i.guild_id) return { content: "Bet from the league's Discord server." };
  const lg = await leagueForGuild(i.guild_id);
  if (!lg) return { content: "This server isn't linked to a league (/link)." };
  const discordId = i.member?.user.id || i.user?.id || "";
  const userId = discordId ? await userForDiscord(discordId) : null;
  if (!userId) return { content: "Link your Discord to your CFM Manager account first: run /connect and open the link it gives you." };
  const d = await getLeagueData(lg.slug);
  if (!d) return { content: "No league data yet." };
  const mi = await marketModeOf(lg.slug);
  const cfg = mi.tickets;
  const tickets = Boolean(cfg);
  const prize = mi.mode === "prize";
  const raw = withAwardPlayers(marketBook(d), d, [[t.market, t.outcome]]);
  const m = raw.markets.find((x) => x.key === t.market);
  const o = m?.outcomes.find((x) => x.id === t.outcome);
  if (!m || !o) return { content: "That bet isn't on the board any more. The channel has been refreshed." };
  if (m.settled || m.closed || o.state !== "open") return { content: "Betting on this has closed. The channel has been refreshed." };
  if (m.gameId) {
    const g = d.games.find((x) => x.id === m.gameId);
    if (g?.final) return { content: "That game has been played, so betting is closed. The channel has been refreshed." };
    let close: Awaited<ReturnType<typeof closeTimeOf>>;
    try { close = await closeTimeOf(lg.id, d.season.year, m.gameId); }
    catch (e) { console.error("kickoff read", lg.id, (e as Error).message); return { content: KICKOFF_UNREAD }; }
    if (close && Date.parse(close.closeAt) <= Date.now()) return { content: `Betting on this game closed at kickoff (${fmtET(close.closeAt)}). The channel has been refreshed.` };
  } else {
    // season-long markets pause while EA has a result the last sync doesn't (the bet itself checks again, fresh)
    const live = await liveWeek(lg.slug).catch(() => null);
    if (live && dataBehind(lg.slug, live, d)) return { content: "⏸️ A game has been played since the last sync, so season-long bets are paused while the prices update. Try again in a few minutes." };
  }
  // Option B: season-long markets are picks (no stake): show the odds and a Pick button
  if (prize && !m.gameId) {
    const pct0 = Math.round(o.p * 100);
    return {
      content: `**${t.team || o.label}** (${m.title}) is **${pct0}%** right now.\nIn this league season-long markets are **picks**: no balance needed. Your pick is recorded with these odds and the time; rewards for picks are decided later. You can change your pick any time before the market closes (the latest one counts).`,
      components: [{ type: 1, components: [{ type: 2, style: 3, label: `Pick ${clip(t.team || o.label, 60)} (${pct0}%)`, custom_id: `mkpk|${t.market}|${t.outcome}`.slice(0, 100) }] }],
    };
  }
  const capsRead = prize ? null : await readBetCaps(lg.id, tickets);
  const caps = capsRead?.caps ?? { perBet: null, perUserWeek: null };
  // Option B limits (/prizerules): min per bet, max per player prop and per game, counting what's already on it
  const prBook = prize ? bookForMarket(mi.mode, d, t.market) ?? 0 : 0;
  const pr = prize ? rulesForBook(prizeRulesOf(lg.settings), prBook) : null;
  let room: number | null = null, roomWhy = "";
  if (pr && m.gameId) {
    const st = await prizeStakes(lg.id, prBook, userId, m.gameId).catch(() => null);
    if (st) {
      if (pr.perGame) { room = Math.max(0, pr.perGame - st.game); roomWhy = `max ${short(pr.perGame)} per game`; }
      const grp = t.market.startsWith("props-") ? ladderGroup(t.market, t.outcome) ?? t.outcome : null;
      if (grp != null && pr.perProp) {
        const left = Math.max(0, pr.perProp - (st.props.get(grp) || 0));
        if (room == null || left < room) { room = left; roomWhy = `max ${short(pr.perProp)} per player prop`; }
      }
    }
  }
  const cap = caps.perBet ?? (pr ? (t.market.startsWith("props-") ? pr.perProp || 1000 : pr.perGame || 2500) : tickets ? 5000 : 100);
  const amounts = [...new Set((pr ? (cap <= 1000 ? [100, 250, 500, 1000] : [250, 500, 1000, 2500]) : tickets ? [500, 1000, 2500, 5000] : [5, 10, 25, 50]).filter((n) => n < cap && (!pr?.minBet || n >= pr.minBet)).concat(cap))].slice(-4);
  // only a quote: what can't be read here is said, and the bet itself checks again
  let weekLeft: number | null = null, weekUnread = false;
  if (!prize && caps.perUserWeek != null) {
    try {
      weekLeft = Math.max(0, caps.perUserWeek - await betThisWeek(lg.id, userId, await weekStartedAt(lg.id, `${d.season.year}:${d.season.stage}:${d.season.week}`)));
    } catch (e) { console.error("quote: bet this week", lg.id, (e as Error).message); weekUnread = true; }
  }
  const extend = (ids: string[]) => withAwardPlayers(marketBook(d), d, ids.map((id) => [t.market, id] as [string, string])).markets.find((x) => x.key === t.market);
  const eco = await economyOf(lg.id);
  const book = bookForMarket(mi.mode, d, t.market) ?? bookKey(d.season.year, tickets);
  const q = await liveQuote(lg.id, book, m, t.outcome, t.side, amounts, tickets, extend, eco, prize ? PRIZE_UNIT : undefined);
  let free: number | null = null;
  if (cfg) { const disc = await discordOfUser(userId).catch(() => null); free = await ticketsAvailable(lg.id, userId, cfg, disc?.id || discordId).then((b) => b.available, () => null); }
  if (prize) {
    const { data: w } = await supabaseAdmin().from("market_wallets").select("cash").eq("league_id", lg.id).eq("season", book).eq("user_id", userId).maybeSingle();
    free = Math.floor(w ? Number(w.cash) : weekStartOf(lg.settings, book));
  }
  const weekName = prize ? weekTitle(d, 1, prizeBookWeek(book)) : "";
  const money = (n: number) => (tickets ? `${Math.round(n).toLocaleString("en-US")} Tickets` : prize ? `${Math.round(n).toLocaleString("en-US")} chips` : `$${n.toLocaleString("en-US")}`);
  const pct = (p: number) => `${Math.round(p * 100)}%`;
  const what = t.team ? `${t.team} to win` : `${t.side === "yes" ? "Yes" : "No"} · ${o.label}`;
  const now = Math.round(q.price * 100);
  const lines = [
    `**${what}** (${m.title}) is **${pct(q.price)}** right now.`,
    Number.isFinite(t.shown) && Math.abs(t.shown - now) >= 3 ? `⚠️ The button showed ${t.shown}%: someone bet since that message was last updated. You'd get the live price.` : "",
    ...q.buys.map((b) => `• **${money(b.amount)}** buys about **${b.qty.toLocaleString("en-US")}**, pays **${money(b.keep)}** if right${eco.cut > 0 ? " after the house cut" : ""} (price → ${pct(b.after)})`),
    q.price < eco.floor ? `-# Long shot: bets here are priced at the ${Math.round(eco.floor * 100)}% minimum.` : "",
    free != null ? (prize ? `You have **${money(free)}** left in your **${weekName}** balance (everyone gets ${money(weekStartOf(lg.settings, book))} this game week; profit turns into a Ticket prize).` : `You have **${money(free)}** free to bet.`) : "",
    weekLeft != null ? `You can bet **${money(weekLeft)}** more this week (cap ${money(caps.perUserWeek!)} per week).` : "",
    weekUnread ? "⚠️ Couldn't check what you've bet this week just now." : "",
    capsRead?.error ? "⚠️ Couldn't read the league's bet limits just now: the ones shown are the standard ones." : "",
    room != null ? `You can bet **${money(room)}** more on this (${roomWhy}${pr?.minBet ? `; min ${short(pr.minBet)} a bet` : ""}).` : "",
    `-# Prices move with every bet: you get the price at the moment you tap.${caps.perBet != null ? ` Max ${money(caps.perBet)} per bet.` : ""}`,
  ].filter(Boolean);
  const buttons = q.buys.map((b) => ({ type: 2, style: 1, label: `Bet ${short(b.amount)}`, custom_id: `mkq|${t.market}|${t.outcome}|${t.side}|${b.amount}`.slice(0, 100), disabled: (free != null && b.amount > free) || (weekLeft != null && b.amount > weekLeft) || (room != null && b.amount > room) || b.qty < 1 }));
  buttons.push({ type: 2, style: 2, label: "Other amount…", custom_id: `mko|${t.market}|${t.outcome}|${t.side}|${t.team}`.slice(0, 100), disabled: false });
  return { content: lines.join("\n"), components: [{ type: 1, components: buttons }] };
}

/** A quick-amount button on the quote ("mkq|market|outcome|side|amount"): places the bet. */
export async function placeQuick(i: ComponentInteraction): Promise<string | BetReply> {
  const [, market, outcome, sideRaw, amt] = String(i.data?.custom_id || "").split("|");
  const side = sideRaw === "no" ? "no" : "yes";
  const amount = Number(amt);
  if (!(amount > 0) || !i.guild_id) return "That button isn't valid any more.";
  const lg = await leagueForGuild(i.guild_id);
  if (!lg) return "This server isn't linked to a league (/link).";
  const discordId = i.member?.user.id || i.user?.id || "";
  const userId = discordId ? await userForDiscord(discordId) : null;
  if (!userId) return "Link your Discord to your CFM Manager account first: run /connect.";
  const r = await executeTrade({ slug: lg.slug, leagueId: lg.id, userId, market, outcome, side, kind: "buy", amount });
  if (!r.ok) return r.error;
  return placed(placedText(r, side, amount), market, outcome, side, r.qty);
}

/** "Other amount…" on the quote ("mko|market|outcome|side|team"): the amount box. */
export function otherAmountModal(i: ComponentInteraction) {
  const [, market, outcome, side, team] = String(i.data?.custom_id || "").split("|");
  const what = ((i.message?.content || "").match(/\*\*(.+?)\*\*/)?.[1] || "").replace(/^(Yes|No) · /, "");
  return betModal({ ...i, data: { ...i.data, custom_id: `mk|${market}|${outcome}|${side}|${team || ""}` }, message: { content: what ? `**${what}**` : "" } } as ComponentInteraction);
}

// ---------------------------------------------------------------- Option B picks (Nick, 2026-12-06)

/** "Pick …" on a season-long market's quote ("mkpk|market|outcome"): records the pick with the live odds. */
export async function pickFromButton(i: ComponentInteraction): Promise<string> {
  const [, market, outcome] = String(i.data?.custom_id || "").split("|");
  return pickFor(i, market, outcome);
}
async function pickFor(i: ComponentInteraction, market: string, outcome: string): Promise<string> {
  if (!i.guild_id) return "Pick from the league's Discord server.";
  const lg = await leagueForGuild(i.guild_id);
  if (!lg) return "This server isn't linked to a league (/link).";
  const discordId = i.member?.user.id || i.user?.id || "";
  const userId = discordId ? await userForDiscord(discordId) : null;
  if (!userId) return "Link your Discord to your CFM Manager account first: run /connect and open the link it gives you.";
  const r = await executePick({ slug: lg.slug, leagueId: lg.id, userId, market, outcome });
  if (!r.ok) return r.error;
  return `🔮 Picked **${r.label}** · ${r.title} at **${Math.round(r.price * 100)}%**${r.replaced ? " (replaces your earlier pick)" : ""}. Recorded with the time; rewards for picks are decided later.`;
}
/** "Any other player…" on an award in Option B ("mkanyp|market"): just the name. */
export function anyPlayerPickModal(i: ComponentInteraction) {
  const market = String(i.data?.custom_id || "").split("|")[1];
  const title = (i.message?.content || "").match(/\*\*(.+?)\*\*/)?.[1] || "this award";
  return {
    type: 9,
    data: {
      custom_id: `mkpp|${market}`,
      title: clip(`Pick any player · ${title}`, 45),
      components: [{ type: 1, components: [{ type: 4, custom_id: "player", style: 1, label: "Player (first and last name)", placeholder: "e.g. Josh Allen", required: true, min_length: 2, max_length: 60 }] }],
    },
  };
}
/** Submitting that box: finds the player and records the pick. */
export async function pickAnyPlayer(i: ComponentInteraction): Promise<string> {
  const market = String(i.data?.custom_id || "").split("|")[1];
  const name = (i.data?.components?.flatMap((r) => r.components || []).find((c) => c.custom_id === "player")?.value || "").trim();
  if (!i.guild_id) return "Pick from the league's Discord server.";
  const lg = await leagueForGuild(i.guild_id);
  if (!lg) return "This server isn't linked to a league (/link).";
  const d = await getLeagueData(lg.slug);
  if (!d) return "No league data yet.";
  const found = searchAwardPlayers(d, market, name, 6);
  if (!found.length) return `No eligible player matches "${name}" for this award (it needs ${awardWho(d, market)}).`;
  const exact = found.filter((p) => `${p.first} ${p.last}`.toLowerCase() === name.toLowerCase());
  const one = exact.length === 1 ? exact[0] : found.length === 1 ? found[0] : null;
  if (!one) {
    const teams = new Map(d.teams.map((t) => [t.id, t.abbr]));
    return `More than one player matches "${name}". Try again with the full name:\n${found.map((p) => `• ${p.first} ${p.last} (${p.pos}, ${teams.get(p.team) ?? "FA"})`).join("\n")}`;
  }
  return pickFor(i, market, String(one.id));
}
