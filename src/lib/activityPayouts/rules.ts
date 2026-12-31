// The activity payout (Nick, 2026-12-22): per user per season, a base amount less an amount per miss, never below 0. No proration.
// Added into the same payment, where the league has it on: the No Miss streak bonus (Nick, 2026-12-28; streak.ts). Only users who run a
// team in the league right now are paid. Pure: no database, no network, safe in the browser. The users and their totals come from the
// activity tracker (seasonUsers in discord/activity.ts).
import type { SeasonUser } from "@/lib/discord/activity";

export type Rates = { base: number; perMiss: number };
export const DEFAULT_RATES: Rates = { base: 100_000, perMiss: 15_000 };
export const MAX_AMOUNT = 10_000_000;

const amountOk = (x: unknown): x is number => typeof x === "number" && Number.isInteger(x) && x >= 0 && x <= MAX_AMOUNT;

/** The league's amounts (leagues.settings.activityPayout), else the defaults. */
export function ratesOf(settings: Record<string, unknown> | null | undefined): Rates {
  const r = (settings?.activityPayout || {}) as Partial<Rates>;
  return { base: amountOk(r.base) ? r.base : DEFAULT_RATES.base, perMiss: amountOk(r.perMiss) ? r.perMiss : DEFAULT_RATES.perMiss };
}

/** The No Miss streak bonus (leagues.settings.activityStreakBonus): 2, 3, and 4 or more No Miss seasons in a row. Only the highest
 *  one reached is paid: they don't stack. */
export type StreakCfg = { on: boolean; two: number; three: number; four: number };
export const DEFAULT_STREAK = { two: 10_000, three: 25_000, four: 50_000 };
export const STREAK_MAX = 4;

/** On for NCL unless switched off; off for any other league unless switched on. */
export function streakCfgOf(settings: Record<string, unknown> | null | undefined, slug: string): StreakCfg {
  const s = (settings?.activityStreakBonus || {}) as Partial<StreakCfg>;
  const amount = (x: unknown, fallback: number) => (amountOk(x) ? x : fallback);
  return { on: typeof s.on === "boolean" ? s.on : slug === "ncl", two: amount(s.two, DEFAULT_STREAK.two), three: amount(s.three, DEFAULT_STREAK.three), four: amount(s.four, DEFAULT_STREAK.four) };
}

export const streakBonus = (seasons: number, c: StreakCfg) => (!c.on || seasons < 2 ? 0 : seasons === 2 ? c.two : seasons === 3 ? c.three : c.four);

/** A whole amount typed into the tab (or already a number), else null. */
const typed = (x: unknown) => { const n = typeof x === "string" && /^\d+$/.test(x.trim()) ? Number(x) : x; return amountOk(n) ? n : null; };

/** The streak form, or null when it can't be used. */
export function parseStreak(on: unknown, two: unknown, three: unknown, four: unknown): StreakCfg | null {
  const a = typed(two), b = typed(three), c = typed(four);
  return typeof on === "boolean" && a != null && b != null && c != null ? { on, two: a, three: b, four: c } : null;
}

/** A user's No Miss streak going into a season's payout (streak.ts). known false: it can't be told, and the bonus depends on it (the
 *  bonus is pending); `why` says what's missing (when known: what ended the streak). */
export type Streak = { seasons: number; known: boolean; bonus: number; why: string };

/** The tab's "Post payouts in #activity-payouts" switch (leagues.settings.activityPayoutPosting), off unless turned on. */
export const postingOn = (settings: Record<string, unknown> | null | undefined) => settings?.activityPayoutPosting === true;

/** The amounts typed into the tab, or null when they can't be used. */
export function parseRates(base: unknown, perMiss: unknown): Rates | null {
  const b = typed(base), p = typed(perMiss);
  return b != null && p != null ? { base: b, perMiss: p } : null;
}

export const payoutFor = (misses: number, r: Rates) => Math.max(0, r.base - r.perMiss * misses);

/**
 * Whether a season can be paid. It is over once its playoffs are done (the league is in that year's offseason, data stage 2) or the
 * league is in a later year. Its counts must also be final: misses are only counted by the wrap-up after an advance.
 */
export function seasonState(o: { season: number; now: { year: number; stage: number }; activitySeason: number; unwrapped: number }): { payable: boolean; over: boolean; why: string } {
  const over = o.now.year > o.season || (o.now.year === o.season && o.now.stage >= 2);
  if (!over) return { payable: false, over, why: "This season isn't over yet, so these are projections. It can be paid once the playoffs are done." };
  if (o.season === o.activitySeason) {
    if (o.now.year > o.season) return { payable: false, over, why: "Activity tracking hasn't closed this season yet. It does at the next sync." };
    if (o.unwrapped) return { payable: false, over, why: "The last weeks' misses aren't counted yet. That happens at the next sync." };
  }
  return { payable: true, over, why: "" };
}

