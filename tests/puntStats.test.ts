import { test } from "node:test";
import assert from "node:assert/strict";
import { buildLeagueData } from "../src/lib/league/build";
import { addLine, zeroTotals } from "../src/lib/league/derive";
import { STAT_CATS, resolveStatCat, statCatChoices, statLeaders, teamTotals } from "../src/lib/discord/stats";
import type { LeagueData, StatLine } from "../src/lib/league/types";

/** The smallest EA pull the builder accepts, with the given punting rows for one week. */
function pull(punting: Record<string, unknown>[]) {
  return {
    "meta.json": { seasonInfo: { calendarYear: 2027, stage: 1, weekIndex: 0 }, weeks: [] },
    "league-hub.json": {},
    "weeks/1/punting.json": { punterStatInfoList: punting },
  };
}
const row = (extra: Record<string, unknown>) => ({ scheduleId: 7, rosterId: 11, teamId: 3, puntAtt: 5, puntYds: 230, puntNetYds: 200, puntsIn20: 2, puntLongest: 58, ...extra });
const lineOf = (d: LeagueData) => d.lines.find((l) => l.g === 7 && l.p === 11)!;

test("build keeps touchbacks and blocked punts from the punting export", () => {
  const l = lineOf(buildLeagueData(pull([row({ puntTBs: 1, puntsBlocked: 2 })])));
  assert.equal(l.pnttb, 1);
  assert.equal(l.pntblk, 2);
  assert.equal(l.pnt, 5);
  assert.equal(l.pntlng, 58);
});

test("build: missing or non-number touchbacks and blocks leave no field and never NaN", () => {
  for (const extra of [{}, { puntTBs: "x", puntsBlocked: null }, { puntTBs: NaN, puntsBlocked: undefined }, { puntTBs: 0, puntsBlocked: 0 }]) {
    const l = lineOf(buildLeagueData(pull([row(extra)])));
    assert.equal(l.pnttb, undefined);
    assert.equal(l.pntblk, undefined);
    assert.ok(Object.values(l).every((v) => !Number.isNaN(v)));
  }
});

test("totals sum touchbacks and blocks (they are not 'longest' fields); old lines without them count as 0", () => {
  const t = zeroTotals();
  addLine(t, { pnt: 4, pnttb: 1, pntblk: 1 });
  addLine(t, { pnt: 3, pnttb: 2 });
  addLine(t, { pnt: 2 }); // saved before these fields existed
  assert.equal(t.pnttb, 3);
  assert.equal(t.pntblk, 1);
  assert.equal(t.pnt, 9);
});

function league(lines: StatLine[]): LeagueData {
  return {
    teams: [{ id: 3, city: "A", name: "Aces", abbr: "ACE" }, { id: 4, city: "B", name: "Bees", abbr: "BEE" }],
    players: [{ id: 11, firstName: "P", lastName: "One" }, { id: 12, firstName: "P", lastName: "Two" }],
    games: [{ id: 7, stage: 1, week: 1 }, { id: 8, stage: 1, week: 2 }],
    lines,
  } as unknown as LeagueData;
}

test("punting categories rank players and teams from the new fields", () => {
  const d = league([
    { g: 7, p: 11, t: 3, pnt: 8, pnty: 360, pntnet: 300, pnt20: 3, pntlng: 61, pnttb: 1 },
    { g: 8, p: 11, t: 3, pnt: 9, pnty: 400, pntnet: 340, pnt20: 4, pntlng: 55, pnttb: 2 },
    { g: 7, p: 12, t: 4, pnt: 5, pnty: 250, pntnet: 200, pnt20: 1, pntlng: 50 },
  ]);
  const cat = (k: string) => STAT_CATS.find((c) => c.key === k)!;
  const top = (k: string) => statLeaders(d, cat(k)).rows.map((r) => [r.player?.id, r.raw]);
  assert.deepEqual(top("punt_tb"), [[11, 3]]); // player 12 has none, so isn't listed
  assert.deepEqual(top("punt_in20"), [[11, 7], [12, 1]]);
  assert.deepEqual(top("punt_lng"), [[11, 61], [12, 50]]);
  assert.deepEqual(top("punts"), [[11, 17], [12, 5]]);
  assert.deepEqual(top("punt_net"), [[11, 640 / 17]]); // 15+ punts to qualify; player 12 has 5
  assert.equal(teamTotals(d).get(3)!.pnttb, 3);
  assert.equal(teamTotals(d).get(3)!.pntlng, 61);
});

test("STAT_CATS keys and labels are unique", () => {
  assert.equal(new Set(STAT_CATS.map((c) => c.key)).size, STAT_CATS.length);
  assert.equal(new Set(STAT_CATS.map((c) => c.label.toLowerCase())).size, STAT_CATS.length);
});

test("category autocomplete: 'punt' finds the punting categories, case-insensitive, by label or key", () => {
  const got = statCatChoices("punt").map((c) => c.value);
  for (const k of ["punt_avg", "punt_net", "punt_in20", "punt_lng", "punt_tb", "punts"]) assert.ok(got.includes(k), k);
  assert.ok(!got.includes("pass_yds"));
  assert.deepEqual(statCatChoices("PUNT"), statCatChoices("punt"));
  assert.deepEqual(statCatChoices("net punting").map((c) => c.value), ["punt_net"]);
  assert.ok(statCatChoices("pass_td").some((c) => c.value === "pass_td")); // matches the key
  assert.deepEqual(statCatChoices("zzzz"), []);
});

test("category autocomplete: empty gives the first 25 in list order, never more", () => {
  const all = statCatChoices("");
  assert.ok(STAT_CATS.length > 25);
  assert.equal(all.length, 25);
  assert.deepEqual(all.map((c) => c.value), STAT_CATS.slice(0, 25).map((c) => c.key));
  assert.ok(statCatChoices("a").length <= 25);
  assert.ok(all.every((c) => c.name.length > 0 && c.name.length <= 100 && c.value.length <= 100));
});

test("a category typed by hand resolves by key, exact label or a unique label match, else nothing", () => {
  assert.equal(resolveStatCat("punt_tb")?.key, "punt_tb");
  assert.equal(resolveStatCat("Net Punting Average")?.key, "punt_net");
  assert.equal(resolveStatCat("touchbacks")?.key, "punt_tb");
  assert.equal(resolveStatCat("punts")?.key, "punts"); // exact beats the several labels containing "punt"
  assert.equal(resolveStatCat("punt"), undefined); // several match
  assert.equal(resolveStatCat("nonsense"), undefined);
  assert.equal(resolveStatCat(undefined), undefined);
});

test("a re-sent copy with punt touchbacks still matches the old saved line", async () => {
  const { dropCopiedLines } = await import("../src/lib/league/lineTeams");
  const games = [{ id: 1, stage: 1, week: 3 }, { id: 2, stage: 1, week: 3 }];
  const old = { g: 1, p: 9, t: 10, pnt: 5, pnty: 220 };
  const copy = { g: 2, p: 9, t: 11, pnt: 5, pnty: 220, pnttb: 1 };
  assert.equal(dropCopiedLines([old, copy] as never, games).length, 1);
});
