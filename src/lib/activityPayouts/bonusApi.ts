// The Activity tab's Weekly bonuses (app/api/leagues/[slug]/admin/activity-bonuses): the weeks that earned one, paying them,
// recording one paid outside the site, marking a stuck payment, answering a flagged early advance, the three amounts and the normal
// advance schedule. The commissioner only. As with the season payout (api.ts), every payment is worked out again here from the
// activity, the records and who runs a team right now; the page only says which week and user, and the figure it showed.
// Nothing here writes the activity tracker's counts: a failure costs the bonuses only.
import { weekTitle } from "@/lib/league/derive";
import { decideEarly, earlyWeeks, seasonUsers, seasonYears, teamUsersNow, weekResults, type ActivityState } from "@/lib/discord/activity";
import { LOCK_UNCHECKED, namedLock } from "@/lib/discord/lock";
import type { LeagueData } from "@/lib/league/types";
import { updateLeagueSettings } from "@/lib/leagueSettings";
import type { TicketsConfig } from "@/lib/tickets";
import { commissioner, NO_CURRENT, realDeps, type PayoutDeps, type PayoutReply } from "./api";
import { bonusDb, type BonusDb } from "./bonusDb";
import { bonusAmountsOf, bonusEvents, KIND_LABEL, newsFromOf, parseAmounts, recipients, toMark, toSend, withAliases, type Amounts, type BonusEvent, type BonusKind, type BonusRecord, type BonusRow } from "./bonusRules";
import { claimUnpaid, markClaimed, resolveClaim, sendClaimed, TAKEN, type Claimed, type Columns, type PayResult } from "./pay";
import { currentAccounts, recordsOf, type Member, type PayUser } from "./rules";
import { parseSchedule, scheduleOf, type AdvanceSchedule } from "./schedule";

export type BonusView = {
  /** False: /activitychannels hasn't been run, so there's nothing to show. */
  setup: boolean;
  season: number; seasons: number[];
  amounts: Amounts;
  schedule: AdvanceSchedule | null;
  /** Why no payment can be sent at all ("" when one can): the database, who runs the teams, or Tickets aren't ready. */
  blocked: string;
  /** False: the payment records can't be read, so nothing is posted or paid. */
  ready: boolean;
  /** False: who runs each team right now couldn't be read, so the weeks list nobody. */
  current: boolean;
  /** The congratulations post: the switch, whether the league uses Tickets (without them nothing is posted) and whether it has a
   *  news channel (/notify). */
  news: { on: boolean; tickets: boolean; channel: boolean };
  events: BonusEvent[];
};

export type BonusDeps = Pick<PayoutDeps, "viewer" | "isAdmin" | "adminName" | "league" | "members" | "wallet" | "usesTickets" | "send" | "saveMark" | "now"> & {
  db: BonusDb;
  /** Saves one of the leagues.settings keys (null takes it off). */
  saveSetting(leagueId: string, key: "activityBonus" | "activityAdvanceSchedule" | "activityBonusNews", value: unknown): Promise<string | null>;
  /** Runs `fn` while no other early advance claim or rejection can: `busy` if one is under way, `unread` if that couldn't be checked. */
  earlyLock<T>(leagueId: string, busy: T, fn: () => Promise<T>, unread: T): Promise<T>;
};

export const realBonusDeps: BonusDeps = {
  ...realDeps,
  db: bonusDb(),
  saveSetting: async (leagueId, key, value) => {
    const r = await updateLeagueSettings(leagueId, (s) => { if (value == null) delete s[key]; else s[key] = value; return s; });
    return r.ok ? null : r.error || "Couldn't save that.";
  },
  earlyLock: namedLock("bonusclaim"),
};

export const NOT_READY_BONUS = "The database isn't ready for weekly bonuses yet: migration 0029 hasn't been applied.";
const UNREAD = "The database isn't ready: the bonus records couldn't be read, so nothing can be paid or posted right now. Reload in a moment.";
const EARLY_BUSY = "Busy: another early advance payment or answer is being saved. Try again in a moment.";
const EARLY_UNREAD = "Couldn't check that early advance just now, so nothing was saved. Try again in a moment.";
const NO_WALLET = "Tickets aren't set up: the site needs UnbelievaBoat and the league's linked Discord server (/link).";
const BROKEN = "Something went wrong. Try again shortly.";
const GONE = "That bonus isn't on the list for them any more. Reload.";

