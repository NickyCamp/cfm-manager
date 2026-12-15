// The "rivalry" strip on the /tws picture and the weekly game channels' picture (Nick, 2026-12-15):
// the user vs user head-to-head /rivalry already tracks, for the two users of one game.
// Pure: the loader (rivalry-load.ts) gathers the games, rivalry.ts does the counting.
//
// Users, not teams. A finished game takes its users from the RivalGame with the same id (whoever ran each
// side that week); otherwise the teams' current users. A CPU side, or the same person on both, gives no strip.

import type { Rivalries } from "./rivalry-load";
import { headToHead, recText, simText, weekText, type Rec, type RivalPerson } from "./rivalry";
import type { Game, Team } from "./types";

export type MatchupRivalryLast = {
  year: number; week: number; weekText: string;
  awayAbbr: string; awayPts: number; homeAbbr: string; homePts: number;
  sim: boolean;
};

export type MatchupRivalry = {
  /** This game's away and home users (gamertags). */
  awayTag: string; homeTag: string;
  /** Played record from the away user's point of view (sims never count), and every game incl. sims. */
  rec: Rec;
  /** "TagOne leads 5-3", "Even at 4-4" or "No played games yet" (leader's score first). */
  lead: string;
  /** Which side leads the played record. */
  leader: "away" | "home" | null;
  /** The away user's sim record in words ("1 sim win"), empty when none. */
  sims: string;
  /** The away user's playoff record, null when they never met in the playoffs. */
  playoff: Rec | null;
  /** The current played streak, when it is 2 or more. */
  streak: { tag: string; n: number } | null;
  /** Every game between them, sims too (a finished game counts: it is in the record). */
  meetings: number;
  /** The most recent game between them that is not this one; null = "First meeting". */
  last: MatchupRivalryLast | null;
};

type TeamLike = Pick<Team, "id" | "abbr" | "user">;

/** The strip's data, or null when there is no rivalry to show (a CPU side, or the same person on both). */
export function matchupRivalry(r: Rivalries, g: Game, away: TeamLike, home: TeamLike, teams: TeamLike[]): MatchupRivalry | null {
  // EA reuses game ids every season: this game is the one from the current season with its id
  const isThis = (x: { id: number; year: number }) => x.year === r.year && x.id === g.id;
  const rg = g.final ? r.games.find(isThis) : undefined;
  const awayKey = (rg ? rg.away.user : away.user).toLowerCase(), homeKey = (rg ? rg.home.user : home.user).toLowerCase();
  if (!awayKey || !homeKey || awayKey === homeKey) return null;
  const person = (key: string, current: string): RivalPerson => r.people.find((p) => p.key === key) ?? { key, tag: current || key, current: false };
  const a = person(awayKey, away.user), b = person(homeKey, home.user);
  const h = headToHead(a, b, r.games);

  const abbr = (id: number) => teams.find((t) => t.id === id)?.abbr ?? "?";
  const prev = [...h.games].reverse().find((x) => !isThis(x));
  const played = h.rec.w + h.rec.l + h.rec.t;
  const leader = h.rec.w > h.rec.l ? "away" : h.rec.l > h.rec.w ? "home" : null;
  const lead = leader === "away" ? `${a.tag} leads ${recText(h.rec)}`
    : leader === "home" ? `${b.tag} leads ${h.rec.l}-${h.rec.w}${h.rec.t ? `-${h.rec.t}` : ""}`
    : played ? `Even at ${recText(h.rec)}` : "No played games yet";
  const po = h.playoff.w + h.playoff.l + h.playoff.t;
  return {
    awayTag: a.tag, homeTag: b.tag,
    rec: h.rec, lead, leader,
    sims: simText(h.sim),
    playoff: po ? h.playoff : null,
    streak: h.current && h.current.n >= 2 ? { tag: h.current.who === a.key ? a.tag : b.tag, n: h.current.n } : null,
    meetings: h.games.length,
    last: prev ? {
      year: prev.year, week: prev.week, weekText: weekText(prev.week),
      awayAbbr: abbr(prev.away.team), awayPts: prev.away.pts, homeAbbr: abbr(prev.home.team), homePts: prev.home.pts,
      sim: prev.sim,
    } : null,
  };
}

/** The right-hand text: "Last: 2027 Week 5 · DAL 24 @ NYG 17" (a * after a simmed game), or "First meeting". */
export function lastMeetingText(x: MatchupRivalry): string {
  const l = x.last;
  return l ? `Last: ${l.year} ${l.weekText} · ${l.awayAbbr} ${l.awayPts} @ ${l.homeAbbr} ${l.homePts}${l.sim ? " *" : ""}` : "First meeting";
}

/**
 * The centre text, longest first and cut to fit: the record always, then each piece only while the whole line
 * stays within `maxChars`. Importance: record, sims (they explain the record), streak, playoffs.
 */
export function rivalryLine(x: MatchupRivalry, maxChars: number): string {
  const parts = [
    x.meetings ? x.lead : `${x.awayTag} vs ${x.homeTag}`,
    x.sims ? `*${x.awayTag} ${x.sims}` : "",
    x.streak ? `${x.streak.tag} has won ${x.streak.n} straight` : "",
    x.playoff ? `Playoffs ${x.awayTag} ${recText(x.playoff)}` : "",
  ];
  let out = parts[0];
  for (const p of parts.slice(1)) {
    if (!p) continue;
    const next = `${out} · ${p}`;
    if (next.length <= maxChars) out = next;
  }
  return out;
}
