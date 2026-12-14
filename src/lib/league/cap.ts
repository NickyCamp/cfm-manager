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
//  4. EXTENSIONS are merged with the old deal: the contract restarts, the old
//     deal's remaining years keep their salaries, and EA's bonus becomes the
//     old bonus not yet charged plus the new bonus, which starts the season
//     after the old deal ends. New years rise by yearlyRaise(length). Signed
//     this season shows up as a cap hit below one bonus share, or as this
//     season's salary sitting above the deal's average (a new deal starts low).
//  5. GUARANTEED DEALS: when dead-if-cut covers all remaining salary,
//     (dead money - remaining bonus) is the salary still to be paid; that
//     fixes the line for extensions that are already underway.
//  6. The rookie blend below targets EA rookieYear == currentYear - elapsed,
//     i.e. players in their second season on a deal (EA's rookieYear is the
//     draft year + 1). Fit that way; "fixing" the offset tested worse.
//
// Madden's save stores each contract as per-year salary and bonus arrays plus
// a SalaryDistribution (BackLoaded, FrontLoaded, Flat, BellCurve, Custom) and
// void/guaranteed year counts (madden-franchise schema). EA's export only has
// totals, so the formula can't see the distribution; real NFL contracts
// (realContracts.ts) cover players still on the deal the franchise imported.
//
// Accuracy vs Madden's cap screens with both (2026-10-28): dollar-weighted miss
// 9.8% (formula alone was 15%), 68% of future seasons within 2%.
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
  return fromCap + CAP_GROWTH_PER_YEAR * (year - fromYear);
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
};

let GTD_SHARE = 0.5;
export function _setGtdShare(v: number) { GTD_SHARE = v; } // research hook

export type ContractKind = "standard" | "extension-pending" | "extension-guaranteed" | "extension";

export function contractKind(c: ContractLike, currentYear: number): ContractKind {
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
export function projectContract(c: ContractLike, currentYear: number): Record<number, number> {
  const out: Record<number, number> = {};
  const L = Math.floor(c.length), rem = c.yearsLeft, el = L - rem;
  if (rem <= 0) return out;
  out[currentYear] = c.capHit;
  if (L <= 0 || rem <= 1 || c.salary + c.bonus <= 0) return out;
  const P = Math.min(L, MAX_BONUS_PRORATION_YEARS);
  const B = c.bonus / P;
  const kind = contractKind(c, currentYear);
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

/** Projection inputs for a league player. */
export function contractInput(p: { contract: { length: number; yearsLeft: number; salary: number; bonus: number; capHit: number; releasePenalty: number }; draft: { year: number; ea?: number }; yearsPro: number }): ContractLike {
  return { ...p.contract, rookieYear: p.draft.ea ?? p.draft.year, yearsPro: p.yearsPro };
}

/** The league's cap this season: the most common cap among teams (ignores a team with the cap switched off). */
export function leagueCap(teams: { cap: { room: number } }[]): number {
  const counts = new Map<number, number>();
  for (const t of teams) counts.set(t.cap.room, (counts.get(t.cap.room) || 0) + 1);
  return [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0] - b[0])[0]?.[0] || 0;
}
