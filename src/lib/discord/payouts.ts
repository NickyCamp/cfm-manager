// "Previous Week Payouts" (Nick, 2026-11-14): the bot no longer moves Tickets itself.
// After each advance it posts a fresh #previous-week-payouts channel in the Markets
// category: one message per member who bet, with every settled bet, its net gain/loss,
// a ready-to-copy UnbelievaBoat command, and an Applied button for admins. Lines not
// applied by the next advance carry over into the next report (nothing is lost when the
// old channel is replaced). The site already counts every result in members' balances,
// so it's right even before admins apply them.
import { leagueSettingsById } from "@/lib/leagueSettings";
import { supabaseAdmin } from "@/lib/supabase/server";
import { allRows, closeTimes, fmtET, ledgerRows, memberNames, type LedgerRow } from "@/lib/marketStore";
import { bookKey, discordOfUser, moveTickets, type TicketsConfig } from "@/lib/tickets";
import { getWeekSettledBets, type MySettled } from "@/lib/betBoardLoad";
import { floatersOf } from "@/lib/floaters";
import { prizeBook, prizeRulesOf, prizeThreshold, weekProtected, weekStartOf } from "@/lib/marketMode";
import { prizeProfit } from "@/lib/prizeProfit";
import { weekTrades } from "@/lib/prizeTrades";
import type { LeagueData } from "@/lib/league/types";
import type { MarketBook } from "@/lib/league/marketTypes";
import { BRAND, clip, type Embed } from "./api";
import { dc, sleep } from "./rest";

const APP_URL = (process.env.APP_URL || "https://cfm-manager-delta.vercel.app").replace(/\/$/, "");
export type PayoutState = { channelId?: string; reportKey?: string; since?: string };
const GREEN_C = 0x2e7d32;
const n0 = (x: number) => Math.round(x).toLocaleString("en-US");
const signed = (x: number) => `${x > 0 ? "+" : x < 0 ? "−" : ""}${n0(Math.abs(x))}`;

function lineFor(r: LedgerRow): string {
  const side = r.side ? `${r.side === "yes" ? "Yes" : "No"} · ` : "";
  const amt = `**${signed(r.amount)}**`;
  if (r.kind === "result") {
    const icon = r.note.startsWith("Void") ? "↩️" : r.note.startsWith("Won") ? "✅" : "❌";
    // stakes taken from UnbelievaBoat when the bet was placed aren't taken again here
    const taken = Math.round((r.amount - ((r.payout || 0) - (r.cost || 0))) * 100) / 100;
    return `${icon} ${side}${r.note} · staked ${n0(r.cost || 0)}${taken >= 0.5 ? " (already taken)" : ""}, pays ${n0(r.payout || 0)} · ${amt}`;
  }
  if (r.kind === "cashout") return `💵 ${side}cashed out (${r.market}) · staked ${n0(r.cost || 0)}, got ${n0(r.payout || 0)} · ${amt}`;
  if (r.kind === "cancel") return `✂️ ${side}cancelled after the price fell (${r.market}) · staked ${n0(r.cost || 0)}, refunded ${n0(r.payout || 0)} · ${amt}`;
  if (r.kind === "void") return `⛔ ${side}bet voided: ${r.note} (${r.market}) · ${amt}`;
  if (r.market?.startsWith("prize-")) return `🏆 ${r.note} · ${amt}`; // Option B weekly prize
  return `💳 ${r.note} · ${amt}`;
}

const gameOf = (k: string | null) => Number(/^(?:game|props)-(\d+)/.exec(k || "")?.[1] || 0) || null;

