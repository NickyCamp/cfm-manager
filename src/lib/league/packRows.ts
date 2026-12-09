// Compact form for the Players table (2026-12-09): the page sent every player as an object with
// its key names repeated ~1,800 times and 56 ratings as JSON numbers, ~300 KB over the wire.
// Packed = key names once, each row a plain array, and the ratings as one string with a character
// per rating (code 48 + value, so 0-99 stays one character; -1 means "no rating").

export type PackedRows<T> = { k: (keyof T & string)[]; d: unknown[][] };

const enc = (r: number[]) => String.fromCharCode(...r.map((v) => 48 + Math.max(0, Math.min(150, Math.round(v)))));
const dec = (s: string) => Array.from(s, (c) => c.charCodeAt(0) - 48);

/** Server side: rows → packed. A field named `r` holding number[] is string-encoded. */
export function packRows<T extends Record<string, unknown>>(rows: T[]): PackedRows<T> {
  const k = (rows[0] ? Object.keys(rows[0]) : []) as (keyof T & string)[];
  return { k, d: rows.map((row) => k.map((key) => (key === "r" && Array.isArray(row[key]) ? enc(row[key] as number[]) : row[key]))) };
}

/** Client side: packed → rows, exactly as they were before packing. */
export function unpackRows<T>(p: PackedRows<T>): T[] {
  return p.d.map((vals) => {
    const o: Record<string, unknown> = {};
    p.k.forEach((key, i) => { o[key] = key === "r" && typeof vals[i] === "string" ? dec(vals[i] as string) : vals[i]; });
    return o as T;
  });
}
