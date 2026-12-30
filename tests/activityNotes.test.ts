import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { _test } from "../src/lib/discord/activity";
import type { Game, LeagueData } from "../src/lib/league/types";

// The sync worker writes what a run returns into the league's sync report and the workflow log, both public.
// No run here: saving one needs a real database client, so the pieces it returns and posts are checked on their own.
test("a recounted game's returned note names teams only; its Discord line still names the users", () => {
  const team = (id: number, abbr: string, user: string) => ({ id, abbr, user, name: abbr, city: abbr });
  const g = { id: 7, stage: 1, week: 0, away: 1, home: 2, as: 14, hs: 10, final: true, simmed: false } as unknown as Game;
  const d = {
    season: { year: 2027, stage: 1, week: 2 },
    teams: [team(1, "NO", "TestAccountOne"), team(2, "ATL", "TestAccountTwo")],
    games: [g], weeks: [], players: [], lines: [],
  } as unknown as LeagueData;

  assert.equal(_test.recountNote(d, g), "recounted NO @ ATL");
  assert.equal(_test.recountNote(d, { ...g, away: 99 }), "recounted ? @ ATL");
  const posted = _test.line(d, g, _test.judge(d, g));
  assert.match(posted, /TestAccountOne/);
  assert.match(posted, /TestAccountTwo/);
});

test("a run's returned notes are built from counts, week names and that note", () => {
  const source = fs.readFileSync("src/lib/discord/activity.ts", "utf8");
  const run = source.slice(source.indexOf("async function runActivity("), source.indexOf("async function applyBackfill("));
  const notes = run.split("\n").filter((l) => l.includes("notes.push("));
  // two of them: a wrap-up Discord wouldn't take, and one dropped (week names only); one for what the charts' draw found
  assert.equal(notes.length, 6);
  assert.ok(notes.some((l) => l.includes("notes.push(recountNote(d, g))")));
  // the notes made elsewhere and pushed there: the charts' and the rollover's
  const made = source.slice(source.indexOf("function chartsDrawn("), source.indexOf("const endedFor"));
  const rollover = source.split("\n").filter((l) => l.includes("playoff misses couldn't be recorded"));
  assert.equal(rollover.length, 1);
  for (const l of [...notes, ...rollover, ...made.split("\n")]) assert.doesNotMatch(l, /label\(|\.user\b|\.name\b/);
});
