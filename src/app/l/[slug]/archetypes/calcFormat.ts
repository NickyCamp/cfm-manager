// Small shared helpers of the calculator's panels.

/** A rating or overall as the calculator holds it: a whole number from 0 to 99. */
export const clamp = (n: number) => Math.max(0, Math.min(99, Math.round(n)));
/** "+3", "−1", "±0". */
export const signed = (n: number, digits = 0) => (n > 0 ? "+" : n < 0 ? "−" : "±") + Math.abs(n).toFixed(digits);
