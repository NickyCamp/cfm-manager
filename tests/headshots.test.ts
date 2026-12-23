// The weekly headshots refresh refuses a download that isn't whole, so it can't empty the committed file.
import { test } from "node:test";
import assert from "node:assert/strict";
import { buildHeadshots, COLUMNS, MIN_PLAYERS } from "../scripts/headshots/build.mjs";

function csv(rows: number, columns: string[] = COLUMNS) {
  const line = (i: number) => columns.map((c) => c === "last_season" ? "2026"
    : c === "headshot" ? `https://static.www.nfl.com/image/upload/f_auto/league/p${i}`
      : c === "display_name" ? `"Player, ""No"" ${i}"` : c === "last_name" ? "Player" : "").join(",");
  return [columns.join(","), ...Array.from({ length: rows }, (_, i) => line(i))].join("\n") + "\n";
}

test("a whole file is built", () => {
  const r = buildHeadshots(csv(MIN_PLAYERS), MIN_PLAYERS);
  assert.equal(r.rows.length, MIN_PLAYERS);
  assert.equal(r.source, MIN_PLAYERS);
});

test("an empty download, a web page or too few rows throws", () => {
  for (const bad of ["", "<html>Not Found</html>\n", csv(0), csv(MIN_PLAYERS - 1)]) {
    assert.throws(() => buildHeadshots(bad, 0), /nflverse players: (missing column|only)/);
  }
});

test("under 80% of the current file's rows throws, 80% passes", () => {
  assert.throws(() => buildHeadshots(csv(3999), 5000), /need 4000, the file has 5000/);
  assert.equal(buildHeadshots(csv(4000), 5000).rows.length, 4000);
});

test("a missing column throws, naming it", () => {
  for (const gone of ["headshot", "last_season", "birth_date"]) {
    assert.throws(() => buildHeadshots(csv(MIN_PLAYERS, COLUMNS.filter((c: string) => c !== gone)), 0), new RegExp(`missing column\\(s\\) ${gone}`));
  }
});
