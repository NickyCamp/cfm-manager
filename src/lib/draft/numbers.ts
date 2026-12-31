// Madden's overall pick numbers, typed in by an admin (Admin → Draft): what a pick shows and what to check before they
// are saved. A number belongs to the pick ("<round>-<original team id>"), whoever holds it. Pure, used in the browser too.

export type PickNumbers = Record<string, number>;

/** What each pick shows: its typed number, else the site's estimate, unless that number was typed on another pick
 *  (then none, so an estimate never doubles a number read from Madden). */
export function shownNumbers(picks: { key: string; est: number }[], typed: PickNumbers): Map<string, number | null> {
  const taken = new Set(Object.values(typed));
  return new Map(picks.map((p) => [p.key, typed[p.key] ?? (taken.has(p.est) ? null : p.est)]));
}

export type NumberFlags = {
  /** numbers typed on two or more picks */
  overlap: { n: number; keys: string[] }[];
  /** typed out of step with the typed pick listed next to it in its round, or not one of that round's numbers */
  order: string[];
  /** picks with none, once any are typed */
  missing: string[];
};

/** `rounds`: each round's picks in the order they are listed. */
export function numberFlags(rounds: { key: string }[][], typed: PickNumbers): NumberFlags {
  const by = new Map<number, string[]>();
  const order = new Set<string>(), missing: string[] = [];
  let before = 0;
  for (const picks of rounds) {
    let last: { key: string; n: number } | null = null;
    for (const { key } of picks) {
      const n = typed[key];
      if (n === undefined) { missing.push(key); continue; }
      by.set(n, [...(by.get(n) ?? []), key]);
      if (n <= before || n > before + picks.length) order.add(key);
      if (last && n < last.n) { order.add(last.key); order.add(key); }
      last = { key, n };
    }
    before += picks.length;
  }
  const overlap = [...by].filter(([, keys]) => keys.length > 1).sort((a, b) => a[0] - b[0]).map(([n, keys]) => ({ n, keys }));
  return { overlap, order: [...order], missing: missing.length === before ? [] : missing };
}

/** The flags on one pick, as the words its row shows. */
export const flagsOf = (f: NumberFlags, key: string): string[] => [
  ...(f.overlap.some((o) => o.keys.includes(key)) ? ["Overlapping"] : []),
  ...(f.order.includes(key) ? ["Out of order"] : []),
  ...(f.missing.includes(key) ? ["No number"] : []),
];

const LISTED = 6;
const some = (list: string[]) => `${list.slice(0, LISTED).join(", ")}${list.length > LISTED ? ` and ${list.length - LISTED} more` : ""}`;

/** What to check, one line each: shown above the picks and asked about before a save. Empty: nothing flagged. */
export function flagLines(f: NumberFlags, name: (key: string) => string): string[] {
  return [
    ...f.overlap.slice(0, LISTED).map((o) => `Overlapping: #${o.n} is on ${some(o.keys.map(name))}.`),
    ...(f.overlap.length > LISTED ? [`Overlapping: ${f.overlap.length - LISTED} more numbers.`] : []),
    ...(f.order.length ? [`Out of order: ${some(f.order.map(name))}.`] : []),
    ...(f.missing.length ? [`No number: ${f.missing.length === 1 ? "1 pick" : `${f.missing.length} picks`} (${some(f.missing.map(name))}).`] : []),
  ];
}

/** What the public pages and the board call a draft's typed numbers. "": none are typed. `total`: picks in the draft. */
export function checkedNote(typed: PickNumbers | undefined, total: number): string {
  const n = Object.keys(typed ?? {}).length;
  if (!n) return "";
  return n >= total ? "Pick numbers checked against Madden." : "Some pick numbers are checked against Madden; the rest are the site's estimate.";
}
