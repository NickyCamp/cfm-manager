// "What my team needs" (Nick, 2026-12-26). With few enough games unpicked, every win/loss combination of them is
// checked and the shortest sets of results that get a team in are listed. With more, it says what was most common in
// the simulation and only calls something certain when the clinch marks do. Ties are left out of both.

import { scenarioPicture, openGames, type Picks, type ScData, type ScGame } from "./scenario";
import { addResult, clubCopies, conferenceFlags, IN_PLAYOFFS, TOP_SEED, WON_DIVISION, type Sim } from "./scenarioOdds";
import { tally } from "./playoffs";

/** Most unpicked games checked outright (2^16 combinations: a full final week). */
export const EXACT_GAMES = 16;
/** ...and only while the team itself has at most this many of them. */
const EXACT_OWN = 4;
/** Longest set of other results worth listing, and how many sets. */
const SET_SIZE = 4, SETS = 3;

export type Goal = "playoffs" | "division" | "top";
export const GOALS: { goal: Goal; bit: number; title: string; mark: string[] }[] = [
  { goal: "playoffs", bit: IN_PLAYOFFS, title: "Make the playoffs", mark: ["x", "z", "*"] },
  { goal: "division", bit: WON_DIVISION, title: "Win the division", mark: ["z", "*"] },
  { goal: "top", bit: TOP_SEED, title: "#1 seed and the bye", mark: ["*"] },
];

export const unpickedGames = (data: ScData, picks: Picks) => openGames(data).filter((g) => !picks[g.id]);
const involves = (g: ScGame, team: number) => g.h === team || g.a === team;

export function canCheckAll(data: ScData, picks: Picks, team: number) {
  const games = unpickedGames(data, picks);
  return games.length <= EXACT_GAMES && games.filter((g) => involves(g, team)).length <= EXACT_OWN;
}

// ---------------------------------------------------------------- every combination

/** Works through every combination of the unpicked games (bit i set: the home side wins game i), a slice at a time.
 *  table[mask] holds the team's flags. Most are settled by records alone; the tiebreakers run only for real ties. */
export function everyOutcome(data: ScData, picks: Picks, team: number) {
  const games = unpickedGames(data, picks);
  const copy = clubCopies(data, picks);
  const start = copy();
  const me = start.get(team)!;
  const clubs = [...start.values()].filter((c) => c.conf === me.conf);
  const at = new Map(clubs.map((c, i) => [c.id, i]));
  const mine = at.get(team)!;
  const basePts = clubs.map((c) => c.pts);
  const played = clubs.map((c) => c.gp + games.filter((g) => involves(g, c.id)).length);
  const sides = games.map((g) => [at.get(g.a) ?? -1, at.get(g.h) ?? -1]);
  const divs = [...new Set(clubs.map((c) => c.div))];
  const divOf = clubs.map((c) => divs.indexOf(c.div));
  const pts = new Float64Array(clubs.length), above = new Int32Array(divs.length), level = new Int32Array(divs.length);
  const total = 2 ** games.length;
  const table = new Uint8Array(total);
  let done = 0;

  /** The team's flags when records alone settle all three, else -1. */
  function byRecord(mask: number) {
    pts.set(basePts);
    for (let i = 0; i < sides.length; i++) { const w = sides[i][(mask >> i) & 1]; if (w >= 0) pts[w]++; }
    const x = pts[mine] / (played[mine] || 1);
    above.fill(0); level.fill(0); // per division: clubs ahead on record, and ahead or level (not counting the team)
    let ahead = 0, tied = 0;
    for (let i = 0; i < clubs.length; i++) {
      if (i === mine) continue;
      const p = pts[i] / (played[i] || 1);
      if (p < x - 1e-9) continue;
      level[divOf[i]]++;
      if (p > x + 1e-9) { above[divOf[i]]++; ahead++; } else tied++;
    }
    const d = divOf[mine];
    if (!ahead && !tied) return IN_PLAYOFFS | WON_DIVISION | TOP_SEED;
    if (!ahead) return -1; // level for the best record in the conference
    const division = above[d] ? false : level[d] ? null : true;
    if (division === null) return -1;
    if (division) return IN_PLAYOFFS | WON_DIVISION;
    // not the division winner: count the others that are, or could be, ahead for the three wild cards
    let most = 0, least = 0;
    for (let k = 0; k < divs.length; k++) { most += Math.max(0, level[k] - 1); least += Math.max(0, above[k] - 1); }
    return most <= 2 ? IN_PLAYOFFS : least >= 3 ? 0 : -1;
  }

  function full(mask: number) {
    const T = copy();
    games.forEach((g, i) => addResult(T, g, (mask >> i) & 1));
    for (const c of T.values()) tally(c);
    let flags = 0;
    conferenceFlags(T, me.conf, (id, f) => { if (id === team) flags = f; });
    return flags;
  }

  return {
    games, total, table,
    get done() { return done; },
    step(count: number) {
      for (const end = Math.min(total, done + count); done < end; done++) {
        const quick = byRecord(done);
        table[done] = quick >= 0 ? quick : full(done);
      }
      return done;
    },
  };
}

