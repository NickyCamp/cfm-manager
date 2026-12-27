// What the playoff calculator is sent, cut down from the league's data file: teams, game results with the touchdowns
// the tiebreakers count, each unplayed game's chance, and the playoff games. No players or stat lines reach the browser.
// Server only: it reads the Markets model.

import { homeWinChances } from "./markets";
import { REG_WEEKS } from "./playoffs";
import type { ScData, ScGame } from "./scenario";
import type { Game, LeagueData } from "./types";

export function scenarioData(d: LeagueData, slug = ""): ScData {
  const tds = new Map<string, number>();
  for (const s of d.lines) {
    const n = (s.rtd || 0) + (s.rctd || 0) + (s.dtd || 0);
    if (n) tds.set(`${s.g}:${s.t}`, (tds.get(`${s.g}:${s.t}`) || 0) + n);
  }
  // the odds are the Markets model's game by game; without them the calculator still picks games
  let chances = new Map<number, number>();
  try {
    chances = homeWinChances(d);
  } catch (e) {
    console.error("playoff calculator chances", slug, d.season.year, e);
  }
  const ids = new Set(d.teams.map((t) => t.id));
  const list = d.games.filter((g) => g.stage === 1 && ids.has(g.home) && ids.has(g.away)).sort((a, b) => a.week - b.week || a.id - b.id);
  const slim = (g: Game): ScGame => {
    const out: ScGame = { id: g.id, w: g.week, h: g.home, a: g.away };
    if (g.final) { out.f = 1; out.hs = g.hs; out.as = g.as; }
    return out;
  };
  return {
    year: d.season.year,
    teams: d.teams.map((t) => ({ id: t.id, abbr: t.abbr, city: t.city, name: t.name, conference: t.conference, division: t.division, primary: t.primary, secondary: t.secondary })),
    games: list.filter((g) => g.week < REG_WEEKS).map((g) => {
      const out = slim(g);
      const p = chances.get(g.id);
      if (p != null) out.p = Math.round(p * 1e4) / 1e4;
      if (g.final) {
        const ht = tds.get(`${g.id}:${g.home}`), at = tds.get(`${g.id}:${g.away}`);
        if (ht) out.ht = ht;
        if (at) out.at = at;
      }
      return out;
    }),
    playoff: list.filter((g) => g.week >= REG_WEEKS).map(slim),
  };
}
