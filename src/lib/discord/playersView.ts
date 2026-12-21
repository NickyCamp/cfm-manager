// /players as data (Nick, 2026-11-30: the text list was "a little messy with just words"). One place works out
// what a /players reply shows, so the picture (playersImage.tsx) and the short caption (handlers.ts) agree.
import type { LeagueData, Player, Team } from "../league/types";
import { DEV_LABEL } from "../league/types";
import { teamPlayers } from "../league/derive";
import { DISCORD_POS_GROUPS, ROSTER_GROUPS, findSortRating, groupBoard, rosterBoard, slotNote, sortValue,
  type BoardRow, type DiscordPosGroup, type PlayerSort } from "./posGroups";

export type PlayersQuery = { teamId?: number; group?: string; dev?: number; sort?: { key: string; dir: "asc" | "desc" } };

export type PlayersSection = { key?: string; title: string; rank?: number; players: Player[] };

export type PlayersView = {
  d: LeagueData;
  team?: Team;
  group?: DiscordPosGroup;
  dev?: number;
  sort?: PlayerSort;            // only when a rating or order was picked
  title: string;                // "Quarterbacks", "Roster", "League X-Factor players by SPD"
  sections: PlayersSection[];   // team: by position group (or one ranked list when sorted); league: one list
  ps: Player[];                 // team practice squad (filtered like the rest)
  active: number; avgOvr: number; capHits: number;
  numbered: boolean;            // show 1, 2, 3… (sorted lists)
  /** Team + group: every team in that group. */
  board?: BoardRow<Team>[];
  boardNote?: string;
  /** Team, no group: the roster rank and each group's rank. */
  roster?: { rank: number; score: number; avg: number; of: number; groups: { g: DiscordPosGroup; rank: number; avg: number }[] };
  /** League-wide: how many players matched, and how many had no ratings for the sort. */
  league?: { total: number; unrated: number };
};

export const LEAGUE_LIST = 25;

/** Every position in depth-chart order, for a whole roster. */
const ALL_POSITIONS = [...new Set(DISCORD_POS_GROUPS.flatMap((x) => x.positions))];