/** A league member's site account: the EA accounts connected to it (lowercase) and the Discord account linked with /connect. */
export type Member = { userId: string; tags: string[]; discordId: string | null; discordName: string };
export type Account = { userId: string; discordId: string; discordName: string };

/** Whether a user runs a team in the league right now. "unknown": who runs the teams couldn't be read, or which account this user was
 *  can't be told. Only "yes" is ever paid. */
export type Here = "yes" | "left" | "unknown";

/** One person to pay: activity users who turn out to be the same Discord account are one, their misses added up. */
export type PayUser = { key: string; keys: string[]; tags: string[]; name: string; teams: string[]; played: number; misses: number; account: Account | null; unlinked: string; here: Here;
  /** Free misses used on this season's (freeMisses.ts): the payout and streak take them off `misses`. spent: held ones put on it
   *  afterwards (spendIds: which), taken off the same way. endFree: cleared after the cycle ended, for the numbers only. */
  free?: number; spent?: number; endFree?: number; spendIds?: string[];
  /** Set by settleSpends: payments no row matches that are this one's by a use they paid for, and whether one of its uses is on
   *  another row's payment. */
  adopted?: string[]; elsewhere?: boolean;
  /** The gamertags a commissioner says they now play as, and whether one marked them as having left. */
  playsAs: string[]; markedLeft: boolean };

/** A season's marks from the Activity tab (ActivityState.stillHere and leftLeague). */
export type Marks = { playsAs?: Record<string, string>; left?: readonly string[] };

/** The EA accounts (lowercase) on a team in the latest data. EA's names as they are, and nothing from the activity tracker: its saved
 *  owners, team names and admin changes outlast a user who left, or name the wrong account. */
export const currentAccounts = (teams: { user?: string }[]) => new Set(teams.map((t) => (t.user || "").trim().toLowerCase()).filter(Boolean));

/** `current`: currentAccounts, or null when it couldn't be read. */
export function payUsers(users: SeasonUser[], members: Member[], current: ReadonlySet<string> | null, marks: Marks = {}): PayUser[] {
  const out: PayUser[] = [];
  const byDiscord = new Map<string, PayUser>();
  // most games first, so a merged user goes by the name they mostly played under
  for (const u of [...users].sort((a, b) => b.played + b.missed - (a.played + a.missed) || a.key.localeCompare(b.key))) {
    const names = [u.key, ...u.tags];
    // only for a user whose own accounts are known: a mark never says who played a season that can't be told
    const playsAs = u.tags.length ? [...new Set(names.flatMap((k) => (Object.prototype.hasOwnProperty.call(marks.playsAs ?? {}, k) ? [marks.playsAs![k]] : [])))] : [];
    const markedLeft = names.some((k) => marks.left?.includes(k));
    // the new gamertag finds the account too: connecting it overwrites the old one on the site
    const matches = members.filter((m) => m.discordId && m.tags.some((t) => u.tags.includes(t) || playsAs.includes(t)));
    const ids = new Set(matches.map((m) => m.discordId!));
    const account = ids.size === 1 ? { userId: matches[0].userId, discordId: matches[0].discordId!, discordName: matches[0].discordName } : null;
    const same = account && byDiscord.get(account.discordId);
    if (same) {
      same.keys.push(u.key);
      same.tags = [...new Set([...same.tags, ...u.tags])];
      same.teams = [...new Set([...same.teams, ...u.teams])];
      same.played += u.played;
      same.misses += u.missed;
      same.playsAs = [...new Set([...same.playsAs, ...playsAs])];
      same.markedLeft ||= markedLeft;
      continue;
    }
    const p: PayUser = {
      key: u.key, keys: [u.key], tags: [...u.tags], name: u.name, teams: [...u.teams], played: u.played, misses: u.missed, account, here: "unknown", playsAs, markedLeft,
      unlinked: account ? "" : !u.tags.length ? "The tracker can't tell which account this was that season." : ids.size > 1 ? (playsAs.length ? "The old and new gamertags are linked to different Discord accounts." : "Two Discord accounts match this gamertag.") : "No site account with this gamertag has linked Discord (/connect).",
    };
    if (account) byDiscord.set(account.discordId, p);
    out.push(p);
  }
  // after merging, so any of a user's names and accounts counts: the ones they played on, and any other connected under their Discord
  // account. "Left the league" beats all of it; "now plays as" replaces it, so they're out once that gamertag is.
  for (const p of out) {
    if (p.markedLeft) { p.here = "left"; continue; }
    if (!current || !p.tags.length) continue;
    const linked = p.account ? members.filter((m) => m.discordId === p.account!.discordId).flatMap((m) => m.tags) : [];
    p.here = (p.playsAs.length ? p.playsAs : [...p.tags, ...linked]).some((t) => current.has(t)) ? "yes" : "left";
  }
  return out;
}