/** Builds and posts the report. Returns the new state (channel, report key) and a summary line. */
export async function postPayoutReport(a: {
  slug: string; leagueId: string; guildId: string; categoryId: string; d: LeagueData; book: MarketBook; tickets: TicketsConfig; prev?: PayoutState; title?: string;
  /** Option B: cards only for members with prize lines (play-balance bets cost no Tickets). */
  prizeMode?: boolean;
  /** Option B: the game week (index) the report is for; every member who bet in it gets a card with their bets. */
  week?: number | null;
}): Promise<{ state: PayoutState; text: string }> {
  const db = supabaseAdmin();
  const now = new Date();
  const reportKey = `${a.d.season.year}-${a.d.season.stage}-${a.d.season.week}.${now.getTime().toString(36)}`;
  const since = a.prev?.since || new Date(now.getTime() - 8 * 86400_000).toISOString();
  const rows = (await ledgerRows(a.leagueId, { unapplied: true })).reverse();

  // who bet since the last report, and everyone's open bets (shown, not counted yet)
  const [recent, open] = await Promise.all([
    allRows<{ user_id: string }>((f, t) => db.from("market_trades").select("user_id").eq("league_id", a.leagueId).eq("kind", "buy").gte("created_at", since).order("id").range(f, t)),
    allRows<{ user_id: string; season: number; market_key: string; cost: number }>((f, t) => db.from("market_positions").select("user_id, season, market_key, cost").eq("league_id", a.leagueId).order("user_id").range(f, t)),
  ]);
  const openBy = new Map<string, { n: number; cost: number }>();
  for (const p of open) {
    if (Number(p.season) % 10 !== 1) continue;
    const o = openBy.get(p.user_id) || { n: 0, cost: 0 };
    o.n++; o.cost += Number(p.cost); openBy.set(p.user_id, o);
  }
  // Option B: every member who bet that week gets a card with each bet and its result (Nick, 2026-12-08)
  const weekBets = a.prizeMode && a.week != null
    ? await getWeekSettledBets({ leagueId: a.leagueId, slug: a.slug, d: a.d, season: a.d.season.year, week: a.week }).catch((e) => { console.error("payouts week bets", (e as Error).message); return new Map<string, MySettled[]>(); })
    : new Map<string, MySettled[]>();
  const lgSettings = a.prizeMode ? await leagueSettingsById(a.leagueId) : null;
  const firstTier = a.prizeMode ? prizeThreshold(1, prizeRulesOf(lgSettings || {})) : 0;
  const book = a.week != null ? prizeBook(a.d.season.year, a.week) : null;
  const history = a.prizeMode && book != null && weekProtected(lgSettings, book) ? await weekTrades(a.leagueId, book) : null;
  const protectedProfit = (user: string) => (history ? prizeProfit(history.trades.get(user) || [], history.voids, weekStartOf(lgSettings, book!)) : null);
  // floaters (Nick, 2026-12-09) get no card: nothing to pay them. Only a line to pay (none for floater weeks) brings one back.
  const floaters = floatersOf(lgSettings ?? (await leagueSettingsById(a.leagueId)));
  const users = [...new Set([...rows.map((r) => r.userId), ...(a.prizeMode ? [...weekBets.keys()] : recent.map((r) => r.user_id))])]
    .filter((u) => !floaters[u] || rows.some((r) => r.userId === u));
  const names = await memberNames(users);
  const { data: mem } = await db.from("league_members").select("user_id, team_abbr").eq("league_id", a.leagueId);
  const teamOf = new Map((mem || []).map((r) => [r.user_id, r.team_abbr || ""]));

  // kickoff check: listed kickoff vs. each member's last bet on that game
  const gameIds = [...new Set(rows.map((r) => gameOf(r.market)).filter((x): x is number => Boolean(x)))];
  const closes = await closeTimes(a.leagueId, a.d.season.year);
  const lastBet = new Map<string, string>(); // `${user}|${game}` -> iso
  if (gameIds.length) {
    const tr = await allRows<{ user_id: string; market_key: string; created_at: string }>((f, t) => db.from("market_trades").select("user_id, market_key, created_at")
      .eq("league_id", a.leagueId).eq("kind", "buy").or(gameIds.map((g) => `market_key.eq.game-${g},market_key.like.props-${g}-*`).join(",")).order("id").range(f, t));
    for (const t of tr) { const k = `${t.user_id}|${gameOf(t.market_key)}`; if (!lastBet.has(k) || lastBet.get(k)! < t.created_at) lastBet.set(k, t.created_at); }
  }
  const teams = new Map(a.d.teams.map((t) => [t.id, t.abbr]));
  const gameName = (id: number) => { const g = a.d.games.find((x) => x.id === id); return g ? `${teams.get(g.away) ?? "?"} @ ${teams.get(g.home) ?? "?"}` : `game ${id}`; };

  // a fresh channel (the old one's lines that weren't applied are in `rows` again)
  if (a.prev?.channelId) { await dc("DELETE", `/channels/${a.prev.channelId}`); await sleep(300); }
  const ch = await dc("POST", `/guilds/${a.guildId}/channels`, {
    name: "previous-week-payouts", type: 0, parent_id: a.categoryId,
    topic: `Market results to add/remove in UnbelievaBoat, then tap Applied · ${APP_URL}/l/${a.slug}/markets/activity`,
  });
  if (!ch.ok) return { state: a.prev || {}, text: ch.status === 403 ? "The bot needs Manage Channels to post the payouts report." : `Discord said ${ch.status} creating the payouts channel.` };
  const channelId = String(ch.data.id);

  type Card = { userId: string; name: string; net: number; embed: Embed; ids: number[] };
  const cards: Card[] = [];
  for (const uid of users) {
    const mine = rows.filter((r) => r.userId === uid);
    const net = Math.round(mine.reduce((s, r) => s + r.amount, 0));
    const disc = await discordOfUser(uid).catch(() => null);
    const name = names.get(uid) || "Member";
    const bets = weekBets.get(uid) ?? [];
    const lines = [...bets.map(betLine), ...(bets.length ? [weekNetLine(bets, firstTier, mine.length > 0, protectedProfit(uid))] : []), ...mine.map(lineFor)];
    let desc = "";
    for (let i = 0; i < lines.length; i++) {
      const next = `${desc}${lines[i]}\n`;
      if (next.length > 3300) { desc += `…and ${lines.length - i} more on the site.\n`; break; }
      desc = next;
    }
    if (!lines.length) desc = "No bets settled since the last report.\n";
    const fields: Embed["fields"] = [];
    const checks = [...new Set(mine.map((r) => gameOf(r.market)).filter((x): x is number => Boolean(x)))].map((g) => {
      const c = closes.get(g), lb = lastBet.get(`${uid}|${g}`);
      const late = c && lb && Date.parse(lb) >= Date.parse(c.closeAt);
      return `${late ? "⚠️ " : ""}${gameName(g)}: kickoff ${c ? `${c.kind === "verified" ? "verified" : "listed"} ${fmtET(c.closeAt)}` : "not set"} · last bet ${lb ? fmtET(lb) : "—"}`;
    });
    if (checks.length) fields.push({ name: "Kickoff check", value: clip(checks.join("\n"), 1024) });
    const ob = openBy.get(uid);
    if (ob) fields.push({ name: "Still open (not counted yet)", value: `${ob.n} bet${ob.n === 1 ? "" : "s"}, ${n0(ob.cost)} Tickets staked` });
    const who = disc ? `<@${disc.id}>` : `${name} (no Discord linked)`;
    const cmd = net === 0 ? "Nothing to add or remove." : disc
      ? payCommand(net, disc.id, a.tickets.field)
      : `${net > 0 ? "Add" : "Remove"} ${n0(Math.abs(net))} Tickets ${net > 0 ? "to" : "from"} ${name} by hand.`;
    cards.push({
      userId: uid, name, net, ids: mine.map((r) => r.id),
      embed: {
        title: clip(`${name}${teamOf.get(uid) ? ` · ${teamOf.get(uid)}` : ""} · ${net === 0 ? "even" : `${signed(net)} Tickets`}`, 256),
        color: net > 0 ? GREEN_C : net < 0 ? 0xc62828 : BRAND,
        description: `${who}\n${desc}\n**Net: ${signed(net)} Tickets**\n${cmd}`,
        fields,
        footer: { text: net === 0 ? "Nothing to pay" : "Not paid yet" },
      },
    });
  }
  cards.sort((x, y) => x.name.localeCompare(y.name));

  const add = cards.filter((c) => c.net > 0).reduce((s, c) => s + c.net, 0);
  const remove = cards.filter((c) => c.net < 0).reduce((s, c) => s - c.net, 0);
  await dc("POST", `/channels/${channelId}/messages`, {
    allowed_mentions: { parse: [] },
    embeds: [{
      title: `Previous week payouts · ${a.title || a.d.season.title}`,
      url: `${APP_URL}/l/${a.slug}/markets/activity`,
      color: BRAND,
      description: (a.prizeMode ? [
        `**Option B weekly prizes.** One card per member who bet: every settled bet and its result in chips, the week's result, and the Ticket prize it earned (steps of 500, up to the league's weekly cap; /prizerules).`,
        `**Admins:** tap **Pay** on a card: the bot sends the Tickets through UnbelievaBoat and marks it paid. Each week is paid once: paid lines never come back. A member with no Discord link gets the \`/add-money\` command privately to run by hand.`,
      ] : [
        `**Admins:** tap **Pay** on a card: it's marked paid and you get the UnbelievaBoat command privately to copy and run.`,
        `Members' balances on the site already count these results, so nothing needs to wait on you.`,
      ]).concat([
        `**Kickoff check:** each card shows the kickoff on record and the member's last bet on that game. If a kickoff was wrong, run \`/verifykickoff team time\` with the real kickoff: bets placed after it are voided and the correction shows up in the next report.`,
        cards.length ? `**${cards.length}** member${cards.length === 1 ? "" : "s"} · add **${n0(add)}**${remove ? ` · remove **${n0(remove)}**` : ""} Tickets in total.` : a.prizeMode ? `Nobody bet that week.` : "Nobody bet since the last report.",
      ]).join("\n\n"),
      footer: { text: `Report ${reportKey} · posted ${fmtET(now)}` },
    }],
  });

  // mark which report each line was shown in; lines that net to zero need nothing from admins
  const allIds = cards.flatMap((c) => c.ids);
  for (let i = 0; i < allIds.length; i += 200) await db.from("market_ledger").update({ report_key: reportKey }).in("id", allIds.slice(i, i + 200));
  const zero = cards.filter((c) => c.net === 0).flatMap((c) => c.ids);
  for (let i = 0; i < zero.length; i += 200) await db.from("market_ledger").update({ applied_at: now.toISOString(), applied_by: "nothing to apply (net 0)" }).in("id", zero.slice(i, i + 200));

  for (const c of cards) {
    await dc("POST", `/channels/${channelId}/messages`, {
      embeds: [c.embed], allowed_mentions: { parse: [] },
      components: c.net === 0 ? [] : [{ type: 1, components: payButtons(reportKey, c.userId, c.net) }],
    });
    await sleep(250);
  }
  return { state: { channelId, reportKey, since: now.toISOString() }, text: `Payouts report posted: ${cards.length} member${cards.length === 1 ? "" : "s"}, add ${n0(add)}, remove ${n0(remove)} Tickets.` };
}

