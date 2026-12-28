// The No Miss streak's part of an activity run (what a sync calls): the season's byes are noted while its schedule is here, the
// week-by-week record is kept at the rollover, and neither can stop the run. And the payout picture with the streak column. A made-up
// league and Discord (fixtures/discordWorld.ts); no network, no database.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import React from "react";
import { discordWorld, smallLeague } from "./fixtures/discordWorld";
import { _test, syncActivity, type ActivityState } from "../src/lib/discord/activity";
import { renderPayouts } from "../src/lib/discord/activityPayoutImage";
import { forgetLeagueData, getLeagueData } from "../src/lib/league/load";
import type { LeagueData } from "../src/lib/league/types";

(globalThis as { React?: unknown }).React = React; // the pictures are .tsx

/** Teams 1-4 with a whole schedule: 17 games each, team n's bye in week index n + 4. */
function fullLeague(over: Partial<LeagueData["season"]> = {}): LeagueData {
  const d = smallLeague();
  d.season = { ...d.season, ...over };
  d.games = d.teams.flatMap((t) => Array.from({ length: 18 }, (_, w) => w).filter((w) => w !== t.id + 4)
    .map((w) => ({ id: t.id * 100 + w, stage: 1, week: w, home: t.id, away: 99, hs: 7, as: 3, final: w === 0, simmed: false, gotw: false }))) as LeagueData["games"];
  return d;
}
function tracked(data: LeagueData) {
  const w = discordWorld({ data });
  const [channelId, seasonChannelId, cycleChannelId] = ["activity-tracker-week", "activity-tracker-season", "activity-tracker-cycle"].map((name) => w.discord.add({ name }));
  w.settings().activity = { lock: 2, categoryId: "cat", channelId, seasonChannelId, cycleChannelId, totalsMessageId: "totals", season: 2027, start: "1:0", games: {}, wrapped: [] } satisfies ActivityState;
  return { ...w, st: () => w.settings().activity as ActivityState };
}
const BYES = { "1": 1 << 5, "2": 1 << 6, "3": 1 << 7, "4": 1 << 8 };

test("a sync notes the season's byes, and the next season's first sync keeps the weeks with them", async () => {
  const x = tracked(fullLeague());
  await syncActivity(x.slug);
  assert.deepEqual(x.st().byes, { year: 2027, teams: BYES });
  const next = fullLeague({ year: 2028, week: 0 });
  next.games = next.games.map((g) => ({ ...g, final: false }));
  fs.writeFileSync(path.join(process.env.LOCAL_LEAGUE_DATA!, `${x.slug}.json`), JSON.stringify(next));
  forgetLeagueData(x.slug);
  await syncActivity(x.slug);
  assert.equal(x.st().season, 2028);
  // Week 1 was wrapped up; each user's game in it, and their team's bye
  const kept = x.st().historyWeeks!["2027"];
  assert.deepEqual([kept.counted, kept.users.user1, kept.users.user4], [1, [1 | BYES["1"], 0], [1 | BYES["4"], 0]]);
});

test("noting the byes or keeping the weeks failing doesn't stop the run", async (t) => {
  const logged = t.mock.method(console, "error", () => {});
  for (const year of [2027, 2028]) {
    const x = tracked(fullLeague({ year, week: 1 }));
    const d = (await getLeagueData(x.slug))!;
    const st = { ...structuredClone(x.st()), games: { 100: { wk: "1:0", how: "played", by: { 1: { u: "user1", s: "P" } } } }, wrapped: ["1:0"] } as ActivityState;
    let reads = 0;
    st.byes = { year: 2027, get teams(): Record<string, number> { if (!reads++) throw new Error("damaged"); return {}; } };
    assert.match(await _test.runActivity(x.lg(), st, d), /^Activity:/);
    assert.equal(reads > 0, true);
    if (year === 2028) {
      assert.deepEqual(st.history!["2027"], { user1: [1, 0] });
      assert.equal(st.historyWeeks, undefined);
    }
    assert.equal(x.st().season, year, "the run saved");
  }
  assert.ok(logged.mock.calls.some((c) => /bye weeks weren't noted/.test(String(c.arguments[0]))));
  assert.ok(logged.mock.calls.some((c) => /weeks weren't kept/.test(String(c.arguments[0]))));
});

test("the payout picture draws with every kind of streak cell", async () => {
  const rows = ["2 in a row · +10,000", "Pending", "—", "4+ in a row · +50,000", "+10,000 not sent"]
    .map((streak, i) => ({ name: `User ${i}`, teams: ["AAA"], misses: 0, payout: 100_000, status: "Unpaid", streak }));
  const res = await renderPayouts({ title: "2027 activity payouts", subtitle: "Test League", rows, total: 500_000 }, []);
  const png = Buffer.from(await res.arrayBuffer());
  assert.deepEqual([...png.subarray(0, 4)], [0x89, 0x50, 0x4e, 0x47]);
});
