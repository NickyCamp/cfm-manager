// "Previous Week Payouts" (Nick, 2026-11-14): the bot no longer moves Tickets itself.
// After each advance it posts a fresh #previous-week-payouts channel in the Markets
// category: one message per member who bet, with every settled bet, its net gain/loss,
// a ready-to-copy UnbelievaBoat command, and an Applied button for admins. Lines not
// applied by the next advance carry over into the next report (nothing is lost when the
// old channel is replaced). The site already counts every result in members' balances,
// so it's right even before admins apply them.
import { leagueSettingsById } from "@/lib/leagueSettings";
import { supabaseAdmin } from "@/lib/supabase/server";
import { allRows, closeTimes, fmtET, fmtETSec, ledgerRows, memberNames, type LedgerRow } from "@/lib/marketStore";
import { bookKey, discordLinkOf, moveTickets, REFUSED, type TicketsConfig } from "@/lib/tickets";
import { claimedAt, CONFIRMED, flagOf, FREE_FILTER, inFlight, isAwaited, isUnclear, moveOf, reopenedAs, resting, swap, total, unclearGroups, write, type FlagKind, type Line } from "@/lib/payoutLines";
import { getWeekSettledBets, type MySettled } from "@/lib/betBoardLoad";
import { floatersOf } from "@/lib/floaters";
import { prizeBook, prizeRulesOf, prizeThreshold, rulesForWeek, weekProtected, weekStartOf } from "@/lib/marketMode";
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

/** What the report reads from the database and accounts; tests pass their own. */
export type ReportDeps = {
  db: () => ReturnType<typeof supabaseAdmin>;
  ledger: typeof ledgerRows;
  settings: typeof leagueSettingsById;
  names: typeof memberNames;
  closes: typeof closeTimes;
  link: PayDeps["link"];
};

/** Builds and posts the report. Returns the new state (channel, report key) and a summary line. */
export async function postPayoutReport(a: {
  slug: string; leagueId: string; guildId: string; categoryId: string; d: LeagueData; book: MarketBook; tickets: TicketsConfig; prev?: PayoutState; title?: string;
  /** Option B: cards only for members with prize lines (play-balance bets cost no Tickets). */
  prizeMode?: boolean;
  /** Option B: the game week (index) the report is for; every member who bet in it gets a card with their bets. */
  week?: number | null;
  /** Something the admins should know about this report (prizes that couldn't be awarded). */
  warning?: string;
}, deps: ReportDeps = { db: supabaseAdmin, ledger: ledgerRows, settings: leagueSettingsById, names: memberNames, closes: closeTimes, link: (u) => discordLinkOf(u) }): Promise<{ state: PayoutState; text: string }> {
  const db = deps.db();
  const now = new Date();
  const reportKey = `${a.d.season.year}-${a.d.season.stage}-${a.d.season.week}.${now.getTime().toString(36)}`;
  const since = a.prev?.since || new Date(now.getTime() - 8 * 86400_000).toISOString();
  const rows = (await deps.ledger(a.leagueId, { unapplied: true })).reverse();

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
  const lgSettings = a.prizeMode ? await deps.settings(a.leagueId) : null;
  const firstTier = a.prizeMode ? prizeThreshold(1, rulesForWeek(prizeRulesOf(lgSettings || {}), a.week)) : 0;
  const book = a.week != null ? prizeBook(a.d.season.year, a.week) : null;
  const history = a.prizeMode && book != null && weekProtected(lgSettings, book) ? await weekTrades(a.leagueId, book) : null;
  const protectedProfit = (user: string) => (history ? prizeProfit(history.trades.get(user) || [], history.voids, weekStartOf(lgSettings, book!)) : null);
  // floaters (Nick, 2026-12-09) get no card: nothing to pay them. Only a line to pay (none for floater weeks) brings one back.
  const floaters = floatersOf(lgSettings ?? (await deps.settings(a.leagueId)));
  const users = [...new Set([...rows.map((r) => r.userId), ...(a.prizeMode ? [...weekBets.keys()] : recent.map((r) => r.user_id))])]
    .filter((u) => !floaters[u] || rows.some((r) => r.userId === u));
  const names = await deps.names(users);
  const { data: mem } = await db.from("league_members").select("user_id, team_abbr").eq("league_id", a.leagueId);
  const teamOf = new Map((mem || []).map((r) => [r.user_id, r.team_abbr || ""]));

  // kickoff check: listed kickoff vs. each member's last bet on that game
  const gameIds = [...new Set(rows.map((r) => gameOf(r.market)).filter((x): x is number => Boolean(x)))];
  const closes = await deps.closes(a.leagueId, a.d.season.year);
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

  type Card = { userId: string; name: string; net: number; embed: Embed; ids: number[]; zero: { id: number; applied_by: string | null }[]; sends: number; bets: number; rows: Button[][] };
  const cards: Card[] = [];
  for (const uid of users) {
    const mine = rows.filter((r) => r.userId === uid);
    const later = await laterTrades(db, a.leagueId, uid, mine);
    const money = cardMoney(reportKey, uid, mine, now.getTime(), { later });
    const { net } = money;
    // undefined: couldn't look it up, which isn't "not linked" (no "by hand" for that)
    const disc = await deps.link(uid).catch((e: Error) => { console.error("payouts discord link", e.message); return undefined; });
    const name = names.get(uid) || "Member";
    const bets = weekBets.get(uid) ?? [];
    const lines = [...bets.map(betLine), ...(bets.length ? [weekNetLine(bets, firstTier, mine.length > 0, protectedProfit(uid))] : []), ...money.payable.map(lineFor)];
    let desc = "";
    for (let i = 0; i < lines.length; i++) {
      const next = `${desc}${lines[i]}\n`;
      if (next.length > 3300) { desc += `…and ${lines.length - i} more on the site.\n`; break; }
      desc = next;
    }
    if (!lines.length) desc = money.unclear.length || money.waiting.length ? "Nothing new to pay.\n" : "No bets settled since the last report.\n";
    const fields: NonNullable<Embed["fields"]> = [];
    const checks = [...new Set(mine.map((r) => gameOf(r.market)).filter((x): x is number => Boolean(x)))].map((g) => {
      const c = closes.get(g), lb = lastBet.get(`${uid}|${g}`);
      const late = c && lb && Date.parse(lb) >= Date.parse(c.closeAt);
      return `${late ? "⚠️ " : ""}${gameName(g)}: kickoff ${c ? `${c.kind === "verified" ? "verified" : "listed"} ${fmtET(c.closeAt)}` : "not set"} · last bet ${lb ? fmtET(lb) : "—"}`;
    });
    if (checks.length) fields.push({ name: "Kickoff check", value: clip(checks.join("\n"), 1024) });
    const ob = openBy.get(uid);
    if (ob) fields.push({ name: "Still open (not counted yet)", value: `${ob.n} bet${ob.n === 1 ? "" : "s"}, ${n0(ob.cost)} Tickets staked` });
    const who = disc ? `<@${disc.id}>` : `${name} (${disc === undefined ? "couldn't check their Discord link" : "no Discord linked"})`;
    const cmd = net === 0 ? "Nothing to add or remove." : disc
      ? payCommand(net, disc.id, a.tickets.field)
      : disc === undefined ? `Couldn't check whether they've linked Discord: tap ${net > 0 ? "Pay" : "Take"}, which checks again.`
      : `${net > 0 ? "Add" : "Remove"} ${n0(Math.abs(net))} Tickets ${net > 0 ? "to" : "from"} ${name} by hand.`;
    const embed: Embed = {
      title: clip(`${name}${teamOf.get(uid) ? ` · ${teamOf.get(uid)}` : ""} · ${net !== 0 ? `${signed(net)} Tickets` : money.unclear.length ? (money.onlyFlags ? "needs a check" : "check UnbelievaBoat") : money.waiting.length ? "in progress" : "even"}`, 256),
      color: net > 0 ? GREEN_C : net < 0 ? 0xc62828 : BRAND,
      description: `${who}\n${desc}\n**Net: ${signed(net)} Tickets**\n${cmd}`,
      footer: { text: money.footer },
    };
    // the warnings get what the rest of the card leaves
    const sized = cardMoney(reportKey, uid, mine, now.getTime(), { later, space: CARD_MAX - size({ ...embed, fields }) });
    cards.push({
      userId: uid, name, net, ids: mine.map((r) => r.id), zero: net === 0 ? money.payable.map((r) => ({ id: r.id, applied_by: r.appliedBy })) : [], sends: money.unclearSum - money.flaggedSum, bets: money.flaggedSum, rows: sized.rows,
      embed: fitCard({ ...embed, fields: [...sized.fields, ...fields] }),
    });
  }
  cards.sort((x, y) => x.name.localeCompare(y.name));

  const add = cards.filter((c) => c.net > 0).reduce((s, c) => s + c.net, 0);
  const remove = cards.filter((c) => c.net < 0).reduce((s, c) => s - c.net, 0);
  const toCheck = cards.reduce((s, c) => s + c.sends, 0), toSettle = cards.reduce((s, c) => s + c.bets, 0);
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
      ]).concat(toCheck ? [`⚠️ **${n0(toCheck)}** Tickets from earlier sends aren't in that total: check UnbelievaBoat, then use the buttons on those cards.`] : [])
        .concat(toSettle ? [`⚠️ **${n0(toSettle)}** Tickets from stakes or sales that weren't confirmed aren't in that total: check them as each card says, then use its buttons.`] : [])
        .concat(a.warning ? [a.warning] : []).join("\n\n"),
      footer: { text: `Report ${reportKey} · posted ${fmtET(now)}` },
    }],
  });

  // mark which report each line was shown in; lines that net to zero need nothing from admins
  const allIds = cards.flatMap((c) => c.ids);
  // (a failed write is logged; a card whose lines didn't get the key says it's out of date when tapped)
  for (let i = 0; i < allIds.length; i += 200) await write(`report ${reportKey}`, () => db.from("market_ledger").update({ report_key: reportKey }).in("id", allIds.slice(i, i + 200)).select("id"));
  const zero = cards.flatMap((c) => c.zero);
  for (let i = 0; i < zero.length; i += 200) {
    const part = zero.slice(i, i + 200);
    await write(`net zero ${reportKey}`, () => db.from("market_ledger").update({ applied_at: now.toISOString(), applied_by: "nothing to apply (net 0)" }).in("id", part.map((r) => r.id)).is("applied_at", null).or(FREE_FILTER).select("id"));
  }

  let failed = 0; // (their lines are unpaid, so the next report has them again)
  for (const c of cards) {
    const res = await dc("POST", `/channels/${channelId}/messages`, {
      embeds: [c.embed], allowed_mentions: { parse: [] },
      components: actionRows(c.rows),
    }).catch((err) => ({ ok: false, status: 0, data: { message: (err as Error).message } as Record<string, unknown> }));
    if (!res.ok) { failed++; console.error("payouts card post", c.userId, res.status, String(res.data.message || "")); }
    await sleep(250);
  }
  const missed = failed ? ` ⚠️ ${failed} card${failed === 1 ? "" : "s"} failed to post: post the report again.` : "";
  return { state: { channelId, reportKey, since: now.toISOString() }, text: `Payouts report posted: ${cards.length} member${cards.length === 1 ? "" : "s"}, add ${n0(add)}, remove ${n0(remove)} Tickets.${missed}${a.warning ? ` ${a.warning}` : ""}` };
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
  { type: 2, style: 3, label: `${net > 0 ? "Pay" : "Take"} ${n0(Math.abs(net))} Tickets`, emoji: { name: "🎟️" }, custom_id: `mpp|${key}|${userId}|${net}` }, // the amount shown, so Pay never sends another
];
/** The command holding a line: the time part of "waiting <admin> <time36>". I ran it and Cancel name theirs, so they
 *  never answer for another one. */
