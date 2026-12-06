// #how-it-works at the top of the Markets category (Nick, 2026-12-06): how every mechanic works, how the
// Markets protect against cheating, and the league's current caps and house rules with worked examples.
// The numbers come from the league's settings each time, and the messages are edited whenever they change
// (every sync, /marketupdate, /betcap, /economy, and the site's admin panel).
import { createHash } from "node:crypto";
import { DEFAULT_ECONOMY, LIQUIDITY, quoteBuy, type Economy } from "@/lib/league/marketTypes";
import type { BetCaps } from "@/lib/marketStore";
import { BRAND, type Embed } from "./api";

export type GuideInput = { slug: string; appUrl: string; tickets: boolean; caps: BetCaps; eco: Economy };
export type GuideEntry = { key: string; embed: Embed };

const pct = (x: number) => `${Math.round(x * 1000) / 10}%`;
const whole = (n: number) => Math.round(n).toLocaleString("en-US");

export function guideEntries(g: GuideInput): GuideEntry[] {
  const T = g.tickets;
  const unit = T ? 100 : 1;
  const money = (n: number) => (T ? `${whole(n)} Tickets` : `$${n.toLocaleString("en-US", { maximumFractionDigits: 2 })}`);
  const pays = T ? "100 Tickets" : "$1";
  const eco = g.eco ?? DEFAULT_ECONOMY;
  const perBet = g.caps.perBet;
  const perWeek = g.caps.perUserWeek;
  const site = `${g.appUrl}/l/${g.slug}/markets`;

  // worked examples with the real pricing (same formula the bets use)
  const small = T ? 1000 : 10;
  const exSmall = quoteBuy(0.4, 0, "yes", small / unit);
  const smallPays = exSmall.qty * unit, smallSpent = exSmall.amount * unit;
  const smallKeep = smallPays - (smallPays - smallSpent) * eco.cut;
  const big = perBet ?? (T ? 5000 : 50);
  const exBig = quoteBuy(0.4, 0, "yes", big / unit);
  const bigPays = exBig.qty * unit;
  const longShotMax = eco.floor > 0 ? Math.floor(1 / eco.floor) : null;
  const cashVal = T ? 6000 : 60;

  const out: GuideEntry[] = [];
  out.push({ key: "intro", embed: {
    title: "📘 How the Markets work",
    url: site,
    color: BRAND,
    description: [
      "Bet on the league like a prediction market: every line is a yes/no question with a price, and the price is the chance it happens.",
      "",
      "**The channels**",
      "• **#how-it-works**: this guide. Kept up to date by the bot with the current limits.",
      "• **#market-feed**: season odds and bets on season-long markets.",
      "• **#futures**: Super Bowl, conference, division and award bets.",
      T ? "• **#previous-week-payouts**: after each advance, every bettor's results for admins to apply in UnbelievaBoat." : null,
      "• **Game channels** (`week-N-away-at-home`): this week's and next week's games, a Yes/No button on every line (who wins, plus player props).",
      "• **#transactions**: every bet and cancel this week, as it happens.",
      "",
      "Link your Discord once with `/connect`. `/balance` shows what you can bet, `/bets` (or **🎟️ My bets**) lists your open bets.",
    ].filter((x) => x !== null).join("\n"),
  } });

  out.push({ key: "prices", embed: {
    title: "💲 Prices, contracts and payouts",
    color: BRAND,
    description: [
      "• **Price = chance.** 40% means it happens about 4 times in 10. Prices start from CFM Manager's simulation of the season (re-run every sync) and then **move with what members bet**: buying Yes pushes it up. Early bets get better prices than late bandwagon bets.",
      `• **A bet buys contracts.** Each pays **${pays}** if you're right, nothing if you're wrong. Lower price = more contracts for your money.`,
      "• **Your payout is locked when you bet.** Later bets move the price for everyone else, not what your contracts pay.",
      "• **Big bets move the price as they fill**, so you pay the average price across the move. The private quote shows it before you confirm.",
      `• Bets buy whole contracts, so a few ${T ? "Tickets" : "cents"} you enter may not be used (you're only charged for what you get).`,
      "",
      "",
      "**Examples (with today's rules)**",
      `• ${money(small)} on a 40% line buys **${whole(exSmall.qty)} contracts** for ${money(smallSpent)}. If it hits they pay **${money(smallPays)}**${eco.cut > 0 ? `, you keep **${money(smallKeep)}** after the ${pct(eco.cut)} house cut on the profit` : ""}. If it misses you lose the ${money(smallSpent)}.`,
      `• ${perBet != null ? `The max bet, ${money(big)}` : `${money(big)}`}, on that same 40% line buys ${whole(exBig.qty)} contracts at **${pct(exBig.avg)} average** and moves the line to **${pct(exBig.after)}**. It pays ${money(bigPays)} if it hits.`,
      longShotMax ? `• Long shots: nothing sells below ${pct(eco.floor)}, so ${money(small)} on a 1% long shot pays at most about ${money(small * longShotMax)} (${longShotMax}x), not 100x.` : "",
    ].filter(Boolean).join("\n"),
  } });

  out.push({ key: "cancel", embed: {
    title: "↩️ Cancelling and cashing out",
    color: BRAND,
    description: [
      "• **Game and player-prop bets** can be cancelled until kickoff. You get back what you paid, **or what the bet is worth now if that's less** (the price moved against you).",
      `• **Season-long bets** (Super Bowl, conference, divisions, awards, playoffs, win totals) can't be cancelled. You can **cash out** any time before they settle at what they're worth now${eco.cashoutFee > 0 ? `, minus a **${pct(eco.cashoutFee)} cash-out fee**` : ""}: more than you paid if the odds moved your way, less if not.`,
      eco.cashoutFee > 0 ? `  Example: a futures bet now worth ${money(cashVal)} cashes out for ${money(cashVal * (1 - eco.cashoutFee))}.` : "",
      "• You can't hold **both sides** of the same bet (or both teams in a game, or opposite directions on a prop ladder). Cancel one first.",
      "• Cancel or cash out from the **Cancel** button on your bet confirmation, **🎟️ My bets**, or `/bets`.",
    ].filter(Boolean).join("\n"),
  } });

  out.push({ key: "settle", embed: {
    title: "⏱️ When betting closes and how bets settle",
    color: BRAND,
    description: [
      "• **Two weeks open at a time:** this week's games and next week's. After the advance, next week's channels become this week's and the following week's open.",
      "• A game and its props **close at kickoff**: the time its managers set with `/kickoff` (or on the site), or as soon as EA reports the game played (checked live on every bet). Closed lines show 🔒.",
      "• Bets settle on the final score and box score after the next sync. **A tied game is void**: every stake comes back.",
      "• A game an admin marks **force win/loss, force sim or disconnect** with `/set` doesn't count for bets: they're voided and stakes come back.",
      "• Season-long bets settle when the season decides them: the regular season's end for divisions, playoffs and win totals; the Super Bowl for the champion.",
      "• **Awards** follow Madden's own winners (entered by a commissioner after the season). Betting on them closes when the regular season ends.",
    ].join("\n"),
  } });

  if (T) {
    const bal = 20000, stake = perBet != null ? Math.min(perBet, 5000) : 5000, item = 15000;
    const exT = quoteBuy(0.4, 0, "yes", stake / unit);
    const win = exT.qty * unit, keep = Math.round(win - (win - exT.amount * unit) * eco.cut);
    out.push({ key: "tickets", embed: {
      title: "🎟️ Tickets and the league store (no double dipping)",
      color: BRAND,
      description: [
        "Bets use the league's real Tickets, the same ones you spend in the store. Every Ticket is only ever in one place:",
        "• **Betting takes the Tickets right away.** Your stake leaves your UnbelievaBoat balance the moment the bet is placed, so Tickets riding on an open bet **can't also be spent in the store**.",
        "• **You can only bet Tickets that are in UnbelievaBoat right now.** The bot reads your live balance before every bet. Spent them in the store? The bet is refused. If a store purchase and a bet land at the same instant and your balance would go below zero, the bet is undone and the stake goes back.",
        "• **Cancels and cash-outs go straight back** to UnbelievaBoat, so you can spend them in the store right away.",
        "• **Winnings aren't in UnbelievaBoat until an admin applies them** after the advance, from **#previous-week-payouts**. Until then they can't be spent in the store **or bet again**. A losing bet needs nothing applied: the stake was already taken.",
        "• **Each result is applied once.** Every payout card has a ready `!add-money` command and an **Applied** button; applied lines never show up in a later report. Admins: run the command **and** tap Applied, every time.",
        "",
        `**Example:** you have ${money(bal)}. You bet ${money(stake)} on a 40% line, so UnbelievaBoat shows about **${money(bal - stake)}** (the few Tickets a whole contract can't use come back). You buy a store item costing ${money(item)}: **${money(bal - stake - item)}** left, and a second ${money(stake)} bet is refused because those Tickets are gone. Your bet hits: after the advance an admin applies **+${money(keep)}**${eco.cut > 0 ? ` (${money(win)} payout less the ${pct(eco.cut)} house cut on the profit)` : ""}, and from then on it can be spent or bet.`,
      ].join("\n"),
    } });
  }

  out.push({ key: "fair", embed: {
    title: "🛡️ How the Markets stop cheating",
    color: BRAND,
    description: [
      "• **No betting on your own game.** You can't bet on either team or any player prop in a game your team plays.",
      "• **No betting against your own team** anywhere (a No on your team or your players in futures, awards, win totals). Backing your own team is fine.",
      "• **No hedging both sides** of one line, so nobody can lock in free money by playing the two sides against each other.",
      "• **Cancels pay back the lower of what you paid and what the bet is worth now.** You can't bet early, wait for bad news and get your full stake back.",
      eco.cashoutFee > 0 ? `• **Futures can't be cancelled, only cashed out** at market value minus ${pct(eco.cashoutFee)}, so jumping ship late costs you.` : "• **Futures can't be cancelled, only cashed out** at market value, so jumping ship late costs you.",
      perBet != null || perWeek != null ? `• **Bet caps** (${[perBet != null ? `${money(perBet)} per bet` : "", perWeek != null ? `${money(perWeek)} per person per Madden week` : ""].filter(Boolean).join(", ")}) stop one person from swinging a line on their own.` : "",
      longShotMax ? `• **Price floor of ${pct(eco.floor)}**: a long shot pays at most ${longShotMax}x, so nobody can dump Tickets into near-impossible lines for a jackpot.` : "",
      eco.cut > 0 ? `• **${pct(eco.cut)} house cut** on winning profit keeps the market from creating Tickets out of thin air.` : "",
      "• **Kickoff locks**: betting stops at the kickoff on record or the moment EA shows the game played. If a kickoff was set too late, an admin runs `/verifykickoff` and **every bet placed after the real kickoff is voided**. The payouts report flags any bet placed at or after kickoff.",
      T ? "• **No double dipping with the store:** stakes are taken when you bet, bets can't exceed your live UnbelievaBoat balance, unapplied winnings can't be spent or re-bet, and each payout is applied once (see the Tickets section)." : "",
      "• **One Discord, one account:** `/connect` links your Discord to one site account only.",
      "• **Everything is public and permanent:** every bet, cancel, void, kickoff change and payout is in the trade log on the site, and nobody can edit it. These channels are bot-only, so posts can't be faked.",
    ].filter(Boolean).join("\n"),
  } });

  out.push({ key: "limits", embed: {
    title: "📏 Current limits and house rules",
    url: `${site}/activity`,
    color: BRAND,
    fields: [
      { name: "Max per bet", value: perBet != null ? money(perBet) : "No limit", inline: true },
      { name: "Max per person per week", value: perWeek != null ? `${money(perWeek)}\n-# cancels/cash-outs give room back` : "No limit", inline: true },
      { name: "Contract pays", value: pays, inline: true },
      { name: "House cut", value: eco.cut > 0 ? `${pct(eco.cut)} of a win's profit` : "None", inline: true },
      { name: "Lowest price", value: eco.floor > 0 ? `${pct(eco.floor)} (max ${longShotMax}x)` : "None", inline: true },
      { name: "Futures cash-out fee", value: eco.cashoutFee > 0 ? pct(eco.cashoutFee) : "None", inline: true },
      { name: "Price movement", value: `${whole(LIQUIDITY)} contracts of net buying moves a 50% line to about 73%`, inline: false },
    ],
    footer: { text: "Admins change these with /betcap and /economy (or the site's Admin panel). This message updates itself." },
  } });

  return out;
}

export const guideSig = (e: GuideEntry) => createHash("sha1").update(JSON.stringify(e.embed)).digest("base64url").slice(0, 12);
