// The admin panel's Activity tab (app/api/leagues/[slug]/admin/activity-payouts) and Discord's #activity-payouts (discord/activityPayoutChannel.ts): the season's activity and payout per user, paying it,
// recording one paid outside the site, marking a stuck payment, a renamed user or one who left, the two amounts and the No Miss streak bonus. The commissioner only. Every payment is worked out again here from the activity and the
// payout records, and who runs a team right now (only they are paid); the page only says which user, and the figure it showed. What this needs from outside is passed in, for the tests.
// Nothing here writes the activity tracker's state: a failure costs this tab only.
import { confirmLeagueData, forgetLeagueData, getLeagueData } from "@/lib/league/load";
import type { LeagueData } from "@/lib/league/types";
import { markLeftLeague, markPlaysAs, playoffChoice, readActivity, safeFreeLedger, seasonUsers, seasonYears, sheetUsers, sheetYears, unwrappedWeeks, readFree, type ActivityState, type PlayoffChoice } from "@/lib/discord/activity";
import { leagueBySlug } from "@/lib/discord/links";
import { LOCK_UNREAD, withLeagueLock } from "@/lib/discord/lock";
import { updateLeagueSettings } from "@/lib/leagueSettings";
import { bookKey, discordLinkOf, moveTickets, storeWalletConfig, usesTickets, type TicketsConfig } from "@/lib/tickets";
import { supabaseAdmin } from "@/lib/supabase/server";
import { isCommissioner, memberNames, viewer } from "@/lib/marketStore";
import { payoutDb, type PayoutDb } from "./db";
import { claimPayout, finishPayout, markByHand, markDifference, resolvePayout, type PayArgs, type PayResult, type Sent } from "./pay";
import { PAYMENT_BUSY, payoutLock } from "./paidOn";
import { bonusMark, owedRows, SHEET_MARK, unsentMark, currentAccounts, parseRates, parseStreak, payoutRows, payUsers, postingOn, ratesOf, recordsOf, settleSpends, streakCfgOf, toMark, seasonState, tierAmounts, type Member, type PayoutRecord, type PayoutRow, type PayUser, type Rates, type StreakCfg } from "./rules";
import { safeStreaks } from "./streak";

export type PayoutView = {
  /** False: /activitychannels hasn't been run, so there's nothing to show. */
  setup: boolean;
  season: number; seasons: number[];
  rates: Rates;
  /** The No Miss streak bonus: whether the league has it on, and its amounts. */
  streak: StreakCfg;
  payable: boolean;
  /** The cycle's last season: it has no payout. */
  final: boolean;
  /** How playoff games count for activity (the league's choice). */
  playoffs: PlayoffChoice;
  /** A past-seasons sheet year, paid by hand before the site: only free misses used on its old misses are owed, sent or marked a
   *  row at a time (no Pay all). */
  owed: boolean;
  /** Why this season can't be paid yet ("" when it can). */
  why: string;
  /** Why no payment can be sent at all ("" when one can): the database or Tickets aren't ready. */
  blocked: string;
  rows: PayoutRow[];
  /** Why the free misses aren't in the figures ("" when they are). */
  freeNote: string;
  /** Why past-seasons sheet years aren't listed or can't be told ("" when the sheet was read). The other seasons aren't touched. */
  sheetNote: string;
  /** False: who runs each team right now couldn't be read, so nobody can be paid and nobody is shown as having left. */
  current: boolean;
  /** EA's user on each team right now, for "Now plays as…". */
  teamUsers: { name: string; team: string }[];
  /** #activity-payouts: the switch, and whether the league uses Tickets (usesTickets; without them nothing is posted, on or off). */
  channel: { on: boolean; tickets: boolean };
};
export type PayoutReply = { status: number; body: Record<string, unknown> };

export type PayoutDeps = {
  viewer(slug: string): Promise<{ userId: string | null; leagueId: string | null }>;
  isAdmin(leagueId: string, userId: string): Promise<boolean>;
  adminName(userId: string): Promise<string>;
  /** confirmed: `d` is what storage holds right now, not an old copy kept because storage couldn't be asked. */
  league(slug: string): Promise<{ st: ActivityState | null; d: LeagueData | null; settings: Record<string, unknown>; confirmed: boolean }>;
  members(leagueId: string): Promise<Member[]>;
  db: PayoutDb;
  wallet(slug: string): Promise<TicketsConfig | null>;
  /** Whether #activity-payouts is for this league at all. */
  usesTickets(slug: string): Promise<boolean>;
  send(a: { cfg: TicketsConfig; leagueId: string; season: number; userId: string; discordId: string; amount: number; reason: string }): Promise<Sent>;
  saveRates(leagueId: string, rates: Rates): Promise<string | null>;
  saveStreak(leagueId: string, cfg: StreakCfg): Promise<string | null>;
  /** Changes the payout marks in the league's activity state. */
  saveMark(leagueId: string, edit: (st: ActivityState) => void): Promise<string | null>;
  saveChannel(leagueId: string, on: boolean): Promise<string | null>;
  /** One bonus top-up at a time reads its figures and takes its row, and no free miss is undone meanwhile (paidOn.ts). */
  lock: typeof payoutLock;
  sleep(ms: number): Promise<void>;
  /** Deletes #activity-payouts and forgets its posts. */
  removeChannel(slug: string): Promise<{ problem?: string }>;
  now(): Date;
};

