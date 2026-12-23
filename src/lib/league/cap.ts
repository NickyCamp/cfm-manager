// Contract and cap projection math. Pure, no Node APIs: used on the server
// (team cap tabs, player pages) and in the browser (contract tool).
//
// How Madden structures a contract, worked out (2026-10-28) by comparing EA's
// contract fields with the real year-by-year cap hits Nick read off Madden's
// cap screens for all 32 NCL teams (1,679 contracts, 2,487 future seasons):
//
//  1. SALARY rises by the same dollar amount every year (a straight line).
//     Not a back-loaded curve. 6+ year deals alternate bigger/smaller raises
//     around that line.
//  2. BONUS is spread evenly over min(length + void years, 5) years. Madden's
//     "dead if cut" (capReleasePenalty) is exactly the bonus not yet charged
//     (including this season's share), plus any guaranteed salary.
//  3. THIS SEASON is exact in EA's data (capHit), so this season's salary is
//     capHit minus this season's bonus share. Projections run a line through
//     that known salary, sized so the whole contract adds up to its total
//     salary. That alone took the typical miss from ~9% to under 1%.
//  4. EXTENSIONS (checked 2026-12-14 against NCL's 2027 cap screens, read off Madden): a contract of
//     length L covers k years of the old deal plus N = L - k new years. The old years keep their old cap
//     hits, and those FULL hits count inside EA's salary total. The new deal is its own straight salary
//     line over N years, and EA's whole bonus is spread over min(N, 5) years starting in the first NEW
//     year. So dead-if-cut (the bonus not yet charged) says where the new years start: the whole bonus
//     is still uncharged until then. contractLayout reads k from that (or from the league's own log of
//     the extension, which carries it), projectExtension lays the line out. New years rise by a share of
//     their average salary, rho(N) (RAISE_DEFAULT, fitted and cross-validated by screens.ts). A cap hit
//     under one new-bonus share means this season is still an old year.
//  5. GUARANTEED DEALS: when dead-if-cut covers all remaining salary,
//     (dead money - remaining bonus) is the salary still to be paid; that
//     fixes the line (a penalty far above any bonus layout is read this way, not as old years).
//  6. The rookie blend below targets EA rookieYear == currentYear - elapsed,
//     i.e. players in their second season on a deal (EA's rookieYear is the
//     draft year + 1). Fit that way; "fixing" the offset tested worse.
//  7. PLAIN DEALS (2026-12-15, NCL's 2028 screens): a new N-year deal pays year i  m + u * LEVELS[N][i], a
//     staircase (not a line), m = the league minimum for his experience when he signed (a share of the league
//     cap, so it needs ContractLike.cap). This season's salary and the total solve (m, u); when m lands on
//     the minimum the deal is plain and the staircase is used (plainLine). Otherwise the rules above apply.
//
// Madden's save stores each contract as per-year salary and bonus arrays plus
// a SalaryDistribution (BackLoaded, FrontLoaded, Flat, BellCurve, Custom) and
// void/guaranteed year counts (madden-franchise schema). EA's export only has
// totals, so the formula can't see the distribution; real NFL contracts
// (realContracts.ts) cover players still on the deal the franchise imported.
//
// Accuracy vs Madden's cap screens with both (2026-10-28): dollar-weighted miss
// 9.8% (formula alone was 15%), 68% of future seasons within 2%.
// 2026-12-14 (screens.ts, NCL 2029-31, real contracts on, no recordings): 6.5% overall; plain deals 2.9%,
// extensions 11.5% (was 23%). Players on a recorded deal use the recording itself (screens.ts), so
// the formula only matters for deals nobody recorded, and for leagues that have no recording at all.
// Research scripts lived in the session sandbox (capfit/); see the project notes.

export const MAX_BONUS_PRORATION_YEARS = 5;

/** Baseline league cap growth per season (Nick, 2026-10-27). */
export const CAP_GROWTH_PER_YEAR = 15_000_000;

/**
 * League caps Madden has already set for a coming season, by league slug and
 * season. Madden shows next season's cap during the offseason, before EA's
 * export reaches that season; once it does, the teams' own cap takes over.
 */
export const KNOWN_LEAGUE_CAPS: Record<string, Record<number, number>> = {
  // e.g. ncl: { 2028: 350_000_000 }. NCL's 2028 cap ($349.51M) came straight from EA once
  // contracts rolled over (season.capYear), so it no longer needs an entry here.
};