/** Bet line on an Option B card: pick, where, stake and result in chips. */
function betLine(b: MySettled): string {
  const icon = b.voided ? "⛔" : b.net > 0 ? "✅" : b.net < 0 ? "❌" : "↩️";
  return `${icon} ${b.pick} · ${b.where} · staked ${n0(b.staked)} @ ${Math.round(b.price)}% · **${signed(b.net)}**`;
}
function weekNetLine(bets: MySettled[], firstTier: number, hasPrize: boolean, prizeProfitNow: number | null = null): string {
  const net = Math.round(bets.reduce((s, b) => s + b.net, 0));
  const won = bets.filter((b) => b.net > 0).length, lost = bets.filter((b) => b.net < 0).length;
  const counted = prizeProfitNow ?? net; // what the prize is figured on
  const basis = counted !== net ? ` · prize profit ${signed(counted)}` : "";
  const tail = hasPrize ? "" : counted > 0 && firstTier && counted >= firstTier ? " · prize comes once every bet that week has settled"
    : counted > 0 && firstTier ? ` · no prize (first prize at +${n0(firstTier)})` : " · no prize";
  return `**Week: ${won}-${lost}, ${signed(net)} chips**${basis}${tail}`;
}
/** UnbelievaBoat's slash command, the way the league runs it: /add-money target: @member amount: 7000 */
function payCommand(net: number, discordId: string, field: "cash" | "bank") {
  return `\`\`\`\n/${net > 0 ? "add" : "remove"}-money target: <@${discordId}> amount: ${Math.abs(net)}\n\`\`\`${field === "bank" ? "-# Tickets go in **bank** in this league: pick bank in the command.\n" : ""}`;
}