// ---------------------------------------------------------------- the shortest sets of results

/** One result: the home side wins, or the away side. */
export type Result = { game: ScGame; home: boolean };
/** What the other games must do: nothing, nothing can help, one of these sets, or more than a short list can say. */
export type Help = "none needed" | "no help is enough" | "many results" | Result[][];
export type NeedRow = { own: Result[][]; wins: number[]; help: Help; more: boolean };
export type Need = { status: "clinched" | "out" | "open"; rows: NeedRow[]; ownGames: number };

export function exactNeed(check: ReturnType<typeof everyOutcome>, team: number, bit: number): Need {
  const { games, table, total } = check;
  const own = games.map((_, i) => i).filter((i) => involves(games[i], team));
  const others = games.map((_, i) => i).filter((i) => !involves(games[i], team));
  let hits = 0;
  for (let m = 0; m < total; m++) if (table[m] & bit) hits++;
  if (hits === total) return { status: "clinched", rows: [], ownGames: own.length };
  if (!hits) return { status: "out", rows: [], ownGames: own.length };

  const freeAll = others.reduce((a, i) => a | (1 << i), 0);
  /** Every combination with these games fixed gets the team there. */
  const holds = (fixed: number, free: number) => {
    for (let s = free; ; s = (s - 1) & free) {
      if (!(table[fixed | s] & bit)) return false;
      if (!s) return true;
    }
  };

  const groups = new Map<string, NeedRow>();
  for (let pattern = 2 ** own.length - 1; pattern >= 0; pattern--) {
    let fixed = 0, wins = 0;
    const results = own.map((i, k) => {
      const won = Boolean((pattern >> k) & 1), home = won === (games[i].h === team);
      if (home) fixed |= 1 << i;
      if (won) wins++;
      return { game: games[i], home };
    });
    let help: Help, more = false;
    let count = 0;
    for (let s = freeAll; ; s = (s - 1) & freeAll) { if (table[fixed | s] & bit) count++; if (!s) break; }
    if (count === 2 ** others.length) help = "none needed";
    else if (!count) help = "no help is enough";
    else {
      const sets = shortSets(table, bit, fixed, others, holds, freeAll);
      if (!sets.length) help = "many results";
      else {
        help = sets.slice(0, SETS).map((set) => set.map(([i, home]) => ({ game: games[i], home })));
        // is there a way in that the listed sets don't cover?
        for (let s = freeAll; !more; s = (s - 1) & freeAll) {
          const m = fixed | s;
          if ((table[m] & bit) && !sets.slice(0, SETS).some((set) => set.every(([i, home]) => Boolean((m >> i) & 1) === home))) more = true;
          if (!s) break;
        }
      }
    }
    const key = JSON.stringify([Array.isArray(help) ? help.map((s) => s.map((r) => `${r.game.id}${r.home}`)) : help, more]);
    const row = groups.get(key) ?? { own: [], wins: [], help, more };
    row.own.push(results);
    row.wins.push(wins);
    groups.set(key, row);
  }
  return { status: "open", rows: [...groups.values()], ownGames: own.length };
}