/**
 * League cap for a season: this season's from Madden, a known cap when Madden
 * has set one, otherwise the latest known cap grown by the baseline each year.
 */
export function projectedLeagueCap(currentCap: number, currentYear: number, year: number, known: Record<number, number> = {}) {
  if (year <= currentYear) return currentCap;
  if (known[year] != null) return known[year];
  let fromYear = currentYear, fromCap = currentCap;
  for (const [y, cap] of Object.entries(known)) {
    const ky = Number(y);
    if (ky > fromYear && ky < year) { fromYear = ky; fromCap = cap; }
  }
  return fromCap > 0 ? fromCap + CAP_GROWTH_PER_YEAR * (year - fromYear) : 0; // no cap to grow from: unknown
}

/** True when a season's league cap is a real number rather than a projection. */
export function isCapSet(currentYear: number, year: number, known: Record<number, number> = {}) {
  return year <= currentYear || known[year] != null;
}

// Yearly raise of a new Madden deal by length: raise = a * avgSalary + c.
// Fit on 2026-27 in-franchise signings and extensions.
const RAISE_FIT: Record<number, [number, number]> = {
  2: [0.5801, -352_500],
  3: [0.6136, -662_900],
  4: [0.3593, -387_300],
  5: [0.3065, -395_100],
  6: [0.3065, -395_100],
  7: [0.2593, -460_900],
};
export function yearlyRaise(length: number, avgSalary: number) {
  if (length <= 1) return 0;
  const [a, c] = RAISE_FIT[length] ?? [0.2, 0];
  return Math.max(0.05 * avgSalary, a * avgSalary + c);
}

/** Salary by year for a new deal: a straight line around the average. */
export function salarySchedule(totalSalary: number, length: number): number[] {
  if (length <= 1) return [totalSalary];
  const avg = totalSalary / length;
  const d = yearlyRaise(length, avg);
  const s0 = avg - (d * (length - 1)) / 2;
  return Array.from({ length }, (_, i) => Math.max(0, s0 + d * i));
}

export type OfferInput = {
  startYear: number;
  length: number;
  yearlySalary: number;     // average base salary per year
  totalBonus: number;
  voidYears?: number;
  guaranteedYears?: number; // base salary years that also become dead money if cut
};

export type OfferRow = {
  year: number; isVoid: boolean; baseSalary: number; bonus: number; capHit: number;
  deadIfCutAfter: number;   // dead money if released after this season
};

export function calculateOffer(input: OfferInput) {
  const length = Math.max(1, Math.floor(input.length) || 1);
  const voidYears = Math.max(0, Math.floor(input.voidYears || 0));
  const gtd = Math.min(length, Math.max(0, Math.floor(input.guaranteedYears || 0)));
  const yearlySalary = Math.max(0, input.yearlySalary || 0);
  const totalBonus = Math.max(0, input.totalBonus || 0);

  const span = length + voidYears;
  const prorationYears = Math.min(span, MAX_BONUS_PRORATION_YEARS);
  const perYearBonus = prorationYears ? totalBonus / prorationYears : 0;
  const totalSalary = length * yearlySalary;
  const apy = (totalSalary + totalBonus) / length;
  const salaries = salarySchedule(totalSalary, length);

  const rows: OfferRow[] = [];
  for (let i = 0; i < span; i++) {
    const isVoid = i >= length;
    const baseSalary = isVoid ? 0 : salaries[i];
    const bonus = i < prorationYears ? perYearBonus : 0;
    rows.push({ year: input.startYear + i, isVoid, baseSalary, bonus, capHit: baseSalary + bonus, deadIfCutAfter: 0 });
  }
  for (let i = 0; i < rows.length; i++) {
    let dead = 0;
    for (let j = i + 1; j < rows.length; j++) {
      dead += rows[j].bonus;
      if (!rows[j].isVoid && j < gtd) dead += rows[j].baseSalary;
    }
    rows[i].deadIfCutAfter = dead;
  }
  return { rows, totalValue: totalSalary + totalBonus, apy, prorationYears };
}

