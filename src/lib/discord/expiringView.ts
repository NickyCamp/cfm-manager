// /expiring as data: who is set to expire and what each one will ask. One place, so a team's list (handlers.ts
// expiringEmbed), the league-wide top 25 picture (playersImage.tsx renderExpiring) and its image route can't drift.
import type { LeagueData, Player } from "../league/types";
import { capSeason, fullName } from "../league/derive";
import { leagueCap, projectedLeagueCap } from "../league/cap";
import { recommend, type MarketPlayer, type Recommendation } from "../league/recommend";

export const LEAGUE_EXPIRING = 25;

/** League cap for the season a new deal starts (contract asks scale with it). */
export const askCapFor = (d: LeagueData, year: number) => projectedLeagueCap(leagueCap(d.teams), capSeason(d), year, d.knownCaps);

export const marketOf = (d: LeagueData): MarketPlayer[] => d.players.filter((x) => !x.gone).map((x) => ({
  id: x.id, n: fullName(x), pos: x.pos, t: x.team, age: x.age, ovr: x.ovr, ps: x.ps, yp: x.yearsPro, dev: x.dev,
  c: [x.contract.length, x.contract.yearsLeft, x.contract.salary, x.contract.bonus, x.contract.capHit],
}));

/** Players set to expire (last year of their deal, on a team, not practice squad), best first by OVR, then this
 *  season's cap hit. teamId: that team's only; without it, every team's. */
export function expiringPlayers(d: LeagueData, teamId?: number): Player[] {
  const teams = new Set(teamId != null ? [teamId] : d.teams.map((t) => t.id));
  return d.players
    .filter((p) => teams.has(p.team) && !p.gone && !p.ps && p.contract.yearsLeft <= 1)
    .sort((a, b) => b.ovr - a.ovr || b.contract.capHit - a.contract.capHit);
}

/** The projected ask for an expiring player (the same recommendation as /contract); null when it can't be priced. */
export function expiringAsks(d: LeagueData): (p: Player) => Recommendation | null {
  const market = marketOf(d);
  const byId = new Map(market.map((m) => [m.id, m]));
  return (p) => recommend(byId.get(p.id)!, market, d.askCal, askCapFor(d, capSeason(d) + p.contract.yearsLeft));
}

export type ExpiringView = { d: LeagueData; total: number; rows: { p: Player; ask: Recommendation | null }[] };

/** The league-wide list: the top 25, and how many are expiring in all. */
export function expiringView(d: LeagueData): ExpiringView {
  const all = expiringPlayers(d);
  const ask = expiringAsks(d);
  return { d, total: all.length, rows: all.slice(0, LEAGUE_EXPIRING).map((p) => ({ p, ask: ask(p) })) };
}