export function playersView(d: LeagueData, q: PlayersQuery): PlayersView | null {
  const team = q.teamId != null ? d.teams.find((t) => t.id === q.teamId) : undefined;
  if (q.teamId != null && !team) return null;
  const group = q.group ? DISCORD_POS_GROUPS.find((g) => g.key === q.group) : undefined;
  const sort: PlayerSort | undefined = q.sort ? { ...(findSortRating(q.sort.key) || findSortRating("")!), dir: q.sort.dir } : undefined;
  const dev = q.dev;
  const devWord = dev != null ? `${DEV_LABEL[dev]} ` : "";
  const keep = (p: Player) => (!group || group.positions.includes(p.pos)) && (dev == null || (p.dev ?? 0) === dev);

  // Missing ratings (older builds) go last, ties by OVR.
  const bySort = (s: PlayerSort) => (a: Player, b: Player) => {
    const va = sortValue(a, s.key), vb = sortValue(b, s.key);
    if (va == null || vb == null) return va == null && vb == null ? b.ovr - a.ovr : va == null ? 1 : -1;
    return (s.dir === "asc" ? va - vb : vb - va) || b.ovr - a.ovr;
  };

  if (!team) {
    const s = sort ?? { ...findSortRating("")!, dir: "desc" as const };
    const pool = d.players.filter((p) => p.team > 0 && !p.gone && keep(p));
    const rated = pool.filter((p) => sortValue(p, s.key) != null).sort(bySort(s));
    const top = rated.slice(0, LEAGUE_LIST);
    return {
      d, group, dev, sort: s,
      title: `League ${devWord}${group ? group.label.toLowerCase() : "players"} by ${s.short}`,
      sections: [{ title: `${s.key === "height" ? (s.dir === "asc" ? "Shortest" : "Tallest") : s.dir === "asc" ? "Bottom" : "Top"} ${top.length}`, players: top }],
      ps: [], active: top.length, avgOvr: avg(top.map((p) => p.ovr)), capHits: sum(top.map((p) => p.contract.capHit)),
      numbered: true, league: { total: rated.length, unrated: pool.length - rated.length },
    };
  }

  const mine = teamPlayers(d, team.id).filter(keep);
  const active = mine.filter((p) => !p.ps), ps = mine.filter((p) => p.ps);
  const playersOf = (id: number) => teamPlayers(d, id);
  const positions = group?.positions ?? ALL_POSITIONS;
  const depth = (a: Player, b: Player) => {
    const ka = positions.indexOf(a.pos), kb = positions.indexOf(b.pos);
    return (ka < 0 ? 99 : ka) - (kb < 0 ? 99 : kb) || b.ovr - a.ovr;
  };
  const order = sort ? bySort(sort) : depth;
  ps.sort(order);

  const base = {
    d, team, group, dev, sort, ps, numbered: Boolean(sort),
    active: active.length, avgOvr: avg(active.map((p) => p.ovr)), capHits: sum(active.map((p) => p.contract.capHit)),
  };
  const title = `${devWord}${group ? group.label : dev != null ? "players" : "Roster"}${sort ? ` by ${sort.short}` : ""}`;

  if (group) {
    // The rank always uses the whole group, not just the picked dev trait.
    const board = groupBoard(d.teams, playersOf, group);
    return { ...base, title, board, boardNote: slotNote(group), sections: [{ title: group.label, players: [...active].sort(order) }] };
  }

  const { board, groups } = rosterBoard(d.teams, playersOf);
  const me = board.find((r) => r.t.id === team.id)!;
  const groupRanks = groups.map(({ g, board: b }) => { const r = b.find((x) => x.t.id === team.id)!; return { g, rank: r.rank, avg: r.avg }; });
  const roster = { rank: me.rank, score: me.score, avg: me.avg, of: board.length, groups: groupRanks };
  // Sorted: one ranked list. Otherwise a depth chart, one section per position group.
  const sections: PlayersSection[] = sort
    ? [{ title: `Active roster by ${sort.short}`, players: [...active].sort(order) }]
    : ROSTER_GROUPS.map((g) => ({
      key: g.key, title: g.label, rank: groupRanks.find((x) => x.g === g)?.rank,
      players: active.filter((p) => g.positions.includes(p.pos)).sort((a, b) => {
        const ka = g.positions.indexOf(a.pos), kb = g.positions.indexOf(b.pos);
        return ka - kb || b.ovr - a.ovr;
      }),
    })).filter((s) => s.players.length);
  // Anyone at a position no group covers still gets listed.
  if (!sort) {
    const listed = new Set(sections.flatMap((s) => s.players.map((p) => p.id)));
    const other = active.filter((p) => !listed.has(p.id));
    if (other.length) sections.push({ title: "Other", players: other });
  }
  return { ...base, title, roster, sections };
}

const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);
const avg = (xs: number[]) => (xs.length ? Math.round(sum(xs) / xs.length) : 0);

/** The image link's key: everything the picture depends on. */
export function playersKey(q: PlayersQuery) {
  return `pl${q.teamId ?? ""}-${q.group ?? ""}-${q.dev ?? ""}-${q.sort ? `${q.sort.key}.${q.sort.dir}` : ""}`;
}

export function parsePlayersKey(k: string): PlayersQuery | null {
  const m = /^pl(\d*)-([a-z/]*)-([0-3]?)-(?:([A-Za-z0-9_]+)\.(asc|desc))?$/.exec(k);
  if (!m) return null;
  return {
    teamId: m[1] ? Number(m[1]) : undefined, group: m[2] || undefined, dev: m[3] ? Number(m[3]) : undefined,
    sort: m[4] ? { key: m[4], dir: m[5] as "asc" | "desc" } : undefined,
  };
}
