// Draft night (Nick, 2026-12-31): the date and time, who can't make it, the admins' fixes to the pick order and what has
// been posted. Kept in leagues.settings.draft (no table). Nothing here talks to Discord or the database.
// The Discord side is src/lib/discord/draftRun.ts.
import type { LeagueData, Player } from "../league/types";
import type { PickNumbers } from "./numbers";

/** A post the bot makes once. `id`: the message (or event) on record. `pending`: it was claimed at this time and the
 *  answer isn't known, so it is looked for in Discord before it is ever sent again. */
export type Slot = { id?: string; pending?: string };

// ---------- the admins' settings (Admin → Draft) ----------

export const ROUNDS = 7;
/** Time per pick in steps of this many seconds, at most PICK_MAX; 0 means the round is simmed. */
export const PICK_STEP = 15, PICK_MAX = 120;
export const MAX_REMINDERS = 2, MAX_REMINDER_MINUTES = 7 * 24 * 60;

export type DraftOptions = {
  /** Minutes before the start, at most two, biggest first. */
  reminders?: number[];
  /** When each reminder time was added: one added after its moment had passed isn't sent. */
  added?: Record<string, string>;
  /** Who is tagged: unset = the LeagueMember role, "none" = nobody, else a role id. */
  tag?: string;
  /** Make the Discord calendar event (unset: yes). */
  event?: boolean;
  /** Post the draft class recaps when /draftsync finds the class (unset: yes). */
  recap?: boolean;
  /** No answer counts as attending (unset: yes). */
  attend?: boolean;
  /** Seconds per pick, rounds 1-7; 0 = simmed (unset: 2:00 each). */
  times?: number[];
};
export type Settings = { reminders: number[]; added: Record<string, string>; tag: string | undefined; event: boolean; recap: boolean; attend: boolean; times: number[] };

export const DEFAULT_REMINDERS = [60, 10];
export function settingsOf(st: { opts?: DraftOptions } | null | undefined): Settings {
  const o = st?.opts ?? {};
  return {
    reminders: o.reminders ?? DEFAULT_REMINDERS,
    added: o.added ?? {},
    tag: o.tag,
    event: o.event !== false,
    recap: o.recap !== false,
    attend: o.attend !== false,
    times: Array.from({ length: ROUNDS }, (_, i) => o.times?.[i] ?? PICK_MAX),
  };
}

export const validTime = (s: number) => s === 0 || (Number.isInteger(s) && s >= PICK_STEP && s <= PICK_MAX && s % PICK_STEP === 0);
/** "1:30", or "Simmed". */
export const clockText = (s: number) => (s ? `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}` : "Simmed");
/** "R1 2:00 · R2-3 1:30 · R6-7 simmed": rounds next to each other with the same time are said once. */
export function timesLine(times: number[]): string {
  const out: string[] = [];
  for (let i = 0; i < times.length;) {
    let j = i;
    while (j + 1 < times.length && times[j + 1] === times[i]) j++;
    out.push(`R${i + 1}${j > i ? `-${j + 1}` : ""} ${times[i] ? clockText(times[i]) : "simmed"}`);
    i = j + 1;
  }
  return out.join(" · ");
}
/** "1-hour reminder", "10-minute reminder", "1-day reminder". */
export function reminderLabel(min: number): string {
  if (min % 1440 === 0) return `${min / 1440}-day reminder`;
  if (min % 60 === 0) return `${min / 60}-hour reminder`;
  return `${min}-minute reminder`;
}

/** A team's answer. `u`: who gave it; `ea`: the team's in-game user then (lowercase), so a new user starts over. */
export type DraftAnswer = { u: string; a: "in" | "out"; ea: string; abbr: string; t: string };
/** The pick order an admin checked and saved (Admin → Draft). The board and the admin tab use it instead of the trade
 *  tracker until the draft is over, so a later logged trade changes nothing until it is accepted with another save.
 *  Picks are "<round>-<original team id>": `owners` lists the ones not held by their original team, `skips` the admin's
 *  Skip switches. */
