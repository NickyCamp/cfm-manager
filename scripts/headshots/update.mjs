// Refreshes src/lib/league/headshots.json from nflverse's players file
// (https://github.com/nflverse/nflverse-data, released as "players").
// Run: node scripts/headshots/update.mjs   (a weekly GitHub Action runs it too)
//
// Each row: [names, born, college, rookieYear, posGroup, img, lastName]
//   names   - every way the player's name is written (display, legal, football name), normalized
//   born    - "YYYY-MM-DD" or ""
//   img     - the part of the NFL.com image URL after /image/, minus the transform,
//             e.g. "upload/league/wdckwtob1lybvkmxnf7p" (see headshots.ts)
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { buildHeadshots } from "./build.mjs";

const SRC = "https://github.com/nflverse/nflverse-data/releases/download/players/players.csv";
const OUT = fileURLToPath(new URL("../../src/lib/league/headshots.json", import.meta.url));

const res = await fetch(SRC);
if (!res.ok) throw new Error(`nflverse players: HTTP ${res.status}`);
// a throw here ends the run with a non-zero exit and leaves the file as it was
const { rows, source } = buildHeadshots(await res.text(), JSON.parse(readFileSync(OUT, "utf8")).length);
writeFileSync(OUT, JSON.stringify(rows) + "\n");
console.log(`headshots.json: ${rows.length} players (of ${source} in nflverse)`);
