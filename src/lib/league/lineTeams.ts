// Stat lines credited to the wrong team (Nick, 2026-11-18: the Panthers showed only 2 rushing TDs, and
// their team stats were low too).
//
// EA's weekly stat exports tag each line with the player's team as of the pull, not the team he played
// for in that game. So once a player is traded, cut or leaves in free agency, EA sends his old games under
// his new team (or none), and every sync's merge took EA's version. His old team loses those numbers.
// EA's team-id renumbering (teamIds.ts) can leave lines on an id no team has any more, too.
//
// A line can only belong to one of the two teams in its game. For a line that names neither:
//  1. an id that is the renumbering shift (a multiple of 2^18) away from one side → that side;
//  2. the side that shows up most often across the player's other mis-tagged games (his old team played
//     in all of them, the opponents change);
//  3. a team the transaction log has him leaving or joining.
// Runs when the data loads, so the site, the bot and the audits all get the fixed numbers.
import type { LeagueData, StatLine } from "./types";
import type { LeagueHistory } from "./history";

/**
 * After a midseason trade EA sends the player's earlier weeks again, filed under his new team's game of
 * that week, so his stats count twice (Nick, 2026-12-13; NCL: G.Wilson under both Jets and Titans games).
 * A copy is the same player, stage and week with exactly the same numbers in a different game. The first
 * one saved is the original: every merge keeps older lines ahead of newly pulled ones.
 */
// Fields added after lines were already saved (punt touchbacks and blocks, 2026-12-21): an old saved
// line lacks them while EA's re-sent copy may carry them, so they stay out of the copy signature.
const NOT_IN_SIGNATURE = new Set(["g", "p", "t", "pnttb", "pntblk"]);

export function dropCopiedLines(lines: StatLine[], games: { id: number; stage: number; week: number }[]): StatLine[] {
  const byId = new Map(games.map((g) => [g.id, g]));
  const seen = new Set<string>();
  return lines.filter((l) => {
    const g = byId.get(l.g);
    const stats = Object.entries(l).filter(([k, v]) => !NOT_IN_SIGNATURE.has(k) && v).sort(([a], [b]) => a.localeCompare(b));
    if (!g || !stats.length) return true;
    const key = `${l.p}:${g.stage}:${g.week}:${JSON.stringify(stats)}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

const SHIFT = 2 ** 18;
/** The same team under EA's team-id renumbering: ids a multiple of 2^18 apart. */
export const shifted = (a: number, b: number) => a !== b && Math.abs(a - b) % SHIFT === 0 && Math.abs(a - b) <= 8 * SHIFT;

export function fixLineTeams(d: LeagueData, h: LeagueHistory | null): { fixed: number; unresolved: number } {
  const games = new Map(d.games.map((g) => [g.id, g]));
  const bad = d.lines.filter((l) => {
    const g = games.get(l.g);
    return g && g.home && g.away && l.t !== g.home && l.t !== g.away;
  });
  if (!bad.length) return { fixed: 0, unresolved: 0 };

  // How often each side team appears across a player's mis-tagged games.
  const seen = new Map<number, Map<number, number>>();
  for (const l of bad) {
    const g = games.get(l.g)!;
    const m = seen.get(l.p) || new Map<number, number>();
    for (const t of [g.home, g.away]) m.set(t, (m.get(t) || 0) + 1);
    seen.set(l.p, m);
  }
  const moved = new Map<number, Set<number>>();
  for (const e of h?.events || []) {
    if (!e.p) continue;
    const s = moved.get(e.p) || new Set<number>();
    if (e.from) s.add(e.from);
    if (e.to) s.add(e.to);
    moved.set(e.p, s);
  }

  let fixed = 0, unresolved = 0;
  for (const l of bad) {
    const g = games.get(l.g)!;
    const sides = [g.home, g.away];
    let t = sides.find((s) => shifted(s, l.t));
    if (!t) {
      const m = seen.get(l.p)!;
      const [a, b] = sides.map((s) => m.get(s) || 0);
      if (a !== b) t = a > b ? g.home : g.away;
    }
    if (!t) {
      const s = moved.get(l.p);
      const hit = s ? sides.filter((x) => s.has(x)) : [];
      if (hit.length === 1) t = hit[0];
    }
    if (t) { l.t = t; fixed++; } else unresolved++;
  }
  return { fixed, unresolved };
}
