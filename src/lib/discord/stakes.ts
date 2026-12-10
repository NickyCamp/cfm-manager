// /stakes (Nick, 2026-12-10): the wagers on one game as a Discord embed. Run in a game's channel for that game,
// or pick a team (and a week) for any game this season, past ones included.
import { BRAND, clip, type Embed } from "./api";
import { fmtAmt, unitName } from "@/lib/league/betBoard";
import { weekTitle } from "@/lib/league/derive";
import type { GameStake } from "@/lib/gameStakesLoad";
import type { StakesSummary, StakeStatus } from "@/lib/league/gameStakes";
import type { Game, LeagueData } from "@/lib/league/types";

const ICON: Record<StakeStatus, string> = { open: "⏳", won: "✅", lost: "❌", void: "↩️", cancelled: "🚫" };
const bar = (share: number) => { const n = Math.max(0, Math.min(10, Math.round(share * 10))); return "█".repeat(n) + "░".repeat(10 - n); };
const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? "" : "s"}`;

export type StakesView = {
  d: LeagueData; g: Game;
  currency: "chips" | "tickets" | "usd"; bets: GameStake[]; summary: StakesSummary;
  /** When betting closes / closed (the kickoff the managers set), if anyone set one. */
  closeAt?: string; closeText?: string; now?: number;
  url: string; footer: Embed["footer"];
};

/** Lines for a list of bets, biggest first, cut to fit a field (Discord allows 1,024 characters). */
function betLines(list: GameStake[], currency: StakesView["currency"], budget = 1000): string {
  const sorted = [...list].sort((x, y) => y.staked - x.staked || x.at.localeCompare(y.at));
  const out: string[] = [];
  let used = 0;
  for (const [k, b] of sorted.entries()) {
    const stake = fmtAmt(b.staked, currency, false);
    const result = b.status === "won" || b.status === "lost" ? ` → **${fmtAmt(b.net, currency)}**` : b.status === "void" ? " → stake back" : "";
    const who = `**${clip(b.name, 18)}**${b.team ? ` (${b.team})` : ""}`;
    const line = `${ICON[b.status]} ${who} · ${clip(b.pick.replace(/ \(player prop\)$/, ""), 60)} · ${stake} @ ${b.price}%${result}`;
    if (used + line.length + 1 > budget - 40 && k < sorted.length) { out.push(`…and ${plural(sorted.length - k, "more bet")}`); break; }
    out.push(line);
    used += line.length + 1;
  }
  return out.join("\n");
}

export function stakesEmbed(v: StakesView): Embed {
  const { d, g, currency, bets, summary: s } = v;
  const team = (id: number) => d.teams.find((t) => t.id === id);
  const away = team(g.away), home = team(g.home);
  const unit = unitName(currency);
  const amt = (x: number) => `${fmtAmt(x, currency, false)}${unit ? ` ${unit}` : ""}`;
  const now = v.now ?? Date.now();
  const wk = weekTitle(d, g.stage, g.week);
  const title = `💰 Stakes · ${wk} · ${away?.name ?? "?"} at ${home?.name ?? "?"}`;

  // where the game stands
  const simmed = g.simmed === true || g.disconnect || g.forced?.kind === "sim";
  const closeMs = v.closeAt ? Date.parse(v.closeAt) : NaN;
  const status = g.final
    ? simmed ? "🚫 Simmed: every bet on it is void (stakes back)." : `🏁 Final: ${away?.abbr} ${g.as}, ${home?.abbr} ${g.hs}`
    : Number.isFinite(closeMs) && closeMs <= now ? `🔒 Betting closed${v.closeText ? ` (kickoff ${v.closeText})` : ""}`
    : Number.isFinite(closeMs) ? `🟢 Betting open · closes at kickoff, ${v.closeText}`
    : "🟢 Betting open · no kickoff set yet (`/kickoff`)";

  if (!s.bets) {
    return {
      title, url: v.url, color: BRAND, footer: v.footer,
      description: [status, s.cancelled ? `No bets stand on it (${plural(s.cancelled, "bet")} cancelled before kickoff).` : "Nobody has bet on this game yet."].join("\n"),
    };
  }

  const settled = s.won + s.lost + s.void;
  const totals = `**${plural(s.bets, "bet")}** from **${plural(s.members, "member")}** · **${amt(s.staked)}** ${g.final || settled ? "wagered" : "riding"}`;
  const mix = [s.open && `${s.open} open`, s.won && `${s.won} won`, s.lost && `${s.lost} lost`, s.void && `${s.void} void`, s.cancelled && `${s.cancelled} cancelled`].filter(Boolean).join(" · ");
  const desc = [status, totals, mix && `-# ${mix}`].filter(Boolean).join("\n");

  const fields: NonNullable<Embed["fields"]> = [];
  // game line: where the money is (a No on one team counts for the other)
  const a = s.line.away, h = s.line.home, lineTotal = a.staked + h.staked;
  if (a.bets + h.bets) {
    // whole percents that add to 100
    const pa = lineTotal ? Math.round((a.staked / lineTotal) * 100) : 0, ph = lineTotal ? 100 - pa : 0;
    const row = (t: typeof away, x: typeof a, pct: number) => `\`${(t?.abbr ?? "?").padEnd(3)}\` ${bar(pct / 100)} **${pct}%** · ${amt(x.staked)} · ${plural(x.bets, "bet")}`;
    fields.push({ name: "Game line: who the money is on", value: [row(away, a, pa), row(home, h, ph)].join("\n") });
  }
  const line = bets.filter((b) => b.status !== "cancelled" && b.market.startsWith("game-"));
  const props = bets.filter((b) => b.status !== "cancelled" && !b.market.startsWith("game-"));
  if (line.length) fields.push({ name: `Game line bets (${line.length})`, value: betLines(line, currency) });
  if (props.length) fields.push({ name: `Player props (${plural(s.props.bets, "bet")} · ${amt(s.props.staked)})`, value: betLines(props, currency) });

  // results, once something has settled
  const nameOf = (id: string) => bets.find((b) => b.user === id)?.name ?? "Member";
  if (s.winner || s.loser) {
    fields.push({
      name: "Results",
      value: [s.winner && `🏆 Biggest winner: **${clip(nameOf(s.winner.user), 24)}** ${amt(s.winner.net).replace(/^/, "+")}`, s.loser && `📉 Biggest loser: **${clip(nameOf(s.loser.user), 24)}** −${amt(Math.abs(s.loser.net))}`].filter(Boolean).join("\n"),
    });
  }
  return { title, url: v.url, color: BRAND, footer: v.footer, description: desc, fields };
}