const commandOf = (appliedBy: string | null | undefined): string | null => /^waiting \S+ ([0-9a-z]+)$/.exec(appliedBy || "")?.[1] ?? null;
/** applied_by for a command's lines once the watcher lets them go: free to pay, and still known to be that command's.
 *  Anything else freed meanwhile (Not paid, Undo) doesn't carry it. */
const releasedBy = (command: string) => `${CONFIRMED}, released ${command}`;
/** The command that let a line go, when its stamp says. */
const letGoBy = (appliedBy: string | null | undefined): string | null => (appliedBy?.startsWith(releasedBy("")) ? appliedBy.slice(releasedBy("").length) : null);
const isReleased = (r: { applied_by: string | null }) => letGoBy(r.applied_by) != null;
/** `command`, or "free|<amount shown>": no command to answer for, only that much that's free. */
const markRunButton = (key: string, userId: string, command: string, tag = ""): Button => ({ type: 2, style: 2, label: `I ran it ✓${tag}`, custom_id: `mpa|${key}|${userId}|${command}` });
const undoButton = (key: string, userId: string): Button => ({ type: 2, style: 2, label: "Undo (marks it unpaid)", custom_id: `mpu|${key}|${userId}|undo` });
const cancelButton = (key: string, userId: string, command: string, tag = ""): Button => ({ type: 2, style: 2, label: `Cancel${tag}`, custom_id: `mpu|${key}|${userId}|cancel|${command}` });
/** A line as a card or the ledger has it. */
type Out = { amount: number | string; applied_by?: string | null; appliedBy?: string | null };
/** Lines grouped by the command their applied_by names, newest command first. */
function byCommand(lines: Out[], of: (appliedBy: string | null | undefined) => string | null): [string, Out[]][] {
  const groups = new Map<string, Out[]>();
  for (const l of lines) {
    const c = of(l.applied_by ?? l.appliedBy);
    if (c) groups.set(c, [...(groups.get(c) || []), l]);
  }
  return [...groups].sort((x, y) => parseInt(y[0], 36) - parseInt(x[0], 36));
}
/** I ran it for each command that was let go and still has lines free: it marks those lines only ("r": its 5th part). */
const letGoButtons = (key: string, userId: string, free: Out[]): Button[] =>
  byCommand(free, letGoBy).map(([c, lines]) => markRunButton(key, userId, `${c}|r`, ` · ${n0(total(lines))}`));
const isLetGoButton = (b: Button) => { const [kind, , , , fifth] = b.custom_id.split("|"); return kind === "mpa" && fifth === "r"; };
/** Said on a card that has one, so a command run somewhere else isn't paid again. */
const LET_GO = { name: "⚠️ Released without a reply", value: "UnbelievaBoat's reply was never seen for a command, so its lines are free again. If that command was run somewhere else, tap its I ran it button (it shows the amount), not Pay." };
/** A card's own buttons: Pay for what's free, I ran it for each command that was let go, and I ran it / Cancel for
 *  every command that's out, newest first (mainRows lays them out). */
function mainButtons(key: string, userId: string, free: Out[], awaited: Out[]): Button[] {
  const net = total(free);
  const pay = net === 0 ? [] : payButtons(key, userId, net);
  const letGo = letGoButtons(key, userId, free);
  const newest = byCommand(awaited, commandOf);
  if (newest.length) return [...pay, ...letGo, ...newest.flatMap(([c, lines]) => {
    const tag = newest.length > 1 ? ` · ${n0(total(lines))}` : "";
    return [markRunButton(key, userId, c, tag), cancelButton(key, userId, c, tag)];
  })];
  return pay.length || !free.length ? [...pay, ...letGo] : [markRunButton(key, userId, `free|${net}`), ...letGo];
}
/** Those buttons in rows of at most 5, a command's I ran it and Cancel never split. */
function mainRows(main: Button[]): Button[][] {
  const rows: Button[][] = [];
  for (let i = 0; i < main.length; i++) {
    const unit = main[i].custom_id.startsWith("mpa|") && main[i + 1]?.custom_id.includes("|cancel|") ? [main[i], main[++i]] : [main[i]];
    const row = rows[rows.length - 1];
    if (row && row.length + unit.length <= 5) row.push(...unit); else rows.push(unit);
  }
  return rows;
}

