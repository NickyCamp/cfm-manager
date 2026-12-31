// Sending one payout: claim the row, call UnbelievaBoat once, record what happened. Never retried on its own: a call that timed out may
// have gone through, so its row stays 'paying' until an admin has looked in UnbelievaBoat and marked it. A payout made outside the site
// is recorded through the same claim, so it and a Pay can't both happen. The season payouts and the weekly bonuses (bonusApi.ts) both
// go through here; each says which columns of its own go along (Columns).
import type { Match, NewPayout, PayoutDb } from "./db";
import { freeMark, isStuck, recordedBonus, spentMark, staleSpent, staleUnsent, type Account, type PayoutRecord, type PayUser, type Rates } from "./rules";

export type Sent = { ok: boolean; id: number | null; error?: string };
export type Send = () => Promise<Sent>;

type Fields = Record<string, unknown>;
/** The columns every payment table shares. */
export type Claimable = Pick<PayoutRecord, "id" | "user_name" | "aliases" | "discord_user_id" | "status" | "amount" | "pending_amount" | "claim" | "claimed_at" | "error">;
export type ClaimStore = {
  insert(leagueId: string, row: Fields): Promise<{ ok: true; id: string } | { ok: false; taken: boolean }>;
  update(leagueId: string, id: string, match: Match, patch: Fields): Promise<{ ok: true; changed: boolean } | { ok: false; taken: boolean }>;
};
/** Who is being paid. */
export type Payee = { key: string; keys: string[]; tags: string[]; name: string; account: Account | null;
  /** The misses a season payment is for, and the free ones taken off them: kept on the record. */
  paidFree?: { misses: number; used: number };
  /** The used free misses (spend ids) this payment takes in, noted on the record (spentMark), and any other note for it. */
  spends?: string[]; notes?: string[] };
/** A table's own columns. row: what a new row is for. claim: written again whenever a row is taken. */
export type Columns = { row: Fields; claim: Fields };

type ClaimArgs = { db: PayoutDb; leagueId: string; season: number; user: PayUser; records: PayoutRecord[]; rates: Rates;
  /** Written with a streak bonus topped up or recorded by hand (rules.ts bonusMark, unsentMark). */ marks?: string[] };
export type PayArgs = ClaimArgs & {
  /** "difference": what a paid season is still short after its activity was corrected. "bonus": the No Miss streak bonus a paid
   *  season was sent without; its misses stay as they were paid, so what each part was stays readable from the record. */
  kind: "pay" | "difference" | "bonus";
  amount: number; by: string; token: string; now: () => Date; send: Send;
};
export type MarkArgs = ClaimArgs & { amount: number; by: string; now: () => Date; bonusOnly?: boolean };
export type PayResult = { result: "paid" | "failed" | "unsure" | "taken" | "error"; text: string };

const n0 = (x: number) => Math.round(x).toLocaleString("en-US");
export const TAKEN: PayResult = { result: "taken", text: "Someone is already paying this, or it's paid. Reload the list." };
const NOT_SAVED: PayResult = { result: "error", text: "Couldn't save the payout record, so nothing was sent." };
export const UNSURE_NOTE = "No clear answer from UnbelievaBoat: check UnbelievaBoat before retrying.";

/** A clear refusal (UnbelievaBoat's 4xx, or the move was never logged) means nothing moved. Anything else may have gone through. */
const refused = (error: string) => /^UnbelievaBoat (?!408)4\d\d|^Couldn't log/.test(error);

export type Claimed = { id: string; prior: number;
  /** A bonus top-up: the misses the paid record already has, which it keeps. */ misses?: number };
/** `total`: what the record holds once this payment is in. */
function aliasesOf(u: Payee, old: string[], total: number) {
  const f = u.paidFree;
  // an earlier mark for the same misses is replaced
  const kept = f ? old.filter((a) => !a.startsWith(freeMark(f.misses, 0).slice(0, -1))) : old;
  return [...new Set([...kept, ...u.keys, ...u.tags, ...(f && f.used > 0 ? [freeMark(f.misses, f.used)] : []),
    ...(u.notes ?? []), ...(u.spends ?? []).map((id) => spentMark(total, id))])];
}

/** A paid record's aliases as it's written again: the user's, and the notes that go with what's being added. */
const paidAliases = (u: Payee, r: PayoutRecord, amount: number, marks: string[] = []) =>
  [...aliasesOf(u, r.aliases.filter((x) => !staleUnsent(x, recordedBonus(r)) && !staleSpent(x, r.amount)), r.amount + amount), ...marks];

/** Takes the payment for a user nothing has been paid to, writing `fields` in one step: a new row (the table's unique keys refuse a
 *  second one) or a failed row that still says failed. Paying and marking both go through here, so only one of them can win. */
