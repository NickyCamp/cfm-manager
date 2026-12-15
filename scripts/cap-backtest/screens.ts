// Scores the cap formula against Madden's own cap screens (src/lib/league/cap-screens/). The formula
// is scored ALONE: recordings are switched off, so this says how well a league without recordings
// would be projected. Real NFL contracts stay on, as on the site. Run:
//   npx tsx scripts/cap-backtest/screens.ts [slug=ncl]
//
// Two views, both $-weighted miss of projected vs recorded cap hits (seasons the deal still runs):
//   1. today's contracts (what EA's export says now) vs the recorded later seasons;
//   2. the recorded season's own snapshot (its cap hit known, as when the screens were read) vs the later seasons.
// Each is scored from the export only (no log), and with the league's own log where it saw the deal.
// Then the extension rule's two fitted constants (cap.ts _setRaiseModel) are fitted by 5-fold
// cross-validation by player, so the table says what they would do on players they weren't fitted on.
import { _setRaiseModel, CAP_GROWTH_PER_YEAR, contractLayout, contractInput, leagueCap, legacyKind, RAISE_DEFAULT } from "../../src/lib/league/cap";
import { projectPlayer } from "../../src/lib/league/projection";
import { attachScreens } from "../../src/lib/league/screens";
import type { Contract, LeagueData, Player } from "../../src/lib/league/types";
import { loadLeague, pct, stats, type Miss } from "./lib";

type Row = Miss & { id: number; view: 1 | 2; src: string; legacy: string; layout: string; y: number; pen: boolean };

const slug = process.argv[2] || "ncl";

/** The player as the formula alone would see him: no recording, no restructure, the log only when asked. */
function bare(p: Player, log: boolean): Player {
  const q: Player = { ...p, screen: undefined, restructure: undefined };
  if (!log) q.extension = undefined;
  return q;
}

/** Players with a recording, in the two views. */
function cases(d: LeagueData, log: boolean) {
  const cy = d.season.capYear ?? d.season.year, capNow = leagueCap(d.teams);
  // The league's cap in a past season, as the site works it out when it has no better number: this season's less the baseline growth.
  const capIn = (y: number) => capNow - CAP_GROWTH_PER_YEAR * (cy - y);
  const out: { id: number; view: 1 | 2; p: Player; Y: number; cap: number; truth: Record<number, number> }[] = [];
  for (const p of d.players) {
    const s = p.screen;
    if (!s) continue;
    const lastYear = s.year + s.hits.length - 1;
    const truthOf = (from: number, last: number) => {
      const t: Record<number, number> = {};
      for (let y = from; y <= Math.min(last, lastYear); y++) if (s.hits[y - s.year] > 0) t[y] = s.hits[y - s.year];
      return t;
    };
    if (s.on === "now") {
      out.push({ id: p.id, view: 1, p: bare(p, log), Y: cy, cap: capNow, truth: truthOf(cy + 1, cy + p.contract.yearsLeft - 1) });
    }
    // The snapshot: the deal as recorded, its first season's hit known.
    const d0 = s.deal, el = cy - s.year;
    const c: Contract = {
      length: d0.length, yearsLeft: d0.yearsLeft, salary: d0.salary, bonus: d0.bonus, capHit: s.hits[0],
      releasePenalty: (d0.penalty ?? undefined) as number, releaseSavings: 0,
    };
    const q = { ...bare(p, false), contract: c, yearsPro: Math.max(0, p.yearsPro - el), extension: undefined };
    out.push({ id: p.id, view: 2, p: q, Y: s.year, cap: capIn(s.year), truth: truthOf(s.year + 1, s.year + d0.yearsLeft - 1) });
  }
  return out;
}

function score(cs: ReturnType<typeof cases>): Row[] {
  const rows: Row[] = [];
  for (const c of cs) {
    const pr = projectPlayer(c.p, c.Y, c.cap);
    const ci = contractInput(c.p, c.cap);
    const lay = contractLayout(ci, c.Y);
    for (const [ys, a] of Object.entries(c.truth)) {
      const y = Number(ys);
      rows.push({
        id: c.id, view: c.view, p: pr.hits[y] ?? 0, a, y,
        src: pr.source,
        legacy: legacyKind(ci, c.Y), layout: lay.k >= 1 ? `${lay.kind}` : "standard",
        pen: ci.releasePenalty != null,
      });
    }
  }
  return rows;
}

function table(title: string, rows: Row[], key: (r: Row) => string) {
  const g = new Map<string, Row[]>();
  for (const r of rows) (g.get(key(r)) || g.set(key(r), []).get(key(r))!).push(r);
  console.log(`  ${title}`);
  for (const k of [...g.keys()].sort()) {
    const s = stats(g.get(k)!);
    console.log(`    ${k.padEnd(34)} n=${String(s.n).padStart(4)}  $miss ${pct(s.miss).padStart(6)}  bias ${pct(s.bias).padStart(6)}  median ${pct(s.median).padStart(5)}`);
  }
}

