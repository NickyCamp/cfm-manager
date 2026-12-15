// Rivalries (Nick, 2026-12-07): "/rivalry … select a user from the teams … not select a second team and
// it posts all records of them against the other 31 users for the entire cycle, or … select a second user
// … to show just the record between those two users, sims should not count for the record but they should
// be noted as 'x sim wins/losses' as an asterisk … keep the leagues separate … a chart [of] relevant stats
// for times when 2 specific users are selected".
//
// Users, not teams: every game is credited to whoever ran each side that week (rivalry-load.ts works that
// out), across every season the league has kept (one league = one Madden cycle; leagues never mix).
// Only user vs user games: a side with no user (CPU) means the game isn't a rivalry game.
// Simmed games (EA sims, /set forces and /set disconnects) never count in a record; they're kept apart as
// sim wins / losses / ties. Pure functions: the loader gathers the games.

import type { Game, TeamGame } from "./types";

/** A person: a Madden gamertag (key = lowercase), or a name for someone from the league's sheet with no gamertag (key "name:<name>"). */
export type RivalPerson = { key: string; tag: string; name?: string; team?: string; current: boolean };

/** One side of one game: the team and whoever ran it then. */
export type RivalSide = { team: number; user: string; pts: number; tg?: TeamGame };

export type RivalGame = {
  id: number; year: number; week: number;
  home: RivalSide; away: RivalSide;
  /** home win 1, tie 0.5, away win 0 */
  res: number;
  sim: boolean;
  how?: "sim" | "force" | "disconnect";
};

export type Rec = { w: number; l: number; t: number };
export type SimRec = Rec;
const rec0 = (): Rec => ({ w: 0, l: 0, t: 0 });
const add = (r: Rec, x: number) => { if (x === 1) r.w++; else if (x === 0) r.l++; else r.t++; };

/** Which side won: a /set force or /set disconnect winner says so, otherwise the score. */
export function gameResult(g: Game): number {
  const f = g.forced;
  if (f && f.team != null && (f.kind === "win" || f.kind === "loss")) {
    const homeWon = (f.kind === "win") === (f.team === g.home);
    return homeWon ? 1 : 0;
  }
  if (g.disconnect && g.disconnectWinner != null) return g.disconnectWinner === g.home ? 1 : 0;
  return g.hs > g.as ? 1 : g.hs < g.as ? 0 : 0.5;
}
export const isSim = (g: Game) => Boolean(g.simmed || g.forced || g.disconnect);
export const simHow = (g: Game): RivalGame["how"] => (g.disconnect ? "disconnect" : g.forced ? "force" : g.simmed ? "sim" : undefined);

/** From one person's side: 1 win, 0.5 tie, 0 loss. */
export const resFor = (g: RivalGame, key: string) => (g.home.user === key ? g.res : 1 - g.res);
export const sideOf = (g: RivalGame, key: string) => (g.home.user === key ? g.home : g.away);
export const otherOf = (g: RivalGame, key: string) => (g.home.user === key ? g.away : g.home);

/** "3 sim wins, 1 sim loss" (empty when there were none). */
export function simText(s: SimRec): string {
  const p = (n: number, one: string, many: string) => (n ? `${n} sim ${n === 1 ? one : many}` : "");
  return [p(s.w, "win", "wins"), p(s.l, "loss", "losses"), p(s.t, "tie", "ties")].filter(Boolean).join(", ");
}
export const recText = (r: Rec) => `${r.w}-${r.l}${r.t ? `-${r.t}` : ""}`;

const ROUND: Record<number, string> = { 18: "Wild Card", 19: "Divisional", 20: "Conference", 22: "Super Bowl" };
/** "Week 5" for a regular-season week (stored from 0), the round's name in the playoffs. */
export const weekText = (w: number) => (w >= 18 ? ROUND[w] ?? "Playoffs" : `Week ${w + 1}`);

// ---------- one user vs everyone ----------

export type VsRow = { opp: RivalPerson; rec: Rec; sim: SimRec; pf: number; pa: number; games: number; last?: RivalGame };
export type VsEveryone = { me: RivalPerson; rows: VsRow[]; total: Rec; sim: SimRec; years: number[] };

