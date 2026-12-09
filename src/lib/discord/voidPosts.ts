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
      const head = `⛔ ${disc ? `<@${disc.id}>` : "**A member** (no Discord linked)"} ${list.length === 1 ? "your bet was" : `${list.length} of your bets were`} voided: **${total >= 0 ? "+" : "−"}${money(book, total)}** ${total >= 0 ? "back" : "taken back"}${isTicketsBook(book) ? " (in the next payouts report)" : ""}.`;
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