/** Every member's connected EA accounts and linked Discord account. Throws when the lists can't be read. */
async function leagueMembers(leagueId: string): Promise<Member[]> {
  const db = supabaseAdmin();
  const ids: string[] = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await db.from("league_members").select("user_id").eq("league_id", leagueId).order("user_id").range(from, from + 999);
    if (error) throw new Error(error.message);
    ids.push(...(data || []).map((r) => r.user_id as string));
    if ((data || []).length < 1000) break;
  }
  const tags = new Map<string, string[]>();
  for (let i = 0; i < ids.length; i += 100) {
    for (let from = 0; ; from += 1000) {
      const { data, error } = await db.from("ea_connections").select("user_id, persona_name").in("user_id", ids.slice(i, i + 100)).order("id").range(from, from + 999);
      if (error) throw new Error(error.message);
      for (const c of data || []) {
        const tag = String(c.persona_name || "").trim().toLowerCase();
        if (tag) tags.set(c.user_id as string, [...(tags.get(c.user_id as string) || []), tag]);
      }
      if ((data || []).length < 1000) break;
    }
  }
  return Promise.all([...tags].map(async ([userId, t]) => {
    // throws when the lookup fails, so a failure never reads as "not linked" (this decides who is paid)
    const d = await discordLinkOf(userId);
    return { userId, tags: t, discordId: d?.id ?? null, discordName: d?.name ?? "" };
  }));
}

export const realDeps: PayoutDeps = {
  viewer,
  isAdmin: isCommissioner,
  adminName: async (userId) => (await memberNames([userId])).get(userId) || "Commissioner",
  league: async (slug) => {
    const lg = await leagueBySlug(slug);
    const confirmed = await confirmLeagueData(slug);
    forgetLeagueData(slug);
    const d = await getLeagueData(slug);
    // without the forced and disconnected games, what's still to be counted can't be told: nothing is paid
    return { st: lg ? readActivity(lg) : null, d, settings: lg?.settings || {}, confirmed: confirmed && !d?.overlaysUnread };
  },
  members: leagueMembers,
  db: payoutDb(),
  wallet: storeWalletConfig, // real Tickets, whatever the Markets bet with
  usesTickets: (slug) => usesTickets(slug),
  send: ({ season, ...a }) => moveTickets({ ...a, book: bookKey(season, true), kind: "payout" }),
  saveRates: async (leagueId, rates) => {
    const r = await updateLeagueSettings(leagueId, (s) => { s.activityPayout = rates; return s; });
    return r.ok ? null : r.error || "Couldn't save that.";
  },
  saveStreak: async (leagueId, cfg) => {
    const r = await updateLeagueSettings(leagueId, (s) => { s.activityStreakBonus = cfg; return s; });
    return r.ok ? null : r.error || "Couldn't save that.";
  },
  // under the activity lock: an activity run saves the whole state back, and would drop a mark made while it ran
  saveMark: (leagueId, edit) => withLeagueLock<string | null>(leagueId, "activity", "Activity tracking is updating. Try again in a minute.", async () => {
    const r = await updateLeagueSettings(leagueId, (s) => {
      const st = s.activity as ActivityState | undefined;
      if (!st) return null;
      edit(st);
      return s;
    });
    return r.ok ? null : r.error || "Couldn't save that.";
  }, { unread: LOCK_UNREAD }),
  saveChannel: async (leagueId, on) => {
    const r = await updateLeagueSettings(leagueId, (s) => { s.activityPayoutPosting = on; return s; });
    return r.ok ? null : r.error || "Couldn't save that.";
  },
  lock: payoutLock,
  sleep: (ms) => new Promise((done) => setTimeout(done, ms)),
  // loaded when used: the channel's code reads this file
  removeChannel: async (slug) => (await import("@/lib/discord/activityPayoutChannel")).removePayoutChannel(slug),
  now: () => new Date(),
};

