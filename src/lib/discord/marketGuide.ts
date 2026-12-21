// #how-it-works at the top of the Markets category (Nick, 2026-12-06): how every mechanic works, how the
// Markets protect against cheating (and against double dipping with the league store), and the league's
// current caps and house rules with worked examples. One version per option (A: real Tickets, B: weekly
// prizes, or plain play money), laid out as short fields with charts (src/lib/discord/guideImage.tsx,
// drawn and attached to the posts; /api/discord/guide-chart draws the same charts as the fallback link) so the rules read at a glance.
// The numbers come from the league's settings each time, and messages are edited only when they change
// (every sync, /marketupdate, /betcap, /economy, /marketmode, and the site's admin panel / setup page).
import { createHash } from "node:crypto";
import { DEFAULT_ECONOMY, LIQUIDITY, PRIZE_LIQUIDITY, quoteBuy, type Economy } from "@/lib/league/marketTypes";
import type { BetCaps } from "@/lib/marketStore";
import { DEFAULT_PRIZE_RULES, PRIZE_CURVES, PRIZE_STEP, PRIZE_UNIT, prizeFor, prizeTable, type MarketMode, type PrizeRules } from "@/lib/marketMode";
import { BRAND, type Embed } from "./api";

export type GuideInput = { slug: string; appUrl: string; tickets: boolean; caps: BetCaps; eco: Economy; mode?: MarketMode; prizeRules?: PrizeRules };
/** chart: the entry's picture is drawn when it is posted or edited and attached to the message as `filename`
 *  (embed image attachment://<filename>); `embed.image.url` stays the link to the chart route, the fallback when drawing fails. */
export type GuideEntry = { key: string; embed: Embed; chart?: { filename: string } };

const pct = (x: number) => `${Math.round(x * 1000) / 10}%`;
const whole = (n: number) => Math.round(n).toLocaleString("en-US");
const C = { blue: 0x3e8bff, green: 0x2fd69c, gold: 0xffb547, red: 0xff4d63, purple: 0x6d4dff };
const f = (name: string, value: string, inline = true) => ({ name, value, inline });

/** The link to a guide chart (the fallback image; the post's own copy is drawn from this same link, so the two always match). */
export const guideChartImageUrl = (g: GuideInput, k: "flow" | "payout" | "ladder", mode: MarketMode, eco: Economy) => {
  const r = g.prizeRules ?? DEFAULT_PRIZE_RULES;
  const rules = mode === "prize" ? `&s=${r.start}&cap=${r.cap}&cv=${r.curve}&top=${r.top}` : "";
  return `${g.appUrl}/api/discord/guide-chart?k=${k}&m=${mode}&cut=${Math.round(eco.cut * 100)}${rules}&v=4`;
};
const chart = (g: GuideInput, k: "flow" | "payout" | "ladder", mode: MarketMode, eco: Economy) => ({ url: guideChartImageUrl(g, k, mode, eco) });

/** Marks the entries whose picture comes from the guide-chart route, so the poster draws and attaches it. */
const withChart = (e: GuideEntry): GuideEntry => {
  const k = /\/api\/discord\/guide-chart\?k=(\w+)/.exec(e.embed.image?.url ?? "")?.[1];
  return k ? { ...e, chart: { filename: `guide-${k}.png` } } : e;
};

export function guideEntries(g: GuideInput): GuideEntry[] {
  const mode: MarketMode = g.mode ?? (g.tickets ? "tickets" : "play");
  return (mode === "prize" ? prizeGuide(g) : ticketsGuide(g, mode)).map(withChart);
}

