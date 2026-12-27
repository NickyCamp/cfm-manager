// The calculator's bracket: the playoff rounds from a scenario's seeds and the winners picked. Madden's own matchups
// are used wherever the data has them; the rest follow from the seeds (NFL re-seeding: the best seed left plays the
// worst). A played game's real result always counts.

import type { Picture } from "./playoffs";
import type { Decoded, ScData, ScGame } from "./scenario";

/** 13 games: each conference's three Wild Card games, then two Divisional each, then its title game, then the Super Bowl. */
export const BRACKET_SLOTS = 13;
export const BRACKET_ROUNDS = ["Wild Card", "Divisional", "Conference Championship", "Super Bowl"] as const;

/** Slot → the team picked to win it. */
export type BracketPicks = Record<number, number>;

export type Slot = {
  key: number;
  round: number;        // index into BRACKET_ROUNDS
  conf: string | null;  // null: the Super Bowl
  home?: number;        // team ids; missing while an earlier game is unpicked
  away?: number;
  winner?: number;
  real?: ScGame;        // Madden's game, when it's in the data; final once played
};

export type Bracket = {
  slots: Slot[];
  seedOf: Map<number, number>;          // team id → its seed
  byes: { conf: string; team: number }[];
};

export function bracket(data: ScData, pic: Picture, picks: BracketPicks = {}): Bracket | null {
  const confs = Object.keys(pic.conf);
  if (confs.length !== 2 || confs.some((cf) => pic.conf[cf].length < 7)) return null;
  const confOf = new Map(data.teams.map((t) => [t.id, t.conference]));
  const slots: Slot[] = [];
  const seedOf = new Map<number, number>();
  const byes: Bracket["byes"] = [];

  const make = (key: number, round: number, conf: string | null, home: number | undefined, away: number | undefined, real?: ScGame): Slot => {
    const h = real ? real.h : home, a = real ? real.a : away;
    const pick = picks[key];
    const winner = real?.f ? ((real.hs ?? 0) > (real.as ?? 0) ? real.h : real.a)
      : h && a && (pick === h || pick === a) ? pick : undefined;
    const slot = { key, round, conf, home: h, away: a, winner, real };
    slots[key] = slot;
    return slot;
  };

  const champs = confs.map((cf, ci) => {
    const real = (week: number) => data.playoff.filter((g) => g.w === week && confOf.get(g.h) === cf && confOf.get(g.a) === cf);
    const wild = real(18), divisional = real(19), title = real(20);
    const field = pic.conf[cf].slice(0, 7).map((s) => s.c.id);
    // Madden's Wild Card field wins over ours: a team it has in takes the lowest seed it left out
    const inWild = new Set(wild.flatMap((g) => [g.h, g.a]));
    const missing = [...inWild].filter((id) => !field.includes(id));
    for (let k = field.length - 1; k > 0 && missing.length; k--) if (!inWild.has(field[k])) field[k] = missing.pop()!;
    // the bye is whoever Madden has in the Divisional round without a Wild Card game; before that, the best seed not in one
    // (only a full Wild Card round says who sat it out)
    const bye = !wild.length ? field[0]
      : (wild.length === 3 ? divisional.flatMap((g) => [g.h, g.a]).find((id) => !inWild.has(id)) : undefined) ?? field.find((id) => !inWild.has(id)) ?? field[0];
    const order = [bye, ...field.filter((id) => id !== bye)].slice(0, 7);
    order.forEach((id, i) => seedOf.set(id, i + 1));
    byes.push({ conf: cf, team: bye });
    const seed = (id: number) => seedOf.get(id) ?? 8;
    const better = (a: number | undefined, b: number | undefined) => [a, b].sort((x, y) => (x ? seed(x) : 99) - (y ? seed(y) : 99));
    /** One round's games: Madden's where it has them, the teams left over paired best against worst; in order of the
     *  best seed in each, so a game keeps its place as Madden fills the round in. */
    const round = (reals: ScGame[], alive: number[], games: number) => {
      const used = new Set(reals.flatMap((g) => [g.h, g.a]));
      const rest = alive.filter((id) => !used.has(id));
      const list: { home?: number; away?: number; real?: ScGame }[] = reals.slice(0, games).map((g) => ({ home: g.h, away: g.a, real: g }));
      while (list.length < games) {
        const home = rest.shift();
        list.push({ home, away: rest.pop() });
      }
      const best = (g: { home?: number; away?: number }) => Math.min(...[g.home, g.away].map((id) => (id ? seed(id) : 99)));
      return list.sort((x, y) => best(x) - best(y));
    };

    const wc = round(wild, order.slice(1), 3).map((g, i) => make(ci * 3 + i, 0, cf, g.home, g.away, g.real));

    const winners = wc.map((s) => s.winner);
    const left = winners.every(Boolean) ? [bye, ...(winners as number[])].sort((a, b) => seed(a) - seed(b)) : null;
    // until the Wild Card winners are known, only the bye's place in this round is
    const div = round(divisional, left ?? [bye], 2).map((g, i) => make(6 + ci * 2 + i, 1, cf, g.home, g.away, g.real));

    const [home, away] = better(div[0].winner, div[1].winner);
    return make(10 + ci, 2, cf, home, away, title[0]).winner;
  });

  make(12, 3, null, champs[1], champs[0], data.playoff.find((g) => g.w === 22));
  return { slots, seedOf, byes };
}

/** What a shared link couldn't apply, in words; "" when all of it applies. */
export function linkNote(link: Decoded | null, tree: Bracket | null): string {
  if (!link) return "";
  if (!link.ok) return "This scenario link doesn't match the current schedule, so its picks aren't applied.";
  let played = link.played, gone = 0; // played since; or a playoff pick for a team that isn't in that game now
  for (const [key, team] of Object.entries(link.bracket)) {
    const slot = tree?.slots[Number(key)];
    if (slot?.real?.f) played++;
    else if (slot?.winner !== team) gone++;
  }
  return [
    played && `${played} of the games picked in this link ${played === 1 ? "has" : "have"} been played since, so the real ${played === 1 ? "result counts" : "results count"}.`,
    gone && (gone === 1 ? "1 playoff pick in this link isn't applied: that team isn't in that game now." : `${gone} playoff picks in this link aren't applied: those teams aren't in those games now.`),
  ].filter(Boolean).join(" ");
}

/** The picks that are doing something: a winner chosen for a game not yet played, between the teams it now has. */
export function appliedPicks(b: Bracket | null): BracketPicks {
  return Object.fromEntries((b?.slots ?? []).filter((s) => s.winner && !s.real?.f).map((s) => [s.key, s.winner!]));
}
