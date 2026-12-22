// Sending one payout: claim the row, call UnbelievaBoat once, record what happened. Never retried on its own: a call that timed out may
// have gone through, so its row stays 'paying' until an admin has looked in UnbelievaBoat and marked it. A payout made outside the site
// is recorded through the same claim, so it and a Pay can't both happen.
import type { NewPayout, PayoutDb } from "./db";
import { isStuck, type PayoutRecord, type PayUser, type Rates } from "./rules";

export type Sent = { ok: boolean; id: number | null; error?: string };
export type Send = () => Promise<Sent>;

type ClaimArgs = { db: PayoutDb; leagueId: string; season: number; user: PayUser; records: PayoutRecord[]; rates: Rates };
export type PayArgs = ClaimArgs & {
  /** "difference": what a paid season is still short after its activity was corrected. */
  kind: "pay" | "difference";
  amount: number; by: string; token: string; now: () => Date; send: Send;
};
export type MarkArgs = ClaimArgs & { amount: number; by: string; now: () => Date };
export type PayResult = { result: "paid" | "failed" | "unsure" | "taken" | "error"; text: string };

const n0 = (x: number) => Math.round(x).toLocaleString("en-US");
const TAKEN: PayResult = { result: "taken", text: "Someone is already paying this, or it's paid. Reload the list." };
const NOT_SAVED: PayResult = { result: "error", text: "Couldn't save the payout record, so nothing was sent." };
export const UNSURE_NOTE = "No clear answer from UnbelievaBoat: check UnbelievaBoat before retrying.";

/** A clear refusal (UnbelievaBoat's 4xx, or the move was never logged) means nothing moved. Anything else may have gone through. */
const refused = (error: string) => /^UnbelievaBoat (?!408)4\d\d|^Couldn't log/.test(error);

type Claimed = { id: string; prior: number };
const aliasesOf = (u: PayUser, old: string[]) => [...new Set([...old, ...u.keys, ...u.tags])];

/** Takes the season for a user nothing has been paid to, writing `fields` in one step: a new row (the table's unique keys refuse a
 *  second one) or a failed row that still says failed. Paying and marking both go through here, so only one of them can win. */
async function claimUnpaid(a: ClaimArgs, fields: Partial<Omit<NewPayout, "season">> & Pick<PayoutRecord, "status" | "source">): Promise<Claimed | PayResult> {
  if (a.records.some((x) => x.status !== "failed" || x.amount > 0)) return TAKEN;
  const account = a.user.account?.discordId;
  const rates = { base: a.rates.base, per_miss: a.rates.perMiss };
  const failed = a.records.filter((x) => x.status === "failed");
  // the one already holding this Discord account: moving another onto it would be refused by the unique key every time
  const again = failed.find((x) => x.discord_user_id === account) ?? failed[0];
  if (again) {
    // the rest are stale: retired first, so they hold no key. Nothing was sent for them, so stopping after this loses nothing.
    for (const r of failed) {
      if (r !== again && !(await a.db.update(a.leagueId, r.id, { status: "failed", amount: 0 }, { status: "superseded" })).ok) return NOT_SAVED;
    }
    const done = await a.db.update(a.leagueId, again.id, { status: "failed", amount: 0 },
      { ...fields, ...rates, error: null, discord_user_id: account ?? again.discord_user_id, user_name: a.user.name, aliases: aliasesOf(a.user, again.aliases) });
    if (!done.ok) return done.taken ? TAKEN : NOT_SAVED;
    return done.changed ? { id: again.id, prior: 0 } : TAKEN;
  }
  const made = await a.db.insert(a.leagueId, {
    season: a.season, user_key: a.user.key, user_name: a.user.name, aliases: aliasesOf(a.user, []), discord_user_id: account ?? null,
    amount: 0, misses: 0, pending_amount: null, pending_misses: null, claim: null, claimed_at: null, ...rates, ...fields,
  });
  if (!made.ok) return made.taken ? TAKEN : NOT_SAVED;
  return { id: made.id, prior: 0 };
}

