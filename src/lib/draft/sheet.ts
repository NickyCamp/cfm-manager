// The public Draft tab's draft night and board (Nick, 2026-12-31): where the draft stands, every pick in the order
// #draftskips draws (board.ts) and, once the class is in, who was taken with each. No skip marks or attendance. Pure.
import type { PickLedger } from "../league/picks";
import type { LeagueData, Player, Team } from "../league/types";
import { buildBoard } from "./board";
import type { HeldPick } from "./holdings";
import { classArrived, hasStarted, newClass, pickKey, settingsOf, type DraftState } from "./state";

export type Night = {
  /** the draft the page is about */
  year: number;
  phase: "upcoming" | "started" | "finished";
  /** the players drafted, once the class is in */
  cls: Player[];
};

/** `next`: the next draft (holdingsLoad.ts). `read` null: the draft settings couldn't be read, so nothing is said about it. A
 *  finished draft stays on the page until the next one has a date or channels, or the season moves on. */
export function draftNight(d: LeagueData, read: DraftState | null, next: number, now: number): Night {
  const state = read ?? {};
  // only this offseason's draft: its order comes from the standings the data still has
  const current = d.season.year + 1;
  const held = state.held && !state.held.apart ? state.held : null;
  // the bot's own test (/draftsync, #draftrecap): the class is in and not yet closed off
  if (held || (state.recap && !state.recap.apart) || classArrived(d, state.base)) {
    const year = held?.year ?? state.year ?? current;
    if (year === current) return { year, phase: "finished", cls: state.base ? newClass(d, state.base) : [] };
  }
  // closed off by /draftsync: `base` is now that class's own rookie year
  if (state.lastYear === current && !state.at && !state.open && state.base) {
    return { year: current, phase: "finished", cls: newClass(d, state.base - 1) };
  }
  return { year: next, phase: hasStarted(state, now) ? "started" : "upcoming", cls: [] };
}

/** Seconds per pick, rounds 1-7, only once an admin has saved them: the defaults are times nobody chose. */
export const savedClocks = (state: DraftState | null): number[] | null => (state?.opts?.times ? settingsOf(state).times : null);

export type SheetPick = {
  round: number;
  /** overall: Madden's once drafted, else as on #draftskips */
  pick: number | null;
  orig: Team;
  owner: Team;
  player: Player | null;
};
export type Sheet = {
  rounds: SheetPick[][];
  /** an admin saved this order as checked */
  saved: boolean;
  /** at least one pick shows its player */
  drafted: boolean;
};

/** Null: nothing to draw it from (neither a saved order nor the pick tracker), or that draft's order isn't known yet
 *  (it comes from the season before it, unless an admin saved one). */
export function draftSheet(d: LeagueData, o: { year: number; ledger: PickLedger | null; state: DraftState | null; cls: Player[] }): Sheet | null {
  const state = o.state ?? {};
  // once /draftsync has cleared the saved order, what it said is kept with the finished draft
  const kept = state.last?.year === o.year ? state.last.order : undefined;
  const saved = state.verified?.year === o.year ? state.verified : kept && { year: o.year, by: "", name: "", at: "", skips: {}, ...kept };
  if (!saved && (!o.ledger || o.year !== d.season.year + 1)) return null;
  const board = buildBoard(d, { year: o.year, ledger: o.ledger, state: { ...state, verified: saved }, activity: null });
  const typed = saved?.numbers ?? {};
  const rounds = board.rounds.map((rows, i) => {
    const round = i + 1, before = i * d.teams.length;
    const players = o.cls.filter((p) => p.draft.round === round).sort((a, b) => a.draft.pick - b.draft.pick);
    // EA's pick is the place within the round
    const got = new Map<string, Player>(), placed = new Set<Player>();
    const give = (key: string, p: Player) => { got.set(key, p); placed.add(p); };
    // a number an admin read off Madden says which pick it is
    for (const r of rows) {
      const p = players.find((x) => !placed.has(x) && typed[r.key] === before + x.draft.pick);
      if (p) give(r.key, p);
    }
    const own = (p: Player) => rows[p.draft.pick - 1];
    const open = (r: (typeof rows)[number] | undefined) => r && !got.has(r.key);
    // then his own place in the round, when that pick is his team's
    for (const p of players) {
      const r = own(p);
      if (!placed.has(p) && open(r) && r.owner.id === p.team) give(r.key, p);
    }
    // then by team: the site's estimate can have tied teams in the wrong order
    for (const p of players) {
      const r = placed.has(p) ? undefined : rows.find((x) => !got.has(x.key) && x.owner.id === p.team);
      if (r) give(r.key, p);
    }
    // cut or traded since, or a pick trade nobody logged: his own place, for each before any is put elsewhere
    for (const p of players) {
      const r = own(p);
      if (!placed.has(p) && open(r)) give(r.key, p);
    }
    for (const p of players) {
      if (placed.has(p)) continue;
      const near = rows.map((r, at) => ({ r, off: Math.abs(at - (p.draft.pick - 1)) })).filter((x) => open(x.r)).sort((a, b) => a.off - b.off)[0];
      if (near) give(near.r.key, p);
    }
    // picks with no player (gone from the export) take the numbers Madden gave to nobody
    const taken = new Set(players.map((p) => p.draft.pick));
    const free = rows.map((_, at) => at + 1).filter((n) => !taken.has(n));
    const picks = rows.map((r) => {
      const player = got.get(r.key) ?? null;
      const n = player ? player.draft.pick : players.length ? free.shift() : undefined;
      return { round, pick: n !== undefined ? before + n : r.pick, orig: r.orig, owner: r.owner, player };
    });
    return players.length ? picks.sort((a, b) => a.pick! - b.pick!) : picks;
  });
  return { rounds, saved: Boolean(saved), drafted: rounds.some((r) => r.some((p) => p.player)) };
}

/** Team id → its picks as the board has them: the list under a drafted board, so the two agree. */
export function sheetHoldings(d: LeagueData, sheet: Sheet): Map<number, HeldPick[]> {
  const out = new Map<number, HeldPick[]>(d.teams.map((t) => [t.id, []]));
  for (const p of sheet.rounds.flat()) out.get(p.owner.id)?.push({ round: p.round, orig: p.orig, pick: p.pick });
  return out;
}

/** How many picks the list (the pick tracker's owners) has with another team than the board (a saved order). */
export function movedSince(sheet: Sheet, held: Map<number, HeldPick[]>): number {
  const holder = new Map([...held].flatMap(([team, list]) => list.map((p) => [pickKey(p.round, p.orig.id), team] as const)));
  return sheet.rounds.flat().filter((p) => holder.get(pickKey(p.round, p.orig.id)) !== p.owner.id).length;
}