export type ContractLike = {
  length: number; yearsLeft: number; salary: number; bonus: number; capHit: number;
  releasePenalty?: number; // Madden's dead-if-cut; improves extension handling
  rookieYear?: number;     // first NFL season
  yearsPro?: number;
  /**
   * What the league's own transaction log saw when this deal was signed as an extension (history.ts):
   * k = years of the old deal that were still to run (they keep their old cap hits inside this deal),
   * first = the old deal's cap hit in the signing season. Optional: without it k is inferred from the export.
   */
  ext?: { k: number; first?: number };
  /** The league's salary cap this season (it sets Madden's minimum salary, which plainLine needs); optional. */
  cap?: number;
};

let GTD_SHARE = 0.5;
export function _setGtdShare(v: number) { GTD_SHARE = v; } // research hook

export type ContractKind = "standard" | "extension-pending" | "extension-guaranteed" | "extension";

/** The contract kind before 2026-12-14 (guessed from the export alone, k from years pro); the backtest's baseline labels. */
export function legacyKind(c: ContractLike, currentYear: number): ContractKind {
  const L = Math.floor(c.length), el = L - c.yearsLeft;
  const P = Math.min(L, MAX_BONUS_PRORATION_YEARS);
  const B = P ? c.bonus / P : 0;
  if (el === 0 && c.bonus > 0 && L >= 2 && c.capHit < 0.9 * B) return "extension-pending";
  // A new Madden deal starts below its average salary and rises. If this
  // season's salary (cap hit minus a bonus share) is above the average, this
  // season is still the old deal's: an extension signed during the season.
  const rookieDeal = c.rookieYear != null && c.rookieYear - 1 === currentYear - el && (c.yearsPro ?? 99) <= 3;
  const avg = L ? c.salary / L : 0;
  if (el === 0 && L >= 3 && !rookieDeal && avg > 0 && (c.capHit - B) / avg > 1.05 && c.salary > c.capHit) return "extension-pending";
  const pen = c.releasePenalty ?? 0;
  const excess = pen - B * Math.max(0, P - el);
  if (c.releasePenalty != null && excess > Math.max(80_000, 0.01 * c.bonus)) {
    const sNow = c.capHit - (el < P ? B : 0);
    // Guaranteed salary still owed should be about the deal's remaining share of
    // its salary; much less means the bonus just started late (an extension
    // signed last season), not a guarantee.
    const owedShare = (c.salary * c.yearsLeft) / L;
    return excess >= 0.95 * sNow * c.yearsLeft && excess >= GTD_SHARE * owedShare ? "extension-guaranteed" : "extension";
  }
  return "standard";
}

/**
 * Cap hit by year for a contract already signed: this season is Madden's own
 * number; later seasons are projected (see the rules at the top of the file).
 */
function projectLegacy(c: ContractLike, currentYear: number): Record<number, number> {
  const out: Record<number, number> = {};
  const L = Math.floor(c.length), rem = c.yearsLeft, el = L - rem;
  if (rem <= 0) return out;
  out[currentYear] = c.capHit;
  if (L > 0 && rem > 1 && c.salary + c.bonus <= 0) for (let k = 1; k < rem; k++) out[currentYear + k] = c.capHit; // no money to spread: stays as it is
  if (L <= 0 || rem <= 1 || c.salary + c.bonus <= 0) return out;
  const P = Math.min(L, MAX_BONUS_PRORATION_YEARS);
  const B = c.bonus / P;
  const kind = legacyKind(c, currentYear);
  const put = (k: number, v: number) => { out[currentYear + k] = Math.max(0, v); };

  if (kind === "extension-pending") {
    // Old-deal years first (still at the old salary), then the new deal.
    const yrsIn = c.rookieYear != null ? currentYear - c.rookieYear : 99;
    const oldLeft = yrsIn >= 0 && yrsIn < 4 && (c.yearsPro ?? 99) <= 4 ? Math.max(1, 4 - yrsIn) : 1;
    const kOld = Math.min(oldLeft, L - 1);
    const N = L - kOld, Pn = Math.min(N, MAX_BONUS_PRORATION_YEARS), Bn = c.bonus / Pn;
    const old = Array.from({ length: kOld }, (_, j) => c.capHit * 1.1 ** j);
    const sal = salarySchedule(c.salary - old.reduce((a, b) => a + b, 0), N);
    for (let k = 1; k < rem; k++) put(k, k < kOld ? old[k] : sal[k - kOld] + (k - kOld < Pn ? Bn : 0));
    return out;
  }

  const sNow = c.capHit - (el < P ? B : 0);
  let d: number;
  if (kind === "extension-guaranteed") {
    // Dead money minus the bonus left = salary still owed, this season included.
    const owed = (c.releasePenalty ?? 0) - B * Math.max(0, P - el);
    const n = rem - 1;
    d = (owed - sNow - n * sNow) / ((n * (n + 1)) / 2);
  } else {
    // Straight line through this season's known salary; the whole deal adds up to its total.
    const denom = (L * (L - 1)) / 2 - L * el;
    // When this season is the deal's midpoint the total can't fix the slope;
    // fall back to Madden's usual raise for a deal this long.
    d = Math.abs(denom) > 1e-9 ? (c.salary - L * sNow) / denom : yearlyRaise(L, c.salary / L);
    // Past a deal's midpoint a high salary this season can make that line climb
    // to more money than the whole contract holds (Tyler Smith, 2026-12-13).
    // What's still to come can't exceed total salary minus this season's.
    if (sNow * rem + (d * rem * (rem - 1)) / 2 > c.salary) {
      const later = Math.max(0, c.salary - sNow) / (rem - 1);
      for (let k = 1; k < rem; k++) put(k, later + (el + k < P ? B : 0));
      return out;
    }
  }
  const rookie = kind === "standard" && c.rookieYear === currentYear - el && (c.yearsPro ?? 99) <= L;
  for (let k = 1; k < rem; k++) {
    let s = sNow + d * k;
    if (rookie) s = (s + sNow * 1.1 ** k) / 2; // real-life rookie scale climbs ~10% a year
    put(k, s + (el + k < P ? B : 0));
  }
  return out;
}