export const SHEET_UNREAD = "The past-seasons sheet couldn't be read, so its seasons aren't listed or can't be told.";
export const FINAL_WHY = "This is the cycle's final season, so it has no payout: these numbers are for the record only.";
export const NOT_READY = "The database isn't ready for payouts yet: migration 0028 hasn't been applied.";
const UNREAD = "Couldn't read the payout records, so nothing can be paid right now. Reload in a moment.";
const NO_WALLET = "Tickets aren't set up: the site needs UnbelievaBoat and the league's linked Discord server (/link).";
const BROKEN = "Something went wrong. Try again shortly.";
export const NO_TICKETS = "Tickets aren't set up for this league, so payouts can't be posted in Discord.";
export const NO_CURRENT = "Couldn't read who runs each team right now, so nothing can be paid. Try again in a moment.";
export const HAS_LEFT = "They're not on a team now (left, or renamed: check and mark), so nothing is sent.";
export const MARKED_LEFT = "They're marked as having left the league, so nothing is sent.";

const reply = (status: number, body: Record<string, unknown>): PayoutReply => ({ status, body });
const refuse = (status: number, error: string) => reply(status, { ok: false, error });
/** A refusal that is one user's own: Pay all and Mark all go on past it (oneAtATime). */
const skip = (error: string) => reply(409, { ok: false, result: "skipped", error });

type Admin = { leagueId: string; userId: string };
/** The signed-in commissioner of the league in the URL, or the reply that refuses them (the weekly bonuses ask the same). */
export async function commissioner(slug: string, deps: Pick<PayoutDeps, "viewer" | "isAdmin">): Promise<Admin | PayoutReply> {
  const v = await deps.viewer(slug);
  if (!v.userId) return refuse(401, "Sign in first.");
  if (!v.leagueId || !(await deps.isAdmin(v.leagueId, v.userId).catch(() => false))) return refuse(403, "Only the league's commissioner can do that.");
  return { leagueId: v.leagueId, userId: v.userId };
}