/** A payment's result, or "busy": the early advance lock is someone else's for a moment. Neither paid nor anyone's own refusal, so Pay all
 *  stops on it (rules.ts oneAtATime). */
type Outcome = PayResult | { result: "busy"; text: string };

const reply = (status: number, body: Record<string, unknown>): PayoutReply => ({ status, body });
const refuse = (status: number, error: string) => reply(status, { ok: false, error });
/** A refusal that is one user's own: Pay all goes on past it (oneAtATime). */
const skip = (error: string) => reply(409, { ok: false, result: "skipped", error });

/** The names and gamertags that are one person's: each season's users with the accounts behind them, the "now plays as" marks, and
 *  the gamertags connected to one site or Discord account. */
function aliasGroups(st: ActivityState, d: LeagueData, members: Member[]): string[][] {
  const connected = new Map<string, string[]>();
  for (const m of members) {
    const who = m.discordId ?? m.userId;
    connected.set(who, [...(connected.get(who) || []), ...m.tags]);
  }
  return [
    ...seasonYears(st, d).flatMap((y) => seasonUsers(st, d, y).map((u) => [u.key, ...u.tags])),
    ...Object.values(st.stillHere || {}).flatMap((marks) => Object.entries(marks)),
    ...connected.values(),
  ];
}

type Loaded = { view: BonusView; users: PayUser[]; records: BonusRecord[]; wallet: TicketsConfig | null; dbError: string; noData: boolean };
async function load(slug: string, leagueId: string, asked: number | null, deps: BonusDeps): Promise<Loaded> {
  const { st, d, settings, confirmed } = await deps.league(slug);
  const amounts = bonusAmountsOf(settings), schedule = scheduleOf(settings);
  const news = { on: Boolean(newsFromOf(settings)), tickets: false, channel: Boolean((settings.discord as { channelId?: string | null } | undefined)?.channelId) };
  if (!st || !d) {
    const noData = Boolean(st);
    const view = { setup: false, season: d?.season.year ?? 0, seasons: [], amounts, schedule, blocked: noData ? NO_CURRENT : "", ready: true, current: false, news, events: [] };
    return { view, users: [], records: [], wallet: null, dbError: "", noData };
  }
  const seasons = seasonYears(st, d);
  const season = asked != null && seasons.includes(asked) ? asked : d.season.year;
  const [members, stored, wallet, tickets] = await Promise.all([deps.members(leagueId), deps.db.list(leagueId, season), deps.wallet(slug).catch(() => null), deps.usesTickets(slug).catch(() => false)]);
  // no user on any team is a bad read, not a league everyone left
  const accounts = confirmed ? currentAccounts(d.teams) : null;
  const current = accounts?.size ? accounts : null;
  const users = withAliases(recipients(seasonUsers(st, d, season), teamUsersNow(st, d), members, current, { playsAs: st.stillHere?.[String(season)], left: st.leftLeague?.[String(season)] }), aliasGroups(st, d, members));
  const dbError = stored.ok ? "" : stored.missing ? NOT_READY_BONUS : UNREAD;
  const blocked = dbError || (!current ? NO_CURRENT : wallet ? "" : NO_WALLET);
  // no table yet means nothing was ever paid; a failed read means nobody knows
  const records = stored.ok ? stored.rows : stored.missing ? [] : null;
  const events = bonusEvents({ weeks: weekResults(st, season), early: earlyWeeks(st, season), users, records, amounts, scheduleSet: Boolean(schedule), now: deps.now().getTime(), title: (week) => weekTitle(d, 1, week) })
    // recording a payment made by hand needs the table, not Tickets
    .map((e) => ({ ...e, rows: e.rows.map((r) => ({ ...r, canPay: r.canPay && !blocked, canPayDifference: r.canPayDifference && !blocked, canMark: r.canMark && !dbError })) }));
  return { view: { setup: true, season, seasons, amounts, schedule, blocked, ready: stored.ok, current: Boolean(current), news: { ...news, tickets }, events }, users, records: records || [], wallet, dbError, noData: false };
}