/** What can happen to one user's payment alone, so Pay all and Mark all go on to the next. Anything else (signed out, the database
 *  not ready, no answer from the server or from UnbelievaBoat) would hit everyone. */
const ONE_USERS = new Set(["paid", "failed", "taken", "skipped"]);

/** Pay all and Mark all: one user at a time. Returns how many weren't tried. */
export async function oneAtATime<T>(items: T[], one: (item: T) => Promise<{ result?: string }>): Promise<number> {
  for (const [i, item] of items.entries()) {
    const { result } = await one(item);
    if (!result || !ONE_USERS.has(result)) return items.length - i - 1;
  }
  return 0;
}

/** A row of activity_payouts (migration 0028). */
export type PayoutRecord = {
  id: string; user_key: string; user_name: string; aliases: string[]; discord_user_id: string | null;
  /** "superseded": a second failed row for the same user, retired when the other was retried (never listed). */
  status: "paying" | "paid" | "failed" | "superseded";
  /** "manual": an admin recorded it as paid outside the site. */
  source: "ub" | "manual";
  amount: number; misses: number; pending_amount: number | null; pending_misses: number | null; base: number; per_miss: number;
  claim: string | null; claimed_at: string | null; move_id: number | null; error: string | null; paid_at: string | null; paid_by: string | null;
  season: number;
};

/** How long a 'paying' row with no answer is left alone before an admin may mark it (UnbelievaBoat is given 10 s). */
export const STUCK_MS = 2 * 60_000;
export const isStuck = (r: Pick<PayoutRecord, "status" | "error" | "claimed_at">, now: number) => r.status === "paying" && (Boolean(r.error) || !r.claimed_at || now - Date.parse(r.claimed_at) > STUCK_MS);

/** "left": on no team in EA's data (they left, or renamed) or marked as left, and nothing was sent to them. */
export type RowStatus = "final" | "projected" | "unpaid" | "nothing" | "unlinked" | "paying" | "paid" | "failed" | "unknown" | "left";
export type PayoutRow = {
  /** "": a payment whose user is no longer on the season's activity list. */
  key: string;
  name: string; teams: string[]; games: number;
  /** The games actually missed, and how many of them free misses cover. spent: held ones put on them later. endFree: cleared at
   *  the end of the cycle, never paid for. */
  misses: number; free: number; spent: number; endFree: number;
  /** No Miss seasons in a row counting those too, when that's not `streak` (no bonus goes by it). */
  endStreak: number | null;
  /** What the season is worth on the activity counted now, `bonus` included. */
  payout: number;
  /** The No Miss streak bonus in `payout`: a paid row keeps the one it was paid with. */
  bonus: number;
  /** No Miss seasons in a row ending with this one; null: not worked out (switched off, can't be told, or no user). `streakWhy`:
   *  what ended it. */
  streak: number | null; streakWhy: string;
  /** Why the bonus can't be told yet ("" otherwise). It's left out of `payout`; the rest is payable as usual. */
  bonusPending: string;
  /** A paid row that was sent no bonus and has earned one: what an admin can still send, on its own (never part of Pay all). */
  topUp: number; canTopUp: boolean;
  /** The part of their streak's rise that top-up leaves out, noted on the record with it (unsentMark). */
  unsent: number;
  /** That bonus can be recorded as paid outside the site, where it can't be sent from here. */
  canMarkTopUp: boolean;
  /** A paid row whose bonus can't be told: an amount (one of the tiers) paid outside the site can be recorded on it. */
  canEnterBonus: boolean;
  status: RowStatus;
  /** They're on no team right now, or marked as left (a paid row keeps status "paid"). */
  left: boolean;
  /** A commissioner's marks, each of which can be undone. */
  playsAs: string | null; markedLeft: boolean;
  discordName: string | null;
  /** Not linked because which account held the team that season can't be told. */
  whoUnknown: boolean;
  /** Tickets confirmed sent, or recorded as paid by hand. */
  paid: number; paidAt: string | null; paidBy: string | null; byHand: boolean;
  /** payout - paid on a paid row (positive: still owed; negative: paid too much). */
  difference: number;
  /** What's owed comes from a free miss used on an old miss, on a season already paid: sent or marked from this row, never by
   *  Pay all. */
  spendDue: boolean;
  /** The record an admin marks when `stuck`. */
  recordId: string | null; pending: number | null; stuck: boolean;
  note: string;
  /** Money owed that's held back: one of their free misses is recorded on another row's payment (ON_ANOTHER_ROW). */
  heldBack: boolean;
  canPay: boolean; canPayDifference: boolean;
  /** Can be recorded as paid outside the site (no Tickets sent; needs no Discord link). */
  canMark: boolean;
};