/** Takes the row for this payment, or says why not. Only the winner of this goes on to UnbelievaBoat. */
async function claim(a: PayArgs): Promise<Claimed | PayResult> {
  const pending = { status: "paying" as const, pending_amount: a.amount, pending_misses: a.user.misses, claim: a.token, claimed_at: a.now().toISOString() };
  if (a.kind === "pay") return claimUnpaid(a, { ...pending, source: "ub" });
  const r = a.records.find((x) => x.status === "paid" && x.amount > 0 && x.discord_user_id === a.user.account!.discordId);
  if (!r) return TAKEN;
  const done = await a.db.update(a.leagueId, r.id, { status: "paid", amount: r.amount }, { ...pending, error: null, aliases: aliasesOf(a.user, r.aliases) });
  if (!done.ok) return done.taken ? TAKEN : NOT_SAVED;
  return done.changed ? { id: r.id, prior: r.amount } : TAKEN;
}

/** Records a payout an admin made outside the site: paid, for what the season is worth now. No Tickets are sent. */
export async function markByHand(a: MarkArgs): Promise<PayResult> {
  const got = await claimUnpaid(a, { status: "paid", source: "manual", amount: a.amount, misses: a.user.misses, paid_at: a.now().toISOString(), paid_by: a.by });
  if ("result" in got) return got.result === "error" ? { result: "error", text: "Couldn't save the payout record." } : got;
  return { result: "paid", text: `Marked ${n0(a.amount)} Tickets as paid by hand. Nothing was sent.` };
}

export async function sendPayout(a: PayArgs): Promise<PayResult> {
  const got = await claim(a);
  if ("result" in got) return got;
  const { id, prior } = got;
  const mine = { status: "paying" as const, claim: a.token };

  let sent: Sent;
  try { sent = await a.send(); }
  catch (e) { sent = { ok: false, id: null, error: (e as Error).message }; }

  if (sent.ok) {
    // the money is gone: try hard to say so. If it can't be saved the row stays 'paying', which can't be paid again.
    for (let attempt = 0; attempt < 3; attempt++) {
      const done = await a.db.update(a.leagueId, id, mine, {
        status: "paid", source: "ub", amount: prior + a.amount, misses: a.user.misses, pending_amount: null, pending_misses: null,
        claim: null, move_id: sent.id, error: null, paid_at: a.now().toISOString(), paid_by: a.by,
      });
      if (done.ok && done.changed) return { result: "paid", text: `Sent ${n0(a.amount)} Tickets.` };
      if (done.ok) break;
    }
    return { result: "unsure", text: `Sent ${n0(a.amount)} Tickets, but it couldn't be recorded. Don't pay it again: mark it paid once it shows as stuck.` };
  }
  const why = sent.error || "no answer";
  if (refused(why)) {
    await a.db.update(a.leagueId, id, mine, { status: prior ? "paid" : "failed", pending_amount: null, pending_misses: null, claim: null, move_id: sent.id, error: `Not sent: ${why}`.slice(0, 300) });
    return { result: "failed", text: `Not sent: ${why.slice(0, 200)}` };
  }
  await a.db.update(a.leagueId, id, mine, { move_id: sent.id, error: `${UNSURE_NOTE} (${why})`.slice(0, 300) });
  return { result: "unsure", text: UNSURE_NOTE };
}

/** An admin's answer for a stuck row, after looking in UnbelievaBoat: the pending Tickets arrived, or they didn't. */
export async function resolvePayout(a: { db: PayoutDb; leagueId: string; record: PayoutRecord; as: "paid" | "failed"; by: string; now: () => Date }): Promise<{ ok: boolean; text: string }> {
  const r = a.record;
  if (r.status !== "paying") return { ok: false, text: "That one isn't waiting any more. Reload the list." };
  if (!isStuck(r, a.now().getTime())) return { ok: false, text: "That payment may still be on its way. Give it a couple of minutes." };
  const clear = { pending_amount: null, pending_misses: null, claim: null };
  const done = await a.db.update(a.leagueId, r.id, { status: "paying", claim: r.claim }, a.as === "paid"
    ? { ...clear, status: "paid", source: "ub", amount: r.amount + (r.pending_amount || 0), misses: r.pending_misses ?? r.misses, error: null, paid_at: a.now().toISOString(), paid_by: `${a.by} (marked)` }
    : { ...clear, status: r.amount ? "paid" : "failed", error: `Marked not sent by ${a.by}.` });
  if (!done.ok) return { ok: false, text: "Couldn't save that." };
  if (!done.changed) return { ok: false, text: "That one changed in the meantime. Reload the list." };
  return { ok: true, text: a.as === "paid" ? "Marked paid." : "Marked not sent: it can be paid again." };
}