// ---------- a plain deal's salary layout (research 2026-12-15, checked against NCL's 2028 cap screens) ----------
//
// Every new Madden deal of N years pays year i a salary  m + u * LEVELS[N][i]  where
//   m = the league minimum salary for the player's experience when he signed (a share of the league cap),
//   u = (total salary - N * m) / sum(LEVELS[N]),
// and LEVELS[N] is a staircase of "levels" 1..8 (the last year is always level 8). It is not a straight line:
// a 5-year deal climbs 1,3,5,7,8 and a 3-year deal 2,5,8.

export const SALARY_LEVELS: Record<number, number[]> = {
  1: [1], 2: [1, 2], 3: [2, 5, 8], 4: [2, 4, 6, 8], 5: [1, 3, 5, 7, 8], 6: [1, 3, 4, 6, 7, 8],
  7: [1, 2, 4, 5, 6, 8, 8], 8: [1, 2, 3, 4, 6, 7, 8, 8], 9: [1, 2, 3, 4, 5, 6, 7, 8, 8],
};
/** Levels of an N-year deal (N >= 10 is extrapolated, not seen in the data). */
export function salaryLevels(N: number): number[] {
  if (SALARY_LEVELS[N]) return SALARY_LEVELS[N];
  return Array.from({ length: Math.max(0, N) }, (_, i) => (i >= N - 1 ? 8 : Math.max(1, Math.min(8, Math.ceil(1 + (7 * i) / (N - 1))))));
}

/** League minimum salary by seasons of experience at signing, as a share of the league cap. */
export const MIN_SALARY_SHARE = [0.00286, 0.00317, 0.00345, 0.00358, 0.00391, 0.00392, 0.00392, 0.00426, 0.0043, 0.0043, 0.0043];

/**
 * The minimum salary that applied when this contract was signed: his experience then times the cap then
 * (this season's cap less the baseline growth for each season since). Null when the cap or his experience
 * isn't known: nothing is assumed about a league's cap.
 */
export function signingMinimum(c: Pick<ContractLike, "yearsPro" | "length" | "yearsLeft" | "cap">): number | null {
  if (!(c.cap != null && c.cap > 0) || c.yearsPro == null) return null;
  const el = Math.max(0, Math.floor(c.length) - c.yearsLeft);
  const exp = Math.max(0, Math.min(MIN_SALARY_SHARE.length - 1, c.yearsPro - el));
  return MIN_SALARY_SHARE[exp] * (c.cap - CAP_GROWTH_PER_YEAR * el);
}

/** How far the solved minimum may sit from the signing-time minimum (share of it) for the deal to count as plain. */
const PLAIN_TOL = 0.15;

