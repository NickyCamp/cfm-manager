// A later pull of the same season merged onto the saved one (build.ts mergeHistory): EA's offseason leftovers.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mergeHistory } from "../src/lib/league/build";
import { smallLeague } from "./fixtures/discordWorld";
import type { LeagueData } from "../src/lib/league/types";

/** The saved league with game 1 (team 2 at team 1, 17-21) final, and a later pull that only has game 3, plus game 1
 *  listed again as unplayed (EA's leftover). */
function pulls() {
  const prev = smallLeague();
  const next: LeagueData = {
    ...smallLeague(),
    pulledAt: "2027-09-11T00:00:00.000Z",
    games: [
      { ...prev.games[0], final: false, hs: 0, as: 0, simmed: null },
      { ...prev.games[2], final: true, hs: 10, as: 3, simmed: false },
    ],
  };
  return { prev, next };
}

test("mergeHistory: an unplayed leftover never replaces a stored final", () => {
  const { prev, next } = pulls();
  const g1 = mergeHistory(prev, next).games.find((g) => g.id === 1)!;
  assert.equal(g1.final, true);
  assert.deepEqual([g1.hs, g1.as], [21, 17]);
});

test("mergeHistory: points for and against come from every game kept, not only this pull's", () => {
  const { prev, next } = pulls();
  const teams = new Map(mergeHistory(prev, next).teams.map((t) => [t.id, t.rec]));
  // game 1: team 1 (home) 21-17 over team 2; game 3: team 3 (home) 10-3 over team 1
  assert.deepEqual([teams.get(1)!.pf, teams.get(1)!.pa], [24, 27]);
  assert.deepEqual([teams.get(2)!.pf, teams.get(2)!.pa], [17, 21]);
  assert.deepEqual([teams.get(3)!.pf, teams.get(3)!.pa], [10, 3]);
});
