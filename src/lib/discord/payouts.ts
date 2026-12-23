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
import { bookKey, discordLinkOf, discordOfUser, moveTickets, type TicketsConfig } from "@/lib/tickets";
import { CONFIRMED, FREE, inFlight, isUnclear, resting, swap, total, type Line } from "@/lib/payoutLines";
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

  type Card = { userId: string; name: string; net: number; embed: Embed; ids: number[]; zeroIds: number[]; unclear: number; buttons: Button[] };
  const cards: Card[] = [];
  for (const uid of users) {
    const mine = rows.filter((r) => r.userId === uid);
    const money = cardMoney(reportKey, uid, mine);
    const { net } = money;
    const disc = await discordOfUser(uid).catch(() => null);
    const name = names.get(uid) || "Member";
    const bets = weekBets.get(uid) ?? [];
    const lines = [...bets.map(betLine), ...(bets.length ? [weekNetLine(bets, firstTier, mine.length > 0, protectedProfit(uid))] : []), ...money.payable.map(lineFor)];
    let desc = "";
    for (let i = 0; i < lines.length; i++) {
      const next = `${desc}${lines[i]}\n`;
      if (next.length > 3300) { desc += `…and ${lines.length - i} more on the site.\n`; break; }
      desc = next;
    }
    if (!lines.length) desc = money.unclear.length ? "Nothing new to pay.\n" : "No bets settled since the last report.\n";
    const fields: Embed["fields"] = [...money.fields];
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
      userId: uid, name, net, ids: mine.map((r) => r.id), zeroIds: net === 0 ? money.payable.map((r) => r.id) : [], unclear: money.unclearSum, buttons: money.buttons,
      embed: {
        title: clip(`${name}${teamOf.get(uid) ? ` · ${teamOf.get(uid)}` : ""} · ${net !== 0 ? `${signed(net)} Tickets` : money.unclear.length ? "check UnbelievaBoat" : "even"}`, 256),
        color: net > 0 ? GREEN_C : net < 0 ? 0xc62828 : BRAND,
        description: `${who}\n${desc}\n**Net: ${signed(net)} Tickets**\n${cmd}`,
        fields,
        footer: { text: money.footer },
      },
    });
  }
  cards.sort((x, y) => x.name.localeCompare(y.name));

  const add = cards.filter((c) => c.net > 0).reduce((s, c) => s + c.net, 0);
  const remove = cards.filter((c) => c.net < 0).reduce((s, c) => s - c.net, 0);
  const toCheck = cards.reduce((s, c) => s + c.unclear, 0);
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
      ]).concat(toCheck ? [`⚠️ **${n0(toCheck)}** Tickets from earlier sends aren't in that total: check UnbelievaBoat, then use the buttons on those cards.`] : []).join("\n\n"),
      footer: { text: `Report ${reportKey} · posted ${fmtET(now)}` },
    }],
  });

  // mark which report each line was shown in; lines that net to zero need nothing from admins
  const allIds = cards.flatMap((c) => c.ids);
  for (let i = 0; i < allIds.length; i += 200) await db.from("market_ledger").update({ report_key: reportKey }).in("id", allIds.slice(i, i + 200));
  const zero = cards.flatMap((c) => c.zeroIds);
  for (let i = 0; i < zero.length; i += 200) await db.from("market_ledger").update({ applied_at: now.toISOString(), applied_by: "nothing to apply (net 0)" }).in("id", zero.slice(i, i + 200)).is("applied_at", null).or(FREE);

  for (const c of cards) {
    await dc("POST", `/channels/${channelId}/messages`, {
      embeds: [c.embed], allowed_mentions: { parse: [] },
      components: c.buttons.length ? [{ type: 1, components: c.buttons }] : [],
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
type Button = { type: number; style: number; label: string; custom_id: string; emoji?: { name: string } };
const payButtons = (key: string, userId: string, net: number): Button[] => [
  { type: 2, style: 3, label: `${net > 0 ? "Pay" : "Take"} ${n0(Math.abs(net))} Tickets`, emoji: { name: "🎟️" }, custom_id: `mpp|${key}|${userId}` },
];
const markRunButton = (key: string, userId: string): Button => ({ type: 2, style: 2, label: "I ran it ✓", custom_id: `mpa|${key}|${userId}` });
const undoButton = (key: string, userId: string, label = "Undo (marks it unpaid)"): Button => ({ type: 2, style: 2, label, custom_id: `mpu|${key}|${userId}` });
/** For lines whose Tickets may already have been sent: mpx = they were, mpr = they weren't. `also`: the card has other buttons. */
const checkedSentButton = (key: string, userId: string, also: boolean): Button => ({ type: 2, style: 2, label: also ? "Earlier: I ran it ✓" : "I ran it ✓", custom_id: `mpx|${key}|${userId}` });
const unclearButtons = (key: string, userId: string, also: boolean): Button[] => [
  checkedSentButton(key, userId, also),
  { type: 2, style: 4, label: also ? "Earlier: Not paid (try again)" : "Not paid (try again)", custom_id: `mpr|${key}|${userId}` },
];
const WARN = "⚠️ Check UnbelievaBoat";
function unclearField(lines: { amount: number | string; note: string | null; applied_by: string | null }[]) {
  const moves = [...new Set(lines.map((r) => /move (\d+)/.exec(`${r.applied_by || ""} ${r.note || ""}`)?.[1]).filter(Boolean))];
  return { name: WARN, value: clip(`⚠️ ${n0(total(lines))} Tickets from an earlier Pay may already have been sent: check UnbelievaBoat${moves.length ? ` (move ${moves.join(", ")})` : ""}`, 1024) };
}

/** The card's fields with the warning brought up to date for the lines still to be checked. */
const fieldsWith = (e: Embed, left: Parameters<typeof unclearField>[0]) => [...(e.fields || []).filter((f) => f.name !== WARN), ...(left.length ? [unclearField(left)] : [])];

/** What a new report card asks an admin to do. Lines that may already have been sent aren't part of the Pay total. */
export function cardMoney<T extends { id: number; amount: number; note: string; appliedBy: string | null }>(key: string, userId: string, mine: T[]) {
  const unclear = mine.filter((r) => isUnclear(r.note, r.appliedBy));
  const payable = mine.filter((r) => !unclear.includes(r));
  const net = total(payable);
  const pay = net === 0 ? [] : payButtons(key, userId, net);
  return {
    payable, unclear, net, unclearSum: total(unclear),
    fields: unclear.length ? [unclearField(unclear.map((r) => ({ amount: r.amount, note: r.note, applied_by: r.appliedBy })))] : [],
    buttons: [...pay, ...(unclear.length ? unclearButtons(key, userId, pay.length > 0) : [])],
    footer: unclear.length ? "Check UnbelievaBoat: see below" : net === 0 ? "Nothing to pay" : "Not paid yet",
  };
}

const linesOf = (db: ReturnType<typeof supabaseAdmin>, leagueId: string, userId: string, key: string) =>
  db.from("market_ledger").select("id, amount, note, applied_at, applied_by").eq("league_id", leagueId).eq("user_id", userId).eq("report_key", key);

/** What Pay and the watcher reach outside for; tests pass fakes. */
export type PayDeps = {
  db: () => ReturnType<typeof supabaseAdmin>;
  link: (userId: string) => Promise<{ id: string; name: string } | null>;
  move: typeof moveTickets;
  dc: typeof dc;
  sleep: typeof sleep;
  now: () => number;
};
const REAL: PayDeps = { db: supabaseAdmin, link: (u) => discordLinkOf(u), move: moveTickets, dc, sleep, now: () => Date.now() };

/** A clear refusal (UnbelievaBoat's 4xx, or the move was never logged) means nothing moved. A 408 isn't one. */
const REFUSED = /^UnbelievaBoat (?!408)4\d\d|^Couldn't log/;

/** A write that matters after a send: up to three tries. Null when it never went through. */
async function write(what: string, run: () => PromiseLike<{ data: unknown[] | null; error: { message: string } | null }>): Promise<number | null> {
  for (let attempt = 0; attempt < 3; attempt++) {
    const { data, error } = await run();
    if (!error) return (data || []).length;
    console.error("payout ledger write", what, error.message);
  }
  return null;
}

export type RunWatch = { leagueId: string; key: string; userId: string; adminId: string; channelId: string; since: number; token: string; amount: number; discordId: string | null };

/** Pay (mpp): the card waits for the command and the admin gets it privately (`command`, alone in its message so
 *  Copy Text copies exactly it); `watch` tells the route to look for UnbelievaBoat's reply (watchForRun).
 *  I ran it (mpa): marks it paid by hand. Undo / Cancel (mpu): back to unpaid. For lines that may already have been
 *  sent: mpx marks them paid, mpr frees them to be paid again. Returns the card update (type 7). */
export async function payoutButton(leagueId: string, customId: string, by: string, embeds: Embed[], cfg?: TicketsConfig | null, ctx?: { adminId?: string; channelId?: string }, deps: PayDeps = REAL): Promise<{ type: number; data: Record<string, unknown>; command?: string; watch?: RunWatch }> {
  const [kind, key, userId] = customId.split("|");
  const db = deps.db();
  const e = { ...(embeds[0] || {}) };
  const now = new Date(deps.now());
  const reply = (content: string) => ({ type: 4, data: { content, flags: 1 << 6 } });
  const { data, error: le } = await linesOf(db, leagueId, userId, key);
  if (le) return reply(`Couldn't read that card: ${le.message}`);
  const lines = (data || []) as Line[];
  const open = lines.filter((r) => !r.applied_at);
  const unclear = open.filter((r) => isUnclear(r.note, r.applied_by));
  const payable = open.filter((r) => !unclear.includes(r));
  const amount = total(payable);

  /** The updated card. `left`: lines still to be checked. `net`: what's to pay now, if the card may say otherwise. */
  const card = (footer: string, buttons: Button[], left: Line[] = unclear, net?: number, checks?: Button[]) => {
    const fields = fieldsWith(e, left);
    const shown = { ...e };
    if (net !== undefined && shown.description && !shown.description.includes(`**Net: ${signed(net)} Tickets**`)) {
      shown.description = shown.description.replace(/\*\*Net: [\s\S]*$/, `**Net: ${signed(net)} Tickets**\nUse the buttons below.`);
      shown.title = shown.title?.replace(/ · (?:even|check UnbelievaBoat|[+−]?[\d,]+ Tickets)$/, ` · ${signed(net)} Tickets`);
    }
    const components = [...buttons, ...(checks ?? (left.length ? unclearButtons(key, userId, buttons.length > 0) : []))];
    return { type: 7, data: { embeds: [{ ...shown, fields, footer: { text: footer } }], components: components.length ? [{ type: 1, components }] : [], allowed_mentions: { parse: [] } } };
  };
  /** The buttons for what's free to pay on this card. */
  const rest = (free: Line[]): Button[] => {
    if (!free.length) return [];
    if (free.some((r) => /^waiting/.test(r.applied_by || ""))) return [markRunButton(key, userId), undoButton(key, userId, "Cancel")];
    return total(free) === 0 ? [markRunButton(key, userId)] : payButtons(key, userId, total(free));
  };
  const sentByMove = lines.some((r) => /paid move \d+/.test(r.applied_by || ""));
  /** Nothing free to pay, but something to check. */
  const onlyUnclear = () => unclear.some((r) => inFlight(r.applied_by, now.getTime()))
    ? reply("Someone is already paying this card.")
    : card("⚠️ Check UnbelievaBoat before paying again", [], unclear, amount);

  if (kind === "mpx" || kind === "mpr") {
    if (!unclear.length) return reply("Nothing left to check on this card.");
    if (unclear.some((r) => inFlight(r.applied_by, now.getTime()))) return reply("That payment may still be on its way. Give it a couple of minutes.");
    const sent = kind === "mpx";
    const freed = (r: Line) => (resting(r.note) ? `${CONFIRMED} · ${by}`.slice(0, 64) : null);
    const res = await swap(db, unclear, (r) => (sent ? { applied_at: now.toISOString(), applied_by: `checked sent · ${by}`.slice(0, 64) } : { applied_by: freed(r) }));
    if (res.error) return reply(`Couldn't save that: ${res.error}`);
    if (res.ids.length !== unclear.length) return reply("That card changed in the meantime. Try again.");
    if (sent) {
      const after = rest(payable);
      return card(`✅ Earlier send of ${n0(total(unclear))} marked paid by ${by} · ${fmtET(now)}`, after.length || sentByMove ? after : [undoButton(key, userId)], []);
    }
    const free = [...payable, ...unclear.map((r) => ({ ...r, applied_by: freed(r) }))];
    const out = payable.filter((r) => /^waiting/.test(r.applied_by || ""));
    return card(`Not paid yet · ${by} checked: the earlier send didn't go through${out.length ? ` · still waiting on the command for ${n0(Math.abs(total(out)))}` : ""}`, rest(free), [], total(free));
  }

  if (kind === "mpu") {
    // Cancel only lets go of a card waiting for its command; Undo reopens lines marked paid
    const waiting = payable.filter((r) => /^waiting/.test(r.applied_by || ""));
    // money already sent through UnbelievaBoat can't be "unpaid" here: that would let the card be paid twice
    if (!waiting.length && sentByMove) return reply("That was sent through UnbelievaBoat, so it can't be undone here. To take it back, run /remove-money by hand.");
    const back = waiting.length ? waiting : lines.filter((r) => r.applied_at);
    // (an older card's "Not paid (try again)" is also mpu: it gets the buttons that act on those lines)
    if (!back.length && !payable.length && unclear.length) return onlyUnclear();
    const reopened = (r: Line): Line => ({
      ...r, applied_at: null,
      // what was checked and found sent goes back to "check", never straight to payable
      applied_by: !r.applied_at ? resting(r.note) : /^checked sent/.test(r.applied_by || "") ? "check UnbelievaBoat · undone" : null,
    });
    const res = await swap(db, back, (r) => (r.applied_at ? { applied_at: null, applied_by: reopened(r).applied_by } : { applied_by: reopened(r).applied_by }));
    if (res.error) return reply(`Couldn't save that: ${res.error}`);
    if (res.ids.length !== back.length) return reply("That card changed in the meantime. Try again.");
    const unpaid = lines.map((r) => (back.includes(r) ? reopened(r) : r)).filter((r) => !r.applied_at);
    const left = unpaid.filter((r) => isUnclear(r.note, r.applied_by));
    const free = unpaid.filter((r) => !left.includes(r));
    return card("Not paid yet", rest(free), left, total(free));
  }
  if (!open.length) return reply("Already marked paid.");
  if (!payable.length) return onlyUnclear();
  if (kind === "mpa") {
    // on a card waiting for its command, "it" is that command: lines freed since then aren't in it
    const waiting = payable.filter((r) => /^waiting/.test(r.applied_by || ""));
    const ran = waiting.length ? waiting : payable;
    const res = await swap(db, ran, () => ({ applied_at: now.toISOString(), applied_by: `${by} (by hand)`.slice(0, 64) }));
    if (res.error) return reply(`Couldn't save that: ${res.error}`);
    if (res.ids.length !== ran.length) return reply("That card changed in the meantime. Try again.");
    const still = payable.filter((r) => !ran.includes(r));
    return card(`✅ Paid · marked by ${by} · ${fmtET(now)}`, [...rest(still), undoButton(key, userId)], unclear, still.length ? total(still) : undefined);
  }
  if (kind !== "mpp") return reply("Unknown button.");
  let disc: { id: string; name: string } | null;
  try { disc = await deps.link(userId); }
  catch (err) { console.error("payout discord link", (err as Error).message); return reply("Couldn't look up their Discord link, try again."); }
  // Prizes (adds) are sent to UnbelievaBoat by the bot (Nick, 2026-12-11). Anything else, or a member with no
  // Discord link, keeps the old flow: the admin gets the command and runs it by hand.
  if (cfg && disc && amount > 0) {
    // claim first (one admin tap wins, a double tap or a second admin finds nothing to claim), then send once
    const claim = `paying ${ctx?.adminId || "?"} ${now.getTime().toString(36)}`.slice(0, 64);
    const { data: got, error: ce } = await db.from("market_ledger").update({ applied_by: claim }).in("id", payable.map((r) => r.id))
      .is("applied_at", null).or(FREE).select("id, amount");
    if (ce) return reply(`Couldn't save that: ${ce.message}`);
    if (!got?.length) return reply("Someone is already paying this card.");
    const ids = got.map((r) => Number(r.id));
    const claimed = payable.filter((r) => ids.includes(r.id));
    const sending = total(got); // only what this tap claimed
    const release = async () => {
      let ok = true;
      for (const to of [null, CONFIRMED]) {
        const group = claimed.filter((r) => resting(r.note) === to).map((r) => r.id);
        if (group.length && (await write("release", () => db.from("market_ledger").update({ applied_by: to }).in("id", group).eq("applied_by", claim).select("id"))) == null) ok = false;
      }
      return ok;
    };
    if (sending <= 0) {
      return (await release()) ? reply("That card changed and there's nothing to send now. Tap again.") : reply("Nothing was sent, but the card couldn't be unlocked. Try again in a couple of minutes.");
    }
    const yr = Number(key.slice(0, 4)) || now.getFullYear();
    let mv: Awaited<ReturnType<typeof moveTickets>>;
    try { mv = await deps.move({ cfg, leagueId, book: bookKey(yr, true), userId, discordId: disc.id, amount: sending, kind: "payout", reason: `CFM Markets weekly prize · paid by ${by}` }); }
    catch (err) { mv = { ok: false, id: null, error: (err as Error).message }; }
    const stuck = [...unclear, ...claimed.map((r) => ({ ...r, applied_by: claim }))];
    if (mv.ok) {
      const stamp = `${by} · paid move ${mv.id}`.slice(0, 64);
      const saved = await write(`paid move ${mv.id}`, () => db.from("market_ledger").update({ applied_at: new Date(deps.now()).toISOString(), applied_by: stamp }).in("id", ids).eq("applied_by", claim).select("id"));
      if (saved !== ids.length) {
        // the Tickets are gone: the claim stays, so no Pay can send them again. Only "it was sent" is offered.
        console.error("payout sent but not recorded", { leagueId, key, userId, move: mv.id, amount: sending });
        return card(`⚠️ Sent ${n0(sending)} Tickets (move ${mv.id}) but couldn't record it. Don't pay this again.`, [], stuck, undefined, unclear.length ? [] : [checkedSentButton(key, userId, false)]);
      }
      return card(`✅ Paid ${n0(sending)} Tickets · ${by} · ${fmtET(now)}${mv.balance != null ? ` · balance now ${n0(mv.balance)}` : ""}`, [], unclear, sending);
    }
    const error = mv.error || "";
    if (REFUSED.test(error)) {
      const why = /404/.test(error) ? "UnbelievaBoat doesn't know this member in the server (or the CFM Manager app isn't authorized there)." : /40[13]/.test(error) ? "UnbelievaBoat refused: the CFM Manager app isn't authorized for this server." : error.slice(0, 160);
      if (!(await release())) return card(`❌ Not paid: ${why} The card couldn't be unlocked: in a couple of minutes tap Not paid (try again).`, [], stuck);
      return card(`❌ Not paid: ${why} Try again, or pay by hand and tap I ran it.`, [...payButtons(key, userId, sending), markRunButton(key, userId)], unclear, sending);
    }
    // timeout / server error: it may have gone through. Keep it claimed so nobody pays it twice.
    const check = `check UnbelievaBoat · move ${mv.id ?? "?"}`.slice(0, 64);
    const marked = await write(`check move ${mv.id ?? "?"}`, () => db.from("market_ledger").update({ applied_by: check }).in("id", ids).eq("applied_by", claim).select("id"));
    const left = marked === ids.length ? [...unclear, ...claimed.map((r) => ({ ...r, applied_by: check }))] : stuck;
    return card("⚠️ UnbelievaBoat didn't answer: check their balance before paying again. If it went through tap I ran it; if not, tap Not paid.", [], left);
  }
  // fallback: wait for the command to be run
  const token = `waiting ${ctx?.adminId || "?"} ${now.getTime().toString(36)}`.slice(0, 64);
  const { data: got, error } = await db.from("market_ledger").update({ applied_by: token }).in("id", payable.map((r) => r.id))
    .is("applied_at", null).or(FREE).select("id, amount");
  if (error) return reply(`Couldn't save that: ${error.message}`);
  if (!got?.length) return reply("Someone is already paying this card.");
  const owed = total(got);
  const verb = owed > 0 ? "add" : "remove";
  const command = disc
    ? `/${verb}-money target: <@${disc.id}> amount: ${Math.abs(owed)}${cfg?.field === "bank" ? "\n-# Tickets go in bank in this league." : ""}\n-# Run it in this channel within 4 minutes and the card marks itself paid.`
    : `${owed > 0 ? "Add" : "Remove"} ${n0(Math.abs(owed))} Tickets by hand (this member hasn't linked Discord with /connect), then tap **I ran it** on the card.`;
  return {
    ...card(`⏳ Waiting for /${verb}-money from ${by} in this channel · ${fmtET(now)}`, [markRunButton(key, userId), undoButton(key, userId, "Cancel")], unclear, owed),
    command,
    watch: disc && ctx?.adminId && ctx.channelId ? { leagueId, key, userId, adminId: ctx.adminId, channelId: ctx.channelId, since: now.getTime(), token, amount: owed, discordId: disc.id } : undefined,
  };
}

const DISCORD_EPOCH = BigInt(1420070400000);
const snowflakeAt = (ms: number) => ((BigInt(ms) - DISCORD_EPOCH) << BigInt(22)).toString();
type Msg = { id: string; author?: { id: string; bot?: boolean }; content?: string; embeds?: { title?: string; description?: string; fields?: { value: string }[] }[];
  interaction?: { name?: string; user?: { id: string } }; interaction_metadata?: { name?: string; user?: { id: string } } };

/** Is a reply's text about this member and exactly this many Tickets? 5,000 isn't 500, and ids aren't amounts. */
function replyMatches(text: string, discordId: string | null, amount: number): boolean {
  if (!discordId || !new RegExp(`(?<!\\d)${discordId}(?!\\d)`).test(text)) return false;
  const words = text.replace(/<(?:a?:\w+:|@[!&]?|#)\d+>/g, " ");
  return (words.match(/\d+(?:[.,]\d+)*/g) || []).some((n) => Number(n.replace(/,/g, "")) === amount);
}

/** After Pay: watch the payouts channel for UnbelievaBoat's reply to the admin's /add-money (or /remove-money),
 *  for up to ~4 minutes. A reply counts when it answers that admin's command of the right name; if the bot can
 *  read the reply's text, the member's mention and the exact amount must both be in it. Each reply pays one card only.
 *  Stops when the card is marked or cancelled some other way. Returns the card update, or null if nothing to change. */
export async function watchForRun(w: RunWatch, embeds: Embed[], by: string, deps: PayDeps = REAL): Promise<Record<string, unknown> | null> {
  const db = deps.db();
  const name = `${w.amount > 0 ? "add" : "remove"}-money`;
  const after = snowflakeAt(w.since - 5_000);
  const e = { ...(embeds[0] || {}) };
  const amt = Math.abs(w.amount);
  const deadline = deps.now() + 240_000;
  /** The card update, keeping the warning and buttons for any lines still to be checked. */
  const update = (footer: string, buttons: Button[], lines: Line[]) => {
    const left = lines.filter((r) => !r.applied_at && isUnclear(r.note, r.applied_by));
    return { embeds: [{ ...e, fields: fieldsWith(e, left), footer: { text: footer } }], components: [{ type: 1, components: [...buttons, ...(left.length ? unclearButtons(w.key, w.userId, true) : [])] }], allowed_mentions: { parse: [] } };
  };
  /** Free lines this wait doesn't cover (freed after the command was given). */
  const others = (lines: Line[]) => lines.filter((r) => !r.applied_at && r.applied_by !== w.token && !isUnclear(r.note, r.applied_by));
  while (deps.now() < deadline) {
    await deps.sleep(10_000); // was 5 s: fewer Discord calls (global rate limit, 2026-12-11)
    const { data: lines, error: le } = await linesOf(db, w.leagueId, w.userId, w.key);
    if (le) continue;
    const mine = ((lines || []) as Line[]).filter((r) => !r.applied_at && r.applied_by === w.token);
    if (!mine.length) return null; // marked by hand, cancelled, or another Pay tap took over
    const r = await deps.dc("GET", `/channels/${w.channelId}/messages?after=${after}&limit=50`);
    if (!r.ok) continue;
    const msgs = (Array.isArray(r.data) ? (r.data as unknown as Msg[]) : []).sort((x, y) => (BigInt(x.id) < BigInt(y.id) ? -1 : 1));
    for (const m of msgs) {
      const meta = m.interaction_metadata || m.interaction;
      const cmd = m.interaction?.name || m.interaction_metadata?.name || "";
      if (!m.author?.bot || meta?.user?.id !== w.adminId || !cmd.split(" ")[0].endsWith(name)) continue;
      const text = [m.content, ...(m.embeds || []).flatMap((x) => [x.title, x.description, ...(x.fields || []).map((f) => f.value)])].filter(Boolean).join(" ");
      if (text && !replyMatches(text, w.discordId, amt)) continue; // readable, but about someone or something else
      const { data: used, error: ue } = await db.from("market_ledger").select("id").eq("league_id", w.leagueId).like("applied_by", `%msg ${m.id}%`).limit(1);
      if (ue || used?.length) continue; // can't tell, or that reply already paid another card
      const now = new Date(deps.now());
      const { data: done } = await db.from("market_ledger").update({ applied_at: now.toISOString(), applied_by: `${by} · msg ${m.id}`.slice(0, 64) })
        .in("id", mine.map((x) => x.id)).is("applied_at", null).eq("applied_by", w.token).select("id");
      if (!done?.length) return null;
      const still = total(others((lines || []) as Line[]));
      return update(`✅ Paid · ${by} ran /${name} · ${fmtET(now)}`, [...(still ? payButtons(w.key, w.userId, still) : []), undoButton(w.key, w.userId)], (lines || []) as Line[]);
    }
  }
  // not seen: put the card back so it can be marked by hand or paid again
  const { data: last } = await linesOf(db, w.leagueId, w.userId, w.key);
  const waiting = ((last || []) as Line[]).filter((r) => !r.applied_at && r.applied_by === w.token);
  const res = await swap(db, waiting, (r) => ({ applied_by: resting(r.note) }));
  if (res.error) console.error("payout watch release", res.error);
  const free = total([...waiting, ...others((last || []) as Line[])]);
  return update(`Didn't see /${name} run here within 4 minutes. Ran it somewhere else? Tap I ran it. Otherwise tap Pay again.`,
    [...payButtons(w.key, w.userId, free || w.amount || 1), markRunButton(w.key, w.userId)], (last || []) as Line[]);
}