/** Admin buttons on a card. Pay sends prizes through UnbelievaBoat (Nick, 2026-12-11: reversed the 2026-12-08 "skip pairing"). */
const payButtons = (key: string, userId: string, net: number) => [
  { type: 2, style: 3, label: `${net > 0 ? "Pay" : "Take"} ${n0(Math.abs(net))} Tickets`, emoji: { name: "🎟️" }, custom_id: `mpp|${key}|${userId}` },
];
const markRunButton = (key: string, userId: string) => ({ type: 2, style: 2, label: "I ran it ✓", custom_id: `mpa|${key}|${userId}` });
const undoButton = (key: string, userId: string, label = "Undo (marks it unpaid)") => ({ type: 2, style: 2, label, custom_id: `mpu|${key}|${userId}` });
const linesOf = (db: ReturnType<typeof supabaseAdmin>, leagueId: string, userId: string, key: string) =>
  db.from("market_ledger").select("id, amount, applied_at, applied_by").eq("league_id", leagueId).eq("user_id", userId).eq("report_key", key);

export type RunWatch = { leagueId: string; key: string; userId: string; adminId: string; channelId: string; since: number; token: string; amount: number; discordId: string | null };

/** Pay (mpp): the card waits for the command and the admin gets it privately (`command`, alone in its message so
 *  Copy Text copies exactly it); `watch` tells the route to look for UnbelievaBoat's reply (watchForRun).
 *  I ran it (mpa): marks it paid by hand. Undo (mpu): back to unpaid. Returns the card update (type 7). */
