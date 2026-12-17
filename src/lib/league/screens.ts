// Cap hits read off Madden's own cap screens (a league member went through every team's screens), for
// players still on the deal that was recorded. The numbers ARE Madden's, so for those players they beat
// any formula. Recordings belong to one league: each file is registered under that league's slug and
// is never used for another league, however alike a player's name and deal look.
//
// Server-only: the JSON is ~60 KB and shouldn't ship to the browser.
//
// To add a recording: build it with scripts/cap-backtest/build-screens.ts and list it below.
import ncl2027 from "./cap-screens/ncl-2027.json";
import ncl2028 from "./cap-screens/ncl-2028.json";
import { normName } from "./realContracts";
import type { LeagueData, Player, ScreenDeal } from "./types";

/** [name as shown, length, years left, salary, bonus, cap hits for year, year+1, ..., dead-if-cut when shown] in `unit` dollars. */
export type Row = [name: string, length: number, yearsLeft: number, salary: number, bonus: number, hits: number[], penalty?: number];
export type ScreenFile = { year: number; unit: number; rows: Row[] };

/** Recorded screens by league slug, newest recording last. */
export const SCREEN_FILES: Record<string, ScreenFile[]> = {
  ncl: [ncl2027 as unknown as ScreenFile, ncl2028 as unknown as ScreenFile],
};

const initialAndLast = (name: string) => {
  // "J.Smith-Njigba" and "Zemaiah Vaughn" both read as first-name initial + last word of the surname
  const rest = name.replace(/^[^.\s]+[.\s]/, "");
  return { init: normName(name.replace(".", " "))[0]?.[0], last: normName(rest).pop() };
};

const near = (a: number, b: number) => Math.abs(a - b) <= 20_000;
const capOf = (d: LeagueData) => d.season.capYear ?? d.season.year;

/** True when a recorded row describes this deal as it stood in cap season `year`. */
function describes(row: Row, f: ScreenFile, c: { length: number; yearsLeft: number; salary: number; bonus: number; capHit: number }, year: number) {
  const el = year - f.year;
  if (el < 0 || el >= row[5].length) return false;
  if (row[1] !== c.length || row[2] - el !== c.yearsLeft || c.yearsLeft < 1) return false;
  if (!near(row[3] * f.unit, c.salary) || !near(row[4] * f.unit, c.bonus)) return false;
  // what the screen showed for this season must be what EA says now
  const shown = row[5][el] * f.unit;
  return shown > 0 && Math.abs(shown - c.capHit) <= 0.02 * Math.max(shown, c.capHit);
}

/**
 * Sets player.screen for players whose current deal (or the deal before a logged restructure) is the
 * one a recording describes. Anything that doesn't line up is left alone: a changed deal, a name that
 * several players or several rows could be, a recorded hit that disagrees with EA's.
 */
export function attachScreenFile(d: LeagueData, f: ScreenFile) {
  const byLast = new Map<string, Row[]>();
  for (const r of f.rows) {
    const k = initialAndLast(r[0]).last;
    if (k) (byLast.get(k) || byLast.set(k, []).get(k)!).push(r);
  }
  const year = capOf(d);
  const pairs: { p: Player; row: Row; on: "now" | "before" }[] = [];
  for (const p of d.players) {
    if (p.gone || p.screen) continue;
    const last = normName(p.last).pop(), init = normName(p.first)[0]?.[0];
    if (!last) continue;
    for (const row of byLast.get(last) || []) {
      if (initialAndLast(row[0]).init !== init) continue;
      if (describes(row, f, p.contract, year)) pairs.push({ p, row, on: "now" });
      else if (p.restructure && describes(row, f, p.restructure.before, p.restructure.fromYear)) pairs.push({ p, row, on: "before" });
    }
  }
  const perPlayer = new Map<Player, number>(), perRow = new Map<Row, number>();
  for (const x of pairs) { perPlayer.set(x.p, (perPlayer.get(x.p) || 0) + 1); perRow.set(x.row, (perRow.get(x.row) || 0) + 1); }
  for (const { p, row, on } of pairs) {
    if (perPlayer.get(p) !== 1 || perRow.get(row) !== 1) continue;
    p.screen = {
      year: f.year, hits: row[5].map((v) => v * f.unit), on,
      deal: { length: row[1], yearsLeft: row[2], salary: row[3] * f.unit, bonus: row[4] * f.unit, ...(row[6] ? { penalty: row[6] * f.unit } : {}) },
    } satisfies ScreenDeal;
  }
}

/** Attaches the recordings registered for this league (none for most leagues). Newest recording first. */
export function attachScreens(d: LeagueData, slug: string, files: Record<string, ScreenFile[]> = SCREEN_FILES) {
  for (const f of [...(files[slug] || [])].reverse()) attachScreenFile(d, f);
}