/** For each kind of flagged line: the buttons (nothing is owed / it's owed) and why it's owed once freed. */
const FLAGS: Record<FlagKind, { nothing: string; owed: string; freed: string }> = {
  stake: { nothing: "Bet is there: owe nothing", owed: "No bet: pay it back", freed: "there's no bet, so the stake is owed" },
  timeout: { nothing: "Not taken: owe nothing", owed: "Taken: pay it back", freed: "the stake was taken, so it's owed back" },
  sale: { nothing: "Still open: owe nothing", owed: "Bet was sold: pay it", freed: "the bet was sold, so it's owed" },
};
type Unsure = { id: number; amount: number | string; note: string | null; applied_by: string | null; later?: string };
const wasSent = (group: Unsure[]) => /^sent move/.test(group[0].applied_by || "");
/** Discord allows 5 rows: each send to check gets its own, under the card's own buttons. */
const groupRoom = (main: Button[]) => Math.max(0, 5 - mainRows(main).length);
/** For each send to check: mpx = it went through, mpr = it didn't (not offered when UnbelievaBoat confirmed it). */
function unclearRows(key: string, userId: string, main: Button[], lines: Unsure[], hidden: Set<number>): Button[][] {
  const groups = unclearGroups(lines);
  return groups.slice(0, groupRoom(main)).map((g, i) => {
    if (hidden.has(g[0].id)) return []; // the card has no room to say what it is
    const id = `${key}|${userId}|${g[0].id}`;
    const tag = groups.length > 1 ? ` · #${i + 1}, ${n0(total(g))}` : "";
    const also = main.length && groups.length === 1 ? "Earlier: " : "";
    if (wasSent(g)) return [{ type: 2, style: 2, label: `Mark sent ✓${tag}`, custom_id: `mpx|${id}` }];
    const flag = flagOf(g[0].applied_by);
    if (flag) return [
      { type: 2, style: 2, label: `${FLAGS[flag.kind].nothing}${tag}`, custom_id: `mpx|${id}` },
      { type: 2, style: 4, label: `${FLAGS[flag.kind].owed}${tag}`, custom_id: `mpr|${id}` },
    ];
    return [
      { type: 2, style: 2, label: `${also}I ran it ✓${tag}`, custom_id: `mpx|${id}` },
      { type: 2, style: 4, label: `${also}Not paid (try again)${tag}`, custom_id: `mpr|${id}` },
    ];
  });
}
const actionRows = (rows: Button[][]) => rows.filter((r) => r.length).slice(0, 5).map((components) => ({ type: 1, components }));

const WARN = "⚠️ Check UnbelievaBoat", TO_CHECK = "⚠️ To check", BUSY = "⏳ In progress";
/** Discord refuses a message whose embed text adds up to more than this. */
const CARD_MAX = 6000;
const size = (e: Embed) => (e.title?.length ?? 0) + (e.description?.length ?? 0) + (e.footer?.text.length ?? 0) + (e.author?.name.length ?? 0) + (e.fields ?? []).reduce((s, f) => s + f.name.length + f.value.length, 0);
/** A card still over the limit loses bet lines from its description; the Net and command stay. */
function fitCard(e: Embed): Embed {
  const over = size(e) - CARD_MAX;
  if (over <= 0 || !e.description) return e;
  const at = e.description.lastIndexOf("\n**Net:");
  const tail = at >= 0 ? e.description.slice(at) : "", more = "…\nMore on the site.\n";
  return { ...e, description: `${e.description.slice(0, Math.max(0, e.description.length - over - tail.length - more.length))}${more}${tail}` };
}

/** One field for earlier sends, and one for each flagged stake or sale, which names its bet (the line's note), as many
 *  as `space` characters hold (always one). `hidden`: the flagged lines left off, which get no buttons either. */
