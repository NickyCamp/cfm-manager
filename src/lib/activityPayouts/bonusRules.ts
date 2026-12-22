// The weekly Ticket bonuses (Nick, 2026-12-22): regular season weeks only, paid to every user who runs a team at pay time.
//   clean     every user game that week was played by its users
//   canadian  exactly one user game forced or simmed
//   early     the week ended on an earlier day than the league's advance schedule (schedule.ts), once an admin confirms it
// They don't stack: a week earns one, the highest (early, then clean, then canadian). A flagged week that nobody has answered holds
// its clean or canadian bonus. One paid before the early advance was confirmed is topped up by the difference, never paid in full again.
// What a week was comes from the activity tracker (weekResults and earlyWeeks in discord/activity.ts). Pure: no database, no network,
// safe in the browser.
import type { EarlyWeek, SeasonUser, WeekResult } from "@/lib/discord/activity";
import { isStuck, MAX_AMOUNT, payUsers, recordsOf, type Marks, type Member, type PayoutRecord, type PayUser } from "./rules";

export type BonusKind = "clean" | "canadian" | "early";
export type Amounts = Record<BonusKind, number>;
export const DEFAULT_AMOUNTS: Amounts = { clean: 2_500, canadian: 1_000, early: 10_000 };
export const KIND_LABEL: Record<BonusKind, string> = { clean: "Clean week", canadian: "Canadian clean week", early: "Extreme early advance" };
/** Which bonus wins a week. */
const RANK: Record<BonusKind, number> = { canadian: 1, clean: 2, early: 3 };

const amountOk = (x: unknown): x is number => typeof x === "number" && Number.isInteger(x) && x >= 0 && x <= MAX_AMOUNT;

/** The league's amounts (leagues.settings.activityBonus), else the defaults. */
export function bonusAmountsOf(settings: Record<string, unknown> | null | undefined): Amounts {
  const r = (settings?.activityBonus || {}) as Partial<Amounts>;
  const of = (k: BonusKind) => (amountOk(r[k]) ? r[k]! : DEFAULT_AMOUNTS[k]);
  return { clean: of("clean"), canadian: of("canadian"), early: of("early") };
}

/** The amounts typed into the tab, or null when they can't be used. */
export function parseAmounts(clean: unknown, canadian: unknown, early: unknown): Amounts | null {
  const n = (x: unknown) => (typeof x === "string" && /^\d+$/.test(x.trim()) ? Number(x) : x);
  const a = { clean: n(clean), canadian: n(canadian), early: n(early) };
  return amountOk(a.clean) && amountOk(a.canadian) && amountOk(a.early) ? (a as Amounts) : null;
}

/** A row of activity_bonuses (migration 0029): one per user per week. kind: the bonus its confirmed amount was paid for.
 *  pending_kind: the one being sent now. */
export type BonusRecord = Omit<PayoutRecord, "misses" | "pending_misses" | "base" | "per_miss"> & { week: number; kind: BonusKind; pending_kind: BonusKind | null };

/**
 * Who gets a bonus: every user who runs a team right now, by the same rule as the season payout (payUsers), with its "now plays as"
 * and "left the league" marks. `activity`: the season's users from the tracker. `teams`: EA's user on each team now, so a user with
 * no counted game yet is in too.
 */
