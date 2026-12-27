// The calculator's odds: the unpicked games played out many times with the Markets model's chances, seeded by the
// real tiebreakers, so a scenario with everything picked reads 100% or 0% like its seeds. Seeded random numbers: the
// same link shows the same odds. Runs in the browser, a few seasons at a time.

import { buildClubs, conferenceOrder, divisionOrder, tally, type Club } from "./playoffs";
import { hashText, openGames, scheduleCheck, toLeague, type Picks, type ScData, type ScGame } from "./scenario";

/** Seasons simulated per scenario: about 1.6 points of noise at 50%, and about a second on a phone. */
export const ODDS_SIMS = 1000;

export const IN_PLAYOFFS = 1, WON_DIVISION = 2, TOP_SEED = 4;

function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Plays a game out on the clubs: the home side's result (1, 0.5, 0). No score, like a picked game. */
export function addResult(T: Map<number, Club>, g: ScGame, res: number) {
  const h = T.get(g.h), a = T.get(g.a);
  if (!h || !a) return;
  const conf = h.conf === a.conf, div = h.div === a.div;
  h.games.push({ opp: a.id, pf: 0, pa: 0, res, conf, div, tdf: 0, tda: 0 });
  a.games.push({ opp: h.id, pf: 0, pa: 0, res: 1 - res, conf, div, tdf: 0, tda: 0 });
}

/** The clubs with their played and picked games, and a maker of fresh copies to play the rest out on. */
export function clubCopies(data: ScData, picks: Picks) {
  const base = [...buildClubs(toLeague(data, picks)).values()];
  return () => new Map(base.map((c) => [c.id, { ...c, games: c.games.slice(), left: 0 }]));
}

/** One conference of a finished season: every club's flags (IN_PLAYOFFS, WON_DIVISION, TOP_SEED). */
export function conferenceFlags(T: Map<number, Club>, conf: string, out: (team: number, flags: number) => void) {
  const { divOrder } = divisionOrder(T, conf);
  const { rows, winners } = conferenceOrder(T, conf, divOrder);
  rows.forEach((r, i) => out(r.c.id, (i < 7 ? IN_PLAYOFFS : 0) | (i < winners ? WON_DIVISION : 0) | (i === 0 ? TOP_SEED : 0)));
}

export type Sim = ReturnType<typeof simulation>;
export type Odds = { playoffs: number; division: number; top: number };

/** A run of `sims` seasons for one scenario; step() plays some more of them. */
export function simulation(data: ScData, picks: Picks, sims = ODDS_SIMS) {
  const open = openGames(data);
  const games = open.filter((g) => !picks[g.id]);
  const teams = data.teams.map((t) => t.id);
  const at = new Map(teams.map((id, i) => [id, i]));
  const confs = [...new Set(data.teams.map((t) => t.conference))].sort();
  const copy = clubCopies(data, picks);
  const rand = rng(hashText(`odds|${data.year}|${scheduleCheck(data, 0)}`));
  const homeWon = new Uint8Array(sims * games.length); // per season, per unpicked game
  const flags = new Uint8Array(sims * teams.length);
  let done = 0;

  function season(s: number) {
    const T = copy();
    // every open game gets its number, picked or not, so a pick only changes what it touches
    let k = 0;
    for (const g of open) {
      const r = rand();
      if (picks[g.id]) continue;
      const home = r < (g.p ?? 0.5) ? 1 : 0;
      homeWon[s * games.length + k++] = home;
      addResult(T, g, home);
    }
    for (const c of T.values()) tally(c);
    for (const cf of confs) conferenceFlags(T, cf, (id, f) => { flags[s * teams.length + at.get(id)!] = f; });
  }

  return {
    games, sims,
    get done() { return done; },
    step(count: number) {
      for (const end = Math.min(sims, done + count); done < end; done++) season(done);
      return done;
    },
    /** A team's flags in one simulated season. */
    flags: (s: number, team: number) => flags[s * teams.length + at.get(team)!],
    /** Whether the home side won the i-th unpicked game in one simulated season. */
    homeWon: (s: number, i: number) => homeWon[s * games.length + i] === 1,
    /** Each team's chances over the seasons played so far. */
    odds(): Map<number, Odds> {
      return new Map(teams.map((id, i) => {
        let po = 0, dv = 0, top = 0;
        for (let s = 0; s < done; s++) {
          const f = flags[s * teams.length + i];
          if (f & IN_PLAYOFFS) po++;
          if (f & WON_DIVISION) dv++;
          if (f & TOP_SEED) top++;
        }
        const n = done || 1;
        return [id, { playoffs: po / n, division: dv / n, top: top / n }];
      }));
    },
  };
}

/** What a scenario's clinch mark already settles. */
export function sureFrom(mark: string, key: keyof Odds): "in" | "out" | null {
  if (mark === "e") return "out";
  if (mark === "*" || (mark === "z" && key !== "top") || (mark === "x" && key === "playoffs")) return "in";
  return null;
}

/** A chance as it's shown: 0% and 100% only when the scenario's marks say so. */
export function oddsText(p: number, sure: "in" | "out" | null) {
  if (sure === "in") return "100%";
  if (sure === "out") return "0%";
  if (p < 0.005) return "<1%";
  if (p > 0.995) return ">99%";
  return `${Math.round(p * 100)}%`;
}
