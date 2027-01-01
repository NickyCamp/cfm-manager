// The Free Agents tab (Nick, 2026-12-31): every available free agent, Madden's ask, his best archetype and the teams he
// fits. Pure: built on the server from the league data file.
import { freeAgents } from "../discord/frenzy";
import { archetypeScores, bestOf, type CalcArch } from "./archetypeCalc";
import { calculateOffer } from "./cap";
import { capUnknown } from "./format";
import type { LeagueData, Player, Team } from "./types";

/** Starters by position; every position not listed has one (QB, HB, each line, edge and linebacker spot, FS, SS, K, P...). */
const STARTERS: Record<string, number> = { WR: 3, DT: 2, CB: 3 };
export const startersAt = (pos: string) => STARTERS[pos] ?? 1;

/** How much better than the current first backup he has to be to count as a fit there. */
export const BACKUP_MARGIN = 3;

/** Teams don't carry a second one of these, so there's no backup job to fit. */
const NO_BACKUP = new Set(["K", "P"]);

/** upgrade: his OVR less that of the man he'd replace. An empty starting spot replaces nobody (his whole OVR); an empty
 *  backup spot behind a full set of starters isn't an upgrade on anyone (0), so it ranks after every real one. */
export type Fit = { team: number; starter: boolean; upgrade: number };

export type Ask = { years: number; salary: number; bonus: number; capHit: number };

/** Madden's ask with its first-year cap hit (the site's new-deal math, cap.ts), or null when the export has none.
 *  salary and bonus are totals over the deal. */
export function askOf(p: Pick<Player, "desired">): Ask | null {
  const a = p.desired;
  if (!a || !(a.length > 0) || !(a.salary + a.bonus > 0)) return null;
  const first = calculateOffer({ startYear: 0, length: a.length, yearlySalary: a.salary / a.length, totalBonus: a.bonus }).rows[0];
  return { years: a.length, salary: a.salary, bonus: a.bonus, capHit: Math.round(first.capHit) };
}

/** team id → position → the OVRs on the roster, best first. Practice squad is left off; injured reserve counts. */
export function rosterDepth(players: Player[]): Map<number, Map<string, number[]>> {
  const out = new Map<number, Map<string, number[]>>();
  for (const p of players) {
    if (!p.team || p.ps || p.gone || p.archived) continue;
    const team = out.get(p.team) ?? new Map<string, number[]>();
    out.set(p.team, team);
    const at = team.get(p.pos) ?? [];
    team.set(p.pos, at);
    at.push(p.ovr);
  }
  for (const team of out.values()) for (const at of team.values()) at.sort((a, b) => b - a);
  return out;
}

/** Would he start or be a top backup on a roster holding `depth` (OVRs, best first) at his position? */
export function needFor(ovr: number, pos: string, depth: number[]): Omit<Fit, "team"> | null {
  const n = startersAt(pos);
  if (depth.length < n) return { starter: true, upgrade: ovr };
  if (ovr > depth[n - 1]) return { starter: true, upgrade: ovr - depth[n - 1] };
  if (NO_BACKUP.has(pos)) return null;
  const backup = depth[n];
  if (backup === undefined) return { starter: false, upgrade: 0 };
  return ovr - backup >= BACKUP_MARGIN ? { starter: false, upgrade: ovr - backup } : null;
}

/** The teams he fits: every starting job (Nick, 2026-12-31: starters first), then the backup ones, each biggest upgrade first. capHit: his ask's
 *  first year, which the team's cap space has to cover (a team whose space isn't known can't be said to); null: no ask. */
export function teamFits(p: Pick<Player, "pos" | "ovr">, depth: ReturnType<typeof rosterDepth>, teams: Pick<Team, "id" | "abbr" | "cap">[], capHit: number | null): Fit[] {
  const out: (Fit & { abbr: string })[] = [];
  for (const t of teams) {
    // cap.available is the space left (cap.room is the team's whole cap)
    if (capHit != null && (capUnknown(t.cap) || t.cap.available < capHit)) continue;
    const need = needFor(p.ovr, p.pos, depth.get(t.id)?.get(p.pos) ?? []);
    if (need) out.push({ team: t.id, abbr: t.abbr, ...need });
  }
  return out
    .sort((a, b) => Number(b.starter) - Number(a.starter) || b.upgrade - a.upgrade || a.abbr.localeCompare(b.abbr))
    .map(({ team, starter, upgrade }) => ({ team, starter, upgrade }));
}

export type AgentRow = {
  id: number; n: string; pos: string; age: number; ovr: number; dev: number;
  /** Best archetype and its rating; null: none for his position, or it couldn't be worked out. */
  arch: [name: string, score: number] | null;
  ask: Ask | null;
  /** Best first: a team id when he'd start there, the id negated when he'd be a backup. */
  fits: number[];
};

/** The best archetype of each player, as the Archetypes tab shows it. Unreadable formulas cost the column, not the board. */
function bestArchetypes(players: Player[], arch: CalcArch): AgentRow["arch"][] {
  try {
    return players.map((p) => {
      const scores = p.ratings?.length ? archetypeScores(arch, p.pos, p.ratings) : null;
      if (!scores) return null;
      const [name, score] = bestOf(scores);
      return [name, Math.round(score)];
    });
  } catch (e) {
    console.error("free agent archetypes", (e as Error).message);
    return players.map(() => null);
  }
}

/** The board, in the Frenzy's order (OVR, then the bigger ask, then id). */
export function freeAgentBoard(d: LeagueData, arch: CalcArch): AgentRow[] {
  const agents = freeAgents(d, Infinity);
  const depth = rosterDepth(d.players);
  const archs = bestArchetypes(agents, arch);
  return agents.map((p, i) => {
    const ask = askOf(p);
    return {
      id: p.id, n: `${p.first} ${p.last}`, pos: p.pos, age: p.age, ovr: p.ovr, dev: p.dev, arch: archs[i], ask,
      fits: teamFits(p, depth, d.teams, ask?.capHit ?? null).map((f) => (f.starter ? f.team : -f.team)),
    };
  });
}