const numberOf = (x: unknown) => { const n = Number(x); return x != null && x !== "" && Number.isInteger(n) ? n : null; };
const kindOf = (x: unknown): BonusKind | null => (x === "clean" || x === "canadian" || x === "early" ? x : null);

/** One season's bonuses (null: the current one), for the news post. No viewer. Throws when it can't be read. */
export async function bonusView(slug: string, leagueId: string, season: number | null, deps: BonusDeps = realBonusDeps): Promise<BonusView> {
  return (await load(slug, leagueId, season, deps)).view;
}

export async function getBonuses(slug: string, season: string | null, deps: BonusDeps = realBonusDeps): Promise<PayoutReply> {
  try {
    const who = await commissioner(slug, deps);
    if ("status" in who) return who;
    const l = await load(slug, who.leagueId, numberOf(season), deps);
    return l.noData ? refuse(503, NO_CURRENT) : reply(200, { ok: true, ...l.view });
  } catch (e) {
    console.error("activity bonuses: the read failed", e);
    return refuse(500, "Couldn't load the weekly bonuses. Try again shortly.");
  }
}

const statusText = (r: BonusRow) => ({
  unpaid: "That can't be paid right now.", failed: "That can't be paid right now.", unlinked: "They haven't linked Discord (/connect).",
  paying: "A payment to them is already waiting.", paid: "They're already paid.", unknown: "Couldn't read the bonus records.",
}[r.status]);

type Who = { leagueId: string; userId: string };

/** Takes a paid row for the difference a higher bonus owes it. Only the winner of this goes on to UnbelievaBoat. */
async function claimDifference(deps: BonusDeps, leagueId: string, user: PayUser, record: BonusRecord, fields: Record<string, unknown>): Promise<Claimed | PayResult> {
  const aliases = [...new Set([...record.aliases, ...user.keys, ...user.tags])];
  const done = await deps.db.update(leagueId, record.id, { status: "paid", amount: record.amount }, { ...fields, error: null, aliases });
  if (!done.ok) return done.taken ? TAKEN : { result: "error", text: "Couldn't save the payout record, so nothing was sent." };
  return done.changed ? { id: record.id, prior: record.amount } : TAKEN;
}

