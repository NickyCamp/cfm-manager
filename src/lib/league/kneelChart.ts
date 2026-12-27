// The kneel-out chart under the Mercy Rule (Nick, 2026-12-27): for each number of timeouts the defense has, the most time on
// the clock at which the offense can kneel the game out from a fresh 1st down (about 40 seconds a kneel). A league sets its
// own in Admin -> Rules (rules.ts); the Rules page and /rules show it. Nothing checks it. Pure, and small enough for the browser.

/** `time`: "m:ss"; null: it can't be kneeled out from 1st down. */
export type KneelRow = { timeouts: number; time: string | null };
export type KneelChart = { on: boolean; rows: KneelRow[] };

export const KNEEL_TIMES: readonly (string | null)[] = ["2:00", "1:20", "0:40", null];
export const defaultKneelChart = (on: boolean): KneelChart => ({ on, rows: KNEEL_TIMES.map((time, timeouts) => ({ timeouts, time })) });

/** The section a league has no mercy rule written for. */
export const KNEEL_TITLE = "Kneeling out the game";
export const KNEEL_CAPTION = "Kneel-out chart";
export const KNEEL_HEAD: [string, string] = ["Defense timeouts", "Must kneel out from 1st down at"];
export const kneelValue = (r: KneelRow) => (r.time === null ? "Can't" : `${r.time} or less`);
export const timeoutWords = (n: number) => `${n} timeout${n === 1 ? "" : "s"}`;

/** A time as typed, as it's stored: "m:ss", or null for "can't". Undefined: neither. */
export function kneelTime(v: unknown): string | null | undefined {
  if (v === null) return null;
  if (typeof v !== "string") return undefined;
  const t = v.trim();
  if (/^can['’]?t$/i.test(t)) return null; // a phone types the curly apostrophe
  const m = /^(\d{1,2}):([0-5]\d)$/.exec(t);
  return m ? `${Number(m[1])}:${m[2]}` : undefined;
}

const isObj = (x: unknown): x is Record<string, unknown> => Boolean(x) && typeof x === "object" && !Array.isArray(x);

/** A saved document's chart and what's wrong with it. A document without one has it off; a row it doesn't have keeps the
 *  usual time. */
export function readKneelChart(input: unknown): { chart: KneelChart; errors: string[] } {
  const chart = defaultKneelChart(false);
  if (input === undefined) return { chart, errors: [] };
  if (!isObj(input)) return { chart, errors: ["Kneel chart should be a group of settings."] };
  const errors: string[] = [];
  if (typeof input.on === "boolean") chart.on = input.on;
  else if (input.on !== undefined) errors.push("Kneel chart: on should be on (true) or off (false).");
  const rows = input.rows;
  if (rows !== undefined && (!Array.isArray(rows) || rows.length > chart.rows.length)) errors.push("Kneel chart: the times should be a list, one for 0, 1, 2 and 3 timeouts.");
  else if (rows !== undefined) {
    const seen = new Set<number>();
    for (const row of rows as unknown[]) {
      const n = isObj(row) ? row.timeouts : undefined;
      if (!isObj(row) || typeof n !== "number" || !chart.rows[n] || seen.has(n)) { errors.push("Kneel chart: each time needs its own number of timeouts, 0 to 3."); continue; }
      seen.add(n);
      const time = kneelTime(row.time);
      if (time === undefined) errors.push(`Kneel chart: with ${timeoutWords(n)}, the time should be minutes and seconds like 1:20, or can't, not ${(JSON.stringify(row.time) ?? "nothing").slice(0, 40)}.`);
      else chart.rows[n] = { timeouts: n, time };
    }
  }
  return { chart, errors };
}