/** Option A (real Tickets) and plain play money. */
function ticketsGuide(g: GuideInput, mode: MarketMode): GuideEntry[] {
  const T = mode === "tickets";
  const unit = T ? 100 : 1;
  const money = (n: number) => (T ? `${whole(n)} Tickets` : `$${n.toLocaleString("en-US", { maximumFractionDigits: 2 })}`);
  const eco = g.eco ?? DEFAULT_ECONOMY;
  const perBet = g.caps.perBet, perWeek = g.caps.perUserWeek;
  const site = `${g.appUrl}/l/${g.slug}/markets`;
  const small = T ? 1000 : 10;
  const exSmall = quoteBuy(0.4, 0, "yes", small / unit);
  const smallPays = exSmall.qty * unit, smallSpent = exSmall.amount * unit;
  const smallKeep = smallPays - (smallPays - smallSpent) * eco.cut;
  const big = perBet ?? (T ? 5000 : 50);
  const exBig = quoteBuy(0.4, 0, "yes", big / unit);
  const longShotMax = eco.floor > 0 ? Math.floor(1 / eco.floor) : null;

  const out: GuideEntry[] = [];
  out.push({ key: "intro", embed: {
    title: `📘 How the Markets work${T ? " · Option A: real Tickets" : ""}`, url: site, color: C.purple,
    description: "Every line is a **yes/no question with a price**, and the price is the chance it happens. Bet from any game channel or #futures; link your Discord once with `/connect`.",
    fields: [
      f("📈 #market-feed", "Season odds and season-long bets"),
      f("🏆 #futures", "Super Bowl, divisions, awards"),
      f("🏈 Game channels", "This week's and next week's games. Each has a Bets thread with every bet and cancel"),
      T ? f("💵 #previous-week-payouts", "Winnings for admins to add") : f("💵 Your wallet", "Winnings land automatically"),
      f("📰 #market-recap", "Each week: long shots, big wins, upsets"),
      f("🧾 #transactions", "Every bet and cancel, live"),
      f("🎟️ /balance · /bets", "What you can bet, your open bets"),
    ],
    image: chart(g, "flow", mode, eco),
  } });

  out.push({ key: "prices", embed: {
    title: "💲 Prices and payouts", color: C.blue,
    description: `Each contract pays **${T ? "100 Tickets" : "$1"}** if you're right. Lower price = more contracts = bigger payout. Your payout is **locked when you bet**; big bets move the price as they fill.`,
    fields: [
      f(`💡 ${money(small)} on 40%`, `${whole(exSmall.qty)} contracts → pays **${money(smallPays)}**${eco.cut > 0 ? `\nkeep ${money(smallKeep)} after the cut` : ""}`),
      f(`🐋 ${perBet != null ? "Max bet" : "Big bet"}: ${money(big)}`, `${whole(exBig.qty)} contracts, avg ${pct(exBig.avg)}\nmoves the line to **${pct(exBig.after)}**`),
      longShotMax ? f("🎯 Long shots", `priced at least ${pct(eco.floor)}\npays at most **${longShotMax}x**`) : f("🎯 Long shots", "no floor"),
    ],
    image: chart(g, "payout", mode, eco),
  } });

  out.push({ key: "cancel", embed: {
    title: "⏱️ Cancelling, closing and settling", color: C.gold,
    fields: [
      f("↩️ Game & prop bets", "Cancel until kickoff: get back what you paid, **or less** if the price fell"),
      f("💵 Season-long bets", `No cancels. **Cash out** at today's value${eco.cashoutFee > 0 ? ` minus ${pct(eco.cashoutFee)}` : ""}`),
      f("🔒 Betting closes", "At the `/kickoff` time, or when EA shows the game played. Postponed? `/kickoff team:… remove:true` reopens it"),
      f("✅ Settles", "At the sync after the game; **ties are void** (stake back)"),
      f("⚖️ Forced games", "`/set` force or disconnect: bets void, stakes back"),
      f("🏅 Awards", "Madden's own winners; close at the end of the regular season"),
    ],
  } });

  if (T) {
    const bal = 20000, stake = perBet != null ? Math.min(perBet, 5000) : 5000, item = 15000;
    const exT = quoteBuy(0.4, 0, "yes", stake / unit);
    const win = exT.qty * unit, keep = Math.round(win - (win - exT.amount * unit) * eco.cut);
    out.push({ key: "tickets", embed: {
      title: "🎟️ Tickets and the store: no double dipping", color: C.green,
      description: "Bets use the same Tickets you spend in the store, and every Ticket is only ever in one place.",
      fields: [
        f("1️⃣ Betting takes them now", "Your stake leaves UnbelievaBoat the moment you bet"),
        f("2️⃣ Only what's there", "Bets can't exceed your live UnbelievaBoat balance"),
        f("3️⃣ Same instant?", "If a store buy and a bet collide, the bet is undone"),
        f("4️⃣ Refunds are instant", "Cancels and cash-outs go straight back"),
        f("5️⃣ Winnings wait", "Not spendable or bettable until an admin applies them"),
        f("6️⃣ Paid once", "Each result has one **Applied** button; applied lines never return"),
        f("📒 Example", `${whole(bal)} → bet ${whole(stake)} → **${whole(bal - stake)}** left → store item ${whole(item)} → **${whole(bal - stake - item)}**, so another ${whole(stake)} bet is refused. The bet hits: an admin applies **+${whole(keep)}** after the advance.`, false),
      ],
    } });
  }

  out.push({ key: "fair", embed: {
    title: "🛡️ How the Markets stop cheating", color: C.red,
    fields: [
      f("🚫 Your own game", "No bets on either team or its props"),
      f("🚫 Against your team", "No 'No' on your team or players"),
      f("🚫 Both sides", "Can't hedge a line both ways"),
      f("📉 Fair cancels", "Never get more back than the bet is worth"),
      f("💸 Late bailouts", eco.cashoutFee > 0 ? `Futures only cash out, minus ${pct(eco.cashoutFee)}` : "Futures only cash out, at value"),
      perBet != null || perWeek != null ? f("🧢 Bet caps", [perBet != null ? `${money(perBet)} per bet` : "", perWeek != null ? `${money(perWeek)} per week` : ""].filter(Boolean).join("\n")) : f("🧢 Bet caps", "None set"),
      longShotMax ? f("🎯 Price floor", `${pct(eco.floor)}: max ${longShotMax}x`) : f("🎯 Price floor", "None"),
      eco.cut > 0 ? f("🏦 House cut", `${pct(eco.cut)} of winning profit`) : f("🏦 House cut", "None"),
      f("⏰ Kickoff locks", "`/verifykickoff` voids bets after the real kickoff"),
      f("🔗 One account", "`/connect` links one Discord to one site account", false),
      f("📜 Public & permanent", "Every bet, cancel, void, kickoff change and payout is in the trade log and #transactions; nobody can edit it. These channels are bot-only.", false),
    ],
  } });

  out.push({ key: "limits", embed: {
    title: "📏 Current limits and house rules", url: `${site}/activity`, color: BRAND,
    fields: [
      f("Max per bet", perBet != null ? money(perBet) : "No limit"),
      f("Max per person per week", perWeek != null ? money(perWeek) : "No limit"),
      f("Contract pays", T ? "100 Tickets" : "$1"),
      f("House cut", eco.cut > 0 ? `${pct(eco.cut)} of profit` : "None"),
      f("Lowest price", eco.floor > 0 ? `${pct(eco.floor)} (max ${longShotMax}x)` : "None"),
      f("Cash-out fee", eco.cashoutFee > 0 ? pct(eco.cashoutFee) : "None"),
      f("Price movement", `${whole(LIQUIDITY)} contracts of net buying moves a 50% line to about 73%`, false),
    ],
    footer: { text: "Admins: /betcap, /economy, /marketmode (or the site's Admin panel). This message updates itself." },
  } });
  return out;
}