/** The smallest sets of other results that are enough on their own, shortest first. */
function shortSets(table: Uint8Array, bit: number, fixed: number, others: number[], holds: (fixed: number, free: number) => boolean, freeAll: number) {
  // games that change nothing can't be part of a shortest set
  const matters = others.filter((i) => {
    const rest = freeAll & ~(1 << i);
    for (let s = rest; ; s = (s - 1) & rest) {
      if ((table[fixed | s] & bit) !== (table[fixed | s | (1 << i)] & bit)) return true;
      if (!s) return false;
    }
  });
  const found: [number, boolean][][] = [];
  const set: [number, boolean][] = [];
  const covered = () => found.some((f) => f.every(([i, home]) => set.some(([j, h]) => i === j && h === home)));
  const grow = (from: number, left: number, ones: number, mask: number) => {
    if (!left) {
      if (!covered() && holds(fixed | ones, freeAll & ~mask)) found.push([...set]);
      return;
    }
    for (let k = from; k <= matters.length - left; k++) {
      const i = matters[k];
      for (const home of [true, false]) {
        set.push([i, home]);
        grow(k + 1, left - 1, home ? ones | (1 << i) : ones, mask | (1 << i));
        set.pop();
      }
    }
  };
  for (let size = 1; size <= Math.min(SET_SIZE, matters.length) && found.length < SETS; size++) grow(0, size, 0, 0);
  return found;
}

// ---------------------------------------------------------------- from the simulation

export type Likely = {
  byWins: { wins: number; rate: number; seasons: number }[]; // how often it happened, by the team's wins in its games left
  help: { result: Result; with: number; without: number }[]; // other results that move the chance most
  ownGames: number;
};

export function simNeed(sim: Sim, team: number, bit: number): Likely {
  const own = sim.games.map((g, i) => ({ g, i })).filter((x) => involves(x.g, team));
  const seasons = new Array<number>(own.length + 1).fill(0), hits = new Array<number>(own.length + 1).fill(0);
  const got = new Uint8Array(sim.done);
  for (let s = 0; s < sim.done; s++) {
    let wins = 0;
    for (const { g, i } of own) if (sim.homeWon(s, i) === (g.h === team)) wins++;
    got[s] = sim.flags(s, team) & bit ? 1 : 0;
    seasons[wins]++;
    hits[wins] += got[s];
  }
  const help: Likely["help"] = [];
  sim.games.forEach((game, i) => {
    if (involves(game, team)) return;
    let n = 0, y = 0, z = 0;
    for (let s = 0; s < sim.done; s++) if (sim.homeWon(s, i)) { n++; y += got[s]; } else z += got[s];
    const m = sim.done - n;
    if (n < 30 || m < 30) return; // too few seasons on one side to say anything
    const a = y / n, b = z / m;
    if (Math.abs(a - b) >= 0.05) help.push({ result: { game, home: a > b }, with: Math.max(a, b), without: Math.min(a, b) });
  });
  help.sort((a, b) => (b.with - b.without) - (a.with - a.without));
  return {
    byWins: seasons.map((n, wins) => ({ wins, seasons: n, rate: n ? hits[wins] / n : 0 })).filter((r) => r.seasons).reverse(),
    help: help.slice(0, 3),
    ownGames: own.length,
  };
}

const share = (p: number) => (p === 1 ? "every time" : p === 0 ? "never" : p > 0.995 ? "over 99% of the time" : p < 0.005 ? "under 1% of the time" : `${Math.round(p * 100)}% of the time`);
/** Fewest simulated seasons a win count needs before it's quoted. */
const ENOUGH = 10;

/** The simulation's "win N or more" lines. A run of win counts is only folded into "every time" or "never" when every
 *  season in it went that way, however few there were: more wins don't always read better in a sample. */