/** `fixed`: the picks an admin changed with "No trade (fix this draft only)", which the site's Draft tabs keep over the
 *  pick tracker. `numbers`: the overall numbers an admin typed in from Madden (numbers.ts). */
export type Verified = { year: number; by: string; name: string; at: string; owners: Record<string, number>; skips: Record<string, boolean>; fixed?: Record<string, number>; numbers?: PickNumbers };

export type DraftState = {
  // the channels (/draftchannels)
  guildId?: string;
  categoryId?: string;
  draftId?: string;
  skipsId?: string;
  recapId?: string;
  /** Channels found by name and used as they are: their permissions are never changed. */
  adopted?: string[];
  /** When the draft starts (ISO, UTC). */
  at?: string;
  /** When `at` was last set. */
  setAt?: string;
  /** When members were last tagged with a draft time. */
  toldAt?: string;
  /** The `at` they were last tagged with. */
  told?: string;
  /** /draftchannels has been run for this draft, so the post and the board are kept up even with no date yet. */
  open?: boolean;
  /** The draft class year this draft is for, as last seen in the data. */
  year?: number;
  /** Which draft these are: buttons on an earlier draft's post are refused. */
  seq?: number;
  /** Bumped by every change a picture or post shows, so a running update can tell it has to draw again. */
  rev?: number;
  /** The newest rookie year EA had given a drafted player before this draft: a newer one means the class has arrived. */
  base?: number;
  /** The last draft that was finished (recapped). */
  lastYear?: number;
  post?: Slot & { hash?: string };
  opts?: DraftOptions;
  /** The last finished draft, for the admin tab. `order`: what its saved order said, for the public Draft tab's board
   *  once `verified` is cleared. */
  last?: { year: number; teams: number; at: string; off?: boolean; order?: Pick<Verified, "owners" | "numbers"> };
  /** The line tagging members with a draft time (the first one, or a new one). */
  line?: Slot & { at: string };
  event?: Slot & { at?: string };
  chart?: Slot & { hash?: string };
  /** Reminders sent, per minutes-before. */
  rem?: Record<string, Slot & { at: string }>;
  answers?: Record<string, DraftAnswer>;
  verified?: Verified;
  /** A class a sync has seen whole, waiting for /draftsync (Nick, 2026-12-31): only that posts it. `apart`: the next
   *  draft has its date already, so posting this one leaves the page alone. */
  held?: { year: number; ea: number; apart?: boolean };
  /** The class being posted, started by /draftsync: `todo` the user teams, `posts` what has gone out, per team id. */
  /** `apart`: the class year of a recap still unfinished after the next draft was given its date. */
  recap?: { ea: number; at?: string; todo: number[]; posts: Record<string, Slot>; apart?: number };
  /** The tag line for `told` went out without tagging anyone. */
  toldQuiet?: boolean;
  /** Something failed: the 5-minute cron tries again until then. */
  retry?: string;
};

export const readDraft = (settings: Record<string, unknown> | null | undefined): DraftState | null =>
  (settings?.draft as DraftState | undefined) ?? null;

export const hasStarted = (st: Pick<DraftState, "at">, now: number) => Boolean(st.at) && now >= Date.parse(st.at!);

/** The draft is done and its class isn't posted yet: nothing of that draft is redrawn, tagged or answered any more. */
export const draftOver = (st: DraftState) => Boolean((st.held && !st.held.apart) || (st.recap && !st.recap.apart));

export const pickKey = (round: number, orig: number) => `${round}-${orig}`;

/** A finished draft's answers, order, posts and reminders are cleared, ready for the next one. */
export function clearPage(s: DraftState): void {
  s.seq = (s.seq ?? 0) + 1;
  s.rev = (s.rev ?? 0) + 1;
  delete s.answers; delete s.verified; delete s.chart; delete s.post; delete s.rem; delete s.year; delete s.retry;
}
export const PICK_KEY = /^[1-7]-\d{1,9}$/;

