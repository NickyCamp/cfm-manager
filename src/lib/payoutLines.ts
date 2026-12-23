// What state a market_ledger line is in for paying it: used by the #previous-week-payouts report and its buttons
// (discord/payouts.ts) and by the site's admin panel. No migration: the state lives in applied_at / applied_by / note.
//   unapplied, applied_by null      free to pay
//   "waiting <admin> <time36>"      an admin was given the command (manual fallback): in progress for 5 minutes. Still there
//                                   after that: nobody knows whether it was run, so an admin has to say. Age never frees it.
//   "paying <admin> <time36>"       claimed for a send that's in flight, or was never recorded
//   "check UnbelievaBoat · …"       may have been sent: a send with no clear answer, or a command that couldn't be recorded
//   "sent move n · not recorded"    UnbelievaBoat confirmed the send, saving "paid" failed: it can only be marked sent
//   "confirmed not sent …"          an admin looked: it didn't go through, free to pay
//   paid, "checked sent · …"        an admin looked: it did go through; undoing that goes back to "check"
// A line whose note says an automatic send "may have gone through" is unclear until an admin confirms it.
import type { supabaseAdmin } from "@/lib/supabase/server";
import { STUCK_MS } from "@/lib/activityPayouts/rules";

type Db = ReturnType<typeof supabaseAdmin>;
export type Line = { id: number; amount: number | string; note: string | null; applied_at: string | null; applied_by: string | null };

export const CONFIRMED = "confirmed not sent";
/** The note marketStore writes on a credit for a send that may have gone through. */
const FLAGGED = /check UnbelievaBoat first/i;
/** A bit longer than the watcher waits for the command (4 minutes). */
export const WAIT_FRESH_MS = 5 * 60_000;

/** Lines marketStore.ts placeTrade flags because it got no clear answer. applied_by is "check UnbelievaBoat · <kind> <ref>":
 *    stake    a stake was taken for a bet that may or may not be recorded
 *    timeout  UnbelievaBoat didn't confirm taking a stake (no bet was placed)
 *    sale     a cancel / cash-out that may or may not be recorded (the amount is an estimate)
 *  The kind stays on the line through "nothing owed" and Undo. Never written as "move N": the stake's own Ticket move is
 *  "done", which would block paying it back. */
export type FlagKind = "stake" | "timeout" | "sale";
export const flagMark = (kind: FlagKind, ref: string | number) => `check UnbelievaBoat · ${kind} ${ref}`;
export function flagOf(appliedBy: string | null | undefined): { kind: FlagKind; ref: string } | null {
  const m = /^check UnbelievaBoat · (stake|timeout|sale) (\S+)/.exec(appliedBy || "");
  return m ? { kind: m[1] as FlagKind, ref: m[2] } : null;
}

/** May this unapplied line's Tickets already have been sent? Then it's never part of a Pay until an admin says.
 *  A command still being waited for (isAwaited) isn't unclear yet: it's in progress. */
export function isUnclear(note: string | null | undefined, appliedBy: string | null | undefined, now = Date.now()): boolean {
  const by = appliedBy || "";
  if (/^(paying|check|sent move)/.test(by)) return true;
  // only the watcher, having looked, or an admin lets a command's lines go: one nobody let go (the database or the
  // function failed partway) may have been run
  if (/^waiting/.test(by)) return !isAwaited(by, now);
  return !by && FLAGGED.test(note || "");
}
/** May this line's Tickets already be in UnbelievaBoat, any command that's out included? Such a credit isn't money to
 *  bet with (marketStore.ts ticketsAvailable; market_trade2, migration 0034, says the same in SQL). */