/**
 * Salaries (not cap hits) of every year of a plain new deal, or null. A plain deal (no old years inside it) is
 * fixed exactly by this season's salary and the total: two equations, two unknowns (m, u). If the m that comes
 * out is not Madden's minimum for his experience at signing, the deal is something else (old years inside it)
 * and the old path takes it. Null too when it can't be told: no league cap, a draft-slot rookie deal (convex
 * lines, kept on the old path), a short deal, or a deal whose midpoint is this season (the total can't tell m apart).
 */
export function plainLine(c: ContractLike): number[] | null {
  const L = Math.floor(c.length), rem = c.yearsLeft, el = L - rem;
  // 10+ year deals: no level table found for them yet (the recording has only a handful), keep the old line
  if (L < 3 || L > 9 || rem < 2 || el < 0 || !(c.salary > 0)) return null;
  if (c.yearsPro != null && c.yearsPro === el && L <= 4) return null;
  const m0 = signingMinimum(c);
  if (m0 == null) return null;
  const P = Math.min(L, MAX_BONUS_PRORATION_YEARS), B = c.bonus / P;
  const sNow = c.capHit - (el < P ? B : 0);
  if (!(sNow > 0)) return null;
  const n = salaryLevels(L), sn = n.reduce((a, b) => a + b, 0);
  const det = sn - n[el] * L;
  if (Math.abs(det) < 0.12 * sn) return null;
  const m = (sNow * sn - n[el] * c.salary) / det, u = (c.salary - L * m) / sn;
  if (!(u > 0) || Math.abs(m - m0) > PLAIN_TOL * m0) return null;
  const line = n.map((l) => Math.max(0, m + u * l));
  // Dead-if-cut less the bonus still uncharged is guaranteed salary, which can't be more than the salary still to come
  // (this season's included): if it is, money from somewhere else is in the penalty and this is no plain deal.
  if (c.releasePenalty != null) {
    const owed = c.releasePenalty - B * Math.max(0, P - el), left = line.slice(el).reduce((a, b) => a + b, 0);
    if (owed > 1.1 * left + 80_000) return null;
  }
  return line;
}

// ---------- extensions: old years + a new deal (see the rules at the top, item 4) ----------

/** Old-deal cap hits rise about 10% a year (rookie scale), used for old years nobody has seen. */
const OLD_GROWTH = 1.1;

/**
 * How fast a new deal's salary line rises, as a share of its average salary: rho(N) = a + b / N for an
 * N-year deal. Scale-free, so it doesn't depend on a league's cap. Fitted on NCL's recorded cap screens
 * (scripts/cap-backtest/screens.ts, 5-fold cross-validated: every fold picked these two values).
 */
export const RAISE_DEFAULT = { a: 0.2, b: 0.6 };
let RAISE = { ...RAISE_DEFAULT };
export function _setRaiseModel(a: number, b: number) { RAISE = { a, b }; } // research hook
const rho = (n: number) => (n <= 1 ? 0 : RAISE.a + RAISE.b / n);

/** Bonus not yet charged when the deal's bonus years start at elapsed season `k`: Madden's dead-if-cut, less any guarantee. */
export function bonusLeft(c: ContractLike, L: number, k: number, el: number) {
  const P = Math.min(L - k, MAX_BONUS_PRORATION_YEARS);
  return P > 0 ? (c.bonus / P) * Math.max(0, P - Math.max(0, el - k)) : 0;
}

/** The bonus charged in the deal's season `e` (0 = its first), for a bonus spread that starts at season `k`. */
export const bonusShare = (c: ContractLike, L: number, k: number, e: number) => bonusLeft(c, L, k, e) - bonusLeft(c, L, k, e + 1);

const GUARANTEE_SLACK = 0.12;
/** Least an old season can have cost, as a share of the deal's salary total. */
const MIN_OLD_SHARE = 0.02;

/** Years of an older deal kept inside this contract (0 = a plain deal), and what that makes the deal. */
export type Layout = { kind: ContractKind; k: number };

/**
 * Reads an extension's layout from the export: a contract of length L whose first k seasons are the
 * old deal's (their full cap hits count inside EA's salary total) and whose new deal, N = L - k years,
 * starts its salary line and its bonus spread (min(N, 5) years) at season k.
 * Madden's dead-if-cut is the bonus not yet charged plus any guaranteed salary, so a penalty above what
 * a plain deal would owe says the bonus started late (k > 0): k is the one whose uncharged bonus is
 * nearest the penalty. With the league's own log (c.ext) k is known and none of this is guessed.
 */