export async function payoutButton(leagueId: string, customId: string, by: string, embeds: Embed[], cfg?: TicketsConfig | null, ctx?: { adminId?: string; channelId?: string }): Promise<{ type: number; data: Record<string, unknown>; command?: string; watch?: RunWatch }> {
  const [kind, key, userId] = customId.split("|");
  const db = supabaseAdmin();
  const e = { ...(embeds[0] || {}) };
  const now = new Date();
  const { data: lines, error: le } = await linesOf(db, leagueId, userId, key);
  if (le) return { type: 4, data: { content: `Couldn't read that card: ${le.message}`, flags: 1 << 6 } };
  const open = (lines || []).filter((r) => !r.applied_at);
  const amount = Math.round((lines || []).reduce((s, r) => s + Number(r.amount), 0));
  const card = (footer: string, components: unknown[]) => ({ type: 7, data: { embeds: [{ ...e, footer: { text: footer } }], components: components.length ? [{ type: 1, components }] : [], allowed_mentions: { parse: [] } } });

  if (kind === "mpu") {
    // money already sent through UnbelievaBoat can't be "unpaid" here: that would let the card be paid twice
    if ((lines || []).some((r) => /paid move \d+/.test(String(r.applied_by || "")))) return { type: 4, data: { content: "That was sent through UnbelievaBoat, so it can't be undone here. To take it back, run /remove-money by hand.", flags: 1 << 6 } };
    const { error } = await db.from("market_ledger").update({ applied_at: null, applied_by: null }).in("id", (lines || []).map((r) => r.id));
    if (error) return { type: 4, data: { content: `Couldn't save that: ${error.message}`, flags: 1 << 6 } };
    return card("Not paid yet", payButtons(key, userId, amount || 1));
  }
  if (!open.length) return { type: 4, data: { content: "Already marked paid.", flags: 1 << 6 } };
  if (kind === "mpa") {
    const { error } = await db.from("market_ledger").update({ applied_at: now.toISOString(), applied_by: `${by} (by hand)`.slice(0, 64) }).in("id", open.map((r) => r.id)).is("applied_at", null);
    if (error) return { type: 4, data: { content: `Couldn't save that: ${error.message}`, flags: 1 << 6 } };
    return card(`✅ Paid · marked by ${by} · ${fmtET(now)}`, [undoButton(key, userId)]);
  }
  // mpp
  const disc = await discordOfUser(userId).catch(() => null);
  // Prizes (adds) are sent to UnbelievaBoat by the bot (Nick, 2026-12-11). Anything else, or a member with no
  // Discord link, keeps the old flow: the admin gets the command and runs it by hand.
  if (cfg && disc && amount > 0) {
    // claim first (one admin tap wins, a double tap or a second admin finds nothing to claim), then send once
    const claim = `paying ${ctx?.adminId || "?"} ${now.getTime().toString(36)}`.slice(0, 64);
    const { data: got, error: ce } = await db.from("market_ledger").update({ applied_by: claim }).in("id", open.map((r) => r.id))
      .is("applied_at", null).or("applied_by.is.null,applied_by.like.waiting%").select("id");
    if (ce) return { type: 4, data: { content: `Couldn't save that: ${ce.message}`, flags: 1 << 6 } };
    if (!got?.length) return { type: 4, data: { content: "Someone is already paying this card.", flags: 1 << 6 } };
    const ids = got.map((r) => r.id);
    const yr = Number(key.slice(0, 4)) || new Date().getFullYear();
    const mv = await moveTickets({ cfg, leagueId, book: bookKey(yr, true), userId, discordId: disc.id, amount, kind: "payout", reason: `CFM Markets weekly prize · paid by ${by}` });
    if (mv.ok) {
      const stamp = `${by} · paid move ${mv.id}`.slice(0, 64);
      await db.from("market_ledger").update({ applied_at: new Date().toISOString(), applied_by: stamp }).in("id", ids).eq("applied_by", claim);
      return card(`✅ Paid ${n0(amount)} Tickets · ${by} · ${fmtET(new Date())}${mv.balance != null ? ` · balance now ${n0(mv.balance)}` : ""}`, []);
    }
    // a clear refusal (UnbelievaBoat 4xx, or no log row) means nothing moved: let the admin try again
    if (/UnbelievaBoat 4\d\d|Couldn't log/.test(mv.error || "")) {
      await db.from("market_ledger").update({ applied_by: null }).in("id", ids).eq("applied_by", claim);
      const why = /404/.test(mv.error || "") ? "UnbelievaBoat doesn't know this member in the server (or the CFM Manager app isn't authorized there)." : /40[13]/.test(mv.error || "") ? "UnbelievaBoat refused: the CFM Manager app isn't authorized for this server." : (mv.error || "").slice(0, 160);
      return card(`❌ Not paid: ${why} Try again, or pay by hand and tap I ran it.`, [...payButtons(key, userId, amount), markRunButton(key, userId)]);
    }
    // timeout / server error: it may have gone through. Keep the claim so nobody pays it twice.
    await db.from("market_ledger").update({ applied_by: `check UnbelievaBoat · move ${mv.id ?? "?"}`.slice(0, 64) }).in("id", ids).eq("applied_by", claim);
    return card(`⚠️ UnbelievaBoat didn't answer: check ${disc ? "their balance" : "it"} before paying again. If it went through tap I ran it; if not, tap Not paid.`, [markRunButton(key, userId), undoButton(key, userId, "Not paid (try again)")]);
  }
  // fallback: wait for the command to be run
  const token = `waiting ${ctx?.adminId || "?"} ${now.getTime().toString(36)}`.slice(0, 64);
  const { error } = await db.from("market_ledger").update({ applied_by: token }).in("id", open.map((r) => r.id)).is("applied_at", null);
  if (error) return { type: 4, data: { content: `Couldn't save that: ${error.message}`, flags: 1 << 6 } };
  const verb = amount > 0 ? "add" : "remove";
  const command = disc
    ? `/${verb}-money target: <@${disc.id}> amount: ${Math.abs(amount)}${cfg?.field === "bank" ? "\n-# Tickets go in bank in this league." : ""}\n-# Run it in this channel within 4 minutes and the card marks itself paid.`
    : `${amount > 0 ? "Add" : "Remove"} ${n0(Math.abs(amount))} Tickets by hand (this member hasn't linked Discord with /connect), then tap **I ran it** on the card.`;
  return {
    ...card(`⏳ Waiting for /${verb}-money from ${by} in this channel · ${fmtET(now)}`, [markRunButton(key, userId), undoButton(key, userId, "Cancel")]),
    command,
    watch: disc && ctx?.adminId && ctx.channelId ? { leagueId, key, userId, adminId: ctx.adminId, channelId: ctx.channelId, since: now.getTime(), token, amount, discordId: disc.id } : undefined,
  };
}