export const maybeSent = (note: string | null | undefined, appliedBy: string | null | undefined) => /^waiting/.test(appliedBy || "") || isUnclear(note, appliedBy);
const age = (state: "paying" | "waiting", appliedBy: string | null | undefined, now: number) => {
  const m = new RegExp(`^${state} \\S+ ([0-9a-z]+)$`).exec(appliedBy || "");
  return m ? now - parseInt(m[1], 36) : null;
};
/** A claim young enough that its send may still be running. */
export function inFlight(appliedBy: string | null | undefined, now: number): boolean {
  const ms = age("paying", appliedBy, now);
  return ms != null && ms < STUCK_MS;
}
/** When the send holding this line was claimed, or null if it isn't a claim. */
export function claimedAt(appliedBy: string | null | undefined): number | null {
  const m = /^paying \S+ ([0-9a-z]+)$/.exec(appliedBy || "");
  return m ? parseInt(m[1], 36) : null;
}
/** A command handed out recently enough that the admin may still be running it. */
export function isAwaited(appliedBy: string | null | undefined, now: number): boolean {
  const ms = age("waiting", appliedBy, now);
  return ms != null && ms < WAIT_FRESH_MS;
}
/** applied_by for a free line being let go: a flagged one must keep saying an admin already looked. */
export const resting = (note: string | null | undefined): string | null => (FLAGGED.test(note || "") ? CONFIRMED : null);
/** applied_by for a paid line being reopened: one that was checked and found sent is never simply free again. */
export function reopenedAs(appliedBy: string | null | undefined): string | null {
  const by = appliedBy || "";
  if (!by.startsWith("checked sent")) return null;
  const flag = /^checked sent · (stake|timeout|sale) (\S+)/.exec(by);
  if (flag) return flagMark(flag[1] as FlagKind, flag[2]);
  return `check UnbelievaBoat · ${/^checked sent · (move \d+|g\d+)/.exec(by)?.[1] ?? "undone"}`;
}

/** An `or` filter (on top of applied_at being null) for claiming lines that were free when read. A command handed out
 *  since then isn't taken over. */
export const FREE_FILTER = "applied_by.is.null,applied_by.like.confirmed%";

export const total = (lines: { amount: number | string }[]) => Math.round(lines.reduce((s, r) => s + Number(r.amount), 0));

/** The Ticket move a line's send went through, when it says. */
export const moveOf = (l: { note: string | null; applied_by: string | null }): number | null =>
  Number(/move (\d+)/.exec(l.applied_by || l.note || "")?.[1]) || null;

/** Unclear lines send by send (lines sharing an applied_by; a flagged credit on its own), oldest first. An admin
 *  answers for each one separately. */
export function unclearGroups<T extends { id: number; applied_by: string | null }>(lines: T[]): T[][] {
  const groups = new Map<string, T[]>();
  for (const l of [...lines].sort((x, y) => x.id - y.id)) {
    const k = l.applied_by || `line ${l.id}`;
    groups.set(k, [...(groups.get(k) || []), l]);
  }
  return [...groups.values()];
}

/** A ledger write that matters: up to three tries, each failure logged. rows is null when it never went through. */
export async function write(what: string, run: () => PromiseLike<{ data: { id: unknown }[] | null; error: { message: string } | null }>): Promise<{ rows: { id: unknown }[] | null; error: string | null }> {
  let last = "";
  for (let attempt = 0; attempt < 3; attempt++) {
    const { data, error } = await run();
    if (!error) return { rows: data || [], error: null };
    last = error.message;
    console.error("payout ledger write", what, error.message);
  }
  return { rows: null, error: last };
}

/** Changes lines only if they're still as they were read (same applied_by, still paid or unpaid), so a stale tap can't
 *  undo or overwrite what happened in between. Returns the ids that changed. */
export async function swap(db: Db, lines: Line[], patch: (l: Line) => Record<string, unknown>): Promise<{ error: string | null; ids: number[] }> {
  const groups = new Map<string, { patch: Record<string, unknown>; by: string | null; paid: boolean; ids: number[] }>();
  for (const l of lines) {
    const p = patch(l), paid = Boolean(l.applied_at);
    const k = JSON.stringify([p, l.applied_by, paid]);
    const g = groups.get(k) || { patch: p, by: l.applied_by, paid, ids: [] };
    g.ids.push(l.id);
    groups.set(k, g);
  }
  const ids: number[] = [];
  for (const g of groups.values()) {
    const res = await write("swap", () => {
      let q = db.from("market_ledger").update(g.patch).in("id", g.ids);
      q = g.paid ? q.not("applied_at", "is", null) : q.is("applied_at", null);
      q = g.by == null ? q.is("applied_by", null) : q.eq("applied_by", g.by);
      return q.select("id");
    });
    if (!res.rows) return { error: res.error, ids };
    ids.push(...res.rows.map((r) => Number(r.id)));
  }
  return { error: null, ids };
}