/** "pay" sends one user's bonus, or the difference a higher one owes them; "mark" records it as paid outside the site. */
async function payOrMark(slug: string, who: Who, input: Record<string, unknown>, deps: BonusDeps): Promise<PayoutReply> {
  const marking = input.op === "mark";
  const season = numberOf(input.season), week = numberOf(input.week), kind = kindOf(input.kind), key = String(input.key || "");
  if (season == null || week == null || !kind || !key || typeof input.expect !== "number") return refuse(400, "That request wasn't understood.");
  const l = await load(slug, who.leagueId, season, deps);
  if (l.noData) return refuse(503, NO_CURRENT);
  if (l.view.season !== season) return refuse(400, "There's no activity for that season.");
  const blocked = marking ? l.dbError : l.view.blocked;
  if (blocked) return refuse(503, blocked);
  // a week has one bonus: a request for any other kind is out of date
  const event = l.view.events.find((e) => e.week === week && e.kind === kind);
  const row = event?.rows.find((r) => r.key === key);
  const user = l.users.find((u) => u.key === key);
  if (!event || !row || !user) return skip(GONE);
  if (!event.payable) return skip(event.early === "check" ? "That early advance hasn't been confirmed." : event.early === "rejected" ? "That early advance was rejected." : GONE);
  if (!(marking ? row.canMark : row.canPay || row.canPayDifference)) return skip(statusText(row));
  const amount = marking ? toMark(row) : toSend(row);
  if (amount !== input.expect) return skip(`The figure changed to ${amount.toLocaleString("en-US")} since you loaded the list. Reload and check it.`);

  const records = recordsOf(user, l.records.filter((r) => r.week === week));
  const paid = row.status === "paid" ? records.find((r) => r.status === "paid" && r.amount > 0) : undefined;
  if (row.status === "paid" && !paid) return skip(GONE);
  const by = await deps.adminName(who.userId);
  const columns: Columns = { row: { season, week }, claim: { kind } };
  const at = { db: deps.db, leagueId: who.leagueId, user, records, amount, by, now: deps.now };
  // an early bonus is claimed under the lock a Reject takes, reading the answer again: neither can go through after the other
  const claiming = <T,>(claim: () => Promise<T>): Promise<T | Outcome> => (kind !== "early" ? claim() : deps.earlyLock<T | Outcome>(who.leagueId, { result: "busy", text: EARLY_BUSY }, async () => {
    const read = await deps.league(slug).catch((e: Error) => { console.error("activity bonuses: the early advance wasn't read", e.message); return null; });
    // the page loaded the tracker a moment ago: none now is a league that couldn't be read
    if (!read?.st) return { result: "error", text: EARLY_UNREAD };
    return read.st.earlyDecisions?.[`${season}:${week}`] === "confirmed" ? claim() : { result: "taken", text: "That early advance isn't confirmed any more. Reload." };
    // busy and unread are never "taken": Pay all counts that as already paid
  }, { result: "error", text: LOCK_UNCHECKED }));
  let out: Outcome;
  if (marking && paid) {
    const got = await claiming(() => claimDifference(deps, who.leagueId, user, paid, { amount: paid.amount + amount, kind, paid_at: deps.now().toISOString(), paid_by: `${by} (difference by hand)` }));
    out = "result" in got ? got : { result: "paid", text: `Marked the ${amount.toLocaleString("en-US")} difference as paid by hand. Nothing was sent.` };
  } else if (marking) out = await claiming(() => markClaimed(at, columns));
  else {
    if (!user.account || !l.wallet) return skip(statusText(row));
    const cfg = l.wallet, account = user.account, token = crypto.randomUUID();
    const pending = { status: "paying", pending_amount: amount, pending_kind: kind, claim: token, claimed_at: deps.now().toISOString() };
    const got = await claiming(() => (paid ? claimDifference(deps, who.leagueId, user, paid, pending) : claimUnpaid(at, columns, { ...pending, source: "ub" })));
    // the reason shows in the public trade log and in UnbelievaBoat: it never names the admin (the record keeps that)
    const reason = `CFM Manager ${KIND_LABEL[kind].toLowerCase()} bonus, ${season} ${event.title}`;
    out = "result" in got ? got : await sendClaimed({
      ...at, token, paid: { kind, pending_kind: null }, dropped: { pending_kind: null },
      send: () => deps.send({ cfg, leagueId: who.leagueId, season, userId: account.userId, discordId: account.discordId, amount, reason }),
    }, got);
  }
  const status = out.result === "taken" || out.result === "busy" ? 409 : out.result === "error" ? 503 : 200;
  return reply(status, { ok: out.result === "paid", result: out.result, ...(out.result === "paid" ? { text: out.text } : { error: out.text }) });
}

/** Confirm or Reject on a flagged early advance. */
async function answerEarly(slug: string, who: Who, input: Record<string, unknown>, deps: BonusDeps): Promise<PayoutReply> {
  const season = numberOf(input.season), week = numberOf(input.week), decision = input.decision;
  if (season == null || week == null || (decision !== "confirmed" && decision !== "rejected")) return refuse(400, "That request wasn't understood.");
  const l = await load(slug, who.leagueId, season, deps);
  if (l.noData) return refuse(503, NO_CURRENT);
  const event = l.view.events.find((e) => e.week === week);
  if (l.view.season !== season || !event?.early) return refuse(409, "That week isn't flagged any more. Reload.");
  const save = async () => {
    const error = await deps.saveMark(who.leagueId, (st) => decideEarly(st, season, week, decision));
    return error ? refuse(409, error) : reply(200, { ok: true, text: decision === "confirmed" ? `${event.title}: early advance confirmed. It can be paid now.` : `${event.title}: early advance rejected.` });
  };
  if (decision === "confirmed") return save();
  // read under the lock: a claim made before it is seen here, and none can be made while it's held
  return deps.earlyLock(who.leagueId, refuse(409, EARLY_BUSY), async () => {
    const stored = await deps.db.list(who.leagueId, season);
    if (!stored.ok) return refuse(503, stored.missing ? NOT_READY_BONUS : UNREAD);
    const claimed = stored.rows.some((r) => r.week === week && (r.kind === "early" || r.pending_kind === "early"));
    return claimed ? refuse(409, "There's an early advance payment on record for that week, so it can't be rejected now.") : save();
  }, refuse(503, LOCK_UNCHECKED));
}

