// Season starts are midnight US Eastern (the league's time).

const fmt = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", hourCycle: "h23" });
const parts = (d: Date) => Object.fromEntries(fmt.formatToParts(d).map((p) => [p.type, p.value])) as Record<string, string>;

/** The start (UTC ISO) of the US Eastern calendar day that contains `at`: 04:00Z in summer time, 05:00Z in winter. */
export function easternMidnight(at: Date | string | number): string {
  const p = parts(new Date(at));
  const y = Number(p.year), m = Number(p.month), d = Number(p.day);
  for (const off of [4, 5]) {
    const c = new Date(Date.UTC(y, m - 1, d, off));
    const q = parts(c);
    if (Number(q.year) === y && Number(q.month) === m && Number(q.day) === d && Number(q.hour) === 0) return c.toISOString();
  }
  return new Date(Date.UTC(y, m - 1, d, 5)).toISOString();
}