export function recipients(activity: SeasonUser[], teams: { ea: string; team: string; name: string }[], members: Member[], current: ReadonlySet<string> | null, marks: Marks = {}): PayUser[] {
  if (!current) return [];
  const covered = new Set(activity.flatMap((u) => [...u.tags, ...(u.tags.length ? [u.key, ...u.tags].flatMap((k) => (marks.playsAs && Object.prototype.hasOwnProperty.call(marks.playsAs, k) ? [marks.playsAs[k]] : [])) : [])]));
  const names = new Set(activity.map((u) => u.name.toLowerCase()));
  const extra = new Map<string, SeasonUser>();
  for (const t of teams) {
    const tag = t.ea.toLowerCase();
    if (covered.has(tag)) continue;
    const had = extra.get(tag);
    // a team's name can still be the one its last user goes by: then this one goes by their gamertag
    if (had) had.teams.push(t.team);
    else extra.set(tag, { key: tag, name: names.has(t.name.toLowerCase()) ? t.ea : t.name, teams: [t.team], tags: [tag], played: 0, missed: 0 });
  }
  const out: PayUser[] = [];
  // two unlinked rows on the same account are one person (linked ones are merged by payUsers already)
  const byTag = new Map<string, PayUser>();
  for (const p of payUsers([...activity, ...extra.values()], members, current, marks)) {
    if (p.here !== "yes") continue;
    const mine = (p.playsAs.length ? p.playsAs : p.tags).filter((t) => current.has(t));
    const same = !p.account ? mine.map((t) => byTag.get(t)).find(Boolean) : undefined;
    if (same) { same.keys.push(...p.keys); same.tags = [...new Set([...same.tags, ...p.tags])]; continue; }
    mine.forEach((t) => byTag.set(t, p));
    out.push(p);
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * Adds to each user's keys every other name and gamertag that shares a group with one of theirs (a season's name and accounts, a
 * "now plays as" mark, the gamertags connected on the site). So a payment recorded under an old one is still theirs (recordsOf) and
 * a new record keeps them all: any match is "already paid".
 */
export function withAliases(users: PayUser[], groups: string[][]): PayUser[] {
  return users.map((u) => {
    const ids = new Set([...u.keys, ...u.tags]);
    for (let grew = true; grew; ) {
      grew = false;
      for (const g of groups) {
        if (!g.some((x) => ids.has(x))) continue;
        for (const x of g) if (!ids.has(x)) { ids.add(x); grew = true; }
      }
    }
    return { ...u, keys: [...new Set([...u.keys, ...ids])] };
  });
}

/** leagues.settings.activityBonusNews: the league's week when the congratulations post was switched on. */
export type NewsFrom = { season: number; stage: number; week: number };

/** Null: the post is off. */
export function newsFromOf(settings: Record<string, unknown> | null | undefined): NewsFrom | null {
  const s = settings?.activityBonusNews as Partial<NewsFrom> | null | undefined;
  return s && [s.season, s.stage, s.week].every(Number.isInteger) ? (s as NewsFrom) : null;
}

/** Whether a regular season week (0-based) hadn't ended when the post was switched on. */
export const endsAfter = (from: NewsFrom, season: number, week: number) =>
  season > from.season || (season === from.season && (from.stage === 0 || (from.stage === 1 && week >= from.week)));

export type BonusStatus = "unpaid" | "failed" | "unlinked" | "paying" | "paid" | "unknown";
export type BonusRow = {
  /** "": a payment whose user isn't on a team any more. */
  key: string;
  name: string; discordName: string | null;
  status: BonusStatus;
  /** What Pay would send, what is being sent, or what was paid. */
  amount: number;
  /** Still owed to someone paid a lower bonus before this one was earned. */
  difference: number;
  paidAt: string | null; paidBy: string | null; byHand: boolean;
  recordId: string | null; pending: number | null; stuck: boolean;
  note: string;
  canPay: boolean; canPayDifference: boolean;
  /** Can be recorded as paid outside the site (no Tickets sent; needs no Discord link). */
  canMark: boolean;
};

/** What Pay would send this row, and what "paid by hand" would record. */
export const toSend = (r: BonusRow) => (r.canPay ? r.amount : r.canPayDifference ? r.difference : 0);
export const toMark = (r: BonusRow) => (r.status === "paid" ? r.difference : r.amount);

export type BonusEvent = {
  /** 0-based, shown as `title`. */
  week: number; title: string;
  /** The one bonus the week is for. */
  kind: BonusKind;
  /** The amount now. */
  amount: number;
  /** False: something was paid for this week and it no longer earns a bonus. */
  qualifies: boolean;
  /** An early advance flag's answer: "check" is waiting for an admin. Null: not flagged. */
  early: "check" | "confirmed" | "rejected" | null;
  /** The bonus held back while the flag is unanswered. */
  held: "clean" | "canadian" | null;
  /** Can be paid: it qualifies, and no flag is waiting. */
  payable: boolean;
  /** When the next week was first seen and when the advance was due (flagged only). */
  seenAt: string | null; dueAt: string | null;
  note: string;
  rows: BonusRow[];
};

export function bonusEvents(o: {
  weeks: WeekResult[]; early: EarlyWeek[]; users: PayUser[];
  /** null: the records couldn't be read. */
  records: BonusRecord[] | null;
  amounts: Amounts; scheduleSet: boolean; now: number; title: (week: number) => string;
}): BonusEvent[] {
  const records = o.records || [];
  const money = (r: BonusRecord) => r.amount > 0 || r.status === "paying";
  // a week the tracker can't account for earns nothing yet
  const played = new Map(o.weeks.filter((w) => !w.unknown && w.spoiled <= 1).map((w) => [w.week, w.spoiled ? "canadian" as const : "clean" as const]));
  // with the schedule taken away nothing is flagged; an answer already given stands
  const flags = new Map(o.early.filter((w) => o.scheduleSet || w.decision === "confirmed").map((w) => [w.week, w]));

  const rowsOf = (e: Omit<BonusEvent, "rows">): BonusRow[] => {
    const ofWeek = records.filter((r) => r.week === e.week);
    const used = new Set<string>();
    const row = (u: PayUser | null, mine: BonusRecord[]): BonusRow => {
      const paying = mine.find((r) => r.status === "paying");
      const paidRecords = mine.filter((r) => r.amount > 0);
      const paid = paidRecords.reduce((s, r) => s + r.amount, 0);
      const first = paidRecords[0];
      const failed = mine.find((r) => r.status === "failed");
      const status: BonusStatus = !o.records ? "unknown" : paying ? "paying" : first ? "paid" : !u?.account ? "unlinked" : failed ? "failed" : "unpaid";
      // only a higher bonus than the one paid owes more: a change of amounts never reopens a paid week
      const difference = status === "paid" && e.payable && RANK[e.kind] > Math.max(...paidRecords.map((r) => RANK[r.kind])) ? Math.max(0, e.amount - paid) : 0;
      const sameAccount = Boolean(first && u?.account && u.account.discordId === first.discord_user_id);
      const notes = [
        !u ? "Not on a team now." : "",
        first && first.kind !== e.kind && e.qualifies ? `Paid as the ${KIND_LABEL[first.kind].toLowerCase()} bonus.${difference ? " Only the difference is owed." : ""}` : "",
        difference && u && !sameAccount ? (first.discord_user_id && u.account ? "The linked Discord account isn't the one that was paid: send the difference by hand." : "No Discord account to match the earlier payment: send the difference by hand.") : "",
        status === "unlinked" ? u!.unlinked : "",
        paying?.error || (status === "failed" ? failed?.error : status === "paid" ? first?.error : "") || "",
      ];
      const open = e.payable && Boolean(u) && e.amount > 0;
      return {
        key: u?.key ?? "", name: u?.name ?? mine[0].user_name, discordName: u?.account?.discordName ?? null, status,
        amount: status === "paid" ? paid : paying?.pending_amount ?? e.amount, difference,
        paidAt: first?.paid_at ?? null, paidBy: first?.paid_by ?? null, byHand: first?.source === "manual",
        recordId: paying?.id ?? null, pending: paying?.pending_amount ?? null, stuck: Boolean(paying && isStuck(paying, o.now)),
        note: notes.filter(Boolean).join(" "),
        canPay: open && (status === "unpaid" || status === "failed"),
        canPayDifference: open && difference > 0 && sameAccount,
        canMark: open && (status === "unpaid" || status === "failed" || status === "unlinked" || difference > 0),
      };
    };
    const rows = e.qualifies ? o.users.map((u) => {
      const mine = recordsOf(u, ofWeek);
      mine.forEach((r) => used.add(r.id));
      return row(u, mine);
    }) : [];
    // money already sent (or maybe sent) stays listed, whoever has left since
    for (const r of ofWeek) if (!used.has(r.id) && money(r)) rows.push(row(null, [r]));
    return rows.sort((a, b) => a.name.localeCompare(b.name));
  };

  const weeks = [...new Set([...played.keys(), ...flags.keys(), ...records.filter(money).map((r) => r.week)])].sort((a, b) => a - b);
  return weeks.map((week) => {
    const base = played.get(week) ?? null, flag = flags.get(week);
    const state = flag ? flag.decision ?? "check" : null;
    const isEarly = state !== null && (state !== "rejected" || !base);
    const paidAs = records.find((r) => r.week === week && money(r))?.kind;
    const kind: BonusKind = isEarly ? "early" : base ?? paidAs!;
    const qualifies = isEarly || Boolean(base);
    const e: Omit<BonusEvent, "rows"> = {
      week, title: o.title(week), kind, amount: o.amounts[kind], qualifies, early: state,
      held: state === "check" ? base : null,
      payable: qualifies && state !== "check" && !(isEarly && state === "rejected"),
      seenAt: flag?.at ?? null, dueAt: flag?.due ?? null,
      note: !qualifies ? "This week no longer earns a bonus; what was paid stays on record."
        : state === "check" && base ? `Holds the ${KIND_LABEL[base].toLowerCase()} bonus until you confirm or reject.`
        : state === "rejected" && base ? "Early advance rejected." : "",
    };
    return { ...e, rows: rowsOf(e) };
  });
}