/** The "Congratulate bonus weeks in the news channel" switch. */
async function newsSwitch(slug: string, who: Who, on: unknown, deps: BonusDeps): Promise<PayoutReply> {
  if (typeof on !== "boolean") return refuse(400, "That request wasn't understood.");
  let from = null;
  if (on) {
    if (!(await deps.usesTickets(slug).catch(() => false))) return refuse(409, "Tickets aren't set up for this league, so bonuses can't be posted in Discord.");
    const { st, d, settings } = await deps.league(slug);
    if (!st || !d) return refuse(409, "Activity tracking isn't set up yet.");
    // not switched on until the payment records can be read
    const stored = await deps.db.list(who.leagueId, d.season.year);
    if (!stored.ok) return refuse(503, stored.missing ? NOT_READY_BONUS : UNREAD);
    // the week it was switched on: only weeks that end from here are posted
    from = newsFromOf(settings) ?? { season: d.season.year, stage: d.season.stage, week: d.season.week };
  }
  const error = await deps.saveSetting(who.leagueId, "activityBonusNews", from);
  return error ? refuse(500, error) : reply(200, { ok: true, text: on ? "Turned on. Weeks that end from now on are posted in the news channel." : "Turned off. Bonuses are paid from this page only." });
}

/** POST { op: "pay" | "mark", season, week, kind, key, expect } | { op: "resolve", season, id, as }
 *  | { op: "early", season, week, decision } | { op: "rates", clean, canadian, early } | { op: "schedule", days, time }
 *  | { op: "news", on }. */
export async function postBonuses(slug: string, input: Record<string, unknown> | null, deps: BonusDeps = realBonusDeps): Promise<PayoutReply> {
  try {
    const who = await commissioner(slug, deps);
    if ("status" in who) return who;
    if (input?.op === "pay" || input?.op === "mark") return await payOrMark(slug, who, input, deps);
    if (input?.op === "early") return await answerEarly(slug, who, input, deps);
    if (input?.op === "news") return await newsSwitch(slug, who, input.on, deps);
    if (input?.op === "rates") {
      const amounts = parseAmounts(input.clean, input.canadian, input.early);
      if (!amounts) return refuse(400, "The amounts must be whole numbers from 0 to 10,000,000.");
      const error = await deps.saveSetting(who.leagueId, "activityBonus", amounts);
      return error ? refuse(500, error) : reply(200, { ok: true, text: "Amounts saved. Bonuses already paid keep what they were paid." });
    }
    if (input?.op === "schedule") {
      const schedule = parseSchedule(input.days, input.time);
      if (schedule === undefined) return refuse(400, "Pick the days and a time, or no days to turn early advances off.");
      const error = await deps.saveSetting(who.leagueId, "activityAdvanceSchedule", schedule);
      return error ? refuse(500, error) : reply(200, { ok: true, text: schedule ? "Schedule saved. It's used from the next advance." : "Schedule removed: no early advances are flagged." });
    }
    if (input?.op === "resolve") {
      const season = numberOf(input.season), as = input.as;
      if (season == null || (as !== "paid" && as !== "failed")) return refuse(400, "That request wasn't understood.");
      const stored = await deps.db.list(who.leagueId, season);
      if (!stored.ok) return refuse(503, stored.missing ? NOT_READY_BONUS : UNREAD);
      const record = stored.rows.find((r) => r.id === input.id);
      if (!record) return refuse(409, "That one isn't there any more. Reload the list.");
      const out = await resolveClaim({ db: deps.db, leagueId: who.leagueId, record, as, by: await deps.adminName(who.userId), now: deps.now,
        paid: { kind: record.pending_kind ?? record.kind, pending_kind: null }, dropped: { pending_kind: null } });
      // the week, so its post alone is redrawn
      return out.ok ? reply(200, { ok: true, text: out.text, week: record.week }) : refuse(409, out.text);
    }
    return refuse(400, "That request wasn't understood.");
  } catch (e) {
    console.error("activity bonuses: the request failed", e);
    return refuse(500, BROKEN);
  }
}