/** dbError: why the payout records can't be used ("" when they can). */
type Loaded = { view: PayoutView; users: PayUser[]; records: PayoutRecord[]; wallet: TicketsConfig | null; dbError: string; noData: boolean };
async function load(slug: string, leagueId: string, asked: number | null, deps: PayoutDeps): Promise<Loaded> {
  const { st, d, settings, confirmed } = await deps.league(slug);
  const rates = ratesOf(settings);
  const on = postingOn(settings);
  const playoffs = playoffChoice(settings);
  const streak = streakCfgOf(settings, slug);
  if (!st || !d) {
    // tracking is set up but there's no data to read: not the same as not set up
    const noData = Boolean(st);
    const view = { setup: false, season: d?.season.year ?? 0, seasons: [], rates, streak, playoffs, payable: false, final: false, owed: false, why: "", blocked: noData ? NO_CURRENT : "", rows: [], freeNote: "", sheetNote: "", current: false, teamUsers: [], channel: { on, tickets: false } };
    return { view, users: [], records: [], wallet: null, dbError: "", noData };
  }
  // every season's records: a free miss a payment used stays with the season it paid
  const [members, all, wallet, tickets] = await Promise.all([deps.members(leagueId), deps.db.list(leagueId, null), deps.wallet(slug).catch(() => null), deps.usesTickets(slug).catch(() => false)]);
  // no table means nothing was paid; after a failed read nobody knows what's been used, so no free misses are counted
  const freed = safeFreeLedger(st, d, members, all.ok ? all.rows : all.missing ? [] : null);
  // a past-seasons sheet year is listed once a free miss is used on one of its old misses (or was, and paid)
  const tracked = seasonYears(st, d);
  const saved: unknown = st.admin?.freeSpends;
  // while the free misses can't be worked out, a year with a use still saved stays listed (every sheet year, if none of them can be
  // read), so it says why rather than vanishing
  const usedOn = new Set((Array.isArray(saved) ? saved : []).filter((s) => (freed.note ? s && !s.undone && !s.released : freed.ledger?.covering.has(s?.id))).map((s) => s.season as number));
  const unlisted = Boolean(freed.note) && saved != null && !Array.isArray(saved);
  // a sheet that can't be read costs its own years only
  let sheetNote = freed.sheetUnread ? SHEET_UNREAD : "";
  const fromSheet = <T,>(read: () => T[]): T[] => {
    try { return read(); }
    catch (e) {
      console.error("activity payouts: the past-seasons sheet couldn't be read", slug, e instanceof Error ? e.message : e);
      sheetNote = SHEET_UNREAD;
      return [];
    }
  };
  const owedYears = [...new Set([...fromSheet(() => sheetYears(st, d)).filter((y) => unlisted || usedOn.has(y)), ...(all.ok ? all.rows : []).filter((r) => r.aliases.includes(SHEET_MARK)).map((r) => r.season)])]
    .filter((y) => !tracked.includes(y));
  const seasons = [...tracked, ...owedYears].sort((a, b) => b - a);
  const season = asked != null && seasons.includes(asked) ? asked : d.season.year;
  const owed = owedYears.includes(season);
  const activity = owed ? fromSheet(() => sheetUsers(st, d, season)) : seasonUsers(st, d, season);
  const stored = all.ok ? { ok: true as const, rows: all.rows.filter((r) => r.season === season) } : all;
  // no user on any team is a bad read, not a league everyone left
  const accounts = confirmed ? currentAccounts(d.teams) : null;
  const current = accounts?.size ? accounts : null;
  const listed = payUsers(activity, members, current, { playsAs: st.stillHere?.[String(season)], left: st.leftLeague?.[String(season)] });
  const free = readFree(freed, (ledger) =>
    listed.map((u) => ({ ...u, free: ledger?.freeFor(season, u.keys) ?? 0, spent: ledger?.spentFor(season, u.keys) ?? 0, spendIds: ledger?.spendsIn(season, u.keys) ?? [], endFree: ledger?.endFor(season, u.keys) ?? 0 })));
  // no table yet means nothing was ever paid; a failed read means nobody knows
  const records = stored.ok ? stored.rows : stored.missing ? [] : null;
  const users = settleSpends(free.value, records ?? []);
  const teamUsers = current ? d.teams.map((t) => ({ name: (t.user || "").trim(), team: t.abbr })).filter((t) => t.name).sort((a, b) => a.name.localeCompare(b.name)) : [];
  const final = st.admin?.finalSeason?.year === season;
  const state = owed ? { payable: true, why: "" } : final ? { payable: false, why: FINAL_WHY } : seasonState({ season, now: d.season, activitySeason: st.season, unwrapped: unwrappedWeeks(st, d).length });
  const dbError = stored.ok ? "" : stored.missing ? NOT_READY : UNREAD;
  const blocked = dbError || (!current ? NO_CURRENT : wallet ? "" : NO_WALLET);
  // a sheet year has no streak of its own to pay: it was paid before the site
  const streaks = streak.on && !owed ? safeStreaks({ slug, st, d, season, users, members, cfg: streak, free: free.ledger }) : undefined;
  // the streaks counting the end-of-cycle free misses too: shown, while every bonus still goes by `streaks`
  const ledger = free.ledger;
  const endStreaks = streak.on && !owed && ledger?.last != null
    ? safeStreaks({ slug, st, d, season, members, cfg: streak, users: users.map((u) => ({ ...u, free: u.free + u.endFree })), free: { ...ledger, freeFor: (y, k) => ledger.freeFor(y, k) + ledger.endFor(y, k) } })
    : undefined;
  // and without the spends, to tell what a spend has added to a bonus already paid. The covering ones are only there when the
  // saved spends were read. Only the ledger changes: a streak nets every season, the paid one too, from its spentFor.
  const unspentStreaks = streak.on && !owed && ledger?.covering.size
    ? safeStreaks({ slug, st, d, season, members, cfg: streak, users, free: { ...ledger, spentFor: () => 0 } })
    : undefined;
  const now = deps.now().getTime();
  const rows = (owed ? owedRows({ users, records, perMiss: rates.perMiss, now, unread: Boolean(free.note) }) : payoutRows({ users, records, rates, streaks, endStreaks, unspentStreaks, final, payable: state.payable, now }))
    // recording a payment made by hand needs the table, not Tickets
    .map((r) => ({ ...r, canPay: r.canPay && !blocked, canPayDifference: r.canPayDifference && !blocked, canTopUp: r.canTopUp && !blocked, canMark: r.canMark && !dbError,
      // with no way to send Tickets, a bonus paid outside is recorded instead
      canMarkTopUp: (r.canMarkTopUp || (r.canTopUp && !wallet)) && !dbError, canEnterBonus: r.canEnterBonus && !dbError }));
  return { view: { setup: true, season, seasons, rates, streak, playoffs, payable: state.payable, final, owed, why: state.why, blocked, rows, freeNote: free.note, sheetNote, current: Boolean(current), teamUsers, channel: { on, tickets } }, users, records: records || [], wallet, dbError, noData: false };
}

const seasonOf = (x: unknown) => { const n = Number(x); return x != null && x !== "" && Number.isInteger(n) ? n : null; };

/** One season's table for #activity-payouts (null: the current one). No viewer: the channel is public. Throws when it can't be read. */
export async function seasonView(slug: string, leagueId: string, season: number | null, deps: PayoutDeps = realDeps): Promise<PayoutView> {
  return (await load(slug, leagueId, season, deps)).view;
}

