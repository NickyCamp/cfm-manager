// A made-up team with more expiring deals than /expiring lists, for pinning the team reply's exact text.
// Also plays the other side of the rules: two years left, practice squad, gone and another team's player.
import { smallLeague } from "./discordWorld";
import type { LeagueData, Player } from "../../src/lib/league/types";

// [ovr, yearsLeft, cap hit, pos, age, dev]
const ROWS: [number, number, number, string, number, number][] = [
  [84, 1, 6_000_000, "WR", 27, 1], [95, 0, 30_000_000, "QB", 29, 3], [88, 1, 9_000_000, "CB", 26, 2], [88, 1, 12_000_000, "LT", 31, 0],
  [91, 1, 14_000_000, "LEDG", 25, 3], [79, 0, 2_500_000, "HB", 24, 0], [86, 1, 7_500_000, "", 28, 1], [82, 1, 4_000_000, "MIKE", 30, 0],
  [80, 1, 3_000_000, "K", 33, 0], [77, 1, 1_500_000, "TE", 23, 1], [74, 1, 1_100_000, "FS", 22, 0], [72, 0, 900_000, "P", 35, 0],
  [70, 1, 800_000, "DT", 26, 0],
];

export function expiringTeamLeague(): LeagueData {
  const d = smallLeague();
  const base = d.players[0];
  const make = (id: number, [ovr, yearsLeft, capHit, pos, age, dev]: (typeof ROWS)[number], extra: Partial<Player> = {}): Player =>
    ({ ...base, id, team: 1, first: "Made", last: `Up${id}`, ovr, pos, age, dev, contract: { ...base.contract, yearsLeft, capHit }, ...extra }) as Player;
  const players = ROWS.map((r, k) => make(k + 1, r));
  players[1].desired = { salary: 100_000_000, bonus: 40_000_000, length: 4 };
  players[6].desired = { salary: 18_000_000, bonus: 6_000_000, length: 3 };
  players.push(
    make(20, [99, 2, 40_000_000, "QB", 25, 3]), make(21, [99, 1, 40_000_000, "QB", 25, 3], { ps: true }),
    make(22, [99, 1, 40_000_000, "QB", 25, 3], { gone: true }), make(23, [99, 1, 40_000_000, "QB", 25, 3], { team: 2 }),
  );
  return { ...d, players };
}
