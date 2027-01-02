// /cap player: one player's contract and cap situation as data (Nick, 2027-01-01). One place, so the picture
// (capCardImage.tsx), its image route and the text fallback can't drift. No new math: cap hits come from
// projectPlayer, cut and trade numbers from the Trade Tool's data and capRows (cutDead / deadSplit, as the
// amnesty views use), team room from teamCapProjection and the next deal from the same recommendation as /contract.
import type { LeagueData, Player, Team } from "../league/types";
import { capSeason, teamCapProjection } from "../league/derive";
import { leagueCap } from "../league/cap";
import { capUnknown, money } from "../league/format";
import { projectPlayer, projectionNote } from "../league/projection";
import { buildTradeData } from "../league/tradeData";
import { capRows, cutDead, deadSplit, type TradePlayer } from "../league/tradeMath";
import type { Recommendation } from "../league/recommend";
import { expiringAsks } from "./expiringView";

/** One season he's signed for (or one with void-year bonus after it). projected: not Madden's own number. */
export type CapSeasonRow = { year: number; hit: number; dead: number; projected: boolean };
/** A cut or trade in one season: dead money that season and the next, and the cap space it frees that season (negative: it costs space). */
export type CapMove = { kind: "cut" | "trade"; year: number; now: number; later: number; saved: number };

// The wording both the picture and the text fallback use.
export const savedText = (m: CapMove) => (m.saved < 0 ? `Costs ${money(-m.saved)} more in ${m.year}` : `Saves ${money(m.saved)} in ${m.year}`);
export const splitText = (m: CapMove) => (m.later > 0 ? (m.now > 0 ? `${money(m.now)} in ${m.year}, ${money(m.later)} in ${m.year + 1}` : `all in ${m.year + 1}`) : m.now > 0 ? `all in ${m.year}` : "no dead money");
export const ordinal = (n: number) => `${n}${n % 100 >= 11 && n % 100 <= 13 ? "th" : ["th", "st", "nd", "rd"][n % 10] || "th"}`;

export type CapCardView = {
  year: number;
  team?: Team;
  contract?: { length: number; yearsLeft: number; total: number; bonus: number; capHit: number; seasons: CapSeasonRow[]; note: string };
  /** This season, cut then trade. */
  moves: CapMove[];
  /** The same a season later, only when waiting leaves less dead money and next season is all bonus. */
  waiting: CapMove[];
  /** Team players only. share and rank need a cap hit; room is what /cap team shows. */
  context?: {
    share?: { pct: number; cap: number };
    rank?: { rank: number; of: number };
    room: { year: number; space: number | null; projected: boolean }[];
    fromContracts: boolean;
  };
  /** 1-2 years left, or a free agent: what /contract says, and Madden's in-game ask when exported. */
  ask?: { rec: Recommendation; madden?: { length: number; total: number } };
};

export function capCardView(d: LeagueData, p: Player): CapCardView {
  const year = capSeason(d);
  const c = p.contract;
  const team = p.team ? d.teams.find((t) => t.id === p.team) : undefined;
  const view: CapCardView = { year, team, moves: [], waiting: [] };

  if (team && c.length > 0 && c.yearsLeft > 0) {
    const pr = projectPlayer(p, year, leagueCap(d.teams));
    const recorded = pr.source === "madden" && p.screen ? p.screen.year + p.screen.hits.length - 1 : year;
    const last = year + c.yearsLeft - 1;
    const years = new Set([...Array.from({ length: c.yearsLeft }, (_, i) => year + i), ...Object.keys(pr.dead).map(Number).filter((y) => y >= year && pr.dead[y])]);
    const seasons = [...years].sort((a, b) => a - b)
      .map((y) => ({ year: y, hit: y <= last ? pr.hits[y] ?? (y === year ? c.capHit : 0) : 0, dead: pr.dead[y] || 0, projected: y > year && y > recorded }));
    // A deal longer than the recorded screen: those later years aren't Madden's, so the "as shown" note would be wrong.
    const note = pr.source === "madden" && seasons.some((s) => s.projected) ? "These are past the years on Madden's cap screens." : projectionNote(pr);
    view.contract = { length: c.length, yearsLeft: c.yearsLeft, total: c.salary + c.bonus, bonus: c.bonus, capHit: c.capHit, seasons, note };

    const td = buildTradeData(d);
    const tp = td.players.find((x) => x.id === p.id);
    const tt = td.teams.find((x) => x.id === team.id);
    if (tp && tt) {
      const moves = (x: TradePlayer, years: number[]): CapMove[] => (["cut", "trade"] as const).map((kind) => {
        const [now, later] = (kind === "cut" ? cutDead : deadSplit)(x);
        const saved = capRows(tt, [x], [], years, { cut: kind === "cut" })[0].change;
        return { kind, year: years[0], now, later, saved };
      });
      view.moves = moves(tp, td.years);
      // Waiting a season is only shown when what a cut today would leave for next season is exactly the bonus still
      // uncharged then. More than that is guaranteed salary, which Madden charges in the season of the cut (a year
      // earlier than the bonus split would put it); less means the bonus schedule doesn't fit Madden's penalty; and
      // a restructured deal (no `ub`) can't be told. Slack: the same rounding cutSplit allows.
      const uncharged = tp.ub == null ? undefined : Math.max(0, tp.ub - (tp.bonus[0] || 0));
      if (c.yearsLeft > 1 && uncharged != null && Math.abs(cutDead(tp)[1] - uncharged) <= 20_000) {
        // A season from now: the same rules over the seasons that are left.
        const next: TradePlayer = { ...tp, hits: tp.hits.slice(1), bonus: tp.bonus.slice(1), dead: tp.dead.slice(1), pen: cutDead(tp)[1], sav: undefined, ub: uncharged };
        const later = moves(next, td.years.slice(1));
        if (later.some((m, i) => m.now + m.later < view.moves[i].now + view.moves[i].later)) view.waiting = later;
      }
    }
  }

  if (team) {
    const unknown = capUnknown(team.cap);
    const next = teamCapProjection(d, team).totals[1];
    const hit = c.capHit;
    const peers = d.players.filter((x) => !x.gone && x.team && x.pos === p.pos && x.contract.capHit > 0);
    view.context = {
      share: hit > 0 && !unknown && team.cap.room > 0 ? { pct: (hit / team.cap.room) * 100, cap: team.cap.room } : undefined,
      rank: hit > 0 && !p.gone ? { rank: 1 + peers.filter((x) => x.contract.capHit > hit).length, of: peers.length } : undefined,
      room: [
        { year, space: unknown ? null : team.cap.available, projected: false },
        { year: next.year, space: unknown ? null : next.space, projected: !next.capSet },
      ],
      fromContracts: !unknown && Boolean(team.cap.fromContracts),
    };
  }

  const expiring = !team || (c.length > 0 && c.yearsLeft <= 2);
  if (expiring && !p.gone) {
    const rec = expiringAsks(d)(p);
    if (rec) view.ask = { rec, madden: p.desired?.salary ? { length: p.desired.length, total: p.desired.salary + p.desired.bonus } : undefined };
  }
  return view;
}
