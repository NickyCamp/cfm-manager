// Prop price calibration (Nick, 2026-12-07). Every prop line's chance is snapshotted until kickoff and its
// result recorded (market_line_snapshots, marketIntegrity.ts). Once a price range has enough settled lines,
// new props in that range are nudged toward how often they actually hit: if "15%" props hit 25% of the time,
// new ones open nearer 25%. Shrunk toward no change until there's plenty of data, and capped.
// Stored in leagues.settings.propCalibration, attached to LeagueData on load, applied in props.ts.

export type CalBucket = { lo: number; hi: number; n: number; pred: number; obs: number; shift: number };
export type PropCalibration = { updatedAt: string; lines: number; buckets: CalBucket[] };

/** Price ranges the report and the calibration use. */
export const CAL_EDGES = [0, 0.1, 0.15, 0.25, 0.4, 0.6, 0.75, 0.85, 0.9, 1];
/** A range needs this many settled lines before its prices move at all. */
export const CAL_MIN_LINES = 30;
/** How much data counts as "plenty": with n lines the full correction is weighted n / (n + CAL_PRIOR). */
export const CAL_PRIOR = 150;
/** Largest nudge, in log-odds (about ±8 points at 50%, smaller at the edges). */
export const CAL_MAX_SHIFT = 0.35;

const logit = (p: number) => Math.log(p / (1 - p));
const sigmoid = (x: number) => 1 / (1 + Math.exp(-x));
const clamp = (p: number, lo = 0.01, hi = 0.99) => Math.min(hi, Math.max(lo, p));

export const bucketOf = (p: number) => {
  for (let i = 0; i < CAL_EDGES.length - 1; i++) if (p < CAL_EDGES[i + 1] || i === CAL_EDGES.length - 2) return i;
  return CAL_EDGES.length - 2;
};

/** Hit rates by price range from settled lines (raw model chance + did it hit). */
export function hitRates(rows: { p: number; hit: boolean }[]) {
  const out = CAL_EDGES.slice(0, -1).map((lo, i) => ({ lo, hi: CAL_EDGES[i + 1], n: 0, sumP: 0, hits: 0 }));
  for (const r of rows) { const b = out[bucketOf(r.p)]; b.n++; b.sumP += r.p; b.hits += r.hit ? 1 : 0; }
  return out.map((b) => ({ lo: b.lo, hi: b.hi, n: b.n, pred: b.n ? b.sumP / b.n : (b.lo + b.hi) / 2, obs: b.n ? b.hits / b.n : 0, hits: b.hits }));
}

/** The calibration from settled prop lines. */
export function buildCalibration(rows: { p: number; hit: boolean }[]): PropCalibration {
  const buckets = hitRates(rows).map((b) => {
    if (b.n < CAL_MIN_LINES) return { lo: b.lo, hi: b.hi, n: b.n, pred: b.pred, obs: b.obs, shift: 0 };
    // a little smoothing so 0 or 100% hit rates stay finite
    const obs = (b.hits + 0.5) / (b.n + 1);
    const raw = logit(clamp(obs)) - logit(clamp(b.pred));
    const w = b.n / (b.n + CAL_PRIOR);
    const shift = Math.max(-CAL_MAX_SHIFT, Math.min(CAL_MAX_SHIFT, raw * w));
    return { lo: b.lo, hi: b.hi, n: b.n, pred: b.pred, obs: b.obs, shift: Math.round(shift * 1000) / 1000 };
  });
  return { updatedAt: new Date().toISOString(), lines: rows.length, buckets };
}

/** A prop's chance after calibration (unchanged when there's no calibration or its range has too little data). */
export function calibrateP(p: number, cal: PropCalibration | null | undefined) {
  if (!cal?.buckets?.length) return p;
  const b = cal.buckets[bucketOf(p)];
  if (!b?.shift) return p;
  return clamp(sigmoid(logit(clamp(p)) + b.shift), 0.005, 0.995);
}