/** The same pay path for #activity-payouts' Pay all button, which has already checked that the presser holds the server's admin role
 *  (the site asks for the commissioner). `by` goes on the private payout record only. */
export function depsForAdmin(leagueId: string, discordUserId: string, by: string, deps: PayoutDeps = realDeps): PayoutDeps {
  return { ...deps, viewer: async () => ({ userId: `discord:${discordUserId}`, leagueId }), isAdmin: async () => true, adminName: async () => by };
}

/**
 * After a request from the site's Activity tab: redraws #activity-payouts when the request may have changed what it shows (a payment,
 * a mark, a stuck one settled, new amounts). `schedule` runs the redraw after the answer is sent. Best effort: the site's answer is
 * returned as it was, whatever happens to the redraw.
 */
export function redrawAfter(r: PayoutReply, schedule: (work: () => Promise<unknown>) => void, redraw: () => Promise<unknown>): PayoutReply {
  if (r.body.ok !== true && r.body.result !== "failed" && r.body.result !== "unsure") return r;
  const failed = (e: unknown) => console.error("activity payouts: the channel wasn't redrawn", (e as Error).message);
  try { schedule(() => redraw().catch(failed)); }
  catch (e) { failed(e); }
  return r;
}

export async function getPayouts(slug: string, season: string | null, deps: PayoutDeps = realDeps): Promise<PayoutReply> {
  try {
    const who = await commissioner(slug, deps);
    if ("status" in who) return who;
    const l = await load(slug, who.leagueId, seasonOf(season), deps);
    return l.noData ? refuse(503, NO_CURRENT) : reply(200, { ok: true, ...l.view });
  } catch (e) {
    console.error("activity payouts: the read failed", e);
    return refuse(500, "Couldn't load the activity payouts. Try again shortly.");
  }
}

const statusText = (r: PayoutRow) => ({
  projected: "This season isn't over yet.", unpaid: "That can't be paid right now.", failed: "That can't be paid right now.", nothing: "There's nothing to pay them.",
  unlinked: "They haven't linked Discord (/connect).", paying: "A payment to them is already waiting.", paid: "They're already paid.", unknown: "Couldn't read the payout records.",
  left: HAS_LEFT, final: FINAL_WHY,
}[r.status]);
/** A refusal, and why their streak bonus is still pending when it is. */
const withPending = (text: string, r: PayoutRow) => (r.bonusPending ? `${text} Their No Miss bonus is still pending: ${r.bonusPending}.` : text);
/** What a payment or a mark says when the bonus wasn't in it. */
const leftOut = (r: PayoutRow) => (r.bonusPending ? ` Their No Miss bonus is still pending, so it isn't included: ${r.bonusPending}.` : "");
type Kind = "pay" | "difference" | "bonus";
const kindOf = (x: unknown): Kind => (x === "difference" || x === "bonus" ? x : "pay");
const NO_BONUS_DUE = "There's no streak bonus waiting to be sent to them.";

/** What a payment record keeps as its misses: the ones that were paid for, free misses off. paidBonus and a later difference read
 *  it back, so it has to match the amount. A sheet year's record keeps how many used free misses it paid for instead, and is
 *  marked as that. Either notes which spends it took in. */
const paidFor = (u: PayUser, r: PayoutRow, owed: boolean) => {
  const spends = r.spent > 0 ? u.spendIds : undefined;
  if (owed) return { ...u, misses: r.spent, spends, notes: [SHEET_MARK] };
  const misses = r.misses - r.free - r.spent;
  return { ...u, misses, paidFree: { misses, used: r.free }, spends };
};
/** A season that isn't listed: why it can't be told, when something couldn't be read. */
function noSeason(l: Loaded): PayoutReply {
  const why = l.dbError || l.view.freeNote || l.view.sheetNote;
  return why ? refuse(503, why) : refuse(400, "There's no activity for that season.");
}
/** A new record's amounts: a sheet year has no base payout, only the amount per used free miss. */
const ratesFor = (v: PayoutView): Rates => (v.owed ? { base: 0, perMiss: v.rates.perMiss } : v.rates);
/** What a top-up of `amount` leaves out, as its note (unsentMark). */
const unsentOf = (r: PayoutRow, amount: number) => (r.unsent ? [unsentMark(r.bonus + amount, r.unsent)] : []);

/** How often a top-up looks again for the one ahead of it, and how long it waits in between. */
const TRIES = 20, WAIT_MS = 500;

/** `fn` with no other locked payment of the league's being read or taken, and no free miss being undone. One already going is
 *  waited for. `no`: the reply when the lock can't be had. */
