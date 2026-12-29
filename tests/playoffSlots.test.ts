// A 1 seed's Divisional slot during Wild Card week has no opponent. It must never count as played, or the saved
// "final" blocks the real matchup EA sends after the advance (EML, 2028: both 1 seeds showed TBD).
import { test } from "node:test";
import assert from "node:assert/strict";
import { buildLeagueData, mergeHistory, recordGameUsers } from "../src/lib/league/build";
import { backlogPosts, transactionPosts } from "../src/lib/discord/txPosts";
import { mergeArchived, type ArchivedSeason } from "../src/lib/league/seasons";
import type { Game, LeagueData } from "../src/lib/league/types";

const SEED = 1, OPP = 2, ID = 500;
type Row = { id?: number; week?: number; home?: number; away?: number; status: number; hs?: number; as?: number };

/** A pull through buildLeagueData. `week` is EA's current week: 18 Wild Card, 19 Divisional, 20 Conference. */
function pull(week: number, rows: Row[], o: { type?: number; at?: string } = {}): LeagueData {
  const files: Record<string, unknown> = {
    "meta.json": { pulledAt: o.at ?? `2028-01-${week}T00:00:00.000Z`, seasonInfo: { calendarYear: 2028, seasonWeekType: o.type ?? Math.min(week - 16, 6), seasonWeek: week }, weeks: [] },
    "teams.json": { leagueTeamInfoList: [SEED, OPP, 3, 4].map((id) => ({ teamId: id, abbrName: `T${id}`, cityName: "City", displayName: `Team${id}`, userName: `user${id}` })) },
  };
  for (const r of rows) {
    const w = r.week ?? 19;
    const file = (files[`weeks/s1w${w}/schedule.json`] ??= { list: [] as unknown[] }) as { list: unknown[] };
    file.list.push({ scheduleId: r.id ?? ID, stageIndex: 1, weekIndex: w, homeTeamId: r.home ?? SEED, awayTeamId: r.away ?? 0, status: r.status, homeScore: r.hs ?? 0, awayScore: r.as ?? 0 });
  }
  return buildLeagueData(files);
}

const game = (d: LeagueData, id = ID): Game => d.games.find((g) => g.id === id)!;
const bye = () => pull(18, [{ status: 2 }]);
const matchup = () => pull(19, [{ away: OPP, status: 1 }]);
const played = () => pull(19, [{ away: OPP, status: 3, hs: 24, as: 17 }], { at: "2028-01-20T00:00:00.000Z" });

/** The data as the old build saved it: the bye slot marked final at 0-0. */
function stored(): LeagueData {
  const d = bye();
  d.games = d.games.map((g) => ({ ...g, final: true }));
  return d;
}

test("build: a game with a team missing is never final, whatever its status", () => {
  for (const [home, away] of [[SEED, 0], [0, OPP], [0, 0]]) {
    for (const week of [19, 20, 22]) {
      assert.equal(game(pull(18, [{ week, home, away, status: 2 }])).final, false, `${home}/${away} week ${week}`);
      assert.equal(game(pull(week, [{ week, home, away, status: 3 }])).final, false, `current ${home}/${away} week ${week}`);
    }
  }
  assert.equal(game(played()).final, true);
});

test("build: TBD-vs-TBD rows still collapse to one per round", () => {
  const d = pull(18, [{ id: 1, home: 0, status: 1 }, { id: 2, home: 0, status: 2 }, { id: 3, week: 20, home: 0, status: 1 }]);
  assert.deepEqual(d.games.map((g) => [g.id, g.final]), [[1, false], [3, false]]);
});

test("bye slot, then the matchup, then the result, then an offseason pull: each step shows EA's game", () => {
  const wc = mergeHistory(null, bye());
  assert.deepEqual([game(wc).away, game(wc).final], [0, false]);

  const div = mergeHistory(wc, matchup());
  assert.deepEqual([game(div).home, game(div).away, game(div).final], [SEED, OPP, false]);

  const done = mergeHistory(div, played());
  assert.deepEqual([game(done).final, game(done).hs, game(done).as], [true, 24, 17]);

  // EA's offseason leftovers, as unplayed or as the bye slot again: the real final stays
  for (const row of [{ away: OPP, status: 1 }, { status: 2 }]) {
    const off = mergeHistory(done, pull(1, [row], { type: 8, at: "2028-03-01T00:00:00.000Z" }));
    assert.deepEqual([game(off).away, game(off).final, game(off).hs, game(off).as], [OPP, true, 24, 17]);
  }
});

test("mergeHistory: a stored 0-0 bye final heals on the next pull", () => {
  const filled = game(mergeHistory(stored(), matchup()));
  assert.deepEqual([filled.away, filled.final], [OPP, false]);

  const still = game(mergeHistory(stored(), pull(19, [{ status: 2 }])));
  assert.deepEqual([still.away, still.final], [0, false]);

  // a pull that leaves the game out altogether
  const gone = game(mergeHistory(stored(), pull(19, [{ id: 9, home: 3, away: 4, status: 1 }])));
  assert.deepEqual([gone.away, gone.final], [0, false]);
});

test("recordGameUsers: a game over a stored bye final is recorded when it's first really played", () => {
  const prev = stored(), data = mergeHistory(prev, played());
  recordGameUsers(prev, data);
  assert.deepEqual(game(data).hadUser, { home: true, away: true });
});

const opts = { appUrl: "https://x.test", slug: "t", leagueName: "Test League", trade: null };

test("transaction posts: a game over a stored bye final gets its score post", () => {
  const prev = stored(), data = mergeHistory(prev, played());
  assert.match(JSON.stringify(transactionPosts(prev, data, opts).scores), /box score/);
});

test("transaction history: a stored bye final doesn't count as a score from before this sync", () => {
  const prev = stored(), data = mergeHistory(prev, played());
  assert.equal(backlogPosts(null, prev, data, opts).scores, undefined);
});

test("mergeArchived: a saved bye final doesn't block the matchup, a real final still holds", () => {
  const season = (d: LeagueData): ArchivedSeason => ({ year: 2028, savedAt: d.pulledAt, teams: [], weeks: [], games: d.games });
  assert.equal(mergeArchived(season(stored()), season(matchup())).games[0].away, OPP);
  const kept = mergeArchived(season(played()), season(matchup())).games[0];
  assert.deepEqual([kept.final, kept.hs], [true, 24]);
});

test("an opponent-less slot EA's hub calls played doesn't pause season-long bets", async () => {
  const { dataBehind } = await import("../src/lib/eaLive");
  const live = { at: Date.now(), played: new Set([ID]), week: null, newPlayed: 0 };
  const data = (g: { home: number; away: number; final: boolean }) => ({ season: { stage: 1, week: 19 }, pulledAt: new Date(0).toISOString(), games: [{ id: ID, ...g }] });
  assert.equal(dataBehind("slot-a", live, data({ home: SEED, away: 0, final: false })), false);
  // a real game EA says is played but the data doesn't have final yet still pauses
  assert.equal(dataBehind("slot-b", live, data({ home: SEED, away: OPP, final: false })), true);
});