/** Whether a row offers "Now plays as": someone on no team now whose figures a new name would still change. In the final season
 *  that's the numbers, so every such row does. */
export const offersPlaysAs = (r: Pick<PayoutRow, "status" | "left" | "markedLeft" | "difference">, o: { final: boolean; streakOn: boolean }) =>
  !r.markedLeft && (r.status === "left" || (r.left && (o.final || r.difference > 0 || (o.streakOn && r.status === "paid"))));

/** What "paid by hand" records: a paid row's difference, else the season's payout. */
export const toMark = (r: Pick<PayoutRow, "status" | "payout" | "difference">) => (r.status === "paid" ? r.difference : r.payout);

/** Whether a row that's held back would otherwise have money to send or record. */
const owing = (status: RowStatus, payout: number, difference: number, topUp = 0) =>
  (status === "paid" ? difference > 0 || topUp > 0 : payout > 0 && (status === "unpaid" || status === "failed" || status === "unlinked" || status === "left"));

/** The records that belong to a user: by Discord account, or by any activity name or EA account they share. */
export function recordsOf<R extends Pick<PayoutRecord, "id" | "discord_user_id" | "user_key" | "aliases">>(u: PayUser, records: R[]): R[] {
  const mine = new Set([...u.keys, ...u.tags]);
  return records.filter((r) => u.adopted?.includes(r.id) || (u.account && r.discord_user_id === u.account.discordId) || mine.has(r.user_key) || r.aliases.some((a) => mine.has(a)));
}

export const ON_ANOTHER_ROW = "A free miss on this row is already recorded as paid on another row: check that one before paying anything here.";

/** A payment that took a used free miss in stays with that use, however its row has been renamed or relinked since. Each row keeps
 *  just as many spend ids as it has used ones (those on its own payments first). A payment no row matches goes
 *  to the row holding a use it paid for; a row whose use is on another row's payment is neither paid nor marked (`elsewhere`).
 *  `records`: one season's. */
export function settleSpends<U extends PayUser>(users: U[], records: readonly PayoutRecord[]): U[] {
  const list = [...records];
  const own = users.map((u) => recordsOf(u, list));
  const matched = new Set(own.flat().map((r) => r.id));
  const onOwn = own.map((rs) => new Set(rs.flatMap(spentOn)));
  const recorded = new Set(list.flatMap(spentOn));
  const taken = new Set<string>();
  const ids = users.map(() => [] as string[]);
  for (const fits of [(i: number, id: string) => onOwn[i].has(id), () => true]) {
    users.forEach((u, i) => {
      for (const id of u.spendIds ?? []) {
        if (ids[i].length < (u.spent ?? 0) && !taken.has(id) && fits(i, id)) { ids[i].push(id); taken.add(id); }
      }
    });
  }
  const adopted = users.map(() => [] as string[]);
  for (const r of list) {
    if (matched.has(r.id)) continue;
    const paidFor = spentOn(r);
    const i = ids.findIndex((mine) => mine.some((id) => paidFor.includes(id)));
    if (i >= 0) adopted[i].push(r.id);
  }
  return users.map((u, i) => {
    const here = new Set([...own[i], ...list.filter((r) => adopted[i].includes(r.id))].flatMap(spentOn));
    return { ...u, spendIds: ids[i], adopted: adopted[i], elsewhere: ids[i].some((id) => recorded.has(id) && !here.has(id)) };
  });
}

/** The streak bonus a paid record included: what was sent over the season's own figure. */
export const paidBonus = (r: Pick<PayoutRecord, "amount" | "misses" | "base" | "per_miss">) => Math.max(0, r.amount - payoutFor(r.misses, { base: r.base, perMiss: r.per_miss }));

/** A bonus recorded by hand is also written among the record's aliases (no name or account can look like this), as the total
 *  recorded so far: what two records hold can't always be told from their amounts. "typed": the admin gave the amount while the
 *  streak couldn't be told, so anything a later streak gives over it is still owed. */
export const bonusMark = (typed: boolean, total: number) => `bonus:${typed ? "typed" : "known"}:${total}`;
const BONUS_MARK = /^bonus:(typed|known):(\d+)$/;

/** A streak bonus top-up also notes what it left out: the part of what their streak gave then that no free miss had caused, tied to
 *  the total the record holds once it's in. That part is never sent from here afterwards. */
