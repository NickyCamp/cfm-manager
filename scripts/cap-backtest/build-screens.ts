// Builds a compact cap-screen file from a read of Madden's cap screens (one recorded season of
// year-by-year cap hits for every contract in a league). Usage:
//   npx tsx scripts/cap-backtest/build-screens.ts <video_contracts.json> <out.json>
// e.g. out = src/lib/league/cap-screens/ncl-2027.json, then register the file under its league slug in
// src/lib/league/screens.ts. A later video is just another file. Each input row needs: name, years
// ({ "2027": hit, ... }) and snapshot { contract_length, contract_years_left, contract_salary,
// contract_bonus, calendar_year }. Rows with less than two years left are dropped unless they have void
// hits after the deal ends (a final-year deal's void years still charge), money is kept to $10K like
// Madden's screens. penalty (dead if cut) is kept when present: the backtest uses it to rebuild what the
// export showed at the time.
import { readFileSync, writeFileSync } from "node:fs";

const [src, out] = process.argv.slice(2);
if (!src || !out) { console.error("usage: build-screens.ts <video_contracts.json> <out.json>"); process.exit(1); }

type Row = { name: string; penalty?: number | null; years: Record<string, number>; snapshot: { contract_length: number; contract_years_left: number; contract_salary: number; contract_bonus: number; calendar_year: number } };
const rows = JSON.parse(readFileSync(src, "utf8")) as Row[];
const year = rows[0].snapshot.calendar_year;
const unit = 10_000;
const u = (n: number) => Math.round(n / unit);
const voidAfterEnd = (r: Row) => Object.entries(r.years).some(([y, v]) => Number(y) > year + r.snapshot.contract_years_left - 1 && v > 0);
const kept = rows
  .filter((r) => r.snapshot.calendar_year === year && ((r.snapshot.contract_years_left >= 2 && r.snapshot.contract_length >= 2) || (r.snapshot.contract_years_left >= 1 && voidAfterEnd(r))))
  .map((r) => {
    const s = r.snapshot;
    const hits = Array.from({ length: 5 }, (_, i) => u(r.years[String(year + i)] || 0));
    const row = [r.name, s.contract_length, s.contract_years_left, u(s.contract_salary), u(s.contract_bonus), hits];
    // Madden's dead-if-cut, when the screen showed it (only the backtest uses it)
    return Number.isFinite(r.penalty) && (r.penalty as number) > 0 ? [...row, u(r.penalty as number)] : row;
  });
writeFileSync(out, JSON.stringify({ year, unit, rows: kept }));
console.log(`${kept.length} of ${rows.length} contracts kept -> ${out}`);