export function contractLayout(c: ContractLike, currentYear: number): Layout {
  // A deal that fits Madden's plain-deal layout has no old years inside it, whatever else its numbers look like.
  if (plainLine(c)) return { kind: "standard", k: 0 };
  const L = Math.floor(c.length), el = L - c.yearsLeft;
  const P0 = Math.min(L, MAX_BONUS_PRORATION_YEARS);
  const tol = Math.max(80_000, 0.01 * c.bonus);
  const pen = c.releasePenalty;
  const kindFor = (k: number): ContractKind => {
    if (el < k) return "extension-pending";
    return pen != null && pen - bonusLeft(c, L, k, el) > Math.max(tol, 0.05 * c.bonus) ? "extension-guaranteed" : "extension";
  };
  if (c.ext && c.ext.k >= 1 && c.ext.k < L) return { kind: kindFor(c.ext.k), k: c.ext.k };
  const legacy = legacyKind(c, currentYear);
  // The log saw him sign with none of the old deal left: a plain deal, whatever the numbers look like.
  if (c.ext && c.ext.k === 0) return { kind: legacy === "extension-guaranteed" ? legacy : "standard", k: 0 };
  // Signed this season: this season's cap hit is still the old deal's, below a share of the new bonus.
  if (legacy === "extension-pending") return { kind: legacy, k: Math.min(L - 1, el + 1) };
  if (pen == null || !(c.bonus > 0) || L < 2) return { kind: legacy === "extension-guaranteed" ? legacy : "standard", k: 0 };
  if (pen - (c.bonus / P0) * Math.max(0, P0 - el) <= tol) return { kind: "standard", k: 0 };
  let k = -1, err = Infinity;
  for (let j = 1; j < L - 1; j++) { // the new deal runs at least two seasons
    const e = Math.abs(pen - bonusLeft(c, L, j, el));
    if (e < err - 1e-6) { err = e; k = j; }
  }
  if (k < 1) return { kind: "standard", k: 0 };
  // A penalty far above anything the bonus can explain is guaranteed salary, which says nothing about k:
  // leave it to the guaranteed-salary line (k = 0) rather than guess old years.
  if (pen - bonusLeft(c, L, k, el) > GUARANTEE_SLACK * c.bonus) return { kind: "extension-guaranteed", k: 0 };
  // Every k from el on leaves the whole bonus uncharged; a cap hit under one new bonus share says this season is an old one.
  const Bn = c.bonus / Math.min(L - k, MAX_BONUS_PRORATION_YEARS);
  if (el >= k && c.capHit < 0.9 * Bn && el + 1 < L - 1) k = el + 1;
  return { kind: kindFor(k), k };
}

export function contractKind(c: ContractLike, currentYear: number): ContractKind {
  return contractLayout(c, currentYear).kind;
}

/**
 * Cap hits of an extension whose old deal keeps k seasons: those seasons at their old hits, then the new
 * deal's straight salary line (N years, total = EA's salary minus the old hits) plus its bonus share.
 * Null when the numbers don't describe such a deal (the old hits would be negative).
 */