function report(name: string, rows: Row[]) {
  console.log(`\n== ${name} ==`);
  const show = (title: string, r: Row[]) => {
    const s = stats(r);
    console.log(`\n ${title}: n=${s.n}  overall $miss ${pct(s.miss)}  bias ${pct(s.bias)}`);
    table("by source, formula split by the old labels (comparable with the 2026-12-14 baseline)", r, (x) => `${x.src}${x.src === "formula" ? "/" + x.legacy : ""}`);
    table("formula rows by the layout the new rule read", r.filter((x) => x.src === "formula"), (x) => x.layout);
  };
  show("view 1 (today's contracts vs recorded later seasons)", rows.filter((x) => x.view === 1));
  // The screens only show dead-if-cut for some contracts; without it the snapshot has less to read an extension from.
  show("view 2a (recorded-season snapshot, dead-if-cut on the screen)", rows.filter((x) => x.view === 2 && x.pen));
  show("view 2b (recorded-season snapshot, no dead-if-cut)", rows.filter((x) => x.view === 2 && !x.pen));
}

// ---- 5-fold cross-validation of the raise constants ----
const GRID_A = [0, 0.04, 0.08, 0.12, 0.16, 0.2, 0.24];
const GRID_B = [0, 0.3, 0.6, 0.9, 1.2, 1.5, 1.8];

function crossValidate(cs: ReturnType<typeof cases>) {
  // only players the extension rule projects (the constants don't touch the rest)
  const ext = cs.filter((c) => {
    const ci = contractInput(c.p, c.cap);
    return ci.yearsLeft > 1 && contractLayout(ci, c.Y).k >= 1 && projectPlayer(c.p, c.Y, c.cap).source === "formula";
  });
  const fold = (id: number) => Math.abs(Math.floor(Math.sin(id) * 1e6)) % 5; // by player: both views of a player share a fold
  const err = (set: typeof ext, a: number, b: number) => {
    _setRaiseModel(a, b);
    let e = 0, t = 0;
    for (const c of set) { const h = projectPlayer(c.p, c.Y, c.cap).hits; for (const [ys, v] of Object.entries(c.truth)) { e += Math.abs((h[Number(ys)] ?? 0) - v); t += v; } }
    return { e, t };
  };
  const best = (set: typeof ext) => {
    let b0 = { a: 0, b: 0, m: Infinity };
    for (const a of GRID_A) for (const b of GRID_B) { const { e, t } = err(set, a, b); if (e / t < b0.m) b0 = { a, b, m: e / t }; }
    return b0;
  };
  const all = best(ext);
  console.log(`\n== raise constants: rho(N) = a + b/N, a deal's yearly salary raise as a share of its average salary ==`);
  console.log(`extension rows: ${ext.length} player-views.  fitted on everything: a=${all.a} b=${all.b}  (in-sample $miss ${pct(all.m)})`);
  let ce = 0, ct = 0;
  for (let f = 0; f < 5; f++) {
    const train = ext.filter((c) => fold(c.id) !== f), test = ext.filter((c) => fold(c.id) === f);
    const b = best(train);
    const { e, t } = err(test, b.a, b.b);
    ce += e; ct += t;
    console.log(`  fold ${f}: a=${b.a} b=${b.b}  train ${pct(b.m)}  held-out ${pct(e / t)} (${test.length} player-views)`);
  }
  console.log(`cross-validated $miss on held-out players: ${pct(ce / ct)}   (in-sample ${pct(all.m)})`);
  const cur = err(ext, RAISE_DEFAULT.a, RAISE_DEFAULT.b);
  console.log(`constants shipped in cap.ts (a=${RAISE_DEFAULT.a} b=${RAISE_DEFAULT.b}): $miss ${pct(cur.e / cur.t)} on the same rows`);
  _setRaiseModel(RAISE_DEFAULT.a, RAISE_DEFAULT.b);
}

(async () => {
  const { d } = await loadLeague(slug);
  attachScreens(d, slug);
  const matched = d.players.filter((p) => p.screen).length;
  console.log(`${slug}: ${matched} players matched to recorded cap screens (of ${d.players.filter((p) => !p.gone).length}); pulled ${d.pulledAt}`);
  console.log(`${d.players.filter((p) => p.screen && p.extension).length} of them also have an extension the league's own log saw (the log only helps those)`);
  report("formula alone, export fields only (no log)", score(cases(d, false)));
  report("formula alone, with the league's own log where it saw the deal", score(cases(d, true)));
  crossValidate(cases(d, false));
})();
