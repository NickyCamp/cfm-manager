// A team EA sent no standings row for is never shown with a $0 cap: its contracts give it, or it's "unknown".
import { test } from "node:test";
import assert from "node:assert/strict";
import { buildLeagueData } from "../src/lib/league/build";
import { capSpace, capUnknown } from "../src/lib/league/format";
import { auditPlayers } from "../src/lib/league/audit";
import { DEFAULT_RULES } from "../src/lib/league/rules";

/** Three teams with one player each (capHit arrives divided by 10,000: $12M). `rows`: the teams with a standings row. */
function build(rows: number[]) {
  const ids = [1, 2, 3];
  return buildLeagueData({
    "meta.json": { seasonInfo: { calendarYear: 2027, stage: 1, weekIndex: 0 }, weeks: [] },
    "league-hub.json": {},
    "teams.json": { leagueTeamInfoList: ids.map((teamId) => ({ teamId, abbrName: `T${teamId}`, userName: "someone" })) },
    "standings.json": { teamStandingInfoList: rows.map((teamId) => ({ teamId, capRoom: 300_000_000, capSpent: 100_000_000, capAvailable: 200_000_000 })) },
    ...Object.fromEntries(ids.map((teamId) => [`rosters/${teamId}.json`, { rosterInfoList: [{ rosterId: teamId * 10, teamId, firstName: "A", lastName: "B", capHit: 1200, position: "QB" }] }])),
  });
}

test("a team with no standings row gets its contracts' cap hits against the league's cap", () => {
  const d = build([1, 2]);
  const [with_, , without] = d.teams;
  assert.deepEqual(with_.cap, { room: 300_000_000, spent: 100_000_000, available: 200_000_000 });
  assert.deepEqual(without.cap, { room: 300_000_000, spent: 12_000_000, available: 288_000_000, fromContracts: true });
  assert.equal(capSpace(without.cap), "$288M");
});

test("with no league cap to go by it is unknown, never $0", () => {
  const d = build([]);
  for (const t of d.teams) {
    assert.equal(capUnknown(t.cap), true);
    assert.equal(capSpace(t.cap), "unknown");
  }
});

test("a team that really has $0 left still reads $0", () => {
  assert.equal(capSpace({ room: 300_000_000, spent: 300_000_000, available: 0 }), "$0");
});

test("the audit doesn't call a violation on a cap worked out from contracts", () => {
  const d = build([1, 2]);
  const rules = { ...DEFAULT_RULES, cap: { on: true, min: 999_000_000, window: { from: "always" as const, until: "offseason" as const } } };
  const r = auditPlayers(d, null, rules);
  assert.deepEqual(r.findings.filter((f) => f.rule === "Cap space").map((f) => f.team).sort(), [1, 2]);
  assert.match(r.notes.join(" "), /Cap data missing for T3/);
});