// ---------- the draft class ----------

const drafted = (p: Player) => !p.archived && p.draft.round >= 1 && p.draft.round <= 7;

/** The newest rookie year among players who have been drafted. */
export const rookieBase = (d: LeagueData) => d.players.reduce((m, p) => (drafted(p) && (p.draft.ea ?? 0) > m ? p.draft.ea! : m), 0);

/** The players of a draft newer than `base`. */
export const newClass = (d: LeagueData, base: number) => d.players.filter((p) => drafted(p) && !p.gone && p.yearsPro === 0 && (p.draft.ea ?? 0) > base);

/** Is this class in? Only with round 7 complete, a pick for every team (Madden has no extra picks), so nothing moves on
 *  in the middle of a draft. */
const wholeClass = (cls: Player[], teams: number) => teams > 0 && cls.filter((p) => p.draft.round === 7).length >= teams;

/** An export with no teams or no players says nothing: the draft leaves everything as it is. */
export const hasRoster = (d: LeagueData) => d.teams.length > 0 && d.players.some((p) => !p.gone && !p.archived);

/** Has a new draft class arrived? `base` 0 or missing: unknown, so no. */
export function classArrived(d: LeagueData, base: number | undefined): boolean {
  return Boolean(base) && wholeClass(newClass(d, base!), d.teams.length);
}

/** The draft class year of the next draft: season + 1, or the one after when this offseason's draft is already in. */
export function draftYearFor(d: LeagueData, st: Pick<DraftState, "lastYear">): number {
  const next = d.season.year + 1;
  const done = wholeClass(d.players.filter((p) => drafted(p) && !p.gone && p.yearsPro === 0 && p.draft.year === next), d.teams.length);
  return Math.max(done ? next + 1 : next, (st.lastYear ?? 0) + 1);
}

// ---------- the date in Eastern time ----------

const eastern = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });

/** The admin panel's two boxes: { date: "2027-01-16", time: "20:00" }, US Eastern. */
export function easternBoxes(iso: string | undefined): { date: string; time: string } {
  if (!iso) return { date: "", time: "" };
  const p = Object.fromEntries(eastern.formatToParts(new Date(iso)).map((x) => [x.type, x.value])) as Record<string, string>;
  return { date: `${p.year}-${p.month}-${p.day}`, time: `${p.hour}:${p.minute}` };
}

/** "Sat, Jan 16, 8:00 PM ET". */
export const whenET = (iso: string) => `${new Date(iso).toLocaleString("en-US", { timeZone: "America/New_York", weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })} ET`;

// ---------- reminders ----------

/** Is this reminder owed right now: its time has passed, the draft hasn't started, and nobody has just been told? */
export function reminderDue(st: DraftState, min: number, now: number): boolean {
  if (!st.at) return false;
  const { reminders, added } = settingsOf(st);
  const start = Date.parse(st.at), due = start - min * 60_000;
  // never early, never once the draft has started
  if (now < due || now >= start) return false;
  // a later reminder that is also due says it better
  if (reminders.some((m) => m < min && now >= start - m * 60_000)) return false;
  // its moment had passed when the date was set, members were tagged, or it was added: they've just heard
  if ([st.setAt, st.toldAt, added[String(min)]].some((t) => t && Date.parse(t) > due)) return false;
  const slot = st.rem?.[String(min)];
  return !(slot?.at === st.at && slot.id);
}

/** Should the 5-minute cron run this league now: a failed step to try again, or a reminder owed. */
export function draftDue(st: DraftState, now: number): boolean {
  if (st.retry && Date.parse(st.retry) > now) return true;
  return Boolean(st.draftId && st.year) && settingsOf(st).reminders.some((m) => reminderDue(st, m, now));
}

/** A short stable code of some text (FNV-1a). */
export function hashOf(s: string): string {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
  return (h >>> 0).toString(36);
}
