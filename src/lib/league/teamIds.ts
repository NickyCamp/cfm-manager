import type { LeagueData } from "./types";
import type { LeagueHistory, TradePicks, TxEvent } from "./history";
import type { PickMove } from "./picks";

/** EA sometimes renumbers every team id (NCL, 2027 offseason: 776994850 → 776732706, a shift of 2^18).
 *  Old id → new id, matched by abbreviation (then nickname), only for teams whose id changed. */
export function teamIdMap(prev: LeagueData | null, next: LeagueData): Map<number, number> {
  const m = new Map<number, number>();
  if (!prev) return m;
  const byAbbr = new Map(next.teams.filter((t) => t.abbr).map((t) => [t.abbr.toLowerCase(), t.id]));
  const byName = new Map(next.teams.filter((t) => t.name).map((t) => [t.name.toLowerCase(), t.id]));
  const now = new Set(next.teams.map((t) => t.id));
  for (const t of prev.teams) {
    if (now.has(t.id)) continue;
    const id = byAbbr.get((t.abbr || "").toLowerCase()) ?? byName.get((t.name || "").toLowerCase());
    if (id) m.set(t.id, id);
  }
  return m;
}

const re = (m: Map<number, number>) => (id: number) => m.get(id) ?? id;

/** A copy of the league with old team ids swapped for new ones everywhere it stores them. */
export function remapLeagueTeams(d: LeagueData, m: Map<number, number>): LeagueData {
  if (!m.size) return d;
  const r = re(m);
  return {
    ...d,
    teams: d.teams.map((t) => ({ ...t, id: r(t.id) })),
    players: d.players.map((p) => (p.team ? { ...p, team: r(p.team) } : p)),
    games: d.games.map((g) => ({ ...g, home: r(g.home), away: r(g.away) })),
    lines: d.lines.map((l) => ({ ...l, t: r(l.t) })),
    teamGames: d.teamGames.map((t) => ({ ...t, t: r(t.t) })),
    ...(d.winLines ? { winLines: Object.fromEntries(Object.entries(d.winLines).map(([y, lines]) => [y, Object.fromEntries(Object.entries(lines).map(([id, x]) => [String(r(Number(id))), x]))])) } : {}),
  };
}

function remapEvent(e: TxEvent, m: Map<number, number>): TxEvent {
  const r = re(m);
  const out: TxEvent = { ...e };
  if (e.from) out.from = r(e.from);
  if (e.to) out.to = r(e.to);
  if (e.deal) out.deal = { teams: [r(e.deal.teams[0]), r(e.deal.teams[1])], got: Object.fromEntries(Object.entries(e.deal.got).map(([k, v]) => [String(r(Number(k))), v])) };
  return out;
}

/** Repairs a log that already went through a renumbering without remapping: that sync logged nearly every
 *  rostered player as traded from his team's old id to its new id. Those fake trades give the old → new map;
 *  they are dropped and every older event's ids are rewritten. Safe to run on every sync (no-op when clean). */
export function healRenumberedLog(h: LeagueHistory, d: LeagueData): { hist: LeagueHistory; fixed: number; dropped: number } {
  const now = new Set(d.teams.map((t) => t.id));
  const bySync = new Map<string, TxEvent[]>();
  for (const e of h.events) {
    if (e.kind === "trade" && !e.deal && e.from && e.to && !now.has(e.from) && now.has(e.to)) bySync.set(e.at || "", [...(bySync.get(e.at || "") || []), e]);
  }
  const m = new Map<number, number>();
  const fake = new Set<TxEvent>();
  for (const evs of bySync.values()) {
    if (evs.length < 50) continue; // a real trade deadline never moves this many players at once
    const votes = new Map<number, Map<number, number>>();
    for (const e of evs) {
      const v = votes.get(e.from!) || new Map<number, number>();
      v.set(e.to!, (v.get(e.to!) || 0) + 1);
      votes.set(e.from!, v);
    }
    for (const [from, v] of votes) {
      const [to, n] = [...v].sort((a, b) => b[1] - a[1])[0];
      if (n >= 0.9 * [...v.values()].reduce((a, b) => a + b, 0)) m.set(from, to);
    }
    for (const e of evs) if (m.get(e.from!) === e.to) fake.add(e);
  }
  if (!m.size) return { hist: h, fixed: 0, dropped: 0 };
  let fixed = 0;
  const events = h.events.filter((e) => !fake.has(e)).map((e) => {
    const n = remapEvent(e, m);
    if (n.from !== e.from || n.to !== e.to || n.deal !== e.deal) fixed++;
    return n;
  });
  return { hist: { ...h, events }, fixed, dropped: fake.size };
}

/** The transaction log with every event moved onto the new team ids (the sync that saw the renumbering). */
export function remapHistoryTeams(h: LeagueHistory, m: Map<number, number>): LeagueHistory {
  if (!m.size) return h;
  return { ...h, events: h.events.map((e) => remapEvent(e, m)) };
}

/** A trade key (`at:idA-idB`) on the new ids; anything else comes back as it is. */
function remapTradeKey(key: string, r: (id: number) => number) {
  const cut = key.lastIndexOf(":");
  const ids = key.slice(cut + 1).split("-").map(Number);
  return cut >= 0 && ids.length === 2 && ids.every(Number.isFinite) ? `${key.slice(0, cut)}:${ids.map(r).sort((a, b) => a - b).join("-")}` : key;
}

/** settings.proposalPicks (picks.ts) moved onto the new team ids: the trade keys it names. */
export function remapProposalPicks(done: Record<string, string>, m: Map<number, number>): Record<string, string> {
  const r = re(m);
  return Object.fromEntries(Object.entries(done).map(([id, key]) => [id, remapTradeKey(key, r)]));
}

/** settings.tradePicks moved onto the new team ids: the trade keys (`at:idA-idB`) and the receiving team ids. */
export function remapTradePicks(tp: TradePicks | undefined, m: Map<number, number>): TradePicks | undefined {
  if (!tp || !m.size) return tp;
  const r = re(m);
  const out: TradePicks = {};
  for (const [key, got] of Object.entries(tp)) {
    const k = remapTradeKey(key, r);
    out[k] = Object.fromEntries(Object.entries(got).map(([team, picks]) => [String(r(Number(team))), picks]));
  }
  return out;
}

/** settings.pickMoves moved onto the new team ids. */
export function remapPickMoves(moves: PickMove[] | undefined, m: Map<number, number>): PickMove[] | undefined {
  if (!moves || !m.size) return moves;
  const r = re(m);
  return moves.map((x) => ({ ...x, from: r(x.from), to: r(x.to), ...(x.o ? { o: r(x.o) } : {}) }));
}