function unclearFields(lines: Unsure[], main: Button[], space: number) {
  const groups = unclearGroups(lines);
  const room = groupRoom(main);
  const sends = lines.filter((l) => !flagOf(l.applied_by));
  const moves = [...new Set(sends.map(moveOf).filter(Boolean))];
  const about = (g: Unsure[]) => `${n0(total(g))} Tickets${moveOf(g[0]) ? ` · move ${moveOf(g[0])}` : ""}${wasSent(g) ? " · sent, but not recorded" : ""}`;
  const more = sends.length && groups.length > room ? `Buttons are shown for the first ${room}: settle those and post the report again for the rest.` : "";
  const fields: { name: string; value: string }[] = [];
  if (sends.length) {
    fields.push({ name: WARN, value: clip([
      `⚠️ ${n0(total(sends))} Tickets from an earlier Pay may already have been sent: check UnbelievaBoat${moves.length ? ` (move ${moves.join(", ")})` : ""}`,
      ...(groups.length > 1 ? groups.flatMap((g, i) => (flagOf(g[0].applied_by) ? [] : [`#${i + 1}: ${about(g)}`])) : wasSent(groups[0]) ? ["It was sent, but not recorded: tap Mark sent."] : []),
      ...(more ? [more] : []),
    ].join("\n"), 1024) });
  }
  const flagged = groups.map((g, i) => ({ g, i })).filter((x) => flagOf(x.g[0].applied_by));
  const rest = (n: number) => ({ name: TO_CHECK, value: `+${n} more, see the site's Payouts tab. Settle these and post the report again for the rest.` });
  let used = fields.reduce((s, f) => s + f.name.length + f.value.length, 0), shown = 0;
  for (const { g, i } of flagged) {
    if (i >= room) break;
    // what's needed to decide comes first, so a long name can't push it off the end
    const value = clip([`${n0(total(g))} Tickets · ${g[0].note}`, ...(g[0].later ? [g[0].later] : [])].join("\n"), 1024);
    const field = { name: `${TO_CHECK}${groups.length > 1 ? ` · #${i + 1}` : ""}`, value };
    const left = flagged.length - shown - 1, spare = left ? rest(left).name.length + rest(left).value.length : 0;
    if (shown && used + field.name.length + field.value.length + spare > space) break;
    fields.push(field);
    used += field.name.length + field.value.length;
    shown++;
  }
  if (shown < flagged.length) fields.push(rest(flagged.length - shown));
  return { fields, hidden: new Set(flagged.slice(shown).map((x) => x.g[0].id)) };
}

/** The card with its warnings brought up to date for the buttons and lines it now has, inside Discord's limit. */
function cardWith(e: Embed, main: Button[], left: Unsure[]) {
  const kept = [...(e.fields || []).filter((f) => f.name !== WARN && !f.name.startsWith(TO_CHECK) && f.name !== LET_GO.name && (f.name !== BUSY || main.some((b) => b.label.startsWith("Cancel")))),
    ...(main.some(isLetGoButton) ? [LET_GO] : [])];
  const unsure = left.length ? unclearFields(left, main, CARD_MAX - size({ ...e, fields: kept })) : { fields: [], hidden: new Set<number>() };
  return { embed: fitCard({ ...e, fields: [...kept, ...unsure.fields] }), hidden: unsure.hidden };
}

/** A flagged line, as far as looking for a retry needs it. */
type Flagged = { id: number; appliedBy: string | null; market: string | null | undefined; outcome: string | null | undefined; at: string | null | undefined };
/** A retry can go in while the first call is still hanging, so before the line saying so is written. */
const AROUND_MS = 30_000;
/** For each flagged line, the member's other Ticket buys and cancels on the same market and outcome, from shortly before
 *  the line was written on: a retry is its own trade, and an admin should see it before deciding. Says so when it
 *  couldn't look. */
async function laterTrades(db: ReturnType<typeof supabaseAdmin>, leagueId: string, userId: string, lines: Flagged[]): Promise<Map<number, string>> {
  const out = new Map<number, string>();
  for (const l of lines) {
    if (!(flagOf(l.appliedBy) || flagOf(reopenedAs(l.appliedBy))) || !l.market || !l.outcome || !l.at) continue;
    const { data, error } = await db.from("market_trades").select("id, season, created_at").eq("league_id", leagueId).eq("user_id", userId)
      .eq("market_key", l.market).eq("outcome_id", l.outcome).in("kind", ["buy", "sell"]).gt("created_at", new Date(Date.parse(l.at) - AROUND_MS).toISOString()).order("id").limit(50);
    if (error) { console.error("payouts later trades", error.message); out.set(l.id, "Couldn't look for a later trade: check the trade log."); continue; }
    const trades = (data || []).filter((t) => Number(t.season) % 10 === 1); // Tickets books
    const after = (t: { created_at: string }) => Date.parse(t.created_at) > Date.parse(l.at!);
    const name = (list: typeof trades) => `(#${list[0].id}, ${fmtETSec(list[0].created_at)})${list.length > 1 ? ` and ${list.length - 1} more` : ""}`;
    const near = trades.filter((t) => !after(t)), later = trades.filter(after);
    const said = [
      ...(near.length ? [`There's another trade around then ${name(near)}: check whether it's this attempt or a retry.`] : []),
      ...(later.length ? [`A later trade exists ${name(later)}.`] : []),
    ];
    if (said.length) out.set(l.id, said.join(" "));
  }
  return out;
}

/** What a new report card asks an admin to do. Lines that may already have been sent, or whose command an admin was
 *  just given, aren't part of the Pay total. */
export function cardMoney<T extends { id: number; amount: number; note: string; appliedBy: string | null }>(key: string, userId: string, mine: T[], now = Date.now(), opts: { space?: number; later?: Map<number, string> } = {}) {
  const unclear = mine.filter((r) => isUnclear(r.note, r.appliedBy, now));
  const waiting = mine.filter((r) => !unclear.includes(r) && isAwaited(r.appliedBy, now));
  const payable = mine.filter((r) => !unclear.includes(r) && !waiting.includes(r));
  const net = total(payable);
  const main = mainButtons(key, userId, net === 0 ? [] : payable, waiting);
  const unsure = unclear.map((r) => ({ id: r.id, amount: r.amount, note: r.note, applied_by: r.appliedBy, later: opts.later?.get(r.id) }));
  const view = unclear.length ? unclearFields(unsure, main, opts.space ?? CARD_MAX) : { fields: [], hidden: new Set<number>() };
  const flagged = unclear.filter((r) => flagOf(r.appliedBy));
  const onlyFlags = unclear.length > 0 && flagged.length === unclear.length;
  return {
    payable, waiting, unclear, net, unclearSum: total(unclear), flaggedSum: total(flagged), onlyFlags,
    fields: [
      ...(waiting.length ? [{ name: BUSY, value: `${n0(total(waiting))} Tickets are waiting for a command an admin was just given: tap I ran it, or Cancel.` }] : []),
      ...(main.some(isLetGoButton) ? [LET_GO] : []),
      ...view.fields,
    ],
    rows: [...mainRows(main), ...unclearRows(key, userId, main, unsure, view.hidden)].filter((r) => r.length),
    footer: unclear.length ? (onlyFlags ? "Something to check: see below" : "Check UnbelievaBoat: see below") : waiting.length ? "Waiting for a command" : net === 0 ? "Nothing to pay" : "Not paid yet",
  };
}

/** The card's text when what's to pay differs from what it says: no stale Net or command is left to copy.
 *  `scrub`: the command goes even if the Net is right (it may be for Tickets already sent). */
function withNet(e: Embed, net: number, scrub = false): Embed {
  if (!e.description || (!scrub && e.description.includes(`**Net: ${signed(net)} Tickets**`))) return e;
  return {
    ...e,
    description: e.description.replace(/\*\*Net: [\s\S]*$/, `**Net: ${signed(net)} Tickets**\nUse the buttons below.`),
    title: e.title?.replace(/ · (?:even|in progress|check UnbelievaBoat|needs a check|[+−]?[\d,]+ Tickets)$/, ` · ${signed(net)} Tickets`),
  };
}

/** A card's line: what paying it needs, and what looking for a retry needs. */
type CardLine = Line & { market_key?: string | null; outcome_id?: string | null; created_at?: string | null };
/** Every line on one card. All of them: a total over only the first 1,000 can be more than what's owed. */
async function linesOf(db: ReturnType<typeof supabaseAdmin>, leagueId: string, userId: string, key: string): Promise<{ data: CardLine[] | null; error: { message: string } | null }> {
  try {
    return { data: await allRows<CardLine>((from, to) => db.from("market_ledger").select("id, amount, note, applied_at, applied_by, market_key, outcome_id, created_at")
      .eq("league_id", leagueId).eq("user_id", userId).eq("report_key", key).order("id").range(from, to)), error: null };
  } catch (e) { return { data: null, error: { message: (e as Error).message } }; }
}
/** The most lines one tap can mark: a write only answers for 1,000 of them. */
const PAY_MAX = 1000;
const flaggedOf = (lines: CardLine[]) => lines.map((r) => ({ id: r.id, appliedBy: r.applied_by, market: r.market_key, outcome: r.outcome_id, at: r.created_at }));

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

/** "I ran it", the watcher or the site marked this line paid in the last 10 minutes. */
const justMarked = (r: Line, now: number) => Boolean(r.applied_at && now - Date.parse(r.applied_at) < 10 * 60_000 && /\((?:by hand|site)\)$| · msg \d+$|^checked sent/.test(r.applied_by || ""));

export type RunWatch = { leagueId: string; key: string; userId: string; adminId: string; channelId: string; since: number; token: string; amount: number; discordId: string | null };

/** Pay (mpp): the card waits for the command and the admin gets it privately (`command`, alone in its message so
 *  Copy Text copies exactly it); `watch` tells the route to look for UnbelievaBoat's reply (watchForRun).
 *  I ran it (mpa): marks it paid by hand. Undo / Cancel (mpu): back to unpaid. I ran it and Cancel act on their own
 *  command's lines while it's waited for, or on the ones it left behind once it was let go (releasedBy); an older one is
 *  answered by mpx / mpr. A button that names no command marks only what it was shown for. For a send that may already have gone
 *  through (the 4th part of the id is one of its lines): mpx marks it paid, mpr frees it to be paid again.
 *  Returns the card update (type 7). */
export async function payoutButton(leagueId: string, customId: string, by: string, embeds: Embed[], cfg?: TicketsConfig | null, ctx?: { adminId?: string; channelId?: string }, deps: PayDeps = REAL): Promise<{ type: number; data: Record<string, unknown>; command?: string; watch?: RunWatch }> {
  // the 4th part: the amount shown (mpp), the command or "free" (mpa), cancel or undo (mpu), or a line of the send
  // being answered for (mpx, mpr). The 5th: the command a Cancel is for, or the amount a "free" I ran it was shown for.
  const [kind, key, userId, extra, fifth] = customId.split("|");
  const db = deps.db();
  const e = { ...(embeds[0] || {}) };
  const now = new Date(deps.now());
  const reply = (content: string) => ({ type: 4, data: { content, flags: 1 << 6 } });
  const { data, error: le } = await linesOf(db, leagueId, userId, key);
  if (le) return reply(`Couldn't read that card: ${le.message}`);
  const lines = data || [];
  if (!lines.length) return reply("This card is out of date: post the report again.");
  const later = await laterTrades(db, leagueId, userId, flaggedOf(lines));
  const open = lines.filter((r) => !r.applied_at);
  const unclear = open.filter((r) => isUnclear(r.note, r.applied_by, now.getTime()));
  const awaited = open.filter((r) => isAwaited(r.applied_by, now.getTime()));
  const payable = open.filter((r) => !unclear.includes(r) && !awaited.includes(r));
  /** Lines whose command was given out, however long ago. */
  const commanded = open.filter((r) => /^waiting/.test(r.applied_by || ""));
  /** The commands still waited for. A button posted before buttons named theirs means the only one. */
  const out = [...new Set(awaited.map((r) => commandOf(r.applied_by)!))];
  const twoOut = "Two commands are out on this card: post the report again and use the buttons there.";
  const linesFor = (command: string | undefined) => (command ? awaited.filter((r) => commandOf(r.applied_by) === command) : []);
  /** Are command `c`'s lines still to be checked: too old, or the watcher couldn't tell? */
  const held = (c: string) => unclear.some((r) => commandOf(r.applied_by) === c || /seen msg/.test(r.applied_by || "") || (r.applied_by || "").endsWith(`unseen ${c}`));
  const amount = total(payable);

  /** The updated card. `left`: lines still to be checked. `net`: what's to pay now, if the card may say otherwise. */
  const card = (footer: string, main: Button[], left: Line[] = unclear, net?: number, scrub = false) => {
    const unsure = left.map((r) => ({ ...r, later: later.get(r.id) }));
    const view = cardWith({ ...(net === undefined ? e : withNet(e, net, scrub)), footer: { text: footer } }, main, unsure);
    return { type: 7, data: { embeds: [view.embed], components: actionRows([...mainRows(main), ...unclearRows(key, userId, main, unsure, view.hidden)]), allowed_mentions: { parse: [] } } };
  };
  const main = (free: Line[], waiting: Line[] = awaited) => mainButtons(key, userId, free, waiting);
  /** A button whose command can't be answered here any more: nothing changes, and the card shows what's to check. */
  const tooOld = () => card("⚠️ That command can't be answered with that button any more: check UnbelievaBoat, then use the buttons for it below", main(payable), unclear, amount);
  const sentByMove = lines.some((r) => /paid move \d+/.test(r.applied_by || ""));
  if (kind === "mpp" && payable.length > PAY_MAX) return reply(`This card has ${n0(payable.length)} unpaid lines, more than a button can mark at once. Nothing was sent: run the command from the site's Payouts tab and mark it there.`);
  /** Nothing free to pay, but something to check. */
  const onlyUnclear = () => unclear.some((r) => inFlight(r.applied_by, now.getTime()))
    ? reply("Someone is already paying this card.")
    : card(unclear.every((r) => flagOf(r.applied_by)) ? "⚠️ Check what's below first" : "⚠️ Check UnbelievaBoat before paying again", main(payable), unclear, amount);

  if (kind === "mpx" || kind === "mpr") {
    if (!unclear.length) return reply("Nothing left to check on this card.");
    const groups = unclearGroups(unclear);
    // an older button names no send: it only acts when there's just the one
    const one = extra ? groups.find((g) => g.some((r) => r.id === Number(extra))) : groups.length === 1 ? groups[0] : undefined;
    if (!one) return card(extra ? "That one was already settled." : `More than one ${unclear.every((r) => flagOf(r.applied_by)) ? "thing" : "send"} to check here: use the buttons for each one.`, main(payable));
    if (one.some((r) => inFlight(r.applied_by, now.getTime()))) return reply("That payment may still be on its way. Give it a couple of minutes.");
    const move = moveOf(one[0]), flag = flagOf(one[0].applied_by);
    const left = unclear.filter((r) => !one.includes(r));
    if (kind === "mpx") {
      // a flagged line keeps its kind, so an Undo brings its own buttons back (payoutLines.ts reopenedAs)
      const stamp = `checked sent · ${flag ? `${flag.kind} ${flag.ref}` : move ? `move ${move}` : `g${one[0].id}`} · ${by}`.slice(0, 64);
      const res = await swap(db, one, () => ({ applied_at: now.toISOString(), applied_by: stamp }));
      if (res.error) return reply(`Couldn't save that: ${res.error}`);
      if (res.ids.length !== one.length) return reply("That card changed in the meantime. Try again.");
      const after = main(payable);
      return card(flag ? `✅ Checked, nothing owed for ${n0(total(one))} · ${by} · ${fmtET(now)}` : `✅ Earlier send of ${n0(total(one))} marked paid by ${by} · ${fmtET(now)}`, after.length || sentByMove ? after : [undoButton(key, userId)], left);
    }
    if (wasSent(one)) return reply(`UnbelievaBoat confirmed this was sent${move ? ` (move ${move})` : ""}, so it can't be paid again. Tap Mark sent.`);
    const claimed = claimedAt(one[0].applied_by);
    if (claimed != null) {
      // no move id on the line: the function may have stopped after sending, so look for this claim's move (made straight
      // after it; a minute either way for the two clocks, and nothing from a later Pay)
      const { data: log, error } = await db.from("market_ticket_moves").select("id, status, amount").eq("league_id", leagueId).eq("user_id", userId).eq("kind", "payout")
        .gte("created_at", new Date(claimed - 60_000).toISOString()).lte("created_at", new Date(claimed + 10 * 60_000).toISOString());
      if (error) { console.error("payout move check", error.message); return reply("Couldn't check the Ticket move log. Try again in a minute."); }
      const hit = (log || []).find((m) => (m.status === "done" || m.status === "sending") && Number(m.amount) === total(one));
      if (hit) return reply(`The Ticket move log shows this may have been sent (move ${hit.id}), so the bot won't send it again. Check their balance: once they have it (pay by hand if not), tap I ran it.`);
    }
    const moves = [...new Set(one.map(moveOf).filter((x): x is number => x != null))];
    if (moves.length) {
      const { data: log, error } = await db.from("market_ticket_moves").select("id, status").eq("league_id", leagueId).in("id", moves);
      if (error) { console.error("payout move check", error.message); return reply("Couldn't check the Ticket move log. Try again in a minute."); }
      const done = (log || []).find((m) => m.status === "done");
      if (done) return reply(`UnbelievaBoat confirmed this was sent (move ${done.id}), so it can't be paid again. Tap I ran it.`);
    }
    const freed = (r: Line) => (resting(r.note) ? `${CONFIRMED} · ${by}`.slice(0, 64) : null);
    const res = await swap(db, one, (r) => ({ applied_by: freed(r) }));
    if (res.error) return reply(`Couldn't save that: ${res.error}`);
    if (res.ids.length !== one.length) return reply("That card changed in the meantime. Try again.");
    const free = [...payable, ...one.map((r) => ({ ...r, applied_by: freed(r) }))];
    return card(`Not paid yet · ${by} checked: ${flag ? FLAGS[flag.kind].freed : "the earlier send didn't go through"}${awaited.length ? ` · still waiting on the command for ${n0(Math.abs(total(awaited)))}` : ""}`, main(free), left, total(free));
  }

  if (kind === "mpu") {
    // Cancel only lets go of lines waiting for their command; Undo reopens lines marked paid. A button posted before
    // each had its own id says neither: it's a Cancel while anything is waiting.
    const cancel = extra === "cancel" || (!extra && commanded.length > 0);
    if (cancel && !commanded.length) return reply(open.length ? "Nothing on this card is waiting for a command any more, so nothing was changed." : "Already marked paid.");
    // money already sent through UnbelievaBoat can't be "unpaid" here: that would let the card be paid twice
    if (!cancel && sentByMove) return reply("That was sent through UnbelievaBoat, so it can't be undone here. To take it back, run /remove-money by hand.");
    // that older button may have been a Cancel tapped just too late: ask before reopening what was only just paid
    if (!cancel && !extra && lines.some((r) => justMarked(r, now.getTime()))) return card("Marked paid a few minutes ago, so nothing was changed. To reopen it, tap Undo.", [...main(payable), undoButton(key, userId)]);
    let back: CardLine[];
    if (cancel) {
      if (!fifth && out.length > 1) return reply(twoOut);
      const c = fifth || out[0];
      back = linesFor(c);
      if (!back.length) {
        if (c ? held(c) : commanded.length) return tooOld();
        return reply(open.length ? "Nothing on this card is waiting for that command any more, so nothing was changed." : "Already marked paid.");
      }
    } else {
      back = lines.filter((r) => r.applied_at);
      if (back.length > PAY_MAX) return reply(`This card has ${n0(back.length)} paid lines, more than a button can reopen at once. Nothing was changed: settle any difference in UnbelievaBoat by hand.`);
      // (an older card's "Not paid (try again)" is also mpu: it gets the buttons that act on those lines)
      if (!back.length && !payable.length && unclear.length) return onlyUnclear();
    }
    const reopened = (r: Line): Line => ({ ...r, applied_at: null, applied_by: r.applied_at ? reopenedAs(r.applied_by) : resting(r.note) });
    const res = await swap(db, back, (r) => (r.applied_at ? { applied_at: null, applied_by: reopened(r).applied_by } : { applied_by: reopened(r).applied_by }));
    if (res.error) return reply(`Couldn't save that: ${res.error}`);
    if (res.ids.length !== back.length) return reply("That card changed in the meantime. Try again.");
    const still = awaited.filter((r) => !back.includes(r)); // another command is still out: not free, and keeps its buttons
    const unpaid = lines.map((r) => (back.includes(r) ? reopened(r) : r)).filter((r) => !r.applied_at && !still.includes(r));
    const left = unpaid.filter((r) => isUnclear(r.note, r.applied_by, now.getTime()));
    const free = unpaid.filter((r) => !left.includes(r));
    return card("Not paid yet", main(free, still), left, total(free));
  }
  if (!open.length) return reply("Already marked paid.");
  if (kind === "mpa") {
    // on a card waiting for its command, "it" is that command: lines freed since then aren't in it
    if (!extra && out.length > 1) return reply(twoOut);
    const c = extra === "free" ? undefined : extra || out[0];
    let ran: CardLine[];
    if (c) {
      ran = linesFor(c);
      // let go: only the lines it left behind, not whatever else has been freed since
      if (!ran.length) ran = payable.filter((r) => r.applied_by === releasedBy(c));
      if (!ran.length) return held(c) ? tooOld() : reply("Nothing on this card is left from that command, so nothing was marked. If you already ran it or paid by hand, use Mark applied on the site's Payouts tab.");
    } else {
      if (!extra && commanded.length) return tooOld();
      // it names no command, so it marks only what it was shown for: its amount, or (an older button) nothing to pay
      ran = payable;
      const moved = total(ran) !== Number(fifth ?? 0) || (!extra && ran.some(isReleased));
      if (ran.length && moved) return reply("What's free on this card has changed since that button was posted, so nothing was marked. If you already ran it or paid by hand, use Mark applied on the site's Payouts tab; otherwise post the report again and use the buttons there.");
    }
    if (!ran.length) return onlyUnclear();
    if (ran.length > PAY_MAX) return reply(`This card has ${n0(ran.length)} unpaid lines, more than a button can mark at once. Nothing was changed: mark them on the site's Payouts tab.`);
    const res = await swap(db, ran, () => ({ applied_at: now.toISOString(), applied_by: `${by} (by hand)`.slice(0, 64) }));
    if (res.error) return reply(`Couldn't save that: ${res.error}. Tap I ran it again in a minute; don't run the command again.`);
    if (res.ids.length !== ran.length) return reply("That card changed in the meantime. Try again.");
    const still = payable.filter((r) => !ran.includes(r));
    return card(`✅ Paid · marked by ${by} · ${fmtET(now)}`, [...main(still, awaited.filter((r) => !ran.includes(r))), undoButton(key, userId)], unclear, still.length ? total(still) : undefined);
  }
  if (kind !== "mpp") return reply("Unknown button.");
  if (!payable.length) return awaited.length ? reply("Someone is already paying this card: a command is waiting. Tap I ran it or Cancel, or try again in a few minutes.") : onlyUnclear();
  const labelled = extra ? Number(extra) : null; // older buttons don't say
  const repriced = (to: number, free: Line[]) => card(`The amount changed to ${n0(to)} Tickets, so nothing was sent. Tap Pay again.`, main(free), unclear, to);
  if (labelled != null && labelled !== amount) return repriced(amount, payable);
  let disc: { id: string; name: string } | null;
  try { disc = await deps.link(userId); }
  catch (err) { console.error("payout discord link", (err as Error).message); return reply("Couldn't look up their Discord link, try again."); }
  // Prizes (adds) are sent to UnbelievaBoat by the bot (Nick, 2026-12-11). Anything else, or a member with no
  // Discord link, keeps the old flow: the admin gets the command and runs it by hand.
  if (cfg && disc && amount > 0) {
    // claim first (one admin tap wins, a double tap or a second admin finds nothing to claim), then send once
    const claim = `paying ${ctx?.adminId || "?"} ${now.getTime().toString(36)}`.slice(0, 64);
    const { data: got, error: ce } = await db.from("market_ledger").update({ applied_by: claim }).in("id", payable.map((r) => r.id))
      .is("applied_at", null).or(FREE_FILTER).select("id, amount");
    if (ce) return reply(`Couldn't save that: ${ce.message}`);
    if (!got?.length) return reply("Someone is already paying this card.");
    const ids = got.map((r) => Number(r.id));
    const claimed = payable.filter((r) => ids.includes(r.id));
    const sending = total(got); // only what this tap claimed
    /** Writes applied_by (and applied_at) on the claimed lines, only while they're still this tap's. */
    const stampClaim = (what: string, patch: Record<string, unknown>, only = ids) => write(what, () => db.from("market_ledger").update(patch).in("id", only).eq("applied_by", claim).select("id"));
    const release = async () => {
      let ok = true;
      // a let-go line gets its stamp back: its command may still have been run somewhere else
      const before = (r: Line) => (isReleased(r) ? r.applied_by : resting(r.note));
      for (const to of new Set(claimed.map(before))) {
        const part = claimed.filter((r) => before(r) === to).map((r) => r.id);
        if (part.length && !(await stampClaim("release", { applied_by: to }, part)).rows) ok = false;
      }
      return ok;
    };
    if (sending <= 0 || (labelled != null && sending !== labelled)) {
      if (!(await release())) return reply("Nothing was sent, but the card couldn't be unlocked. Try again in a couple of minutes.");
      return labelled == null ? reply("That card changed and there's nothing to send now. Tap again.") : repriced(sending, claimed);
    }
    const yr = Number(key.slice(0, 4)) || now.getFullYear();
    let mv: Awaited<ReturnType<typeof moveTickets>>;
    try { mv = await deps.move({ cfg, leagueId, book: bookKey(yr, true), userId, discordId: disc.id, amount: sending, kind: "payout", reason: `CFM Markets weekly prize · paid by ${by}` }); }
    catch (err) { mv = { ok: false, id: null, error: (err as Error).message }; }
    const as = (applied_by: string) => [...unclear, ...claimed.map((r) => ({ ...r, applied_by }))];
    const unclaimed = total(payable.filter((r) => !ids.includes(r.id))); // all such a card may still say is owed
    if (mv.ok) {
      const saved = await stampClaim(`paid move ${mv.id}`, { applied_at: new Date(deps.now()).toISOString(), applied_by: `${by} · paid move ${mv.id}`.slice(0, 64) });
      if (saved.rows?.length !== ids.length) {
        // the Tickets are gone: mark the lines as sent (failing that, the claim stays), so no Pay can send them again
        console.error("payout sent but not recorded", { leagueId, key, userId, move: mv.id, amount: sending });
        const sent = `sent move ${mv.id} · not recorded`;
        await stampClaim(sent, { applied_by: sent });
        return card(`⚠️ Sent ${n0(sending)} Tickets (move ${mv.id}) but couldn't record it. Don't pay this again.`, main([]), as(sent), unclaimed, true);
      }
      return card(`✅ Paid ${n0(sending)} Tickets · ${by} · ${fmtET(now)}${mv.balance != null ? ` · balance now ${n0(mv.balance)}` : ""}`, main([]), unclear, sending);
    }
    const error = mv.error || "";
    if (REFUSED.test(error)) {
      const why = /404/.test(error) ? "UnbelievaBoat doesn't know this member in the server (or the CFM Manager app isn't authorized there)." : /40[13]/.test(error) ? "UnbelievaBoat refused: the CFM Manager app isn't authorized for this server." : error.slice(0, 160);
      if (!(await release())) return card(`❌ Not paid: ${why} The card couldn't be unlocked: in a couple of minutes tap Not paid (try again).`, main([]), as(claim), unclaimed, true);
      const again = main(claimed);
      return card(`❌ Not paid: ${why} Try again${awaited.length ? "." : ", or pay by hand and tap I ran it."}`, awaited.length ? again : [...again, markRunButton(key, userId, `free|${sending}`)], unclear, sending);
    }
    // timeout / server error: it may have gone through. Keep it claimed so nobody pays it twice.
    const check = `check UnbelievaBoat · move ${mv.id ?? "?"}`.slice(0, 64);
    const marked = await stampClaim(check, { applied_by: check });
    return card("⚠️ UnbelievaBoat didn't answer: check their balance before paying again. If it went through tap I ran it; if not, tap Not paid.", main([]), as(marked.rows?.length === ids.length ? check : claim), unclaimed, true);
  }
  // fallback: wait for the command to be run
  const token = `waiting ${ctx?.adminId || "?"} ${now.getTime().toString(36)}`.slice(0, 64);
  const { data: got, error } = await db.from("market_ledger").update({ applied_by: token }).in("id", payable.map((r) => r.id))
    .is("applied_at", null).or(FREE_FILTER).select("id, amount");
  if (error) return reply(`Couldn't save that: ${error.message}`);
  if (!got?.length) return reply("Someone is already paying this card.");
  const owed = total(got);
  const mine = payable.filter((r) => got.some((g) => Number(g.id) === r.id)).map((r) => ({ ...r, applied_by: token }));
  const verb = owed > 0 ? "add" : "remove";
  const command = disc
    ? `/${verb}-money target: <@${disc.id}> amount: ${Math.abs(owed)}${cfg?.field === "bank" ? "\n-# Tickets go in bank in this league." : ""}\n-# Run it in this channel within 4 minutes and the card marks itself paid.`
    : `${owed > 0 ? "Add" : "Remove"} ${n0(Math.abs(owed))} Tickets by hand (this member hasn't linked Discord with /connect), then tap **I ran it** on the card.`;
  return {
    ...card(`⏳ Waiting for /${verb}-money from ${by} in this channel · ${fmtET(now)}`, main([], [...mine, ...awaited]), unclear, owed),
    command,
    watch: disc && ctx?.adminId && ctx.channelId ? { leagueId, key, userId, adminId: ctx.adminId, channelId: ctx.channelId, since: now.getTime(), token, amount: owed, discordId: disc.id } : undefined,
  };
}

const DISCORD_EPOCH = BigInt(1420070400000);
const snowflakeAt = (ms: number) => ((BigInt(ms) - DISCORD_EPOCH) << BigInt(22)).toString();
type Msg = { id: string; author?: { id: string; bot?: boolean }; content?: string; embeds?: { title?: string; description?: string; fields?: { value: string }[] }[];
  interaction?: { name?: string; user?: { id: string } }; interaction_metadata?: { name?: string; user?: { id: string } } };

/** Is a reply's text about this member's payment? One that mentions anyone else never is (the admin who ran the command
 *  doesn't count: UnbelievaBoat may name them). If it has any numbers, one must be exactly this many Tickets (5,000
 *  isn't 500; ids and emoji aren't amounts), and with none it has to name the member. */
function replyMatches(text: string, discordId: string | null, adminId: string, amount: number): boolean {
  const mentioned = [...text.matchAll(/<@!?(\d+)>/g)].map((m) => m[1]);
  if (mentioned.some((id) => id !== discordId && id !== adminId)) return false;
  const rawId = (id: string) => new RegExp(`(?<!\\d)${id}(?!\\d)`, "g");
  let words = text.replace(/<(?:a?:\w+:|@[!&]?|#)\d+>/g, " ");
  const namedById = Boolean(discordId && rawId(discordId).test(words));
  for (const id of [discordId, adminId]) if (id) words = words.replace(rawId(id), " ");
  const numbers = words.match(/\d+(?:[.,]\d+)*/g);
  if (numbers) return numbers.some((n) => Number(n.replace(/,/g, "")) === amount);
  return namedById || Boolean(discordId && mentioned.includes(discordId));
}

/** Takes an UnbelievaBoat reply for this card. market_used_replies (migration 0035) holds each reply's message id once, so
 *  two cards watching at the same moment can't both be marked by one reply. "used": another card has it. "unknown":
 *  couldn't tell. "untracked": the table isn't there yet, and the ledger check before this is all there is.
 *  The claim is this wait's (its token): the same card's next command can't take it over. */
async function takeReply(db: ReturnType<typeof supabaseAdmin>, w: RunWatch, messageId: string): Promise<"mine" | "used" | "unknown" | "untracked"> {
  const { error } = await db.from("market_used_replies").insert({ message_id: messageId, league_id: w.leagueId, user_id: w.userId, report_key: w.key, token: w.token });
  if (!error) return "mine";
  if (error.code === "42P01" || error.code === "PGRST205") return "untracked";
  if (error.code !== "23505") { console.error("payout watch reply", error.message); return "unknown"; }
  // already there: by this wait when an earlier answer to the insert was lost
  const { data, error: re } = await db.from("market_used_replies").select("user_id, report_key, token").eq("message_id", messageId).maybeSingle();
  if (re || !data) { console.error("payout watch reply", re?.message ?? "no row"); return "unknown"; }
  // the token alone is only the admin and the millisecond: the card has to match too
  return data.token === w.token && data.user_id === w.userId && data.report_key === w.key ? "mine" : "used";
}

/** After Pay: watch the payouts channel for UnbelievaBoat's reply to the admin's /add-money (or /remove-money),
 *  for up to ~4 minutes. A reply counts when it answers that admin's command of the right name; if the bot can
 *  read the reply's text, it must fit this card too (replyMatches). Each reply pays one card only.
 *  Stops when the card is marked or cancelled some other way. Returns the card update, or null if nothing to change.
 *  The lines are only let go when the last look at the channel worked and showed nothing that could be the command:
 *  otherwise they're left for an admin to check. */
export async function watchForRun(w: RunWatch, embeds: Embed[], by: string, deps: PayDeps = REAL): Promise<Record<string, unknown> | null> {
  const db = deps.db();
  const name = `${w.amount > 0 ? "add" : "remove"}-money`;
  const command = commandOf(w.token) ?? "free";
  const after = snowflakeAt(w.since - 5_000);
  const e = { ...(embeds[0] || {}) };
  const amt = Math.abs(w.amount);
  const deadline = deps.now() + 240_000;
  const read = async () => {
    const { data, error } = await linesOf(db, w.leagueId, w.userId, w.key);
    if (error) console.error("payout watch read", error.message);
    return error ? null : (data || []);
  };
  /** The card update, keeping the warning and buttons for any lines still to be checked. */
  const update = async (footer: string, main: Button[], lines: CardLine[], net?: number) => { // net: only for cards that may hold sent money
    const open = lines.filter((r) => !r.applied_at && isUnclear(r.note, r.applied_by, deps.now()));
    const later = await laterTrades(db, w.leagueId, w.userId, flaggedOf(open));
    const left = open.map((r) => ({ ...r, later: later.get(r.id) }));
    const view = cardWith({ ...(net === undefined ? e : withNet(e, net, true)), footer: { text: footer } }, main, left);
    return { embeds: [view.embed], components: actionRows([...mainRows(main), ...unclearRows(w.key, w.userId, main, left, view.hidden)]), allowed_mentions: { parse: [] } };
  };
  /** Free lines this wait doesn't cover (freed after the command was given). */
  const others = (lines: Line[]) => lines.filter((r) => !r.applied_at && r.applied_by !== w.token && !isUnclear(r.note, r.applied_by, deps.now()) && !isAwaited(r.applied_by, deps.now()));
  /** Lines other commands are still out for: their buttons stay on this card. */
  const stillOut = (lines: Line[]) => lines.filter((r) => !r.applied_at && r.applied_by !== w.token && isAwaited(r.applied_by, deps.now()));
  const commandButtons = (awaited: Line[]) => mainButtons(w.key, w.userId, [], awaited);
  /** I ran it for commands let go earlier, on the cards that offer no mainButtons for their free lines. */
  const earlier = (lines: Line[]) => letGoButtons(w.key, w.userId, others(lines));
  let channelRead = false;
  /** The last look worked: the card and the channel were read, and every reply in it could be judged. */
  let sure = false;
  while (deps.now() < deadline) {
    await deps.sleep(10_000); // was 5 s: fewer Discord calls (global rate limit, 2026-12-11)
    const lines = await read();
    if (!lines) { sure = false; continue; }
    const mine = lines.filter((r) => !r.applied_at && r.applied_by === w.token);
    if (!mine.length) return null; // marked by hand, cancelled, or another Pay tap took over
    let r: Awaited<ReturnType<typeof dc>>;
    try { r = await deps.dc("GET", `/channels/${w.channelId}/messages?after=${after}&limit=50`); }
    catch (err) { sure = false; console.error("payout watch messages", (err as Error).message); continue; }
    if (!r.ok) { sure = false; console.error("payout watch messages", r.status); continue; }
    if (!Array.isArray(r.data)) { sure = false; console.error("payout watch messages: not a list", r.status); continue; }
    channelRead = true;
    let doubt = r.data.length >= 50; // a full page: there may be more than this look saw
    const msgs = (r.data as unknown as Msg[]).sort((x, y) => (BigInt(x.id) < BigInt(y.id) ? -1 : 1));
    for (const m of msgs) {
      const meta = m.interaction_metadata || m.interaction;
      const cmd = m.interaction?.name || m.interaction_metadata?.name || "";
      if (!m.author?.bot || meta?.user?.id !== w.adminId || !cmd.split(" ")[0].endsWith(name)) continue;
      const text = [m.content, ...(m.embeds || []).flatMap((x) => [x.title, x.description, ...(x.fields || []).map((f) => f.value)])].filter(Boolean).join(" ");
      if (text && !replyMatches(text, w.discordId, w.adminId, amt)) continue; // readable, but about someone or something else
      const { data: used, error: ue } = await db.from("market_ledger").select("id").eq("league_id", w.leagueId).like("applied_by", `%msg ${m.id}%`).limit(1);
      if (ue) console.error("payout watch used reply", ue.message);
      if (ue) { doubt = true; continue; } // can't tell whether it already paid another card
      if (used?.length) continue;
      const claim = await takeReply(db, w, m.id);
      if (claim === "unknown") { doubt = true; continue; }
      if (claim === "used") continue;
      const now = new Date(deps.now());
      const stamp = (patch: Record<string, unknown>) => () => db.from("market_ledger").update(patch).in("id", mine.map((x) => x.id)).is("applied_at", null).eq("applied_by", w.token).select("id");
      const done = await write(`command seen, msg ${m.id}`, stamp({ applied_at: now.toISOString(), applied_by: `${by} · msg ${m.id}`.slice(0, 64) }));
      if (!done.rows) {
        console.error("payout command seen but not recorded", { leagueId: w.leagueId, key: w.key, userId: w.userId, message: m.id, amount: w.amount });
        // take the lines out of what a Pay can claim; if even that fails they're still waiting, and I ran it marks them
        const check = `check UnbelievaBoat · seen msg ${m.id}`;
        const marked = await write(check, stamp({ applied_by: check }));
        // not marked: they're still waiting, so this command keeps I ran it (not Cancel: it was run)
        const left = commandButtons([...(marked.rows ? [] : mine), ...stillOut(lines)]).filter((b) => b.custom_id !== cancelButton(w.key, w.userId, command).custom_id);
        return update(`⚠️ /${name} was seen but couldn't be recorded: tap I ran it, don't run it again.`,
          [...earlier(lines), ...left], lines.map((x) => (marked.rows && mine.includes(x) ? { ...x, applied_by: check } : x)), total(others(lines)));
      }
      if (!done.rows.length) {
        // no row changed: the card changed just now, or an earlier try did land and only its answer was lost
        const { data: has, error: he } = await db.from("market_ledger").select("id").eq("league_id", w.leagueId).like("applied_by", `%msg ${m.id}%`).limit(1);
        if (he) console.error("payout watch used reply", he.message);
        if (!has?.some((x) => mine.some((l) => l.id === Number(x.id)))) {
          // nothing of this card's carries the reply, so another card may be its own. Kept when that couldn't be read.
          if (claim === "mine" && !he && !has?.length) {
            const { error } = await db.from("market_used_replies").delete().eq("message_id", m.id);
            if (error) console.error("payout watch reply release", error.message);
          }
          return null;
        }
      }
      const still = others(lines);
      const paid = lines.map((x) => (mine.includes(x) ? { ...x, applied_at: now.toISOString() } : x));
      return update(`✅ Paid · ${by} ran /${name} · ${fmtET(now)}`, [...(total(still) ? payButtons(w.key, w.userId, total(still)) : []), ...earlier(lines), ...commandButtons(stillOut(lines)), undoButton(w.key, w.userId)], paid);
    }
    sure = !doubt;
  }
  // not seen: put the card back so it can be marked by hand or paid again
  const last = await read();
  if (!last) return null;
  const waiting = last.filter((r) => !r.applied_at && r.applied_by === w.token);
  if (!waiting.length) return null;
  if (!sure) {
    // nobody knows whether it was run: these wait for an admin's answer, however long that takes
    const unseen = `check UnbelievaBoat · unseen ${w.since.toString(36)}`;
    const res = await swap(db, waiting, () => ({ applied_by: unseen }));
    if (res.error) console.error("payout watch hold", res.error); // still "waiting", which is checked too once it's old
    const free = others(last);
    const why = channelRead ? "I couldn't finish checking this channel" : "I couldn't read this channel";
    return update(`⚠️ ${why}, so I can't tell whether /${name} was run. Don't run it again without checking UnbelievaBoat; if it's there, tap I ran it.`,
      res.error ? [...earlier(last), ...commandButtons([...waiting, ...stillOut(last)])] : [...(total(free) ? payButtons(w.key, w.userId, total(free)) : []), ...earlier(last), ...commandButtons(stillOut(last))],
      res.error ? last : last.map((r) => (res.ids.includes(r.id) ? { ...r, applied_by: unseen } : r)), total(free));
  }
  const res = await swap(db, waiting, () => ({ applied_by: releasedBy(command) }));
  if (res.error) {
    console.error("payout watch release", res.error);
    return update(`Didn't see /${name} run here, but the card couldn't be unlocked. Ran it somewhere else? Tap I ran it. Otherwise tap Cancel.`,
      [...earlier(last), ...commandButtons([...waiting, ...stillOut(last)])], last);
  }
  const now = last.map((r) => (res.ids.includes(r.id) ? { ...r, applied_by: releasedBy(command) } : r));
  return update(`Didn't see /${name} run here within 4 minutes. Ran it somewhere else? Tap I ran it. Otherwise tap Pay again.`,
    mainButtons(w.key, w.userId, others(now), stillOut(now)), now);
}
