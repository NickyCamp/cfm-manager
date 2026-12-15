// Writes a league's cap projections, exactly as the site would show them right now, to a CSV so they can be
// frozen before anyone looks at Madden's screens. Read-only: it reads the league's public data and log and
// writes only to the path you give (keep it outside the repo). Run:
//   npx tsx scripts/cap-backtest/projections-csv.ts <slug> <out.csv>
// Columns: player, team, pos, contract length, years left, kind, old years inferred (and where from), this
// season's cap hit (Madden's own), one column per later season, projection source, whether it is flagged
// as an estimate, and the data's pulledAt time. Later seasons are blank once the contract has ended.
import { writeFileSync } from "node:fs";
import { contractInput, contractLayout, leagueCap } from "../../src/lib/league/cap";
import { projectPlayer } from "../../src/lib/league/projection";
import { attachScreens } from "../../src/lib/league/screens";
import { loadLeague } from "./lib";

const [slug, out] = process.argv.slice(2);
if (!slug || !out) { console.error("usage: projections-csv.ts <slug> <out.csv>"); process.exit(1); }

const q = (v: string | number) => { const s = String(v); return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };

(async () => {
  const { d } = await loadLeague(slug);
  attachScreens(d, slug);
  const Y = d.season.capYear ?? d.season.year, cap = leagueCap(d.teams);
  const abbr = new Map(d.teams.map((t) => [t.id, t.abbr]));
  const players = d.players
    .filter((p) => !p.gone && p.team > 0 && p.contract.length > 0 && p.contract.yearsLeft >= 1)
    .sort((a, b) => (abbr.get(a.team) || "").localeCompare(abbr.get(b.team) || "") || b.contract.capHit - a.contract.capHit);
  const span = Math.max(1, ...players.map((p) => p.contract.yearsLeft));
  const later = Array.from({ length: span - 1 }, (_, i) => Y + 1 + i);
  const head = ["player", "team", "pos", "contract length", "years left", "kind", "old years inferred", "old years from", `hit ${Y} (Madden)`, ...later.map((y) => `hit ${y}`), "source", "flagged est.", "pulledAt"];
  const lines = [head.map(q).join(",")];
  for (const p of players) {
    const pr = projectPlayer(p, Y, cap);
    const lay = contractLayout(contractInput(p, cap), Y);
    const row = [
      `${p.first} ${p.last}`, abbr.get(p.team) || "", p.pos, p.contract.length, p.contract.yearsLeft, lay.kind,
      lay.k, p.extension ? "log" : lay.k ? "export" : "",
      Math.round(pr.hits[Y] ?? p.contract.capHit),
      ...later.map((y) => (pr.hits[y] != null ? Math.round(pr.hits[y]) : "")),
      pr.source, pr.estimated ? "yes" : "", d.pulledAt,
    ];
    lines.push(row.map(q).join(","));
  }
  writeFileSync(out, lines.join("\n") + "\n");
  console.log(`${players.length} players, ${later.length} later seasons -> ${out} (pulled ${d.pulledAt})`);
})();