export function likelyLines({ byWins, ownGames: n }: Likely): string[] {
  // byWins runs from the most wins down
  const until = (rate: number, rows: Likely["byWins"]) => {
    const i = rows.findIndex((r) => r.rate !== rate);
    return (i === -1 ? rows : rows.slice(0, i)).filter((r) => r.seasons >= ENOUGH);
  };
  const always = until(1, byWins).at(-1)?.wins;                  // fewest wins it "always" reaches down to
  const never = until(0, [...byWins].reverse()).at(-1)?.wins;    // most wins it "never" reaches up to
  if (always === 0) return ["Whatever it does: every time"];
  if (never === n) return ["Whatever it does: never"];
  return [
    always != null && (always === n ? "Win out: every time" : `Win ${always} or more of ${n}: every time`),
    ...byWins.filter((r) => r.seasons >= ENOUGH && (always == null || r.wins < always) && (never == null || r.wins > never))
      .map((r) => `Win ${r.wins} of ${n}: ${share(r.rate)}`),
    never != null && (never === 0 ? "Lose out: never" : `Win ${never} or fewer of ${n}: never`),
  ].filter(Boolean) as string[];
}

/** What the clinch marks can promise about the team's own games: what winning them all, or losing them all, settles. */
export function promises(data: ScData, picks: Picks, team: number) {
  const own = unpickedGames(data, picks).filter((g) => involves(g, team));
  const markIf = (win: boolean) => {
    const all: Picks = { ...picks };
    for (const g of own) all[g.id] = (g.h === team) === win ? "h" : "a";
    const pic = scenarioPicture(data, all);
    return Object.values(pic.conf).flat().find((s) => s.c.id === team)?.mark ?? "";
  };
  const current = Object.values(scenarioPicture(data, picks).conf).flat().find((s) => s.c.id === team)?.mark ?? "";
  return { current, winOut: own.length ? markIf(true) : current, loseOut: own.length ? markIf(false) : current, ownGames: own.length };
}

// ---------------------------------------------------------------- words

const nick = (data: ScData, id: number) => data.teams.find((t) => t.id === id)?.name ?? "TBD";

/** "Bills beat Jets", with the week when more than one week is left. */
export function resultText(data: ScData, r: Result, weeks: boolean) {
  const [w, l] = r.home ? [r.game.h, r.game.a] : [r.game.a, r.game.h];
  return `${nick(data, w)} beat ${nick(data, l)}${weeks ? ` (Week ${r.game.w + 1})` : ""}`;
}

/** The team's own part of a row: "Win out", "Win 1 of 2", "Lose to Jets". */
export function ownText(data: ScData, team: number, row: NeedRow, ownGames: number) {
  if (!ownGames) return "";
  const opp = (r: Result) => nick(data, r.game.h === team ? r.game.a : r.game.h);
  const won = (r: Result) => r.home === (r.game.h === team);
  const one = (results: Result[]) => results.map((r, i) => {
    const text = `${won(r) ? "beat" : "lose to"} the ${opp(r)}`;
    return i ? text : text[0].toUpperCase() + text.slice(1);
  }).join(" and ");
  // every result of its own games leads to the same place
  if (row.own.length === 2 ** ownGames) return "Whatever it does";
  if (ownGames === 1) return one(row.own[0]);
  // a row is "these many wins" when it holds every way of getting them
  const ways = (k: number) => { let n = 1; for (let i = 0; i < k; i++) n = (n * (ownGames - i)) / (i + 1); return Math.round(n); };
  const counts = [...new Set(row.wins)].sort((a, b) => a - b);
  const whole = counts.every((k) => row.wins.filter((w) => w === k).length === ways(k));
  const run = counts.every((k, i) => !i || k === counts[i - 1] + 1);
  if (whole && run) {
    const lo = counts[0], hi = counts[counts.length - 1];
    if (lo === hi) return lo === ownGames ? "Win out" : lo === 0 ? "Lose out" : `Win ${lo} of ${ownGames}`;
    if (hi === ownGames) return `Win ${lo} or more of ${ownGames}`;
    if (lo === 0) return `Win ${hi} or fewer of ${ownGames}`;
    return `Win ${lo} to ${hi} of ${ownGames}`;
  }
  return row.own.map(one).join("; or ");
}