/** Every other user, the current 31 first (even with no games yet), then former users he played. */
export function vsEveryone(me: RivalPerson, people: RivalPerson[], games: RivalGame[]): VsEveryone {
  const rows = new Map<string, VsRow>();
  for (const p of people) if (p.key !== me.key && p.current) rows.set(p.key, { opp: p, rec: rec0(), sim: rec0(), pf: 0, pa: 0, games: 0 });
  const total = rec0(), sim = rec0();
  const years = new Set<number>();
  for (const g of games) {
    if (g.home.user !== me.key && g.away.user !== me.key) continue;
    const them = otherOf(g, me.key).user;
    let r = rows.get(them);
    if (!r) {
      const opp = people.find((p) => p.key === them) ?? { key: them, tag: them, current: false };
      r = { opp, rec: rec0(), sim: rec0(), pf: 0, pa: 0, games: 0 };
      rows.set(them, r);
    }
    const x = resFor(g, me.key);
    years.add(g.year);
    r.games++;
    r.last = g;
    if (g.sim) { add(r.sim, x); add(sim, x); continue; }
    add(r.rec, x); add(total, x);
    r.pf += sideOf(g, me.key).pts; r.pa += otherOf(g, me.key).pts;
  }
  const played = (r: VsRow) => r.rec.w + r.rec.l + r.rec.t;
  const out = [...rows.values()].sort((a, b) =>
    Number(b.opp.current) - Number(a.opp.current) || played(b) - played(a) || b.games - a.games
    || (b.rec.w - b.rec.l) - (a.rec.w - a.rec.l) || a.opp.tag.localeCompare(b.opp.tag));
  return { me, rows: out, total, sim, years: [...years].sort((a, b) => a - b) };
}

// ---------- two users head to head ----------

export type SideStats = {
  pts: number; games: number;            // played games
  tgGames: number;                       // played games with a box score
  yds: number; passYds: number; rushYds: number; turnovers: number; takeaways: number; sacks: number;
  third: [number, number]; redZone: [number, number];
  bigWin?: RivalGame; streak: number;    // biggest win (played), longest win streak (played)
};

export type HeadToHead = {
  a: RivalPerson; b: RivalPerson;
  games: RivalGame[];                    // every game, sims too, oldest first
  rec: Rec;                              // a's played record
  sim: SimRec;                           // a's sim record
  playoff: Rec;                          // a's played playoff record
  bySeason: { year: number; rec: Rec; sim: SimRec }[];
  sa: SideStats; sb: SideStats;
  current: { who: string; n: number } | null;  // current played streak
};

function side(): SideStats {
  return { pts: 0, games: 0, tgGames: 0, yds: 0, passYds: 0, rushYds: 0, turnovers: 0, takeaways: 0, sacks: 0, third: [0, 0], redZone: [0, 0], streak: 0 };
}

export function headToHead(a: RivalPerson, b: RivalPerson, all: RivalGame[]): HeadToHead {
  const games = all.filter((g) => (g.home.user === a.key && g.away.user === b.key) || (g.home.user === b.key && g.away.user === a.key))
    .sort((x, y) => x.year - y.year || x.week - y.week || x.id - y.id);
  const rec = rec0(), sim = rec0(), playoff = rec0();
  const seasons = new Map<number, { year: number; rec: Rec; sim: SimRec }>();
  const sa = side(), sb = side();
  let run = { who: "", n: 0 }, runA = 0, runB = 0;
  for (const g of games) {
    const x = resFor(g, a.key);
    const s = seasons.get(g.year) ?? { year: g.year, rec: rec0(), sim: rec0() };
    seasons.set(g.year, s);
    if (g.sim) { add(sim, x); add(s.sim, x); continue; }
    add(rec, x); add(s.rec, x);
    if (g.week >= 18) add(playoff, x);
    for (const [st, key, res] of [[sa, a.key, x], [sb, b.key, 1 - x]] as const) {
      const me = sideOf(g, key), op = otherOf(g, key);
      st.games++; st.pts += me.pts;
      if (res === 1) {
        const m = me.pts - op.pts;
        if (!st.bigWin || m > sideOf(st.bigWin, key).pts - otherOf(st.bigWin, key).pts) st.bigWin = g;
      }
      if (me.tg) {
        st.tgGames++;
        st.yds += me.tg.yds; st.passYds += me.tg.passYds; st.rushYds += me.tg.rushYds;
        st.turnovers += me.tg.turnovers; st.takeaways += me.tg.takeaways; st.sacks += me.tg.sacks;
        st.third[0] += me.tg.third[0]; st.third[1] += me.tg.third[1];
        st.redZone[0] += me.tg.redZone[0]; st.redZone[1] += me.tg.redZone[1];
      }
    }
    // streaks (played games only; a tie ends both)
    runA = x === 1 ? runA + 1 : 0; runB = x === 0 ? runB + 1 : 0;
    sa.streak = Math.max(sa.streak, runA); sb.streak = Math.max(sb.streak, runB);
    const who = x === 1 ? a.key : x === 0 ? b.key : "";
    run = who && who === run.who ? { who, n: run.n + 1 } : { who, n: who ? 1 : 0 };
  }
  return { a, b, games, rec, sim, playoff, bySeason: [...seasons.values()].sort((p, q) => p.year - q.year), sa, sb, current: run.n ? run : null };
}
