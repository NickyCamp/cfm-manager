// A team EA sent no standings row for is never shown with a $0 cap: its contracts give it, or it's "unknown".
import { test } from "node:test";
import assert from "node:assert/strict";
import { buildLeagueData } from "../src/lib/league/build";
import { capSpace, capUnknown } from "../src/lib/league/format";
import { auditPlayers } from "../src/lib/league/audit";
import { DEFAULT_RULES } from "../src/lib/league/rules";
import { buildTradeData } from "../src/lib/league/tradeData";
import { capRows, overCap } from "../src/lib/league/tradeMath";
import { buildAmnestyData } from "../src/lib/league/amnestyData";
import { inferredDeadCap, teamCapProjection } from "../src/lib/league/derive";
import { toolByName } from "../src/lib/agent/tools";
import { _preview } from "../src/lib/discord/handlers";

/** Three teams with one player each (capHit arrives divided by 10,000: $12M). `rows`: the teams with a standings row. */
function build(rows: number[]) {
  const ids = [1, 2, 3];
  return buildLeagueData({
    "meta.json": { seasonInfo: { calendarYear: 2027, stage: 1, weekIndex: 0 }, weeks: [] },
    "league-hub.json": {},
    "teams.json": { leagueTeamInfoList: ids.map((teamId) => ({ teamId, abbrName: `T${teamId}`, cityName: `City${teamId}`, displayName: `Name${teamId}`, userName: "someone" })) },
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

// The season's numbers every screen and command is drawn from.
const minus = /[−-]\$/; // the site writes "−$", the assistant's tools "-$"
const url = (p?: string) => `https://example.test${p || ""}`;

test("no standings rows at all: no negative space, no over-the-cap, anywhere", () => {
  const d = build([]);
  const td = buildTradeData(d);
  assert.ok(td.players.every((p) => Number.isFinite(p.v)), "no cap to divide by still gives a value");
  const [a, b] = td.teams;
  assert.equal(a.capUnknown, true);
  const rows = capRows(a, [td.players.find((p) => p.t === a.id)!], [td.players.find((p) => p.t === b.id)!], td.years);
  for (const r of rows) {
    assert.deepEqual([r.unknown, r.before, r.after, overCap(r)], [true, 0, 0, false]);
    assert.ok(Number.isFinite(r.change));
  }
  for (const t of buildAmnestyData(d).teams) assert.deepEqual([t.capUnknown, t.space, t.spaces.filter((x) => x < 0)], [true, 0, []]);
  for (const t of d.teams) {
    assert.deepEqual(teamCapProjection(d, t).totals.map((x) => [x.cap, x.space]), td.years.map(() => [0, 0]));
    assert.equal(inferredDeadCap(t, []), 0);
    for (const year of [td.year, td.year + 1]) {
      const { embed, over } = _preview.teamCapEmbed(d, t, url, { text: "" }, year);
      assert.equal(over, false);
      assert.match(embed.description!, /\*\*unknown\*\*/);
      assert.doesNotMatch(JSON.stringify(embed), minus);
      assert.doesNotMatch(JSON.stringify(embed), /over a |\$0 cap/);
    }
  }
  for (const year of [td.year, td.year + 1]) {
    const embed = _preview.leagueCapEmbed(d, url, { text: "" }, year);
    assert.match(embed.description!, /\*\*unknown\*\*/);
    assert.equal(embed.fields, undefined);
  }
  const all = JSON.stringify(toolByName("cap_overview")!.run({ slug: "x", d }, {}));
  assert.doesNotMatch(all, minus);
  assert.match(all, /"over_the_cap":\[\]/);
  assert.match(all, /"league_cap":\{"2027":"unknown"/);
});

test("a cap borrowed from the other teams says it is from contracts", () => {
  const d = build([1, 2]);
  const t = d.teams[2];
  assert.equal(buildTradeData(d).teams.find((x) => x.id === t.id)!.fromContracts, true);
  assert.match(_preview.teamCapEmbed(d, t, url, { text: "" }).embed.description!, /From contracts/);
  const next = _preview.leagueCapEmbed(d, url, { text: "" }, buildTradeData(d).year + 1);
  assert.match(JSON.stringify(next.fields), /T3 [^"\\]*\(from contracts\)/);
});

test("practice squad hits aren't read as dead money for a team added up from contracts", () => {
  const d = build([1, 2]);
  const t = d.teams[2];
  assert.equal(inferredDeadCap(t, d.players.filter((p) => p.team === t.id && !p.ps).slice(1)), 0);
});