/** Option B: weekly 10,000-chip balance, profit → Ticket prize, season-long picks (Nick, 2026-12-06). */
function prizeGuide(g: GuideInput): GuideEntry[] {
  const eco = g.eco ?? DEFAULT_ECONOMY;
  const r = g.prizeRules ?? DEFAULT_PRIZE_RULES;
  const PRIZE_START = r.start, PRIZE_CAP = r.cap;
  const table = prizeTable(r);
  const steps = table.length;
  const site = `${g.appUrl}/l/${g.slug}/markets`;
  const chips = (n: number) => `${whole(n)} chips`;
  const tix = (n: number) => `${whole(n)} Tickets`;
  // examples inside the bet limits: a game line (deeper market) and a long-shot prop (moves more)
  const gameMax = r.perGame || PRIZE_START, propMax = r.perProp || gameMax;
  const exStake = Math.max(PRIZE_UNIT, Math.min(1000, gameMax)), bigStake = Math.max(PRIZE_UNIT, propMax);
  const longP = Math.max(0.1, eco.floor);
  const ex = quoteBuy(0.4, 0, "yes", exStake / PRIZE_UNIT, PRIZE_LIQUIDITY.game);
  const exPays = ex.qty * PRIZE_UNIT, exSpent = ex.amount * PRIZE_UNIT;
  const exKeep = exPays - (exPays - exSpent) * eco.cut;
  const exProfit = Math.round(exKeep - exSpent);
  const big = quoteBuy(longP, 0, "yes", bigStake / PRIZE_UNIT, PRIZE_LIQUIDITY.props);
  const bigKeep = big.qty * PRIZE_UNIT - (big.qty * PRIZE_UNIT - big.amount * PRIZE_UNIT) * eco.cut;
  const bigProfit = Math.round(bigKeep - big.amount * PRIZE_UNIT);
  const limitText = [r.minBet ? `min **${chips(r.minBet)}** a bet` : "", r.perProp ? `max **${chips(r.perProp)}** per player prop (all its lines)` : "", r.perGame ? `max **${chips(r.perGame)}** per game (lines and props together)` : ""].filter(Boolean).join(" · ");
  const step = (k: number) => table[Math.max(0, Math.min(steps, k) - 1)];
  const mid1 = Math.max(1, Math.round(steps / 3)), mid2 = Math.max(1, Math.round((2 * steps) / 3));

  const out: GuideEntry[] = [];
  out.push({ key: "intro", embed: {
    title: "📘 How the Markets work · Option B: weekly prizes", url: site, color: C.purple,
    description: `Every game week **everyone gets a fresh ${chips(PRIZE_START)}**. Grow it and your **profit becomes real Tickets**, up to **${tix(PRIZE_CAP)} per person per week**. Chips are play money: they can't be spent anywhere and never carry over.`,
    fields: [
      f("🏈 Game channels", "This week's and next week's games. Each has a Bets thread with every bet and cancel"),
      f("🔮 #futures", "Season-long **picks** (no chips)"),
      f("📈 #market-feed", "Season odds and everyone's picks"),
      f("🏆 #previous-week-payouts", "Each week's Ticket prizes"),
      f("📰 #market-recap", "Each week: long shots, big wins, upsets"),
      f("🧾 #transactions", "Every bet, cancel and pick, live"),
      f("🎲 /balance", "Your chips, profit and prize so far"),
    ],
    image: chart(g, "flow", "prize", eco),
  } });

  out.push({ key: "weeks", embed: {
    title: "📅 One balance per game week", color: C.blue,
    fields: [
      f("🆕 Fresh every week", `${chips(PRIZE_START)} for each game week`),
      f("⏭️ Next week opens early", "Its games use next week's balance"),
      f("🧹 Wiped after the week", "Nothing carries over, win or lose"),
      f("✅ Only profit counts", "Chips you don't bet are worth nothing"),
      f("🛟 No downside", "A bad week costs you no Tickets"),
      f("🏁 Decided when final", "Once every game of the week is final"),
      ...(limitText ? [f("📏 Bet limits", `${limitText}. Cancelling gives the room back.`, false)] : []),
    ],
  } });

  out.push({ key: "prices", embed: {
    title: "💲 Prices and payouts", color: C.blue,
    description: `Each contract pays **${PRIZE_UNIT} chips** if you're right. Lower price = bigger payout. Your payout is **locked when you bet**; prices move with everyone's bets, so early bets get better prices.`,
    fields: [
      f(`💡 ${chips(exStake)} on a 40% game line`, `${whole(ex.qty)} contracts → **${chips(exKeep)}**\n= **+${chips(exProfit)}** profit`),
      f(`🎯 ${chips(bigStake)} on a ${pct(longP)} prop`, `${whole(big.qty)} contracts → **${chips(bigKeep)}**\n= **+${chips(bigProfit)}** profit`),
      eco.floor > 0 ? f("🎯 Long shots", `priced at least ${pct(eco.floor)}\npays at most **${Math.floor(1 / eco.floor)}x**`) : f("🎯 Long shots", "no floor"),
      f("📈 Price movement", `Game lines move less (a ${chips(Math.min(2500, gameMax))} bet moves a 50% line ~${Math.round((quoteBuy(0.5, 0, "yes", Math.min(2500, gameMax) / PRIZE_UNIT, PRIZE_LIQUIDITY.game).after - 0.5) * 100)} points); props move more, so the crowd can fix a bad prop price`, false),
    ],
    image: chart(g, "payout", "prize", eco),
  } });

  out.push({ key: "prizes", embed: {
    title: "🏆 Weekly profit → Ticket prize", color: C.green,
    description: `Your first ${chips(PRIZE_START)} bet carry **no downside**: winners add their profit, losses only count on chips bet past that (a week already being bet on when this rule arrived uses balance − ${chips(PRIZE_START)}). Profit converts in steps of **${PRIZE_STEP} Tickets** (scale: ${PRIZE_CURVES[r.curve].label.toLowerCase()}). Below +${whole(step(1).profit)} (or a loss): no prize, and no Tickets lost.`,
    fields: [
      f("🥉 First step", `+${whole(step(1).profit)} → **${tix(step(1).tickets)}**`),
      f("🥈 Solid week", `+${whole(step(mid1).profit)} → **${tix(step(mid1).tickets)}**`),
      f("🥇 Huge week", `+${whole(step(mid2).profit)} → **${tix(step(mid2).tickets)}**`),
      f("👑 Cap", `+${whole(step(steps).profit)} → **${tix(PRIZE_CAP)}** (max per person per week)`, false),
      f("📒 Example", `The ${chips(exStake)} bet above hits and nothing else is bet: +${whole(exProfit)} → **${tix(prizeFor(exProfit, r))}**. Both examples hit: +${whole(exProfit + bigProfit)} → **${tix(prizeFor(exProfit + bigProfit, r))}**.`, false),
    ],
    image: chart(g, "ladder", "prize", eco),
  } });

  out.push({ key: "cancel", embed: {
    title: "⏱️ Cancelling, closing and settling", color: C.gold,
    fields: [
      f("↩️ Cancel", "Until kickoff: back what you paid, or less if the price fell"),
      f("🔒 Betting closes", "At the `/kickoff` time, or when EA shows the game played. Postponed? `/kickoff team:… remove:true` reopens it"),
      f("✅ Settles", "At the sync after the game; **ties are void**"),
      f("⚖️ Forced games", "`/set` force or disconnect: bets void, chips back"),
    ],
  } });

  out.push({ key: "picks", embed: {
    title: "🔮 Season-long picks", color: C.purple,
    fields: [
      f("🆓 No chips needed", "Super Bowl, divisions, awards and more"),
      f("🕰️ Odds and time recorded", "Early long-shot picks show as exactly that"),
      f("🔁 Change any time", "Your latest pick per market counts; every change is logged"),
      f("🎁 Rewards", "Decided later by the league"),
    ],
  } });

  out.push({ key: "fair", embed: {
    title: "🛡️ No cheating, no double dipping", color: C.red,
    fields: [
      f("🚫 Your own game", "No bets on either team or its props"),
      f("🚫 Against your team", "No 'No' on your team or players"),
      f("🚫 Both sides", "Can't hedge a line both ways"),
      f("🎟️ Real Tickets untouched", "Chips never stake Tickets, so the store is never affected"),
      f("☝️ Paid once", "One prize line per person per week; applied lines never return"),
      f("🧢 Hard cap", `${tix(PRIZE_CAP)} per person per week`),
      ...(r.perGame || r.perProp ? [f("📏 Spread out", `${r.perGame ? `${chips(r.perGame)} per game` : ""}${r.perGame && r.perProp ? ", " : ""}${r.perProp ? `${chips(r.perProp)} per prop` : ""}: one game can't make or break a week`)] : []),
      eco.floor > 0 ? f("🎯 Price floor", `${pct(eco.floor)}: no jackpot bets`) : f("🎯 Price floor", "None"),
      f("⏰ Kickoff locks", "`/verifykickoff` voids bets after the real kickoff"),
      f("📜 Public & permanent", "Every bet, cancel, pick and prize is in the trade log and #transactions; these channels are bot-only.", false),
    ],
  } });

  out.push({ key: "limits", embed: {
    title: "📏 Current rules", url: `${site}/activity`, color: BRAND,
    fields: [
      f("Balance per game week", chips(PRIZE_START)),
      f("Contract pays", chips(PRIZE_UNIT)),
      f("Prize cap", `${tix(PRIZE_CAP)} / person / week`),
      f("Scale", `${PRIZE_CURVES[r.curve].label}${r.top ? `, +${whole(r.top)} for the cap` : ""}`),
      f("Min bet", r.minBet ? chips(r.minBet) : "None"),
      f("Per player prop", r.perProp ? chips(r.perProp) : "No limit"),
      f("Per game", r.perGame ? chips(r.perGame) : "No limit"),
      f("First prize step", `+${whole(step(1).profit)} → 500 Tickets`),
      f("House cut", eco.cut > 0 ? `${pct(eco.cut)} of profit` : "None"),
      f("Lowest price", eco.floor > 0 ? pct(eco.floor) : "None"),
    ],
    footer: { text: "Admins: /marketmode switches Option A/B · /prizerules sets the weekly balance, cap, scale and bet limits · /economy the lowest price. This message updates itself." },
  } });
  return out;
}

/** What the message shows, to edit it only when that changed. The chart link carries every input the picture is drawn from
 *  (and a version), so a changed chart changes this too; "attached" marks the move from linked to attached pictures,
 *  so messages posted with a link get edited once to carry the file. */
export const guideSig = (e: GuideEntry) => createHash("sha1").update(JSON.stringify(e.chart ? [e.embed, "attached"] : e.embed)).digest("base64url").slice(0, 12);