export async function claimUnpaid(a: { db: ClaimStore; leagueId: string; user: Payee; records: Claimable[] }, columns: Columns, fields: Fields): Promise<Claimed | PayResult> {
  if (a.records.some((x) => x.status !== "failed" || x.amount > 0)) return TAKEN;
  const account = a.user.account?.discordId;
  // sent or marked (amount), or about to be sent (pending_amount)
  const total = Number(fields.amount || fields.pending_amount || 0);
  const failed = a.records.filter((x) => x.status === "failed");
  // the one already holding this Discord account: moving another onto it would be refused by the unique key every time
  const again = failed.find((x) => x.discord_user_id === account) ?? failed[0];
  if (again) {
    // the rest are stale: retired first, so they hold no key. Nothing was sent for them, so stopping after this loses nothing.
    for (const r of failed) {
      if (r !== again && !(await a.db.update(a.leagueId, r.id, { status: "failed", amount: 0 }, { status: "superseded" })).ok) return NOT_SAVED;
    }
    const done = await a.db.update(a.leagueId, again.id, { status: "failed", amount: 0 },
      { ...fields, ...columns.claim, error: null, discord_user_id: account ?? again.discord_user_id, user_name: a.user.name, aliases: aliasesOf(a.user, again.aliases.filter((x) => !staleSpent(x, 0)), total) });
    if (!done.ok) return done.taken ? TAKEN : NOT_SAVED;
    return done.changed ? { id: again.id, prior: 0 } : TAKEN;
  }
  const made = await a.db.insert(a.leagueId, {
    ...columns.row, user_key: a.user.key, user_name: a.user.name, aliases: aliasesOf(a.user, [], total), discord_user_id: account ?? null,
    amount: 0, pending_amount: null, claim: null, claimed_at: null, ...columns.claim, ...fields,
  });
  if (!made.ok) return made.taken ? TAKEN : NOT_SAVED;
  return { id: made.id, prior: 0 };
}

/** Calls UnbelievaBoat for a claimed payment and records the answer. `paid`, `dropped`: the table's own columns for a payment that
 *  went through, and for one that clearly didn't. */
export async function sendClaimed(a: { db: ClaimStore; leagueId: string; amount: number; by: string; token: string; now: () => Date; send: Send; paid?: Fields; dropped?: Fields }, got: Claimed): Promise<PayResult> {
  const { id, prior } = got;
  const mine = { status: "paying" as const, claim: a.token };

  let sent: Sent;
  try { sent = await a.send(); }
  catch (e) { sent = { ok: false, id: null, error: (e as Error).message }; }

  if (sent.ok) {
    // the money is gone: try hard to say so. If it can't be saved the row stays 'paying', which can't be paid again.
    for (let attempt = 0; attempt < 3; attempt++) {
      const done = await a.db.update(a.leagueId, id, mine, {
        status: "paid", source: "ub", amount: prior + a.amount, ...a.paid, pending_amount: null,
        claim: null, move_id: sent.id, error: null, paid_at: a.now().toISOString(), paid_by: a.by,
      });
      if (done.ok && done.changed) return { result: "paid", text: `Sent ${n0(a.amount)} Tickets.` };
      if (done.ok) break;
    }
    return { result: "unsure", text: `Sent ${n0(a.amount)} Tickets, but it couldn't be recorded. Don't pay it again: mark it paid once it shows as stuck.` };
  }
  const why = sent.error || "no answer";
  if (refused(why)) {
    await a.db.update(a.leagueId, id, mine, { status: prior ? "paid" : "failed", pending_amount: null, ...a.dropped, claim: null, move_id: sent.id, error: `Not sent: ${why}`.slice(0, 300) });
    return { result: "failed", text: `Not sent: ${why.slice(0, 200)}` };
  }
  await a.db.update(a.leagueId, id, mine, { move_id: sent.id, error: `${UNSURE_NOTE} (${why})`.slice(0, 300) });
  return { result: "unsure", text: UNSURE_NOTE };
}

/** Records a payment made outside the site. No Tickets are sent. */
export async function markClaimed(a: { db: ClaimStore; leagueId: string; user: Payee; records: Claimable[]; amount: number; by: string; now: () => Date }, columns: Columns, paid: Fields = {}): Promise<PayResult> {
  const got = await claimUnpaid(a, columns, { status: "paid", source: "manual", amount: a.amount, ...paid, paid_at: a.now().toISOString(), paid_by: a.by });
  if ("result" in got) return got.result === "error" ? { result: "error", text: "Couldn't save the payout record." } : got;
  return { result: "paid", text: `Marked ${n0(a.amount)} Tickets as paid by hand. Nothing was sent.` };
}