export const unsentMark = (total: number, unsent: number) => `unsent:${total}:${unsent}`;
const UNSENT_MARK = /^unsent:(\d+):(\d+)$/;
/** The note of a top-up that never went in, on a record holding `held`: dropped when the record is next written. */
export const staleUnsent = (alias: string, held: number) => Number(UNSENT_MARK.exec(alias)?.[1] ?? 0) > held;
/** What the records' `held` bonus stands for: itself, or with what a top-up left out. */
export function coveredBonus(records: readonly Pick<PayoutRecord, "aliases">[], held: number): number {
  return Math.max(held, ...records.flatMap((r) => r.aliases).flatMap((a) => { const m = UNSENT_MARK.exec(a); return m && Number(m[1]) <= held ? [Number(m[1]) + Number(m[2])] : []; }));
}

/** The free misses a payment used, among the record's aliases like the bonus mark. Kept with the misses it paid for, so the mark of
 *  a difference that didn't go through (the row keeps its old misses) isn't the one read back. */
export const freeMark = (misses: number, used: number) => `free:${misses}:${used}`;
/** How many free misses a record that keeps `misses` was paid with. */
export function freeUsed(r: Pick<PayoutRecord, "aliases">, misses: number): number {
  const marks = r.aliases.flatMap((a) => { const m = /^free:(\d+):(\d+)$/.exec(a); return m && Number(m[1]) === misses ? [Number(m[2])] : []; });
  return marks.length ? marks[marks.length - 1] : 0;
}

/** A payment of a season's pay notes each used free miss it took off (a spend), tied to the total the record holds once it's in:
 *  that one can't be undone afterwards (paidOn.ts). */
export const spentMark = (total: number, id: string) => `spent:${total}:${id}`;
const SPENT_MARK = /^spent:(\d+):(.+)$/;
/** The note of a payment that never went in, on a record holding `held`: dropped when the record is next written. */
export const staleSpent = (alias: string, held: number) => Number(SPENT_MARK.exec(alias)?.[1] ?? 0) > held;
/** The spends a record has paid for, or may have (a payment with no clear answer yet). */
export function spentOn(r: Pick<PayoutRecord, "aliases" | "status" | "amount" | "pending_amount">): string[] {
  const held = r.amount + (r.status === "paying" ? r.pending_amount ?? 0 : 0);
  return r.aliases.flatMap((a) => { const m = SPENT_MARK.exec(a); return m && Number(m[1]) <= held ? [m[2]] : []; });
}
/** Marks the record of a past-seasons sheet year (owedRows): all of it is for used free misses, none of it a streak bonus. */
export const SHEET_MARK = "owed:sheet";
/** How many used free misses a record has paid for: what a row whose user is no longer listed still shows. */
const spendsPaid = (r: PayoutRecord) => new Set(spentOn(r)).size;

/** The streak bonus a record holds or may hold: sent, marked by hand, or still waiting for an answer. */
export function recordedBonus(r: Pick<PayoutRecord, "aliases" | "status" | "amount" | "misses" | "pending_amount" | "pending_misses" | "base" | "per_miss">): number {
  if (r.aliases.includes(SHEET_MARK)) return 0;
  const marked = r.aliases.flatMap((a) => { const m = BONUS_MARK.exec(a); return m ? [Number(m[2])] : []; });
  const waiting = r.status === "paying" ? r.amount + (r.pending_amount ?? 0) - payoutFor(r.pending_misses ?? r.misses, { base: r.base, perMiss: r.per_miss }) : 0;
  return Math.max(0, r.amount > 0 ? paidBonus(r) : 0, waiting, ...marked);
}

// Misses are shown after free misses everywhere (Nick, 2026-12-30): a number one lowered gets an asterisk, explained once.
export const USED_NOTE = "* a free miss was used";
export const starred = (n: number | string, used: boolean) => `${n}${used ? "*" : ""}`;
/** A payout row's misses after every free miss on the season, and whether any was used. */
export const remaining = (r: { misses: number; free: number; spent: number; endFree: number }) => {
  const used = r.free + r.spent + r.endFree;
  return { misses: r.misses - used, used: used > 0 };
};

/** Whether Pay all sends a row's payout or difference. */
export const inPayAll = (r: Pick<PayoutRow, "canPay" | "canPayDifference" | "spendDue">) => !r.spendDue && (r.canPay || r.canPayDifference);
/** Whether "Mark season paid by hand" records it. */
export const inMarkAll = (r: Pick<PayoutRow, "canMark" | "spendDue">) => !r.spendDue && r.canMark;

/** The amounts an admin can record as a bonus paid outside the site. */
export const tierAmounts = (c: StreakCfg) => [...new Set([c.two, c.three, c.four])].filter((x) => x > 0 && x <= c.four);

