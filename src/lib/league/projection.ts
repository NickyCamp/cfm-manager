// Server-side projection for a league player, best source first: the cap hits
// recorded off Madden's own cap screens when his deal is still the recorded one
// (screens.ts), his real contract when Madden still carries it
// (realContracts.ts), otherwise the formula (cap.ts). On top of any of them,
// a restructure the transaction log saw (history.ts).
import { CAP_GROWTH_PER_YEAR, contractInput, contractKind, MAX_BONUS_PRORATION_YEARS, projectContract } from "./cap";
import { realProjection, realVoidYears, type RealSource } from "./realContracts";
import { projectFromScreen } from "./screenLine";
import type { Player } from "./types";

/**
 * madden: recorded off Madden's cap screens. real*: his real NFL contract. formula: worked out from
 * the export. restructured: any of those with a logged restructure on top (see withRestructure).
 */
type ProjectionSource = RealSource | "madden" | "formula" | "restructured";

export type Projection = {
  hits: Record<number, number>; dead: Record<number, number>; source: ProjectionSource;
  /** The projection is the formula's guess at an extension (including one with a restructure on top). */
  estimated: boolean;
};


/** Where the seasons after this one come from, in words (the /player embed and the /cap player picture). */
export function projectionNote(pr: Projection): string {
  if (pr.source === "formula") return pr.estimated ? "Future years are an estimate of how Madden laid out his extension." : "Future years are projected from his deal.";
  if (pr.source === "restructured") return "Future years include his restructure.";
  return pr.source === "madden" ? "Future years are as shown on Madden's cap screens." : "Future years follow his real NFL contract.";
}

function plainProjection(p: Player, currentYear: number, cap?: number): Projection {
  const c = contractInput(p, cap);
  if (p.screen) {
    const sc = projectFromScreen(p.screen, c, currentYear);
    return { ...sc, source: "madden", estimated: false };
  }
  const name = { first: p.first, last: p.last, draftYear: p.draft?.year ?? null };
  const real = realProjection(name, c, currentYear);
  const dead = realVoidYears(name, c, currentYear);
  if (real) return { ...real, dead, estimated: false };
  return { hits: projectContract(c, currentYear), dead, source: "formula", estimated: contractKind(c, currentYear) !== "standard" && c.yearsLeft > 1 };
}

/**
 * hits: cap hit for each season he's under contract (this season is Madden's).
 * dead: void-year bonus still counting after the contract ends (not a roster spot).
 * cap: the league's cap in `currentYear` (leagueCap(d.teams)); it sets Madden's minimum salary, which lets the
 * formula read a plain deal's salary layout. Without it the formula falls back to the older line.
 */
export function projectPlayer(p: Player, currentYear: number, cap?: number): Projection {
  // A recording of his deal as it is now already has any restructure in it.
  const plain = plainProjection(p.screen?.on === "now" && p.restructure ? { ...p, restructure: undefined } : p, currentYear, cap);
  const pr = p.restructure && p.screen?.on !== "now" ? withRestructure(p, currentYear, plain, cap) : plain;
  return p.screen ? pr : withinContract(p, currentYear, pr);
}

/**
 * What a contract can still pay is its salary + bonus less this season's hit (a restructure moves money
 * between salary and bonus, it adds none). Real NFL deals, formula lines and restructures can overshoot that
 * when Madden's version of the deal is smaller than the real one; scale the later seasons (and void-year
 * charges) down to fit. Recordings are Madden's own numbers and are left alone.
 */
function withinContract(p: Player, currentYear: number, pr: Projection): Projection {
  const c = p.contract;
  const room = c.salary + c.bonus - c.capHit;
  if (c.yearsLeft < 2 || !(room > 0)) return pr;
  let later = 0;
  for (const [y, v] of Object.entries(pr.hits)) if (Number(y) > currentYear) later += v;
  for (const v of Object.values(pr.dead)) later += v;
  if (later <= room * 1.005 + 20_000) return pr;
  const f = room / later;
  const hits: Record<number, number> = {}, dead: Record<number, number> = {};
  for (const [y, v] of Object.entries(pr.hits)) hits[Number(y)] = Number(y) > currentYear ? v * f : v;
  for (const [y, v] of Object.entries(pr.dead)) dead[Number(y)] = v * f;
  return { ...pr, hits, dead };
}

/**
 * A restructure turns salary X into bonus. EA's totals then look like a deal
 * with a big, evenly spread bonus, which the formula can't tell apart, so with
 * the deal from before the restructure in the log, project that deal and move
 * the money: X leaves the season it was done in and comes back as X/n in each
 * of the next n-1 seasons, n = the seasons left in the 5-year bonus window,
 * at least 2. A final-year or already-voided deal spreads over what's left of a 5-season window, so the
 * rest lands in void years (a 3-year deal's final year: X/3 now and in each of 2 void years).
 * Checked on NCL's 2028 restructures: lands on Madden's 2028 cap hit to within
 * a few % whenever the old deal itself was projected well (Benford, Bernard,
 * Strange, Njoku, Diaby to 1%).
 */
function withRestructure(p: Player, currentYear: number, plain: Projection, cap?: number): Projection {
  const r = p.restructure!;
  const c = p.contract, b = r.before;
  const x = b.salary - c.salary;
  if (!(x > 0) || Math.abs(c.bonus - b.bonus - x) > Math.max(50_000, 0.02 * x)) return plain;
  const old = plainProjection({ ...p, contract: { ...b, releasePenalty: 0, releaseSavings: 0 }, yearsPro: p.yearsPro - (currentYear - r.fromYear) }, r.fromYear, cap ? cap - CAP_GROWTH_PER_YEAR * (currentYear - r.fromYear) : undefined);
  const leftAtR = c.yearsLeft + (currentYear - r.year);
  const hadVoid = Object.values(old.dead).some((v) => v > 0);
  const W = (hadVoid || leftAtR === 1) && c.length > 1 ? MAX_BONUS_PRORATION_YEARS : Math.min(c.length, MAX_BONUS_PRORATION_YEARS);
  const n = Math.max(2, W - (c.length - leftAtR));
  const end = currentYear + c.yearsLeft - 1;
  const hits: Record<number, number> = { [currentYear]: c.capHit };
  const dead: Record<number, number> = { ...old.dead };
  for (let y = currentYear + 1; y <= end; y++) {
    const base = old.hits[y] ?? plain.hits[y];
    if (base == null) continue;
    hits[y] = base + (y - r.year >= 1 && y - r.year < n ? x / n : 0);
  }
  for (let y = Math.max(end + 1, r.year + 1); y < r.year + n; y++) dead[y] = (dead[y] || 0) + x / n;
  return { hits, dead, source: "restructured", estimated: old.estimated === true };
}
