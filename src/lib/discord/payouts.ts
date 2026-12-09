// "Previous Week Payouts" (Nick, 2026-11-14): the bot no longer moves Tickets itself.
// After each advance it posts a fresh #previous-week-payouts channel in the Markets
// category: one message per member who bet, with every settled bet, its net gain/loss,
// a ready-to-copy UnbelievaBoat command, and an Applied button for admins. Lines not
// applied by the next advance carry over into the next report (nothing is lost when the
// old channel is replaced). The site already counts every result in members' balances,
// so it's right even before admins apply them.
import { supabaseAdmin } from "@/lib/supabase/server";
import { allRows, closeTimes, fmtET, ledgerRows, memberNames, type LedgerRow } from "@/lib/marketStore";
import { discordOfUser, moveTickets, ticketBalance, UB_AUTHORIZE_URL, type TicketsConfig } from "@/lib/tickets";
import { getWeekSettledBets, type MySettled } from "@/lib/betBoardLoad";
import { prizeRulesOf, prizeThreshold } from "@/lib/marketMode";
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
  const { data: lgRow } = a.prizeMode ? await db.from("leagues").select("settings").eq("id", a.leagueId).maybeSingle() : { data: null };
  const firstTier = a.prizeMode ? prizeThreshold(1, prizeRulesOf((lgRow?.settings || {}) as Record<string, unknown>)) : 0;
  const users = [...new Set([...rows.map((r) => r.userId), ...(a.prizeMode ? [...weekBets.keys()] : recent.map((r) => r.user_id))])];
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

  type Card = { userId: string; name: string; net: number; embed: Embed; ids: number[]; discordId?: string };
  const cards: Card[] = [];
  for (const uid of users) {
    const mine = rows.filter((r) => r.userId === uid);
    const net = Math.round(mine.reduce((s, r) => s + r.amount, 0));
    const disc = await discordOfUser(uid).catch(() => null);
    const name = names.get(uid) || "Member";
    const bets = weekBets.get(uid) ?? [];
    const lines = [...bets.map(betLine), ...(bets.length ? [weekNetLine(bets, firstTier, mine.length > 0)] : []), ...mine.map(lineFor)];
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
      userId: uid, name, net, ids: mine.map((r) => r.id), discordId: disc?.id,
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

  // Pay only works where UnbelievaBoat has authorized CFM Manager in this server: check once with a balance read
  const probe = cards.find((c) => c.discordId)?.discordId;
  const canPay = probe ? await ticketBalance(a.tickets, probe).then(() => true, () => false) : false;
  const add = cards.filter((c) => c.net > 0).reduce((s, c) => s + c.net, 0);
  const remove = cards.filter((c) => c.net < 0).reduce((s, c) => s - c.net, 0);
  await dc("POST", `/channels/${channelId}/messages`, {
    allowed_mentions: { parse: [] },
    embeds: [{
      title: `Previous week payouts · ${a.title || a.d.season.title}`,
      url: `${APP_URL}/l/${a.slug}/markets/activity`,
      color: BRAND,
      description: (a.prizeMode ? [
        `**Option B weekly prizes.** One card per member who bet: every settled bet and its result in chips, the week's profit, and the Ticket prize it earned (steps of 500, up to the league's weekly cap; /prizerules).`,
        canPay ? `**Admins:** tap **Pay** and the bot adds the prize in UnbelievaBoat itself. Or run the command on the card yourself and tap **Paid by hand**. Each week is paid once: paid lines never come back.`
          : `**Admins:** run the command on each card, then tap **Paid by hand**. (The **Pay** button turns on once a server admin authorizes CFM Manager in UnbelievaBoat for this server: ${UB_AUTHORIZE_URL} , then /payouts reposts.)`,
      ] : [
        canPay ? `**Admins:** tap **Pay** on a card and the bot adds (or takes) the Tickets in UnbelievaBoat itself. Or run the command on the card yourself and tap **Paid by hand**.`
          : `**Admins:** run the command on each card, then tap **Paid by hand**. (**Pay** turns on once a server admin authorizes CFM Manager in UnbelievaBoat for this server: ${UB_AUTHORIZE_URL} )`,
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
      components: c.net === 0 ? [] : [{ type: 1, components: payButtons(reportKey, c.userId, c.net, canPay) }],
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
function weekNetLine(bets: MySettled[], firstTier: number, hasPrize: boolean): string {
  const net = Math.round(bets.reduce((s, b) => s + b.net, 0));
  const won = bets.filter((b) => b.net > 0).length, lost = bets.filter((b) => b.net < 0).length;
  const tail = hasPrize ? "" : net > 0 && firstTier && net >= firstTier ? " · prize comes once every bet that week has settled"
    : net > 0 && firstTier ? ` · no prize (first prize at +${n0(firstTier)})` : " · no prize";
  return `**Week: ${won}-${lost}, ${signed(net)} chips**${tail}`;
}
/** UnbelievaBoat's slash command, the way the league runs it: /add-money target: @member amount: 7000 */
function payCommand(net: number, discordId: string, field: "cash" | "bank") {
  return `\`\`\`\n/${net > 0 ? "add" : "remove"}-money target: <@${discordId}> amount: ${Math.abs(net)}\n\`\`\`${field === "bank" ? "-# Tickets go in **bank** in this league: pick bank in the command.\n" : ""}`;
}

/** Pay is left off when UnbelievaBoat hasn't authorized CFM Manager in the server (Paid by hand only). */
const payButtons = (key: string, userId: string, net: number, canPay = true) => [
  ...(canPay ? [{ type: 2, style: 3, label: `${net > 0 ? "Pay" : "Take"} ${n0(Math.abs(net))} Tickets`, emoji: { name: "🎟️" }, custom_id: `mpp|${key}|${userId}` }] : []),
  { type: 2, style: canPay ? 2 : 3, label: "Paid by hand ✓", custom_id: `mpa|${key}|${userId}` },
];
const undoButton = (key: string, userId: string) => ({ type: 2, style: 2, label: "Undo (marks it unpaid)", custom_id: `mpu|${key}|${userId}` });

/** An admin tapped Pay (mpp), Paid by hand (mpa) or Undo (mpu) on a member's card. Returns the message update (type 7).
 *  Pay: the bot claims the member's unpaid lines on that card first (so two taps can't pay twice), then adds or takes
 *  the Tickets in UnbelievaBoat (logged in market_ticket_moves). A clear refusal un-claims them so admins can retry or
 *  pay by hand; anything unclear (timeout) stays marked paid with "check UnbelievaBoat". */
export async function payoutButton(leagueId: string, customId: string, by: string, embeds: Embed[], cfg?: TicketsConfig | null) {
  const [kind, key, userId] = customId.split("|");
  const db = supabaseAdmin();
  const e = { ...(embeds[0] || {}) };
  const now = new Date();
  if (kind === "mpp") {
    if (!cfg) return { type: 4, data: { content: "This league isn't set up to move Tickets (link the server with /link and authorize UnbelievaBoat on the Markets setup page). Run the command on the card and tap **Paid by hand**.", flags: 1 << 6 } };
    const disc = await discordOfUser(userId).catch(() => null);
    if (!disc) return { type: 4, data: { content: "That member hasn't linked Discord (/connect), so the bot can't pay them. Add it by hand and tap **Paid by hand**.", flags: 1 << 6 } };
    const tag = `Pay button: ${by}`.slice(0, 64);
    const { data: claimed, error } = await db.from("market_ledger").update({ applied_at: now.toISOString(), applied_by: tag })
      .eq("league_id", leagueId).eq("user_id", userId).eq("report_key", key).is("applied_at", null).select("id, amount, book");
    if (error) return { type: 4, data: { content: `Couldn't save that: ${error.message}`, flags: 1 << 6 } };
    const amount = Math.round((claimed || []).reduce((s, r) => s + Number(r.amount), 0));
    if (!claimed?.length || !amount) return { type: 4, data: { content: "Already paid: nothing left on this card.", flags: 1 << 6 } };
    const r = await moveTickets({ cfg, leagueId, book: Number(claimed[0].book), userId, discordId: disc.id, amount, kind: "payout", reason: `CFM Markets payout (report ${key})` });
    if (!r.ok) {
      const clear = /UnbelievaBoat 4\d\d/.test(r.error || "");
      if (clear) {
        await db.from("market_ledger").update({ applied_at: null, applied_by: null }).in("id", claimed.map((x) => x.id));
        return { type: 4, data: { content: `UnbelievaBoat refused it (${r.error}). Nothing was paid. If the bot isn't authorized in this server yet, a server admin opens the UnbelievaBoat link on the site's Markets setup page; or run the command on the card and tap **Paid by hand**.`, flags: 1 << 6 } };
      }
      await db.from("market_ledger").update({ applied_by: `${tag} (check UnbelievaBoat)`.slice(0, 64) }).in("id", claimed.map((x) => x.id));
      e.footer = { text: `⚠️ ${by} tapped Pay · ${fmtET(now)} · UnbelievaBoat didn't answer: check their balance before paying again` };
      return { type: 7, data: { embeds: [e], components: [{ type: 1, components: [undoButton(key, userId)] }], allowed_mentions: { parse: [] } } };
    }
    e.footer = { text: `✅ Bot ${amount > 0 ? "paid" : "took"} ${n0(Math.abs(amount))} Tickets · ${by} · ${fmtET(now)}${r.balance != null ? ` · balance now ${n0(r.balance)}` : ""}` };
    return { type: 7, data: { embeds: [e], components: [], allowed_mentions: { parse: [] } } };
  }
  const apply = kind === "mpa";
  let q = db.from("market_ledger").update(apply ? { applied_at: now.toISOString(), applied_by: by.slice(0, 64) } : { applied_at: null, applied_by: null })
    .eq("league_id", leagueId).eq("user_id", userId).eq("report_key", key);
  q = apply ? q.is("applied_at", null) : q.not("applied_at", "is", null);
  const { error } = await q;
  if (error) return { type: 4, data: { content: `Couldn't save that: ${error.message}`, flags: 1 << 6 } };
  const { data: left } = await db.from("market_ledger").select("amount").eq("league_id", leagueId).eq("user_id", userId).eq("report_key", key);
  const net = Math.round((left || []).reduce((s, r) => s + Number(r.amount), 0)) || 1;
  e.footer = { text: apply ? `✅ Paid by hand · marked by ${by} · ${fmtET(now)}` : "Not paid yet" };
  return { type: 7, data: { embeds: [e], components: [{ type: 1, components: apply ? [undoButton(key, userId)] : payButtons(key, userId, net) }], allowed_mentions: { parse: [] } } };
}