/** `streaks`: by user key, only when the league has the bonus on. endStreaks: the same counting the end-of-cycle free misses.
 *  unspentStreaks: the same without the spends, given only when one covers something.
 *  final: the cycle's last season, which has no payout: the numbers only. */
export function payoutRows(o: { users: PayUser[]; records: PayoutRecord[] | null; rates: Rates; payable: boolean; now: number; streaks?: ReadonlyMap<string, Streak>; endStreaks?: ReadonlyMap<string, Streak>; unspentStreaks?: ReadonlyMap<string, Streak>; final?: boolean }): PayoutRow[] {
  const used = new Set<string>();
  const row = (u: PayUser | null, records: PayoutRecord[]): PayoutRow => {
    const paying = records.find((r) => r.status === "paying");
    const paidRecords = records.filter((r) => r.amount > 0);
    const paid = paidRecords.reduce((s, r) => s + r.amount, 0);
    const first = paidRecords[0];
    const failed = records.find((r) => r.status === "failed");
    // a paid season keeps the amounts it was paid with: only the activity can change what it's worth
    const rates = first ? { base: first.base, perMiss: first.per_miss } : o.rates;
    // someone no longer listed: the record keeps the misses paid for, so the free ones it used, from grants or put on afterwards,
    // go back on for the games missed
    const goneFree = u ? 0 : freeUsed(first || records[0], (first || records[0]).misses);
    const goneSpent = u ? 0 : spendsPaid(first || records[0]);
    const misses = u ? u.misses : (first || records[0]).misses + goneFree + goneSpent;
    // the final season pays no bonus, so none is pending or waiting on it
    const s = u && !o.final ? o.streaks?.get(u.key) : undefined;
    const count = u ? (o.final ? (o.endStreaks ?? o.streaks)?.get(u.key) : s) : undefined;
    const ended = u ? o.endStreaks?.get(u.key) : undefined;
    // a paid season keeps the bonus it was paid with; one paid without a bonus can still be topped up (below)
    const marks = paidRecords.flatMap((r) => r.aliases).flatMap((a) => { const m = BONUS_MARK.exec(a); return m ? [{ typed: m[1] === "typed", total: Number(m[2]) }] : []; });
    const recorded = first ? Math.max(0, ...paidRecords.map(paidBonus), ...marks.map((m) => m.total)) : 0;
    const bonus = first ? recorded : s?.known ? s.bonus : 0;
    // never more than were missed: a free miss pays nothing by itself
    const free = u ? Math.min(u.free ?? 0, misses) : goneFree;
    const spent = u ? Math.min(u.spent ?? 0, misses - free) : goneSpent;
    const endFree = u ? Math.min(u.endFree ?? 0, misses - free - spent) : 0;
    const payout = u && !o.final ? payoutFor(misses - free - spent, rates) + bonus : paid;
    const fromSpends = u && !o.final ? payoutFor(misses - free - spent, rates) - payoutFor(misses - free, rates) : 0;
    const bonusPending = s && !s.known && !recorded ? s.why : "";
    // A free miss put on an old miss raised what their streak gives: on top of a bonus already paid, only the rise over both what
    // was paid (with what an earlier top-up left out) and what they'd get with no spends at all is sent. (Paid with no bonus: all
    // of it, the usual way.)
    const plain = u ? o.unspentStreaks?.get(u.key) : undefined;
    const reach = s?.known ? s.bonus : 0;
    const without = plain?.known ? plain.bonus : recorded;
    const due = !first || !s?.known ? 0 : !recorded || marks.some((m) => m.typed) ? Math.max(0, reach - recorded)
      : plain ? Math.max(0, reach - Math.max(coveredBonus(paidRecords, recorded), without)) : 0;
    const unsent = due ? reach - recorded - due : 0;
    const left = u?.here === "left";
    const here = u?.here === "yes";
    const status: RowStatus = !o.records ? "unknown" : paying ? "paying" : paid ? "paid" : o.final ? "final" : left ? "left" : !o.payable ? "projected"
      : !u?.account ? "unlinked" : payout === 0 ? "nothing" : failed ? "failed" : "unpaid";
    const difference = status === "paid" ? payout - paid : 0;
    // not once every one on the season has been paid for: a later difference from a corrected count is an ordinary one
    const settledSpends = new Set(records.flatMap(spentOn));
    const spendDue = difference > 0 && fromSpends > 0 && (u?.spendIds?.some((id) => !settledSpends.has(id)) ?? true);
    const sameAccount = Boolean(first && u?.account && u.account.discordId === first.discord_user_id);
    const topUp = status === "paid" ? due : 0;
    // sent only onto a single record: with two, which one holds the bonus can't be read back from what was sent
    const sendable = here && sameAccount && paidRecords.length === 1;
    const notes = [
      !u ? "Not on this season's activity list any more." : "",
      u?.playsAs.length ? `Marked: now plays as ${u.playsAs.join(", ")}.` : "",
      u && u.keys.length > 1 ? `Counts ${u.keys.length} activity names as one user.` : "",
      u && records[0] && !u.keys.includes(records[0].user_key) ? `Paid under the name ${records[0].user_name}.` : "",
      status === "unlinked" ? u!.unlinked : "",
      spendDue ? `${Math.min(difference, fromSpends).toLocaleString("en-US")} of what's owed is for a free miss used on an old miss: it's sent or marked from this row, not by Pay all.` : "",
      first && s?.known && s.bonus - recorded > due ? `Their No Miss streak now gives ${s.bonus.toLocaleString("en-US")} (paid with ${recorded.toLocaleString("en-US")}): ${due ? `only ${due.toLocaleString("en-US")} of the difference is sent from here` : "the difference isn't sent from here"}.` : "",
      recorded && s?.known && s.bonus < recorded ? `Paid with a ${recorded.toLocaleString("en-US")} streak bonus; the counts now give ${s.bonus.toLocaleString("en-US")}.` : "",
      topUp && !left && paidRecords.length > 1 ? "Paid in two records: send the streak bonus by hand, then record it here." : "",
      topUp && left ? "Not on a team now, so the streak bonus isn't sent." : "",
      topUp && !left && !sameAccount ? "The payment on record isn't to their linked Discord account: send the streak bonus by hand." : "",
      paying?.error || (status === "failed" ? failed?.error : status === "paid" ? first?.error : "") || "",
      difference > 0 && !sameAccount && !left ? (first.discord_user_id ? "The linked Discord account isn't the one that was paid: send any difference by hand." : "No Discord account was recorded with this payment: send any difference by hand.") : "",
      u?.elsewhere ? ON_ANOTHER_ROW : "",
    ];
    const open = o.payable && !u?.elsewhere;
    return {
      key: u?.key ?? "", name: u?.name ?? records[0].user_name, teams: u?.teams ?? [], games: u ? u.played + u.misses : 0, misses, free, spent, endFree, payout, bonus, streak: count?.known ? count.seasons : null, streakWhy: count?.known ? count.why : "",
      endStreak: !o.final && ended?.known && count?.known && ended.seasons !== count.seasons ? ended.seasons : null, bonusPending, topUp, unsent: status === "paid" ? unsent : 0, status, left,
      canTopUp: o.payable && topUp > 0 && sendable,
      canMarkTopUp: o.payable && topUp > 0 && !sendable,
      canEnterBonus: o.payable && status === "paid" && Boolean(bonusPending), playsAs: u?.playsAs[0] ?? null, markedLeft: Boolean(u?.markedLeft),
      discordName: u?.account?.discordName ?? null, whoUnknown: status === "unlinked" && !u!.tags.length,
      paid, paidAt: first?.paid_at ?? null, paidBy: first?.paid_by ?? null, byHand: first?.source === "manual", difference, spendDue,
      recordId: paying?.id ?? null, pending: paying?.pending_amount ?? null, stuck: Boolean(paying && isStuck(paying, o.now)),
      note: notes.filter(Boolean).join(" "),
      heldBack: Boolean(u?.elsewhere) && owing(status, payout, difference, topUp),
      canPay: open && here && (status === "unpaid" || status === "failed"),
      canPayDifference: open && here && difference > 0 && sameAccount,
      // recording a payment sends nothing, so it's open for someone who has left
      // and for a difference Pay can't send (another Discord account or none on record, or they've left), so it doesn't show owed
      // forever. A used free miss's difference can be sent or recorded, as the admin chooses.
      canMark: open && payout > 0 && (status === "unpaid" || status === "failed" || status === "unlinked" || status === "left" || (difference > 0 && (spendDue || !(here && sameAccount)))),
    };
  };
  const rows = o.users.map((u) => {
    const mine = recordsOf(u, o.records || []);
    mine.forEach((r) => used.add(r.id));
    return row(u, mine);
  });
  // money already sent (or maybe sent) stays listed even when its user is gone from the activity
  for (const r of o.records || []) if (!used.has(r.id) && (r.amount > 0 || r.status === "paying")) rows.push(row(null, [r]));
  return rows.sort((a, b) => a.name.localeCompare(b.name));
}