const DISCORD_EPOCH = BigInt(1420070400000);
const snowflakeAt = (ms: number) => ((BigInt(ms) - DISCORD_EPOCH) << BigInt(22)).toString();
type Msg = { id: string; author?: { id: string; bot?: boolean }; content?: string; embeds?: { title?: string; description?: string; fields?: { value: string }[] }[];
  interaction?: { name?: string; user?: { id: string } }; interaction_metadata?: { name?: string; user?: { id: string } } };

/** After Pay: watch the payouts channel for UnbelievaBoat's reply to the admin's /add-money (or /remove-money),
 *  for up to ~4 minutes. A reply counts when it answers that admin's command of the right name; if the bot can
 *  read the reply's text, the member's mention or the amount must be in it too. Each reply pays one card only.
 *  Stops when the card is marked or cancelled some other way. Returns the card update, or null if nothing to change. */
export async function watchForRun(w: RunWatch, embeds: Embed[], by: string): Promise<Record<string, unknown> | null> {
  const db = supabaseAdmin();
  const name = `${w.amount > 0 ? "add" : "remove"}-money`;
  const after = snowflakeAt(w.since - 5_000);
  const e = { ...(embeds[0] || {}) };
  const amt = Math.abs(w.amount);
  const deadline = Date.now() + 240_000;
  while (Date.now() < deadline) {
    await sleep(10_000); // was 5 s: fewer Discord calls (global rate limit, 2026-12-11)
    const { data: lines } = await linesOf(db, w.leagueId, w.userId, w.key);
    const mine = (lines || []).filter((r) => !r.applied_at && r.applied_by === w.token);
    if (!mine.length) return null; // marked by hand, cancelled, or another Pay tap took over
    const r = await dc("GET", `/channels/${w.channelId}/messages?after=${after}&limit=50`);
    if (!r.ok) continue;
    const msgs = (Array.isArray(r.data) ? (r.data as unknown as Msg[]) : []).sort((x, y) => (BigInt(x.id) < BigInt(y.id) ? -1 : 1));
    for (const m of msgs) {
      const meta = m.interaction_metadata || m.interaction;
      const cmd = m.interaction?.name || m.interaction_metadata?.name || "";
      if (!m.author?.bot || meta?.user?.id !== w.adminId || !cmd.split(" ")[0].endsWith(name)) continue;
      const text = [m.content, ...(m.embeds || []).flatMap((x) => [x.title, x.description, ...(x.fields || []).map((f) => f.value)])].filter(Boolean).join(" ");
      if (text && !(w.discordId && text.includes(w.discordId)) && !text.replace(/[,\s]/g, "").includes(String(amt))) continue; // readable, but about someone else
      const { data: used } = await db.from("market_ledger").select("id").eq("league_id", w.leagueId).like("applied_by", `%msg ${m.id}%`).limit(1);
      if (used?.length) continue; // that reply already paid another card
      const now = new Date();
      const { data: done } = await db.from("market_ledger").update({ applied_at: now.toISOString(), applied_by: `${by} · msg ${m.id}`.slice(0, 64) })
        .in("id", mine.map((x) => x.id)).is("applied_at", null).eq("applied_by", w.token).select("id");
      if (!done?.length) return null;
      return { embeds: [{ ...e, footer: { text: `✅ Paid · ${by} ran /${name} · ${fmtET(now)}` } }], components: [{ type: 1, components: [undoButton(w.key, w.userId)] }], allowed_mentions: { parse: [] } };
    }
  }
  // not seen: put the card back so it can be marked by hand or paid again
  await db.from("market_ledger").update({ applied_by: null }).eq("league_id", w.leagueId).eq("user_id", w.userId).eq("report_key", w.key).is("applied_at", null).eq("applied_by", w.token);
  return { embeds: [{ ...e, footer: { text: `Didn't see /${name} run here within 4 minutes. Ran it somewhere else? Tap I ran it. Otherwise tap Pay again.` } }],
    components: [{ type: 1, components: [...payButtons(w.key, w.userId, w.amount || 1), markRunButton(w.key, w.userId)] }], allowed_mentions: { parse: [] } };
}
