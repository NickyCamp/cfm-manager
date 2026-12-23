// Cap projection backtest (2026-12-09). For every player whose contract hasn't changed since a
// snapshot the transaction log took in an earlier season, project that snapshot forward with the
// site's own projection and compare it with the cap hit Madden shows now. Prints accuracy per
// league and the biggest misses. Run: npx tsx scripts/cap-backtest/run.ts ncl eml27
import { gunzipSync } from "zlib";
import { CAP_GROWTH_PER_YEAR, contractKind, leagueCap, projectContract, type ContractLike } from "../../src/lib/league/cap";
import { realProjection } from "../../src/lib/league/realContracts";
import type { LeagueData } from "../../src/lib/league/types";
import { extensionInfo, type LeagueHistory, type TxEvent } from "../../src/lib/league/history";

const BASE = (process.env.SUPABASE_URL || "https://kdidrydhstmrdaulbbev.supabase.co") + "/storage/v1/object/public/league-data";
async function get<T>(slug: string, file: string): Promise<T> {
  const r = await fetch(`${BASE}/${slug}/${file}`);
  if (!r.ok) throw new Error(`${slug}/${file}: ${r.status}`);
  const b = Buffer.from(await r.arrayBuffer());
  return JSON.parse((b[0] === 0x1f && b[1] === 0x8b ? gunzipSync(b) : b).toString("utf8")) as T;
}
const fmt = (n: number) => `$${(n / 1e6).toFixed(2)}M`;

async function run(slug: string) {
  const [d, h] = await Promise.all([get<LeagueData>(slug, "data.json.gz"), get<LeagueHistory>(slug, "history.json.gz")]);
  const now = d.season.capYear ?? d.season.year, capNow = leagueCap(d.teams);
  const byP = new Map<number, TxEvent[]>();
  for (const e of h.events) if (e.p && e.after && e.caps) (byP.get(e.p) || byP.set(e.p, []).get(e.p)!).push(e);
  type Row = { name: string; pos: string; kind: string; src: string; from: number; proj: number; actual: number; err: number; c: string };
  const rows: Row[] = [];
  let skipped = 0;
  for (const p of d.players) {
    if (p.gone || !p.team || p.ps || !p.contract || p.contract.yearsLeft <= 0) continue;
    const evs = (byP.get(p.id) || []).filter((e) => e.kind !== "rating" && e.kind !== "dev" && e.kind !== "position");
    if (!evs.length) continue;
    const last = evs[evs.length - 1];
    const y0 = last.caps![1];
    if (y0 >= now) { skipped++; continue; } // contract changed this season: nothing to backtest
    if (evs.some((e) => e.kind === "restructured")) { skipped++; continue; }
    const [L, left, sal, bon, hit] = last.after!;
    const k = now - y0;
    // Same deal? length and totals unchanged, years left counted down by the seasons in between.
    if (L !== p.contract.length || left - k !== p.contract.yearsLeft || Math.abs(sal - p.contract.salary) > 10_000 || Math.abs(bon - p.contract.bonus) > 10_000) { skipped++; continue; }
    // the log's own k for an extension (old years inside the deal) and the old hit, as the site uses them
    const info = extensionInfo(last);
    const c: ContractLike = { length: L, yearsLeft: left, salary: sal, bonus: bon, capHit: hit, rookieYear: p.draft?.ea ?? p.draft?.year, yearsPro: Math.max(0, p.yearsPro - k), cap: capNow - CAP_GROWTH_PER_YEAR * k, ...(info ? { ext: info } : {}) };
    const real = realProjection({ first: p.first, last: p.last, draftYear: p.draft?.year ?? null }, c, y0);
    const proj = (real ? real.hits : projectContract(c, y0))[now];
    if (proj == null) { skipped++; continue; }
    const actual = p.contract.capHit;
    rows.push({ name: `${p.first} ${p.last}`, pos: p.pos, kind: contractKind(c, y0), src: real ? real.source : "formula", from: y0, proj, actual, err: actual ? (proj - actual) / actual : 0, c: `then L${L}/left${left} sal ${fmt(sal)} bon ${fmt(bon)} hit ${fmt(hit)} yrsPro ${c.yearsPro} rookie ${c.rookieYear}; now left${p.contract.yearsLeft} pen ${fmt(p.contract.releasePenalty)} | proj ${JSON.stringify(Object.fromEntries(Object.entries(real ? real.hits : projectContract(c, y0)).map(([y, v]) => [y, Math.round(v / 1e4) / 100])))}` });
  }
  const abs = rows.map((r) => Math.abs(r.err)).sort((a, b) => a - b);
  const q = (x: number) => abs.length ? (abs[Math.min(abs.length - 1, Math.floor(abs.length * x))] * 100).toFixed(1) + "%" : "-";
  const within = (t: number) => abs.length ? ((abs.filter((e) => e <= t).length / abs.length) * 100).toFixed(0) + "%" : "-";
  console.log(`\n=== ${slug}: ${now} cap hits vs projections from earlier seasons ===`);
  console.log(`players checked: ${rows.length}  (skipped ${skipped}: new/changed/restructured deals)`);
  console.log(`within 1%: ${within(0.01)}  within 2%: ${within(0.02)}  within 5%: ${within(0.05)}  median miss: ${q(0.5)}  90th pct: ${q(0.9)}`);
  const groups = new Map<string, number[]>();
  for (const r of rows) for (const key of [`kind:${r.kind}`, `source:${r.src}`]) (groups.get(key) || groups.set(key, []).get(key)!).push(Math.abs(r.err));
  for (const [key, v] of [...groups].sort()) {
    v.sort((a, b) => a - b);
    console.log(`  ${key.padEnd(30)} n=${String(v.length).padStart(4)}  within 2%: ${((v.filter((e) => e <= 0.02).length / v.length) * 100).toFixed(0).padStart(3)}%  median ${(v[Math.floor(v.length / 2)] * 100).toFixed(1)}%`);
  }
  console.log("biggest misses:");
  for (const r of [...rows].sort((a, b) => Math.abs(b.err) - Math.abs(a.err)).slice(0, 12))
    console.log(`  ${(r.err * 100).toFixed(1).padStart(6)}%  ${r.name} ${r.pos}  projected ${fmt(r.proj)} vs Madden ${fmt(r.actual)}  (${r.kind}, ${r.src}, from ${r.from})\n           ${r.c}`);
}

(async () => { for (const s of process.argv.slice(2).length ? process.argv.slice(2) : ["ncl", "eml27"]) await run(s).catch((e) => { process.exitCode = 1; console.log(s, "failed:", (e as Error).message); }); })();
