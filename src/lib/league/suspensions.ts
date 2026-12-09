// What a /suspendbet suspension does to the odds (Nick, 2026-12-08: "adjust odds accordingly with logic,
// existing bets should remain as is but odds can change for future unplaced bets").
//
// A suspended player only matters if he'd have started. His spot goes to the next man at his position
// (best healthy, non-suspended teammate past the starters), and the gap between the two in OVR is the loss:
//   - Game line: the team plays that week's game worse by PTS[pos] × OVR gap points (capped per team), the same
//     point scale the season sim's team ratings use, so the win chance and every future that sims that
//     game (division, playoffs, seeds, Super Bowl) move with it.
//   - Props: the fill-in at QB/HB/WR/TE is priced as a starter from his ratings; the team's passing-game lines
//     (yards, TDs, catches) shrink when the QB, pass catchers or line are weaker, its INTs grow; a weaker
//     secondary or pass rush lifts the opponent's passing lines, a weaker O-line lifts the opponent's sacks.
// Only the model chance changes. Bets already placed keep their price; members' money still moves the line
// from the new starting point.

import type { LeagueData, Player } from "./types";

/** Starters per position (the players whose absence costs anything). */
const STARTERS: Record<string, number> = {
  QB: 1, HB: 1, FB: 1, WR: 3, TE: 1, LT: 1, LG: 1, C: 1, RG: 1, RT: 1,
  LEDG: 1, REDG: 1, LE: 1, RE: 1, DT: 2, SAM: 1, MIKE: 1, WILL: 1, LOLB: 1, MLB: 1, ROLB: 1,
  CB: 3, FS: 1, SS: 1, K: 1, P: 1,
};
/** Points of team strength per OVR point of drop at a starting spot (QB is the whole game in a user league). */
const PTS: Record<string, number> = {
  QB: 0.25, HB: 0.05, FB: 0.01, WR: 0.04, TE: 0.04, LT: 0.03, LG: 0.02, C: 0.02, RG: 0.02, RT: 0.025,
  LEDG: 0.04, REDG: 0.04, LE: 0.035, RE: 0.035, DT: 0.03, SAM: 0.025, MIKE: 0.03, WILL: 0.025, LOLB: 0.025, MLB: 0.03, ROLB: 0.025,
  CB: 0.045, FS: 0.03, SS: 0.03, K: 0.03, P: 0.01,
};
const MAX_TEAM_PTS = 9;
const EMPTY = 45; // nobody left at the position: a street free agent
const OL = ["LT", "LG", "C", "RG", "RT"];
const PASS_RUSH = ["LEDG", "REDG", "LE", "RE", "DT", "SAM", "WILL", "LOLB", "ROLB"];
const SECONDARY = ["CB", "FS", "SS"];

export type SuspensionLoss = { player: Player; replacement: Player | null; drop: number; pts: number };
export type TeamEffect = {
  /** Team strength lost for the week, in the season sim's points. */
  pts: number;
  /** Multiplier on this team's passing-game production (QB, pass catchers, line): ≤ 1. */
  passOff: number;
  /** Multiplier on the opponent's passing production (secondary, pass rush out): ≥ 1. */
  passDef: number;
  /** Multiplier on the opponent's sacks (this team's line or QB out): ≥ 1. */
  sacksAllowed: number;
  /** Players stepping into a suspended starter's spot (props price them as starters). */
  fillIns: Set<number>;
  losses: SuspensionLoss[];
};

const usable = (p: Player, team: number, out: Set<number>) => p.team === team && !p.ir && !p.injury && !p.gone && !p.ps && !out.has(p.id);

/** Every team's suspension effect for one stage-1 week (week index), or an empty map. */
export function suspensionEffects(d: Pick<LeagueData, "players" | "suspended">, week: number): Map<number, TeamEffect> {
  const ids = d.suspended?.[String(week)];
  const res = new Map<number, TeamEffect>();
  if (!ids?.length) return res;
  const out = new Set(ids);
  const byId = new Map(d.players.map((p) => [p.id, p]));
  for (const id of ids) {
    const p = byId.get(id);
    if (!p || !p.team || p.gone || p.ir || p.injury || p.ps) continue; // not playing anyway: nothing changes
    const k = STARTERS[p.pos] ?? 0;
    if (!k) continue;
    // his spot: the starters at his position if he played, ranked by OVR
    const room = d.players.filter((x) => x.pos === p.pos && (x.id === p.id || usable(x, p.team, out))).sort((a, b) => b.ovr - a.ovr);
    const rank = room.findIndex((x) => x.id === p.id);
    if (rank < 0 || rank >= k) continue; // a backup: no loss
    // the next man up is the best healthy, non-suspended player past the starters
    const replacement = room.filter((x) => x.id !== p.id)[k - 1] ?? null;
    const drop = Math.max(0, p.ovr - (replacement?.ovr ?? EMPTY));
    const e = res.get(p.team) ?? { pts: 0, passOff: 1, passDef: 1, sacksAllowed: 1, fillIns: new Set<number>(), losses: [] };
    const pts = drop * (PTS[p.pos] ?? 0);
    e.pts = Math.min(MAX_TEAM_PTS, e.pts + pts);
    if (p.pos === "QB") { e.passOff *= 1 - 0.012 * drop; e.sacksAllowed *= 1 + 0.01 * drop; }
    else if (p.pos === "WR" || p.pos === "TE") e.passOff *= 1 - 0.004 * drop;
    else if (OL.includes(p.pos)) { e.passOff *= 1 - 0.002 * drop; e.sacksAllowed *= 1 + 0.012 * drop; }
    else if (SECONDARY.includes(p.pos)) e.passDef *= 1 + 0.005 * drop;
    else if (PASS_RUSH.includes(p.pos)) e.passDef *= 1 + 0.002 * drop;
    if (replacement && ["QB", "HB", "WR", "TE"].includes(p.pos)) e.fillIns.add(replacement.id);
    e.losses.push({ player: p, replacement, drop, pts });
    res.set(p.team, e);
  }
  for (const e of res.values()) {
    e.passOff = Math.max(0.65, e.passOff);
    e.passDef = Math.min(1.25, e.passDef);
    e.sacksAllowed = Math.min(1.5, e.sacksAllowed);
  }
  return res;
}

/** Team id → week index → points lost, for the season sim. */
export function suspensionPoints(d: Pick<LeagueData, "players" | "suspended">): Map<number, Map<number, number>> {
  const out = new Map<number, Map<number, number>>();
  for (const w of Object.keys(d.suspended || {})) {
    for (const [team, e] of suspensionEffects(d, Number(w))) {
      if (!e.pts) continue;
      if (!out.has(team)) out.set(team, new Map());
      out.get(team)!.set(Number(w), e.pts);
    }
  }
  return out;
}