/** An admin's answer for a stuck row, after looking in UnbelievaBoat: the pending Tickets arrived, or they didn't. */
export async function resolveClaim(a: { db: ClaimStore; leagueId: string; record: Claimable; as: "paid" | "failed"; by: string; now: () => Date; paid?: Fields; dropped?: Fields }): Promise<{ ok: boolean; text: string }> {
  const r = a.record;
  if (r.status !== "paying") return { ok: false, text: "That one isn't waiting any more. Reload the list." };
  if (!isStuck(r, a.now().getTime())) return { ok: false, text: "That payment may still be on its way. Give it a couple of minutes." };
  const clear = { pending_amount: null, claim: null };
  const done = await a.db.update(a.leagueId, r.id, { status: "paying", claim: r.claim }, a.as === "paid"
    ? { ...clear, status: "paid", source: "ub", amount: r.amount + (r.pending_amount || 0), ...a.paid, error: null, paid_at: a.now().toISOString(), paid_by: `${a.by} (marked)` }
    : { ...clear, ...a.dropped, status: r.amount ? "paid" : "failed", error: `Marked not sent by ${a.by}.` });
  if (!done.ok) return { ok: false, text: "Couldn't save that." };
  if (!done.changed) return { ok: false, text: "That one changed in the meantime. Reload the list." };
  return { ok: true, text: a.as === "paid" ? "Marked paid." : "Marked not sent: it can be paid again." };
}

// ---------- the season payout ----------

const columnsOf = (a: ClaimArgs): Columns => ({
  row: { season: a.season, misses: 0, pending_misses: null } satisfies Partial<NewPayout>,
  claim: { base: a.rates.base, per_miss: a.rates.perMiss },
});

/** Takes the row for this payment, or says why not. Only the winner of this goes on to finishPayout. */
export async function claimPayout(a: PayArgs): Promise<Claimed | PayResult> {
  const pending = { status: "paying" as const, pending_amount: a.amount, pending_misses: a.user.misses, claim: a.token, claimed_at: a.now().toISOString() };
  if (a.kind === "pay") return claimUnpaid(a, columnsOf(a), { ...pending, source: "ub" });
  const r = a.records.find((x) => x.status === "paid" && x.amount > 0 && x.discord_user_id === a.user.account!.discordId);
  if (!r) return TAKEN;
  const misses = a.kind === "bonus" ? r.misses : a.user.misses;
  // a bonus changes neither the misses nor the free ones the season was paid with
  const user = a.kind === "bonus" ? { ...a.user, paidFree: undefined, spends: undefined } : a.user;
  const done = await a.db.update(a.leagueId, r.id, { status: "paid", amount: r.amount }, { ...pending, pending_misses: misses, error: null, aliases: paidAliases(user, r, a.amount, a.marks) });
  if (!done.ok) return done.taken ? TAKEN : NOT_SAVED;
  return done.changed ? { id: r.id, prior: r.amount, misses } : TAKEN;
}

/** Records a payout an admin made outside the site: paid, for what the season is worth now. */
export const markByHand = (a: MarkArgs): Promise<PayResult> => markClaimed(a, columnsOf(a), { misses: a.user.misses });

/** Records the difference a paid season is still short (bonusOnly: its streak bonus) as sent outside the site. No Tickets are sent. One conditional update on the paid
 *  row's amount, so it and a "Pay difference" can't both happen. */
export async function markDifference(a: MarkArgs): Promise<PayResult> {
  const r = a.records.find((x) => x.status === "paid" && x.amount > 0);
  if (!r) return TAKEN;
  const user = a.bonusOnly ? { ...a.user, paidFree: undefined, spends: undefined } : a.user;
  const done = await a.db.update(a.leagueId, r.id, { status: "paid", amount: r.amount }, {
    amount: r.amount + a.amount, misses: a.bonusOnly ? r.misses : a.user.misses, aliases: paidAliases(user, r, a.amount, a.marks), error: null, paid_at: a.now().toISOString(), paid_by: `${a.by} (${a.bonusOnly ? "bonus" : "difference"} by hand)`,
  });
  if (!done.ok) return done.taken ? TAKEN : { result: "error", text: "Couldn't save the payout record." };
  return done.changed ? { result: "paid", text: `Marked the ${n0(a.amount)} ${a.bonusOnly ? "bonus" : "difference"} as paid by hand. Nothing was sent.` } : TAKEN;
}

/** Sends what claimPayout took the row for. */
export async function finishPayout(a: PayArgs, got: Claimed): Promise<PayResult> {
  return sendClaimed({ ...a, paid: { misses: got.misses ?? a.user.misses, pending_misses: null }, dropped: { pending_misses: null } }, got);
}

export async function resolvePayout(a: { db: PayoutDb; leagueId: string; record: PayoutRecord; as: "paid" | "failed"; by: string; now: () => Date }): Promise<{ ok: boolean; text: string }> {
  return resolveClaim({ ...a, paid: { misses: a.record.pending_misses ?? a.record.misses, pending_misses: null }, dropped: { pending_misses: null } });
}