async function alone<T>(who: Admin, deps: PayoutDeps, fn: () => Promise<T>, no: (status: number, error: string) => PayoutReply = refuse): Promise<T | PayoutReply> {
  const busy = no(409, PAYMENT_BUSY);
  for (let left = TRIES; ; left--) {
    const out = await deps.lock<T | PayoutReply>(who.leagueId, busy, fn, no(503, LOCK_UNREAD));
    if (out !== busy || left <= 1) return out;
    await deps.sleep(WAIT_MS);
  }
}

/** A payment or a mark that takes in a used free miss is claimed under the lock an undo takes, so neither slips past the other. */
const LOCK_FIRST: PayoutReply = { status: 0, body: {} };
/** Whether this one does: a paid row's ordinary difference takes in no use it hasn't already. */
const takesIn = (r: PayoutRow) => r.spent > 0 && (r.status !== "paid" || r.spendDue);

async function pay(slug: string, who: Admin, input: Record<string, unknown>, deps: PayoutDeps): Promise<PayoutReply> {
  const season = seasonOf(input.season), key = String(input.key || ""), kind = kindOf(input.kind);
  if (season == null || !key || typeof input.expect !== "number") return refuse(400, "That request wasn't understood.");
  const claim = (locked: boolean) => claimFor(slug, who, { season, key, kind, expect: input.expect as number, locked }, deps);
  // A top-up's figures, and a payment's that takes in a used free miss, are read and the row taken under the lock; the Tickets are
  // sent after it, the row already saying they're on the way. Any other payment or difference doesn't take it: the row's own claim
  // keeps them single.
  let taken = kind === "bonus" ? await alone(who, deps, () => claim(true)) : await claim(false);
  // only this user's waits when the lock can't be had: Pay all goes on to the next
  if (taken === LOCK_FIRST) taken = await alone(who, deps, () => claim(true), (_, error) => skip(error));
  if ("status" in taken) return taken;
  return payReply(await finishPayout(taken.args, taken.got), kind, taken.leftOut);
}

const payReply = (out: PayResult, kind: Kind, note: string) => reply(out.result === "taken" ? 409 : out.result === "error" ? 503 : 200,
  { ok: out.result === "paid", result: out.result, ...(out.result === "paid" ? { text: `${out.text}${kind === "pay" ? note : ""}` } : { error: out.text }) });

/** pay's checks and its claim: the row taken and what's to be sent, or the reply that says why not. */
async function claimFor(slug: string, who: Admin, o: { season: number; key: string; kind: Kind; expect: number; locked: boolean }, deps: PayoutDeps) {
  const { season, key, kind } = o;
  const l = await load(slug, who.leagueId, season, deps);
  if (l.noData) return refuse(503, NO_CURRENT);
  if (l.view.season !== season) return noSeason(l);
  if (l.view.blocked) return refuse(503, l.view.blocked);
  if (l.view.owed && (l.view.freeNote || l.view.sheetNote)) return refuse(503, l.view.freeNote || l.view.sheetNote);
  const row = l.view.rows.find((r) => r.key === key);
  const user = l.users.find((u) => u.key === key);
  if (!l.view.payable) return refuse(409, l.view.why);
  if (!row || !user) return skip("That user isn't on the season's list any more. Reload.");
  const amount = kind === "pay" ? row.payout : kind === "difference" ? row.difference : row.topUp;
  if (!(kind === "pay" ? row.canPay : kind === "difference" ? row.canPayDifference : row.canTopUp) || !user.account || !l.wallet) {
    const gone = row.status === "left" || (kind !== "pay" && row.left && amount > 0);
    return skip(withPending(gone ? (row.markedLeft ? MARKED_LEFT : HAS_LEFT) : kind === "bonus" && row.status === "paid" && !row.topUp ? NO_BONUS_DUE : statusText(row), row));
  }
  if (amount !== o.expect) return skip(`The figure changed to ${amount.toLocaleString("en-US")} since you loaded the list. Reload and check it.`);
  if (!o.locked && takesIn(row)) return LOCK_FIRST;
  const by = await deps.adminName(who.userId);
  const cfg = l.wallet, account = user.account;
  const args: PayArgs = {
    db: deps.db, leagueId: who.leagueId, season, user: paidFor(user, row, l.view.owed), records: recordsOf(user, l.records), kind, amount, rates: ratesFor(l.view), by,
    token: crypto.randomUUID(), now: deps.now, marks: kind === "bonus" ? unsentOf(row, amount) : [],
    // the reason shows in the public trade log and in UnbelievaBoat: it never names the admin (activity_payouts keeps that)
    send: () => deps.send({ cfg, leagueId: who.leagueId, season, userId: account.userId, discordId: account.discordId, amount, reason: `CFM Manager activity payout, ${season} season` }),
  };
  const got = await claimPayout(args);
  return "result" in got ? payReply(got, kind, "") : { args, got, leftOut: leftOut(row) };
}

