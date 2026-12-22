// The league's normal advance schedule (days of the week and a time, Eastern), and whether an advance came on an earlier day than it:
// the "extreme early advance" weekly bonus (Nick, 2026-12-22). Pure.
//
// Syncs run about every 3 hours and sometimes not at all, so an advance is only known to lie between two syncs. Both ends are read the
// safe way: a week's end is the FIRST sync that showed the next week (the advance can only have been earlier), and its start is the
// LAST sync that still showed the week before (the advance can only have been later). A late or missed sync can hide an early advance,
// never invent one.

/** days: 0 Sunday … 6 Saturday. time: "HH:MM", Eastern. */
export type AdvanceSchedule = { days: number[]; time: string };

const HOUR = 3_600_000;
/** A scheduled advance this soon after a week started is taken to be the one that started it. */
const STARTED_MS = 12 * HOUR;

const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;

/** The days and time typed into the tab: null when no day is picked (no schedule), undefined when they can't be used. */
export function parseSchedule(days: unknown, time: unknown): AdvanceSchedule | null | undefined {
  if (!Array.isArray(days) || days.some((x) => !Number.isInteger(x) || x < 0 || x > 6)) return undefined;
  if (!days.length) return null;
  if (typeof time !== "string" || !TIME.test(time)) return undefined;
  return { days: [...new Set(days as number[])].sort((a, b) => a - b), time };
}

/** The league's schedule (leagues.settings.activityAdvanceSchedule), or null when none is set. */
export function scheduleOf(settings: Record<string, unknown> | null | undefined): AdvanceSchedule | null {
  const s = (settings?.activityAdvanceSchedule || {}) as Partial<AdvanceSchedule>;
  return parseSchedule(s.days, s.time) || null;
}

const ET = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });

/** The Eastern wall clock at `ms`, written as if it were UTC. */
function wall(ms: number): number {
  const p = Object.fromEntries(ET.formatToParts(ms).map((x) => [x.type, Number(x.value)]));
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute);
}

/** The first scheduled advance after `after` (ms). */
export function nextSlot(s: AdvanceSchedule, after: number): number {
  const [h, m] = s.time.split(":").map(Number);
  const today = new Date(wall(after));
  for (let k = 0; k <= 8; k++) {
    const day = Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate() + k, h, m);
    if (!s.days.includes(new Date(day).getUTCDay())) continue;
    // Eastern wall clock -> UTC: corrected twice, so a daylight saving change in between comes out right
    let t = day;
    t += day - wall(t);
    t += day - wall(t);
    if (t > after) return t;
  }
  throw new Error("no scheduled advance found");
}

/** The Eastern calendar date at `ms`, as a day number. */
const dayOf = (ms: number) => Math.floor(wall(ms) / (24 * HOUR));

/** Early: seen on an earlier Eastern date than the one scheduled, however many hours that is (Nick, 2026-12-22). */
export const isEarly = (at: string, due: string) => dayOf(Date.parse(at)) < dayOf(Date.parse(due));

/**
 * The scheduled advance that should end a week. `started`: the first sync that showed the week (`at`) and the last one before it
 * (`after`), so the advance that started it lies between. `taken`: the scheduled advance that one was early for, when it was flagged
 * and not rejected. Either way a slot the starting advance used up isn't this week's: the one after it is.
 */
export function dueAdvance(s: AdvanceSchedule, started: { at: string; after: string }, taken?: string): string {
  const at = Date.parse(started.at), after = Date.parse(started.after);
  let due = nextSlot(s, after + STARTED_MS);
  // it advanced on the slot's own day, ahead of the time (5 am for 9 pm): that was the slot. Only when the two syncs are close
  // enough to say so: after an outage the advance may belong to a slot days before
  const sameDay = dayOf(at) === dayOf(due) && nextSlot(s, after) === due && at - after <= 24 * HOUR;
  if (sameDay || (taken && Date.parse(taken) >= due)) due = nextSlot(s, due);
  return new Date(due).toISOString();
}
