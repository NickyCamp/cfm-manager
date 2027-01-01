// Passer rating, on its own with no imports: the card back uses it in the browser, and derive.ts reaches the
// server-only contract data (projection.ts → realContracts.ts).

export function passerRating(t: { pa: number; pc: number; py: number; ptd: number; pint: number }) {
  if (!t.pa) return 0;
  const c = (x: number) => Math.max(0, Math.min(2.375, x));
  const a = c((t.pc / t.pa - 0.3) * 5), b = c((t.py / t.pa - 3) * 0.25), cc = c((t.ptd / t.pa) * 20), dd = c(2.375 - (t.pint / t.pa) * 25);
  return ((a + b + cc + dd) / 6) * 100;
}