async function mark(slug: string, who: Admin, input: Record<string, unknown>, deps: PayoutDeps, locked: boolean): Promise<PayoutReply> {
  const season = seasonOf(input.season), key = String(input.key || "");
  if (season == null || !key || typeof input.expect !== "number") return refuse(400, "That request wasn't understood.");
  const l = await load(slug, who.leagueId, season, deps);
  if (l.noData) return refuse(503, NO_CURRENT);
  if (l.view.season !== season) return noSeason(l);
  if (l.dbError) return refuse(503, l.dbError);
  if (l.view.owed && (l.view.freeNote || l.view.sheetNote)) return refuse(503, l.view.freeNote || l.view.sheetNote);
  const row = l.view.rows.find((r) => r.key === key);
  const user = l.users.find((u) => u.key === key);
  if (!l.view.payable) return refuse(409, l.view.why);
  if (!row || !user) return skip("That user isn't on the season's list any more. Reload.");
  const bonusOnly = input.kind === "bonus";
  // while the streak can't be told, the admin says which tier amount they paid
  const typed = bonusOnly && row.canEnterBonus;
  if (!(bonusOnly ? row.canMarkTopUp || typed : row.canMark)) return skip(withPending(bonusOnly && row.status === "paid" && !row.topUp ? NO_BONUS_DUE : statusText(row), row));
  const amount = typed ? input.expect : bonusOnly ? row.topUp : toMark(row);
  if (typed) {
    const tiers = tierAmounts(l.view.streak);
    if (!tiers.includes(amount)) return refuse(400, `A No Miss bonus is one of ${tiers.map((x) => x.toLocaleString("en-US")).join(", ")}.`);
  } else if (amount !== input.expect) return skip(`The figure changed to ${amount.toLocaleString("en-US")} since you loaded the list. Reload and check it.`);
  if (!locked && takesIn(row)) return LOCK_FIRST;
  const out = await (row.status === "paid" ? markDifference : markByHand)({
    db: deps.db, leagueId: who.leagueId, season, user: paidFor(user, row, l.view.owed), records: recordsOf(user, l.records), amount, rates: ratesFor(l.view), by: await deps.adminName(who.userId), now: deps.now, bonusOnly,
    marks: bonusOnly ? [bonusMark(typed, row.bonus + amount), ...unsentOf(row, amount)] : [],
  });
  const status = out.result === "taken" ? 409 : out.result === "error" ? 503 : 200;
  return reply(status, { ok: out.result === "paid", result: out.result, ...(out.result === "paid" ? { text: `${out.text}${row.status === "paid" ? "" : leftOut(row)}` } : { error: out.text }) });
}

/** "Now plays as…" (op "here") and "Left the league" (op "left") on a row, and their undos. Neither sends nor records a payment:
 *  they only say whether the user counts as in the league for that season. */
async function markUser(slug: string, who: Admin, input: Record<string, unknown>, deps: PayoutDeps): Promise<PayoutReply> {
  const season = seasonOf(input.season), key = String(input.key || ""), on = input.on;
  if (season == null || !key || typeof on !== "boolean") return refuse(400, "That request wasn't understood.");
  const l = await load(slug, who.leagueId, season, deps);
  if (l.noData) return refuse(503, NO_CURRENT);
  if (l.view.season !== season) return noSeason(l);
  const row = l.view.rows.find((r) => r.key === key);
  const user = l.users.find((u) => u.key === key);
  if ((!row || !user) && l.view.owed && (l.view.freeNote || l.view.sheetNote)) return refuse(503, l.view.freeNote || l.view.sheetNote);
  if (!row || !user) return refuse(409, "That user isn't on the season's list any more. Reload.");
  // every name and account of theirs, the row's own first
  const keys = [...new Set([user.key, ...user.keys, ...user.tags])];
  const changed = "That changed in the meantime. Reload the list.";
  let edit: (st: ActivityState) => void, done: string;
  if (input.op === "left") {
    if (on === row.markedLeft) return refuse(409, changed);
    edit = (st) => markLeftLeague(st, season, keys, on);
    done = on ? `Marked as left the league for ${season}.` : "Mark taken off.";
  } else if (on) {
    if (!l.view.current) return refuse(503, NO_CURRENT);
    if (row.markedLeft) return refuse(409, "They're marked as having left: undo that first.");
    if (!row.left) return refuse(409, "They're already counted as in the league. Reload the list.");
    const tag = String(input.tag || "").trim().toLowerCase();
    if (!l.view.teamUsers.some((t) => t.name.toLowerCase() === tag)) return refuse(409, "That gamertag isn't on a team now. Reload the list.");
    edit = (st) => markPlaysAs(st, season, keys, tag);
    done = `Marked for ${season}.`;
  } else {
    if (!row.playsAs) return refuse(409, changed);
    edit = (st) => markPlaysAs(st, season, keys, null);
    done = "Mark taken off.";
  }
  const error = await deps.saveMark(who.leagueId, edit);
  return error ? refuse(409, error) : reply(200, { ok: true, text: done });
}

