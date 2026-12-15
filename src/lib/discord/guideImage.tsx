// Pictures for #how-it-works (Nick, 2026-12-06: "made a bit prettier maybe with charts, just something
// easier to decipher for rules"). Three charts, drawn with Satori (next/og) like the other bot images:
//   flow   — how a bet (Option A) or a game week (Option B) goes, start to payout, as a row of steps
//   payout — what one stake pays at each price, so "price = chance, lower price = bigger payout" is visible
//   ladder — Option B: profit for the week → Ticket prize, every step to the 15,000 cap
import { ImageResponse } from "next/og";
import { cardFonts } from "./cardImage";
import { DEFAULT_PRIZE_RULES, PRIZE_CURVES, prizeRulesOf, prizeTable, type PrizeRules } from "@/lib/marketMode";

const W = 1000;
const BG = "#070a14", PANEL = "#0d1324", LINE = "#222a44", INK = "#eceff8", SOFT = "#8a93b2";
const GREEN = "#2fd69c", GOLD = "#ffb547", BLUE = "#3e8bff", PINK = "#ff5fa2";
const n0 = (x: number) => Math.round(x).toLocaleString("en-US");
const headers = { "cache-control": "public, max-age=3600, s-maxage=86400" };

function Frame({ title, kicker, height, children, foot }: { title: string; kicker: string; height: number; children: React.ReactNode; foot?: string }) {
  return (
    <div style={{ width: W, height, display: "flex", flexDirection: "column", backgroundColor: BG, color: INK, fontFamily: "Barlow Condensed" }}>
      <div style={{ display: "flex", flexDirection: "column", padding: "22px 32px", borderBottom: `2px solid ${LINE}`, backgroundImage: `linear-gradient(90deg, #6d4dff33, ${PANEL} 60%)` }}>
        <span style={{ fontSize: 22, fontWeight: 700, color: SOFT, textTransform: "uppercase", letterSpacing: 1 }}>{kicker}</span>
        <span style={{ fontSize: 46, fontWeight: 800, lineHeight: 1, textTransform: "uppercase" }}>{title}</span>
      </div>
      <div style={{ display: "flex", flexDirection: "column", padding: "18px 32px 0", flex: 1 }}>{children}</div>
      {foot && <div style={{ display: "flex", padding: "10px 32px 16px", fontSize: 19, fontWeight: 700, color: SOFT }}>{foot}</div>}
    </div>
  );
}

/** Option B: profit → prize ladder (every step), bars sized by the prize. */
export async function renderLadder(r: PrizeRules = DEFAULT_PRIZE_RULES) {
  const all = prizeTable(r);
  const PRIZE_START = r.start, PRIZE_CAP = r.cap;
  // up to 30 rows; a bigger cap shows every other step (always the first and the cap)
  const every = Math.ceil(all.length / 30);
  const rows = all.filter((_, i) => i === 0 || i === all.length - 1 || (i + 1) % every === 0);
  const ROW = 27, BAR = 470;
  const height = 150 + rows.length * ROW + 90;
  const node = (
    <Frame title="Weekly profit into Ticket prizes" kicker={`Option B · ${n0(PRIZE_START)} chips every game week · ${PRIZE_CURVES[r.curve].label}`} height={height}
      foot={`Profit = balance after the week's bets settle minus ${n0(PRIZE_START)} · chips you never bet count for nothing · cap ${n0(PRIZE_CAP)} Tickets per person per week`}>
      {rows.map((r, i) => {
        const len = Math.max(8, Math.round((r.tickets / PRIZE_CAP) * BAR));
        const hue = i / (rows.length - 1);
        return (
          <div key={r.tickets} style={{ display: "flex", alignItems: "center", height: ROW }}>
            <span style={{ width: 210, fontSize: 21, fontWeight: 700, color: SOFT, display: "flex", justifyContent: "flex-end", paddingRight: 16 }}>{`+${n0(r.profit)} chips`}</span>
            <div style={{ width: BAR, display: "flex" }}>
              <div style={{ width: len, height: 17, borderRadius: 5, backgroundImage: `linear-gradient(90deg, ${GREEN}, ${hue > 0.66 ? PINK : GOLD})` }} />
            </div>
            <span style={{ fontSize: 22, fontWeight: 800, paddingLeft: 14 }}>{`${n0(r.tickets)} Tickets`}</span>
          </div>
        );
      })}
    </Frame>
  );
  return new ImageResponse(node, { width: W, height, fonts: await cardFonts(), headers });
}