/** One member on the site admin panel's payouts list. */
export type OwedMember = {
  userId: string; name: string;
  /** What's owed, and the only lines behind the command and "Mark applied". */
  net: number; ids: number[]; lines: string[];
  /** Lines an admin has to check: shown apart, with no command. `sends` may already have been sent; `bets` are stakes or
   *  sales that weren't confirmed. Each is null when there are none. */
  check: { amount: number; lines: string[]; sends: number | null; bets: number | null } | null;
  /** Tickets being sent right now, or whose command an admin has been given. Null when there are none. */
  busy: number | null;
};
type OwedRow = { id: number; userId: string; user: string; amount: number; kind: string; note: string; appliedBy: string | null };

/** Unapplied ledger lines, member by member, for the site admin panel. */
export function owedByMember(rows: OwedRow[], now: number): OwedMember[] {
  const members = new Map<string, { name: string; owed: OwedRow[]; check: OwedRow[]; busy: OwedRow[] }>();
  for (const r of rows) {
    const m = members.get(r.userId) || { name: r.user, owed: [], check: [], busy: [] };
    const busy = inFlight(r.appliedBy, now) || isAwaited(r.appliedBy, now);
    (busy ? m.busy : isUnclear(r.note, r.appliedBy, now) ? m.check : m.owed).push(r);
    members.set(r.userId, m);
  }
  const text = (r: OwedRow) => `${r.amount >= 0 ? "+" : "−"}${Math.round(Math.abs(r.amount)).toLocaleString("en-US")} · ${r.note || r.kind}`;
  const sum = (rows: OwedRow[]) => (rows.length ? total(rows) : null);
  return [...members].map(([userId, m]) => ({
    userId, name: m.name, net: total(m.owed), ids: m.owed.map((r) => r.id), lines: m.owed.map(text),
    check: m.check.length ? { amount: total(m.check), lines: m.check.map(text), sends: sum(m.check.filter((r) => !flagOf(r.appliedBy))), bets: sum(m.check.filter((r) => flagOf(r.appliedBy))) } : null,
    busy: sum(m.busy),
  }));
}

/** The site admin panel's "Mark applied" / "not applied". Lines being paid, or that may already have been sent, are
 *  left for their card; one the bot sent through UnbelievaBoat is never reopened (it could be paid twice). */
export async function markFromSite(db: Db, leagueId: string, action: "apply" | "undo", ids: number[], by: string, now = new Date()): Promise<{ ok: true; text: string } | { ok: false; error: string }> {
  const apply = action === "apply";
  let changed = 0;
  for (let i = 0; i < ids.length; i += 200) {
    const { data, error } = await db.from("market_ledger").select("id, amount, note, applied_at, applied_by").eq("league_id", leagueId).in("id", ids.slice(i, i + 200));
    if (error) return { ok: false, error: error.message };
    const allowed = ((data || []) as Line[]).filter((r) => (apply ? !r.applied_at && !isUnclear(r.note, r.applied_by, now.getTime()) && !isAwaited(r.applied_by, now.getTime()) : r.applied_at && !/paid move \d+/.test(r.applied_by || "")));
    const res = await swap(db, allowed, (r) => (apply ? { applied_at: now.toISOString(), applied_by: `${by} (site)`.slice(0, 64) } : { applied_at: null, applied_by: reopenedAs(r.applied_by) }));
    if (res.error) return { ok: false, error: res.error };
    changed += res.ids.length;
  }
  const lines = (n: number) => `${n} line${n === 1 ? "" : "s"}`;
  const done = `Marked ${lines(changed)} ${apply ? "applied" : "not applied"}.`;
  const skipped = ids.length - changed;
  if (!skipped) return { ok: true, text: done };
  return { ok: true, text: apply
    ? `${done} Skipped ${skipped}: being paid or waiting for a command, to be checked on the card in #previous-week-payouts, or changed since this page loaded.`
    : `${done} Skipped ${skipped}: sent through UnbelievaBoat (to take Tickets back, run /remove-money by hand) or changed since this page loaded.` };
}
