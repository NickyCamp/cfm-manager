// Read-only sanity checks of the cap formula on one league, for leagues with no recorded cap screens.
// Nothing here is compared with Madden's future numbers (there are none); it checks what can be checked:
//   - integrity: every contracted season has a finite, non-negative hit, and no player's projected hits add up
//     to more than his contract's salary + bonus;
//   - for each deal the formula reads as an extension (old years kept inside it): does that layout reproduce
//     EA's own releasePenalty (dead if cut), and did the layout's line come out (or fall back to the plain formula);
//   - where the league's own log saw the extension: how its k compares with the k inferred from the export alone.
// Run: npx tsx scripts/cap-backtest/league-check.ts <slug>
import { bonusLeft, contractInput, contractLayout, leagueCap, projectExtension } from "../../src/lib/league/cap";
import { projectPlayer } from "../../src/lib/league/projection";
import { attachScreens } from "../../src/lib/league/screens";
import { fmt, loadLeague, pct } from "./lib";

const slug = process.argv[2];
if (!slug) { console.error("usage: league-check.ts <slug>"); process.exit(1); }

(async () => {
  const { d } = await loadLeague(slug);
  attachScreens(d, slug);
  const Y = d.season.capYear ?? d.season.year, cap = leagueCap(d.teams);
  const live = d.players.filter((p) => !p.gone && p.team > 0 && p.contract.yearsLeft >= 1 && p.contract.length > 0);
  console.log(`${slug}: ${live.length} contracted players, cap season ${Y}, pulled ${d.pulledAt}`);

  // ---- integrity ----
  const bad: string[] = [];
  const bySource = new Map<string, number>();
  let estimated = 0;
  for (const p of live) {
    const pr = projectPlayer(p, Y, cap), c = p.contract;
    bySource.set(pr.source, (bySource.get(pr.source) || 0) + 1);
    if (pr.estimated) estimated++;
    let total = 0;
    for (let m = 0; m < c.yearsLeft; m++) {
      const v = pr.hits[Y + m];
      if (v == null || !Number.isFinite(v) || v < 0) bad.push(`${p.first} ${p.last}: ${Y + m} hit is ${v}`);
      else total += v;
    }
    for (const [y, v] of Object.entries(pr.dead)) if (!Number.isFinite(v) || v < 0) bad.push(`${p.first} ${p.last}: ${y} dead money is ${v}`);
    const room = c.salary + c.bonus;
    if (total > room * 1.005 + 20_000 && c.yearsLeft > 1) bad.push(`${p.first} ${p.last}: projected ${fmt(total)} over ${c.yearsLeft} seasons > salary + bonus ${fmt(room)}`);
  }
  console.log(`\nprojection source: ${[...bySource].map(([k, v]) => `${k} ${v}`).join(", ")};  flagged est.: ${estimated}`);
  console.log(`integrity problems (missing/negative/NaN hit, or more than the contract holds): ${bad.length}`);
  bad.slice(0, 20).forEach((l) => console.log("  " + l));

  // ---- extension layouts, from the export alone ----
  let ext = 0, explained = 0, over = 0, under = 0, built = 0, fell = 0;
  const errs: number[] = [];
  let logged = 0, same = 0, exportSaysPlain = 0;
  const byGroup = new Map<string, { n: number; same: number }>();
  const diffs: string[] = [];
  for (const p of live) {
    const c = contractInput({ ...p, extension: undefined }, cap);
    const lay = contractLayout(c, Y);
    const L = Math.floor(c.length), el = L - c.yearsLeft;
    if (p.extension) {
      // a deal signed this season shows the old deal's cap hit and a plain-looking penalty: little to read k from
      const grp = el === 0 ? "signed this season" : "signed earlier";
      const g = byGroup.get(grp) || byGroup.set(grp, { n: 0, same: 0 }).get(grp)!;
      g.n++; logged++;
      if (lay.k === p.extension.k) { same++; g.same++; }
      else { if (lay.k === 0) exportSaysPlain++; if (diffs.length < 15) diffs.push(`${p.first} ${p.last} L${L}/${c.yearsLeft}: log k=${p.extension.k}, export k=${lay.k} (${lay.kind})`); }
    }
    if (lay.k < 1 || c.yearsLeft < 2) continue;
    ext++;
    const tol = Math.max(80_000, 0.02 * c.bonus);
    const pred = bonusLeft(c, L, lay.k, el), e = (c.releasePenalty ?? 0) - pred;
    errs.push(Math.abs(e) / Math.max(1, c.bonus));
    if (Math.abs(e) <= tol) explained++; else if (e > 0) over++; else under++;
    if (projectExtension(c, Y, lay.k)) built++; else fell++;
  }
  errs.sort((a, b) => a - b);
  console.log(`\nextension layouts read from the export (k >= 1): ${ext}`);
  if (ext) {
    console.log(`  penalty reproduced within 2% of the bonus: ${explained} (${pct(explained / ext)}); penalty above the layout's (guaranteed salary on top): ${over}; below: ${under}`);
    console.log(`  |penalty miss| / bonus: median ${pct(errs[errs.length >> 1])}, 90th percentile ${pct(errs[Math.floor(errs.length * 0.9)])}`);
    console.log(`  layout's line came out and fits the contract total: ${built}; fell back to the plain formula (old years would cost nothing): ${fell}`);
  }
  console.log(`\nk from the league's own log vs k read from the export alone: ${logged} players with a logged extension`);
  if (logged) {
    console.log(`  same k: ${same} (${pct(same / logged)}); export read him as a plain deal: ${exportSaysPlain}`);
    for (const [g, v] of byGroup) console.log(`  ${g}: ${v.n}, same k ${v.same} (${pct(v.same / v.n)})`);
    diffs.forEach((l) => console.log("  " + l));
  }
})();