/** What a stake pays at each price (after the house cut on the profit), in the league's money. */
export async function renderPayout(mode: "tickets" | "prize" | "play", cut: number) {
  const stake = mode === "play" ? 10 : 1000;
  const unit = mode === "tickets" ? "Tickets" : mode === "prize" ? "chips" : "$";
  const money = (x: number) => (mode === "play" ? `$${x.toFixed(0)}` : `${n0(x)} ${unit}`);
  const prices = [0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9];
  const pays = prices.map((p) => { const gross = stake / p; return gross - (gross - stake) * cut; });
  const top = Math.max(...pays);
  const ROW = 50, BAR = 480;
  const height = 120 + prices.length * ROW + 70;
  const node = (
    <Frame title={`What ${money(stake)} pays`} kicker="Price = chance · the lower the price, the bigger the payout" height={height}
      foot={`If it hits${cut > 0 ? `, after the ${Math.round(cut * 100)}% house cut on the profit` : ""} · small bets at the shown price; big bets move the price as they fill`}>
      {prices.map((p, i) => {
        const len = Math.max(10, Math.round((pays[i] / top) * BAR));
        return (
          <div key={p} style={{ display: "flex", alignItems: "center", height: ROW, borderBottom: `1px solid ${LINE}` }}>
            <span style={{ width: 120, fontSize: 30, fontWeight: 800 }}>{`${Math.round(p * 100)}%`}</span>
            <div style={{ width: BAR, display: "flex" }}>
              <div style={{ width: len, height: 24, borderRadius: 6, backgroundImage: `linear-gradient(90deg, ${BLUE}, ${GREEN})` }} />
            </div>
            <span style={{ fontSize: 28, fontWeight: 800, paddingLeft: 16 }}>{money(pays[i])}</span>
            <span style={{ fontSize: 20, fontWeight: 700, color: SOFT, paddingLeft: 10 }}>{`(${(pays[i] / stake).toFixed(1)}x)`}</span>
          </div>
        );
      })}
    </Frame>
  );
  return new ImageResponse(node, { width: W, height, fonts: await cardFonts(), headers });
}