/** The #activity-payouts switch. Turning it off deletes the bot's channel; turning it on leaves making it to the redraw that follows. */
async function channelSwitch(slug: string, who: Admin, on: unknown, deps: PayoutDeps): Promise<PayoutReply> {
  if (typeof on !== "boolean") return refuse(400, "That request wasn't understood.");
  if (on && !(await deps.usesTickets(slug).catch(() => false))) return refuse(409, NO_TICKETS);
  const error = await deps.saveChannel(who.leagueId, on);
  if (error) return refuse(500, error);
  if (on) return reply(200, { ok: true, text: "Turned on. #activity-payouts appears in Discord shortly, or at the next sync." });
  // off is saved first, so nothing makes the channel again while it's being deleted
  const { problem } = await deps.removeChannel(slug).catch((e) => {
    console.error("activity payouts: the channel wasn't removed", (e as Error).message);
    return { problem: "The #activity-payouts channel couldn't be deleted: delete it by hand." };
  });
  return reply(200, { ok: true, text: problem ? `Turned off. ${problem}` : "Turned off. The bot's #activity-payouts channel and its posts are gone." });
}

/** POST { op: "streak", on, two, three, four } | { op: "pay", season, key, kind: "pay" | "difference" | "bonus", expect } | { op: "mark", season, key, expect, kind?: "bonus" } (on a pending bonus, `expect` is the tier amount paid outside) | { op: "resolve", season, id, as }
 *  | { op: "rates", base, perMiss } | { op: "channel", on }
 *  | { op: "here", season, key, on, tag? } | { op: "left", season, key, on }. */
export async function postPayouts(slug: string, input: Record<string, unknown> | null, deps: PayoutDeps = realDeps): Promise<PayoutReply> {
  try {
    const who = await commissioner(slug, deps);
    if ("status" in who) return who;
    if (input?.op === "pay") return await pay(slug, who, input, deps);
    if (input?.op === "mark") {
      const record = (locked: boolean) => mark(slug, who, input, deps, locked);
      if (input.kind === "bonus") return await alone(who, deps, () => record(true));
      const out = await record(false);
      return out === LOCK_FIRST ? await alone(who, deps, () => record(true), (_, error) => skip(error)) : out;
    }
    if (input?.op === "channel") return await channelSwitch(slug, who, input.on, deps);
    if (input?.op === "here" || input?.op === "left") return await markUser(slug, who, input, deps);
    if (input?.op === "streak") {
      const cfg = parseStreak(input.on, input.two, input.three, input.four);
      if (!cfg) return refuse(400, "Each bonus must be a whole number from 0 to 10,000,000.");
      const error = await deps.saveStreak(who.leagueId, cfg);
      return error ? refuse(500, error) : reply(200, { ok: true, text: cfg.on ? "No Miss streak bonus saved. A bonus already paid stays as it was; a line paid without one can be topped up from its row." : "No Miss streak bonus turned off. Seasons already paid keep what they were paid." });
    }
    if (input?.op === "rates") {
      const rates = parseRates(input.base, input.perMiss);
      if (!rates) return refuse(400, "Both amounts must be whole numbers from 0 to 10,000,000.");
      const error = await deps.saveRates(who.leagueId, rates);
      return error ? refuse(500, error) : reply(200, { ok: true, text: "Amounts saved. Seasons already paid keep the amounts they were paid with." });
    }
    if (input?.op === "resolve") {
      const season = seasonOf(input.season), as = input.as;
      if (season == null || (as !== "paid" && as !== "failed")) return refuse(400, "That request wasn't understood.");
      const stored = await deps.db.list(who.leagueId, season);
      if (!stored.ok) return refuse(503, stored.missing ? NOT_READY : UNREAD);
      const record = stored.rows.find((r) => r.id === input.id);
      if (!record) return refuse(409, "That one isn't there any more. Reload the list.");
      const out = await resolvePayout({ db: deps.db, leagueId: who.leagueId, record, as, by: await deps.adminName(who.userId), now: deps.now });
      return out.ok ? reply(200, { ok: true, text: out.text }) : refuse(409, out.text);
    }
    return refuse(400, "That request wasn't understood.");
  } catch (e) {
    console.error("activity payouts: the request failed", e);
    return refuse(500, BROKEN);
  }
}