/** A past-seasons sheet year's table (Nick, 2026-12-30): those seasons were paid by hand before the site, so all that's owed is
 *  perMiss for each free miss used on one of their old misses (a grant's owes nothing). Sent or marked one row at a time, never by
 *  Pay all. Only users with one, or with a payment, are listed. `users`: the sheet's (sheetUsers in discord/activity.ts).
 *  unread: the free misses couldn't be worked out, so what was paid isn't said to be short or over. None are counted then, so only
 *  paid rows are listed, with nothing to send or mark. */
export function owedRows(o: { users: PayUser[]; records: PayoutRecord[] | null; perMiss: number; now: number; unread?: boolean }): PayoutRow[] {
  const used = new Set<string>();
  const sent = (r: PayoutRecord) => r.amount > 0 || r.status === "paying";
  const row = (u: PayUser | null, records: PayoutRecord[]): PayoutRow => {
    const paying = records.find((r) => r.status === "paying");
    const paidRecords = records.filter((r) => r.amount > 0);
    const paid = paidRecords.reduce((s, r) => s + r.amount, 0);
    const first = paidRecords[0];
    const failed = records.find((r) => r.status === "failed");
    // someone no longer on the sheet: what was paid for, all of it used free misses
    const goneSpent = u ? 0 : spendsPaid(first || records[0]);
    const misses = u ? u.misses : goneSpent;
    const free = Math.min(u?.free ?? 0, misses);
    const spent = u ? Math.min(u.spent ?? 0, misses - free) : goneSpent;
    const endFree = Math.min(u?.endFree ?? 0, misses - free - spent);
    // a season already paid on keeps the amount it was paid with
    const perMiss = first ? first.per_miss : o.perMiss;
    const payout = u && !o.unread ? spent * perMiss : paid;
    const left = u?.here === "left";
    const here = u?.here === "yes";
    const status: RowStatus = !o.records ? "unknown" : paying ? "paying" : paid ? "paid" : left ? "left" : !u?.account ? "unlinked" : payout === 0 ? "nothing" : failed ? "failed" : "unpaid";
    const difference = status === "paid" ? payout - paid : 0;
    const sameAccount = Boolean(first && u?.account && u.account.discordId === first.discord_user_id);
    const notes = [
      !u ? "Not on this season's sheet any more." : "",
      u?.playsAs.length ? `Marked: now plays as ${u.playsAs.join(", ")}.` : "",
      spent ? `${spent} free miss${spent === 1 ? "" : "es"} used on old misses, ${perMiss.toLocaleString("en-US")} each.` : "",
      status === "unlinked" ? u!.unlinked : "",
      paying?.error || (status === "failed" ? failed?.error : status === "paid" ? first?.error : "") || "",
      difference > 0 && !sameAccount && !left ? "The linked Discord account isn't the one that was paid: send any difference by hand." : "",
      u && records[0] && !u.keys.includes(records[0].user_key) ? `Paid under the name ${records[0].user_name}.` : "",
      u?.elsewhere ? ON_ANOTHER_ROW : "",
    ];
    const open = !u?.elsewhere;
    return {
      key: u?.key ?? "", name: u?.name ?? records[0].user_name, teams: u?.teams ?? [], games: u ? u.played + u.misses : 0, misses, free, spent, endFree, payout,
      bonus: 0, streak: null, streakWhy: "", endStreak: null, bonusPending: "", topUp: 0, unsent: 0, canTopUp: false, canMarkTopUp: false, canEnterBonus: false,
      status, left, playsAs: u?.playsAs[0] ?? null, markedLeft: Boolean(u?.markedLeft), discordName: u?.account?.discordName ?? null, whoUnknown: status === "unlinked" && !u!.tags.length,
      paid, paidAt: first?.paid_at ?? null, paidBy: first?.paid_by ?? null, byHand: first?.source === "manual", difference, spendDue: true,
      recordId: paying?.id ?? null, pending: paying?.pending_amount ?? null, stuck: Boolean(paying && isStuck(paying, o.now)),
      note: notes.filter(Boolean).join(" "),
      heldBack: Boolean(u?.elsewhere) && owing(status, payout, difference),
      canPay: open && here && (status === "unpaid" || status === "failed"),
      canPayDifference: open && here && difference > 0 && sameAccount,
      // everything owed here is a used free miss's, so it can be sent or recorded, as the admin chooses
      canMark: open && payout > 0 && (status === "unpaid" || status === "failed" || status === "unlinked" || status === "left" || difference > 0),
    };
  };
  const rows = o.users.flatMap((u) => {
    const mine = recordsOf(u, o.records || []);
    mine.forEach((r) => used.add(r.id));
    return u.spent || mine.some(sent) ? [row(u, mine)] : [];
  });
  for (const r of o.records || []) if (!used.has(r.id) && sent(r)) rows.push(row(null, [r]));
  return rows.sort((a, b) => a.name.localeCompare(b.name));
}