/** The life of a bet (Option A) or of a game week (Option B), as numbered steps. */
export async function renderFlow(mode: "tickets" | "prize" | "play", r: PrizeRules = DEFAULT_PRIZE_RULES) {
  const PRIZE_START = r.start;
  const steps: { icon: string; title: string; text: string; color: string }[] = mode === "prize" ? [
    { icon: "1", title: "New week", text: `Everyone gets ${n0(PRIZE_START)} chips for this game week`, color: BLUE },
    { icon: "2", title: "Bet", text: "Games and player props, until each kickoff", color: BLUE },
    { icon: "3", title: "Games final", text: "Every bet settles at the sync", color: GOLD },
    { icon: "4", title: "Profit to prize", text: `500 to ${n0(r.cap)} Tickets, ${PRIZE_CURVES[r.curve].label.toLowerCase()}`, color: GREEN },
    { icon: "5", title: "Paid", text: "Admins apply it from #previous-week-payouts", color: GREEN },
  ] : mode === "tickets" ? [
    { icon: "1", title: "Bet", text: "Stake leaves your UnbelievaBoat Tickets right away", color: BLUE },
    { icon: "2", title: "Change your mind?", text: "Cancel games until kickoff; cash out futures", color: BLUE },
    { icon: "3", title: "Result", text: "Settles at the sync after the game", color: GOLD },
    { icon: "4", title: "Report", text: "Winnings listed in #previous-week-payouts", color: GREEN },
    { icon: "5", title: "Paid", text: "Admins add them in UnbelievaBoat, once", color: GREEN },
  ] : [
    { icon: "1", title: "Bet", text: "Play money from your $1,000 season wallet", color: BLUE },
    { icon: "2", title: "Cancel", text: "Game bets until kickoff", color: BLUE },
    { icon: "3", title: "Result", text: "Settles at the sync after the game", color: GOLD },
    { icon: "4", title: "Paid", text: "Winnings land in your wallet", color: GREEN },
  ];
  const height = 330;
  const box = Math.floor((W - 64 - (steps.length - 1) * 14) / steps.length);
  const node = (
    <Frame title={mode === "prize" ? "How a week works" : "How a bet works"} kicker={mode === "prize" ? "Option B · weekly prize league" : mode === "tickets" ? "Option A · real Tickets" : "Play money"} height={height}>
      <div style={{ display: "flex", gap: 14 }}>
        {steps.map((s) => (
          <div key={s.icon} style={{ width: box, height: 170, display: "flex", flexDirection: "column", borderRadius: 14, backgroundColor: PANEL, border: `2px solid ${s.color}`, padding: "14px 14px" }}>
            <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
              <div style={{ width: 38, height: 38, borderRadius: 19, backgroundColor: s.color, color: BG, display: "flex", alignItems: "center", justifyContent: "center", fontSize: 26, fontWeight: 800 }}>{s.icon}</div>
              <span style={{ fontSize: 26, fontWeight: 800, lineHeight: 1 }}>{s.title}</span>
            </div>
            <span style={{ fontSize: 22, fontWeight: 700, color: SOFT, marginTop: 12, lineHeight: 1.15 }}>{s.text}</span>
          </div>
        ))}
      </div>
    </Frame>
  );
  return new ImageResponse(node, { width: W, height, fonts: await cardFonts(), headers });
}

// ---------------------------------------------------------------- one chart from its link's query

export type GuideChartKind = "flow" | "payout" | "ladder";
export type GuideChartSpec = { k: GuideChartKind; mode: "tickets" | "prize" | "play"; cut: number; rules: PrizeRules };

/** The chart a /api/discord/guide-chart?k=&m=&cut=&s=&cap=&cv=&top= link asks for (null: not a chart). Checked and defaulted. */
export function guideChartFromParams(q: URLSearchParams): GuideChartSpec | null {
  const k = q.get("k");
  if (k !== "flow" && k !== "payout" && k !== "ladder") return null;
  const mode = q.get("m") === "prize" ? "prize" : q.get("m") === "tickets" ? "tickets" : "play";
  const cut = Math.max(0, Math.min(50, Number(q.get("cut")) || 0)) / 100;
  // Option B rules from the link (/prizerules): weekly balance, cap, scale, top; checked and defaulted by prizeRulesOf
  const rules = prizeRulesOf({ prizeRules: { start: Math.min(1_000_000, Number(q.get("s")) || 0) || undefined, cap: Math.min(1_000_000, Number(q.get("cap")) || 0) || undefined, curve: q.get("cv") || undefined, top: q.get("top") == null ? undefined : Number(q.get("top")) } });
  return { k, mode, cut, rules };
}

export function renderGuideChart(s: GuideChartSpec) {
  return s.k === "ladder" ? renderLadder(s.rules) : s.k === "payout" ? renderPayout(s.mode, s.cut) : renderFlow(s.mode, s.rules);
}

/** The chart a guide-chart link shows, drawn here (the route and the #how-it-works post draw it the same way). */
export async function renderGuideChartLink(link: string): Promise<Response> {
  const spec = guideChartFromParams(new URL(link).searchParams);
  if (!spec) throw new Error(`not a guide chart link: ${link}`);
  return renderGuideChart(spec);
}
