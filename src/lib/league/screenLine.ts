// Cap hits from a recorded Madden cap screen (screens.ts), for the seasons after the one he is in.
// Pure, no Node APIs. The screen covers five seasons; a deal that runs longer is carried on from the
// recorded line: its salary keeps rising by the slope the screen shows, and the bonus stops after its
// spread window, never past what the contract has left to pay.
import { MAX_BONUS_PRORATION_YEARS } from "./cap";
import type { ScreenDeal } from "./types";

type Deal = { length: number; yearsLeft: number; salary: number; bonus: number; capHit: number };

/**
 * Where the bonus starts (k seasons into the deal) and the salary line (a + d*j, j counted from there)
 * that best reproduce the recorded hits. Plain deals have k = 0; an extension's first k seasons are
 * the old deal's. Chosen as the k whose straight line fits the recorded salaries (hit minus bonus share).
 */
function fitRecorded(s: ScreenDeal, known?: number) {
  const { length: L, yearsLeft: rem0, salary: S, bonus: B } = s.deal;
  const el0 = L - rem0;
  const shown = Math.min(s.hits.length, rem0);
  type Fit = { k: number; a: number; d: number; res: number };
  let best: Fit | null = null, asKnown: Fit | null = null;
  for (let k = 0; k < L; k++) {
    const N = L - k, P = Math.min(N, MAX_BONUS_PRORATION_YEARS), Bn = B / P;
    const pts: [number, number][] = [];
    for (let t = 0; t < shown; t++) {
      const j = el0 + t - k;
      if (j >= 0) pts.push([j, s.hits[t] - (j < P ? Bn : 0)]);
    }
    if (pts.length < 2) continue;
    const n = pts.length, mx = pts.reduce((x, p) => x + p[0], 0) / n, my = pts.reduce((x, p) => x + p[1], 0) / n;
    let sxx = 0, sxy = 0;
    for (const [x, y] of pts) { sxx += (x - mx) ** 2; sxy += (x - mx) * (y - my); }
    const d = Math.max(0, sxy / sxx), a = my - d * mx;
    let res = 0, tot = 0;
    for (const [x, y] of pts) { res += Math.abs(y - (a + d * x)); tot += Math.abs(y) + Bn; }
    // a negative salary can't be: that k can't be this deal's
    if (pts.some(([x, y]) => y < -0.02 * Math.max(Bn, 1))) res += tot;
    if (k === known) asKnown = { k, a, d, res: res / tot };
    if (!best || res / tot < best.res - 0.005) best = { k, a, d, res: res / tot };
  }
  // `known` stands when it fits the screen as well as any other: a straight line often fits several
  return best && asKnown && asKnown.res <= best.res + 0.005 ? asKnown : best;
}

/** Seasons of the old deal before the new bonus starts, going by the recorded screen: the logged extension's `logged`
 *  unless the screen's numbers say otherwise (0: a plain deal). Undefined when neither tells. */
export function screenBonusStart(s: ScreenDeal, logged?: number): number | undefined {
  return fitRecorded(s, logged)?.k ?? logged;
}

/**
 * Cap hits (and void-year charges after the deal) for the seasons after `currentYear`, from a screen
 * matched to deal `c` (the contract as of currentYear, this season's hit being Madden's own).
 */
export function projectFromScreen(s: ScreenDeal, c: Deal, currentYear: number): { hits: Record<number, number>; dead: Record<number, number> } {
  const hits: Record<number, number> = {}, dead: Record<number, number> = {};
  const end = currentYear + c.yearsLeft - 1;
  const last = s.year + s.hits.length - 1;
  if (c.yearsLeft > 0) hits[currentYear] = c.capHit;
  for (let y = currentYear + 1; y <= Math.min(end, last); y++) hits[y] = Math.max(0, s.hits[y - s.year] || 0);
  for (let y = Math.max(end + 1, currentYear + 1); y <= last; y++) { const v = s.hits[y - s.year]; if (v > 0 && y > s.year + s.deal.yearsLeft - 1) dead[y] = v; }
  if (end > last) {
    const { length: L, yearsLeft: rem0, salary: S, bonus: B } = s.deal;
    const fit = fitRecorded(s);
    const el0 = L - rem0;
    const lastHit = Math.max(0, s.hits[s.hits.length - 1] || 0);
    let at: (e: number) => number;
    if (fit) {
      const { k, a, d } = fit, N = L - k, P = Math.min(N, MAX_BONUS_PRORATION_YEARS), Bn = B / P;
      at = (e) => (e < k ? s.hits[0] : Math.max(0, a + d * (e - k)) + (e - k < P ? Bn : 0));
    } else at = () => lastHit;
    // the contract can't pay more than its salary + bonus: what the screen and the seasons before it
    // (estimated on the same line) already used comes off the top
    let used = 0;
    for (let t = 0; t < s.hits.length; t++) used += s.hits[t] || 0;
    for (let e = 0; e < el0; e++) used += at(e);
    const room = Math.max(0, S + B - used);
    const ys: number[] = [];
    for (let y = last + 1; y <= end; y++) ys.push(y);
    const raw = ys.map((y) => at(el0 + (y - s.year)));
    const sum = raw.reduce((x, v) => x + v, 0);
    // seasons already counted in this season's hit through c.capHit don't change the room
    const scale = sum > room && sum > 0 ? room / sum : 1;
    ys.forEach((y, i) => { hits[y] = raw[i] * scale; });
  }
  return { hits, dead };
}
