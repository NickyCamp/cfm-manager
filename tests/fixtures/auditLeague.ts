// A small made-up league that breaks every rule the audits check. Used by tests/leagueRules.test.ts.
// auditExpected.json holds what the audits found on it before rules documents existed (2026-12-22).
import type { LeagueHistory, TxEvent } from "../../src/lib/league/history";
import type { Game, LeagueData, Player, StatLine, Team } from "../../src/lib/league/types";

export function makeTeam(id: number, abbr: string, user: string, available = 10_000_000): Team {
  return {
    id, abbr, city: `City ${id}`, name: `Team ${id}`, primary: "#000000", secondary: "#ffffff",
    division: "NFC North", conference: "NFC", user, ovr: 80,
    cap: { room: 300_000_000, spent: 300_000_000 - available, available },
    rec: { w: 0, l: 0, t: 0, pct: 0, divW: 0, divL: 0, divT: 0, confW: 0, confL: 0, confT: 0, homeW: 0, homeL: 0, homeT: 0, awayW: 0, awayL: 0, awayT: 0, pf: 0, pa: 0, streak: 0, seed: 0, rank: 0 },
    ranks: { offYds: 0, defYds: 0, offPass: 0, offRush: 0, defPass: 0, defRush: 0 },
  };
}

export function makePlayer(id: number, team: number, pos: string, abilities: string[] = [], over: Partial<Player> = {}): Player {
  return {
    id, team, first: "Player", last: `No${id}`, pos, age: 26, ovr: 80, dev: 1, jersey: 1, yearsPro: 3, college: "State",
    height: 74, weight: 220, draft: { round: 1, pick: 1, year: 2025 }, ps: false, ir: false, injury: 0,
    contract: { length: 4, yearsLeft: 3, salary: 1, bonus: 1, capHit: 1, releasePenalty: 0, releaseSavings: 0 },
    abilities: abilities.map((title) => ({ title, tier: "Gold" })),
    ...over,
  };
}

const game = (id: number, week: number, home: number, away: number, over: Partial<Game> = {}): Game =>
  ({ id, stage: 1, week, home, away, hs: 21, as: 14, final: true, simmed: false, gotw: false, ...over });

export function auditLeague(): LeagueData {
  const players = [
    makePlayer(1, 1, "QB", ["Omaha", "Bazooka", "Backyard Legend"]),
    makePlayer(2, 1, "HB", ["Acrobat"]),
    makePlayer(3, 1, "WR", ["Route Technician", "Acrobat"]),
    makePlayer(4, 1, "WR", ["Route Technician"], { ps: true }),
    makePlayer(5, 1, "CB", ["Acrobat"]),
    makePlayer(6, 1, "LEDG", ["Edge Threat"]),
    makePlayer(7, 1, "REDG", ["Edge Threat Elite"]),
    makePlayer(8, 2, "QB", ["Film Study"]),
    makePlayer(9, 2, "WR", ["Deep Elite"]),
    makePlayer(10, 2, "MIKE", ["Lurker"]),
    makePlayer(11, 3, "QB", ["Omaha"]),
    makePlayer(12, 1, "CB", [], { dev: 2 }),
    makePlayer(13, 2, "K"),
  ];
  const games = [
    game(100, 0, 1, 2),
    game(101, 1, 2, 1, { simmed: true }),
    game(102, 2, 1, 3, { simmed: null }),
    game(103, 18, 2, 1),
    game(104, 3, 1, 2, { final: false, hs: 0, as: 0 }),
  ];
  const lines: StatLine[] = [
    { g: 100, p: 1, t: 1, pa: 20, pc: 15, py: 200, ptd: 6, psk: 2 },
    { g: 100, p: 2, t: 1, ra: 3, ry: 12 },
    { g: 100, p: 3, t: 1, rc: 12, rcy: 160, rctd: 4 },
    { g: 100, p: 4, t: 1, rc: 3, rcy: 40 },
    { g: 100, p: 8, t: 2, pa: 10, py: 90 },
    { g: 100, p: 9, t: 2, rc: 8, rcy: 90 },
    { g: 100, p: 10, t: 2, ra: 12, ry: 60, rtd: 1 },
    { g: 101, p: 3, t: 1, rc: 14, rcy: 150 },
    { g: 102, p: 3, t: 1, rc: 11, rcy: 100, rctd: 1 },
    { g: 102, p: 2, t: 1, rc: 1 },
    { g: 103, p: 3, t: 1, rc: 10 },
  ];
  return {
    version: 1,
    builtAt: "2028-11-01T00:00:00Z",
    pulledAt: "2028-11-01T00:00:00Z",
    season: { year: 2028, stage: 1, week: 12, title: "Week 13", secsSinceAdvance: null },
    weeks: [],
    teams: [makeTeam(1, "AAA", "user-one"), makeTeam(2, "BBB", "user-two"), makeTeam(3, "CCC", "")],
    players,
    games,
    lines,
    teamGames: [],
  };
}

export function auditHistory(): LeagueHistory {
  const move = (p: number, from: string, to: string, week: number, over: Partial<TxEvent> = {}): TxEvent => ({
    id: `${p}-${week}-${from}-${to}`, kind: "position", at: `2028-10-0${(week % 8) + 1}T00:00:00Z`,
    wk: { year: 2028, stage: 1, week, title: `Week ${week + 1}` }, p, name: `Player No${p}`, pos: to,
    age: 26, ovr: 80, dev: 1, to: 1, move: [from, to], snap: { wt: 220, ht: 74, age: 26, r: [] }, ...over,
  });
  return {
    version: 1,
    trackedSince: "2028-01-01T00:00:00Z",
    events: [
      move(5, "CB", "WR", 2),
      move(6, "LEDG", "DT", 3),
      move(2, "LT", "LG", 14),
      move(3, "FS", "SS", 19),
      move(12, "FS", "SS", 1, { dev: 2 }),
      move(12, "SS", "FS", 4, { dev: 2 }),
    ],
  };
}

/** An offseason with EA's unnamed step and a free-agent signing: SS/XF moves before and after it, and a
 *  rookie's move to long snapper. */
export function auditOffseason(): { d: LeagueData; h: LeagueHistory } {
  const d = auditLeague();
  d.season = { ...d.season, year: 2028, stage: 2, week: 0, title: "Offseason" };
  const h = auditHistory();
  const ev = (p: number, kind: TxEvent["kind"], at: string, over: Partial<TxEvent>): TxEvent => ({
    id: `${at}:${kind}:${p}`, kind, at, wk: { year: 2028, stage: 2, week: 0, title: "Offseason" }, p,
    name: `Player No${p}`, pos: "", age: 26, ovr: 80, dev: 1, ...over,
  });
  const move = (p: number, from: string, to: string, at: string, dev = 1) =>
    ev(p, "position", at, { pos: to, dev, to: 1, move: [from, to], snap: { wt: 220, ht: 74, age: 26, r: [] } });
  h.events.push(
    move(12, "FS", "SS", "2029-02-01T00:00:00Z", 2),
    move(2, "TE", "LS", "2029-02-01T00:00:00Z"),
    ev(99, "signed", "2029-03-01T00:00:00Z", { from: 0, to: 2 }),
    move(12, "SS", "FS", "2029-04-01T00:00:00Z", 2),
  );
  return { d, h };
}