export function projectExtension(c: ContractLike, currentYear: number, k: number): Record<number, number> | null {
  const L = Math.floor(c.length), rem = c.yearsLeft, el = L - rem;
  const N = L - k, P = Math.min(N, MAX_BONUS_PRORATION_YEARS), Bn = c.bonus / P, j0 = el - k;
  if (N < 1 || k < 1) return null;
  const known = c.ext?.first;
  const cur = j0 < 0 ? c.capHit : null;
  let oldAt: (i: number) => number;
  if (known != null && known > 0) oldAt = (i) => known * OLD_GROWTH ** i;
  else if (cur != null) oldAt = (i) => cur * OLD_GROWTH ** (i - el);
  else oldAt = () => 0;
  let a: number, d: number;
  if (known != null || cur != null) {
    let oldSum = 0;
    for (let i = 0; i < k; i++) oldSum += i === el ? c.capHit : oldAt(i);
    // The old hits can exceed EA's salary total (an old bonus still being charged isn't in it): then the
    // new deal gets a sliver of salary and the contract-total cap below scales the bonus years to fit.
    const T = Math.max(c.salary - oldSum, 0.1 * c.salary);
    if (!(T > 0)) return null;
    const avg = T / N;
    if (j0 >= 0) {
      // this season's salary and the total fix the line
      const sCur = c.capHit - (j0 < P ? Bn : 0);
      const mid = j0 - (N - 1) / 2;
      d = Math.abs(mid) > 1e-9 ? (sCur - avg) / mid : rho(N) * avg;
      if (d < 0) d = 0;
    } else d = rho(N) * avg;
    a = avg - (d * (N - 1)) / 2;
  } else {
    // Old seasons are all behind him and unseen: this season's salary on a line that rises by Madden's usual share fixes the total.
    const sCur = c.capHit - (j0 < P ? Bn : 0);
    if (!(sCur > 0)) return null; // this season's hit is under a bonus share: not a new year after all
    const f = 1 + rho(N) * (j0 - (N - 1) / 2);
    let avg = sCur / Math.max(0.25, f);
    // The old seasons cost something (at least a few % of EA's salary total each); when that leaves less than
    // the line wants, the line is steeper than the usual raise: this season's salary and the total fix it instead.
    const cap = (c.salary - MIN_OLD_SHARE * c.salary * k) / N;
    if (!(cap > 0)) return null;
    if (avg > cap) {
      avg = cap;
      const mid = j0 - (N - 1) / 2;
      d = Math.abs(mid) > 1e-9 ? Math.max(0, (sCur - avg) / mid) : rho(N) * avg;
    } else d = rho(N) * avg;
    a = avg - (d * (N - 1)) / 2;
  }
  const out: Record<number, number> = { [currentYear]: c.capHit };
  const hit = (e: number) => {
    if (e < k) return e === el ? c.capHit : oldAt(e);
    const j = e - k;
    return Math.max(0, a + d * j) + (j < P ? Bn : 0);
  };
  let later = 0;
  for (let m = 1; m < rem; m++) { out[currentYear + m] = hit(el + m); later += out[currentYear + m]; }
  // Never more than the contract can still pay (salary + bonus, this season's hit already spent).
  const room = Math.max(0, c.salary + c.bonus - c.capHit);
  if (later > room && later > 0) for (let m = 1; m < rem; m++) out[currentYear + m] *= room / later;
  return out;
}

/**
 * Cap hit by year for a contract already signed: this season is Madden's own
 * number; later seasons are projected (see the rules at the top of the file).
 */
export function projectContract(c: ContractLike, currentYear: number): Record<number, number> {
  const rem = c.yearsLeft;
  if (rem > 1 && Math.floor(c.length) > 0 && c.salary + c.bonus > 0) {
    const line = plainLine(c);
    if (line) {
      // A plain deal: the staircase's later years plus the bonus share (the bonus runs min(L, 5) years from signing).
      const L = Math.floor(c.length), el = L - rem, P = Math.min(L, MAX_BONUS_PRORATION_YEARS), B = c.bonus / P;
      const out: Record<number, number> = { [currentYear]: c.capHit };
      for (let k = 1; k < rem; k++) out[currentYear + k] = line[el + k] + (el + k < P ? B : 0);
      return out;
    }
    const lay = contractLayout(c, currentYear);
    if (lay.k >= 1) {
      const r = projectExtension(c, currentYear, lay.k);
      if (r) return r;
    }
  }
  return projectLegacy(c, currentYear);
}

/** Projection inputs for a league player. */
export function contractInput(p: { contract: { length: number; yearsLeft: number; salary: number; bonus: number; capHit: number; releasePenalty: number }; draft: { year: number; ea?: number }; yearsPro: number; extension?: { k: number; first?: number } }, cap?: number): ContractLike {
  return { ...p.contract, rookieYear: p.draft.ea ?? p.draft.year, yearsPro: p.yearsPro, ...(p.extension ? { ext: p.extension } : {}), ...(cap && cap > 0 ? { cap } : {}) };
}

/** The league's cap this season: the most common cap among teams (ignores a team with the cap switched off). */
export function leagueCap(teams: { cap: { room: number } }[]): number {
  const counts = new Map<number, number>();
  for (const t of teams) counts.set(t.cap.room, (counts.get(t.cap.room) || 0) + 1);
  return [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0] - b[0])[0]?.[0] || 0;
}
