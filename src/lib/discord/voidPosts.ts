// Voided bets in the Markets #transactions channel (Nick, 2026-12-08: "when a bet gets voided in transactions
// it posts it and tags the user who is getting chips back so they know"). Every void path calls announceVoids:
// /voidbets and /suspendbet (voidBetsWhere), /verifykickoff (verifyKickoff), and settlement voiding a line
// (a simmed or forced game, a tie: settleFinished). One message per member, tagging them.
import { supabaseAdmin } from "@/lib/supabase/server";
import { getLeagueData } from "@/lib/league/load";
import { discordOfUser } from "@/lib/tickets";
import { describeBet } from "@/lib/betBoardLoad";
import { isPrizeBook, isTicketsBook } from "@/lib/marketMode";
import { clip } from "./api";
import { dc, sleep } from "./rest";

export type VoidedBet = { userId: string; book: number; market: string; outcome: string; side: string; amount: number; reason: string };

const money = (book: number, n: number) => {
  const a = `${Math.abs(Math.round(n)).toLocaleString("en-US")}`;
  return isPrizeBook(book) ? `${a} chips` : isTicketsBook(book) ? `${a} Tickets` : `$${Math.abs(n).toFixed(2)}`;
};

/** Posts the voids, grouped by member, tagging each. Never throws (a failed post mustn't undo a void). */
export async function announceVoids(leagueId: string, bets: VoidedBet[]) {
  try {
    if (!bets.length || !process.env.DISCORD_BOT_TOKEN) return;
    const { data: lg } = await supabaseAdmin().from("leagues").select("slug, tx:settings->marketChannels->>txChannelId").eq("id", leagueId).maybeSingle();
    const row = lg as { slug?: string; tx?: string | null } | null;
    if (!row?.slug || !row.tx) return;
    const d = await getLeagueData(row.slug).catch(() => null);
    const byUser = new Map<string, VoidedBet[]>();
    for (const b of bets) byUser.set(b.userId, [...(byUser.get(b.userId) || []), b]);
    for (const [userId, list] of byUser) {
      const disc = await discordOfUser(userId).catch(() => null);
      const total = list.reduce((s, b) => s + b.amount, 0);
      const book = list[0].book;
      const lines = list.map((b) => {
        const side = b.side === "no" ? "No" : "Yes";
        let what = `${b.market} (${side})`;
        if (d) { try { const w = describeBet(d, { book: b.book, market: b.market, outcome: b.outcome, side: b.side === "no" ? "no" : "yes" }); what = `**${w.pick}** (${side})${w.where ? ` · ${w.where}` : ""}`; } catch { /* keep the key */ } }
        const amt = Math.round(b.amount);
        return `• ${what} · ${amt >= 0 ? "+" : "−"}${money(b.book, amt)}`;
      });
      const reasons = [...new Set(list.map((b) => b.reason))].join(" · ");
      const paid = list.every((b) => b.reason.startsWith("Paid out"));
      const who = disc ? `<@${disc.id}>` : "**A member** (no Discord linked)";
      const head = paid
        ? `💰 ${who} ${list.length === 1 ? "your bet was" : `${list.length} of your bets were`} paid out: **${total >= 0 ? "+" : "−"}${money(book, total)}** net.`
        : `⛔ ${who} ${list.length === 1 ? "your bet was" : `${list.length} of your bets were`} voided: **${total >= 0 ? "+" : "−"}${money(book, total)}** ${total >= 0 ? "back" : "taken back"}${isTicketsBook(book) ? " (in the next payouts report)" : ""}.`;
      await dc("POST", `/channels/${row.tx}/messages`, {
        content: clip([head, ...lines.slice(0, 20), lines.length > 20 ? `…and ${lines.length - 20} more` : "", `-# ${reasons}`].filter(Boolean).join("\n"), 2000),
        allowed_mentions: { users: disc ? [disc.id] : [] },
      });
      await sleep(250);
    }
  } catch (e) {
    console.error("void posts", (e as Error).message);
  }
}

/** Re-posts entries from the void log (admin payouts or voids made straight in the database, whose posts never went
 *  out): the last `hours` hours, optionally only those whose reason or admin name contains `match`. Returns how many.
 *  Throws when the log or the bets can't be read, so that never reads as "nothing to post". */
export async function repostVoids(leagueId: string, hours: number, match?: string): Promise<number> {
  const admin = supabaseAdmin();
  const since = new Date(Date.now() - Math.max(1, Math.min(48, hours)) * 3600_000).toISOString();
  const { data: voids, error: voidError } = await admin.from("market_trade_voids").select("trade_id, delta, reason, voided_by").eq("league_id", leagueId).gte("created_at", since);
  if (voidError) throw new Error(voidError.message);
  const rows = (voids || []).filter((v) => !match || `${v.reason} ${v.voided_by}`.toLowerCase().includes(match.toLowerCase()));
  if (!rows.length) return 0;
  const { data: trades, error: tradeError } = await admin.from("market_trades").select("id, season, user_id, market_key, outcome_id, side").in("id", rows.map((v) => Number(v.trade_id)));
  if (tradeError) throw new Error(tradeError.message);
  const byId = new Map((trades || []).map((t) => [Number(t.id), t]));
  const bets: VoidedBet[] = [];
  for (const v of rows) {
    const t = byId.get(Number(v.trade_id));
    if (t) bets.push({ userId: t.user_id, book: Number(t.season), market: t.market_key, outcome: t.outcome_id, side: t.side, amount: Number(v.delta), reason: String(v.reason) });
  }
  await announceVoids(leagueId, bets);
  return bets.length;
}
