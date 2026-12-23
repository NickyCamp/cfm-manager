// What state a market_ledger line is in for paying it: used by the #previous-week-payouts report and its buttons
// (discord/payouts.ts) and by the site's admin panel. No migration: the state lives in applied_at / applied_by / note.
//   unapplied, applied_by null      free to pay
//   "waiting …"                     an admin was given the command (manual fallback)
//   "paying <admin> <time36>"       claimed for a send that's in flight, or was never recorded
//   "check UnbelievaBoat · move n"  a send with no clear answer
//   "confirmed not sent …"          an admin looked: it didn't go through, free to pay
// A line whose note says an automatic send "may have gone through" is unclear until an admin confirms it.
import type { supabaseAdmin } from "@/lib/supabase/server";
import { STUCK_MS } from "@/lib/activityPayouts/rules";

type Db = ReturnType<typeof supabaseAdmin>;
export type Line = { id: number; amount: number | string; note: string | null; applied_at: string | null; applied_by: string | null };

/** The lines a Pay (or the manual fallback) may claim: an `or` filter, on top of applied_at being null. */
export const FREE = "applied_by.is.null,applied_by.like.waiting%,applied_by.like.confirmed%";
export const CONFIRMED = "confirmed not sent";
/** The note marketStore writes on a credit for a send that may have gone through. */
const FLAGGED = /check UnbelievaBoat first/i;

/** May this unapplied line's Tickets already have been sent? Then it's never part of a Pay until an admin says. */
export function isUnclear(note: string | null | undefined, appliedBy: string | null | undefined): boolean {
  const by = appliedBy || "";
  if (/^(paying|check)/.test(by)) return true;
  return !by && FLAGGED.test(note || "");
}
/** A claim young enough that its send may still be running. */
export function inFlight(appliedBy: string | null | undefined, now: number): boolean {
  const m = /^paying \S+ ([0-9a-z]+)$/.exec(appliedBy || "");
  return Boolean(m && now - parseInt(m[1], 36) < STUCK_MS);
}
/** applied_by for a free line being let go: a flagged one must keep saying an admin already looked. */
export const resting = (note: string | null | undefined): string | null => (FLAGGED.test(note || "") ? CONFIRMED : null);

export const total = (lines: { amount: number | string }[]) => Math.round(lines.reduce((s, r) => s + Number(r.amount), 0));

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
    let q = db.from("market_ledger").update(g.patch).in("id", g.ids);
    q = g.paid ? q.not("applied_at", "is", null) : q.is("applied_at", null);
    q = g.by == null ? q.is("applied_by", null) : q.eq("applied_by", g.by);
    const { data, error } = await q.select("id");
    if (error) return { error: error.message, ids };
    ids.push(...(data || []).map((r) => Number(r.id)));
  }
  return { error: null, ids };
}

/** One member on the site admin panel's payouts list. */
export type OwedMember = {
  userId: string; name: string;
  /** What's owed, and the only lines behind the command and "Mark applied". */
  net: number; ids: number[]; lines: string[];
  /** Lines that may already have been sent: shown apart, with no command. */
  check: { amount: number; lines: string[] } | null;
  /** Tickets being sent right now, or whose command an admin has been given. Null when there are none. */
  busy: number | null;
};
type OwedRow = { id: number; userId: string; user: string; amount: number; kind: string; note: string; appliedBy: string | null };

/** Unapplied ledger lines, member by member, for the site admin panel. */
export function owedByMember(rows: OwedRow[], now: number): OwedMember[] {
  const members = new Map<string, { name: string; owed: OwedRow[]; check: OwedRow[]; busy: OwedRow[] }>();
  for (const r of rows) {
    const m = members.get(r.userId) || { name: r.user, owed: [], check: [], busy: [] };
    const busy = inFlight(r.appliedBy, now) || /^waiting/.test(r.appliedBy || "");
    (busy ? m.busy : isUnclear(r.note, r.appliedBy) ? m.check : m.owed).push(r);
    members.set(r.userId, m);
  }
  const text = (r: OwedRow) => `${r.amount >= 0 ? "+" : "−"}${Math.round(Math.abs(r.amount)).toLocaleString("en-US")} · ${r.note || r.kind}`;
  return [...members].map(([userId, m]) => ({
    userId, name: m.name, net: total(m.owed), ids: m.owed.map((r) => r.id), lines: m.owed.map(text),
    check: m.check.length ? { amount: total(m.check), lines: m.check.map(text) } : null,
    busy: m.busy.length ? total(m.busy) : null,
  }));
}

/** The site admin panel's "Mark applied" / "not applied". A line being paid right now is left alone, and one the bot
 *  sent through UnbelievaBoat is never reopened (it could be paid twice). */
export async function markFromSite(db: Db, leagueId: string, action: "apply" | "undo", ids: number[], by: string, now = new Date()): Promise<{ ok: true; text: string } | { ok: false; error: string }> {
  const apply = action === "apply";
  let skipped = 0;
  for (let i = 0; i < ids.length; i += 200) {
    const chunk = ids.slice(i, i + 200);
    const { data, error: re } = await db.from("market_ledger").select("applied_at, applied_by").eq("league_id", leagueId).in("id", chunk);
    if (re) return { ok: false, error: re.message };
    skipped += (data || []).filter((r) => (apply ? !r.applied_at && /^paying/.test(r.applied_by || "") : r.applied_at && /paid move \d+/.test(r.applied_by || ""))).length;
    const q = db.from("market_ledger").update(apply ? { applied_at: now.toISOString(), applied_by: `${by} (site)`.slice(0, 64) } : { applied_at: null, applied_by: null })
      .eq("league_id", leagueId).in("id", chunk);
    // the same rules in the write itself, for a Pay that lands after the read above
    const { error } = await (apply ? q.is("applied_at", null).or("applied_by.is.null,applied_by.not.like.paying%") : q.not("applied_at", "is", null).or("applied_by.is.null,applied_by.not.like.%paid move %"));
    if (error) return { ok: false, error: error.message };
  }
  const done = apply ? "Marked applied." : "Marked not applied.";
  if (!skipped) return { ok: true, text: done };
  return { ok: true, text: apply
    ? `${done} Skipped ${skipped} being paid through UnbelievaBoat: use the card in #previous-week-payouts.`
    : `${done} Skipped ${skipped} already sent through UnbelievaBoat: to take Tickets back, run /remove-money by hand.` };
}
