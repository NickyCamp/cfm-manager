"use client";
// The admin panel's Activity tab, its Tracking (playoffs choice; the schedule is portalled in by ActivityBonuses), Payouts and Streak
// bonus sections: each user's season activity and payout, the Pay and "paid by hand" buttons, the two amounts, the
// No Miss streak bonus, how playoff games count, and the switch for Discord's #activity-payouts.
// Reads and writes /api/leagues/<slug>/admin/activity-payouts (src/lib/activityPayouts); the playoffs choice is an activity edit
// (/api/leagues/<slug>/admin, discord/activityAdmin.ts), so the charts are redrawn with it.
import Link from "next/link";
import { useCallback, useEffect, useRef, useState, type Ref } from "react";
import { ActivitySection } from "@/components/league/ActivitySection";
import type { PayoutView } from "@/lib/activityPayouts/api";
import type { PlayoffChoice } from "@/lib/discord/activity";
import { inMarkAll, inPayAll, offersPlaysAs, oneAtATime, remaining, starred, tierAmounts, toMark, USED_NOTE, type PayoutRow } from "@/lib/activityPayouts/rules";

type Answer = { ok?: boolean; result?: string; text?: string; error?: string };
type Line = { ok: boolean; text: string };
/** The section an action came from: its result shows there. */
type At = "tracking" | "payouts" | "streak";
/** "bonus": the streak bonus a paid line was sent without. */
type Kind = "pay" | "difference" | "bonus";

/** Each playoff choice: its name, what it asks before saving, and what it says under the box. */
const PLAYOFFS: Record<PlayoffChoice, { label: string; ask: string; says: string }> = {
  all: { label: "Count games played and misses", ask: "Count playoff games played and playoff misses for activity?", says: "A playoff game counts like any other: played or missed." },
  misses: { label: "Count misses only", ask: "Count only playoff misses for activity? Playoff games played drop out of the counts.", says: "A playoff miss is a miss; a playoff game played doesn't count as a game played." },
  played: { label: "Count games played only", ask: "Count only playoff games played for activity? Playoff misses drop out of the counts.", says: "A playoff game played counts; a playoff miss doesn't." },
  none: { label: "Don't count playoff games", ask: "Stop counting playoff games for activity? They drop out of the counts.", says: "A playoff game is neither played nor missed." },
};

const n0 = (x: number) => Math.round(x).toLocaleString("en-US");
const when = (iso: string) => new Date(iso).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });

function statusText(r: PayoutRow) {
  switch (r.status) {
    case "final": return "No payout (final season)";
    case "projected": return "Projected";
    case "unpaid": return "Unpaid";
    case "nothing": return "Nothing to pay";
    case "unlinked": return r.whoUnknown ? "Not linked (check who held the team)" : "Not linked to Discord";
    case "failed": return "Failed";
    case "unknown": return "Unknown";
    case "left": return r.markedLeft ? "Left the league (marked)" : "Not on a team now (left, or renamed: check and mark)";
    case "paying": return r.stuck ? "Stuck: check UnbelievaBoat before retrying" : "Paying";
    case "paid": return r.byHand
      ? `Paid by hand${r.paidAt ? ` · recorded ${when(r.paidAt)}` : ""}${r.paidBy ? ` by ${r.paidBy}` : ""}`
      : `Paid${r.paidAt ? ` ${when(r.paidAt)}` : ""}${r.paidBy ? ` by ${r.paidBy}` : ""}`;
  }
}

type Misses = Pick<PayoutRow, "misses" | "free" | "spent" | "endFree">;

/** A row's misses: what's left after free misses, marked when one was used. */
export function MissesCell({ r }: { r: Misses }) {
  const left = remaining(r);
  return <td className="num">{starred(left.misses, left.used)}</td>;
}

/** The same for the rows added up. */
export function MissesTotal({ rows }: { rows: readonly Misses[] }) {
  const left = rows.map(remaining);
  return <td className="num">{starred(n0(left.reduce((s, x) => s + x.misses, 0)), left.some((x) => x.used))}</td>;
}

/** What the asterisk means, under a table that has one. */
export function UsedNote({ rows }: { rows: readonly Misses[] }) {
  return rows.some((r) => remaining(r).used) ? <p className="muted small">{USED_NOTE}</p> : null;
}

/** `scheduleSlot`: where the advance schedule goes, inside Tracking. */
export function ActivityPayouts({ slug, scheduleSlot }: { slug: string; scheduleSlot?: Ref<HTMLDivElement> }) {
  const api = `/api/leagues/${encodeURIComponent(slug)}/admin/activity-payouts`;
  const [view, setView] = useState<PayoutView | null>(null);
  const [season, setSeason] = useState<number | null>(null); // asked for; actions use the loaded view's own season
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [log, setLog] = useState<Line[]>([]);
  const [logAt, setLogAt] = useState<At>("payouts");
  const [base, setBase] = useState(""), [perMiss, setPerMiss] = useState("");
  const [streak, setStreak] = useState({ on: false, two: "", three: "", four: "" });
  const asked = useRef(0);

  const load = useCallback(async (s: number | null) => {
    const mine = ++asked.current;
    const res = await fetch(`${api}${s == null ? "" : `?season=${s}`}`, { cache: "no-store" }).catch(() => null);
    const body = (await res?.json().catch(() => null)) as (PayoutView & Answer) | null;
    if (mine !== asked.current) return; // a later season was asked for meanwhile
    if (!body?.ok) { setError(body?.error || "Couldn't reach the server."); return; }
    setError(""); setView(body); setSeason(body.season);
    setBase(String(body.rates.base)); setPerMiss(String(body.rates.perMiss));
    setStreak({ on: body.streak.on, two: String(body.streak.two), three: String(body.streak.three), four: String(body.streak.four) });
  }, [api]);
  useEffect(() => { void load(null); }, [load]);
  // the old season's rows go away at once, so a Pay can't be aimed at the wrong season
  const pick = (s: number) => { setLog([]); setError(""); setSeason(s); setView(null); void load(s); };

  const post = async (input: Record<string, unknown>): Promise<Answer> => {
    const res = await fetch(api, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(input) }).catch(() => null);
    const body = (await res?.json().catch(() => null)) as Answer | null;
    return body || { ok: false, result: "unsure", error: "No answer from the server. Reload and check before trying again." };
  };

  const amountOf = (r: PayoutRow, kind: Kind) => (kind === "pay" ? r.payout : kind === "difference" ? r.difference : r.topUp);

  const payOne = async (r: PayoutRow, kind: Kind) => {
    const amount = amountOf(r, kind);
    const a = await post({ op: "pay", season: view?.season, key: r.key, kind, expect: amount });
    setLog((l) => [...l, { ok: Boolean(a.ok), text: `${r.name}: ${a.text || a.error || "That didn't work."}` }]);
    return a;
  };

  const markOne = async (r: PayoutRow, bonus = false, amount = bonus ? r.topUp : toMark(r)) => {
    const a = await post({ op: "mark", season: view?.season, key: r.key, expect: amount, ...(bonus ? { kind: "bonus" } : {}) });
    setLog((l) => [...l, { ok: Boolean(a.ok), text: `${r.name}: ${a.text || a.error || "That didn't work."}` }]);
    return a;
  };

  const run = async (work: () => Promise<unknown>, at: At = "payouts") => {
    setBusy(true); setLog([]); setLogAt(at);
    try { await work(); await load(view?.season ?? season); } finally { setBusy(false); }
  };

  const confirmPay = (r: PayoutRow, kind: Kind) => {
    const bonus = kind === "bonus" ? " This is their No Miss streak bonus."
      : r.spendDue ? " This is pay for a free miss used on an old miss."
      : kind === "pay" && r.bonus ? ` This includes the ${n0(r.bonus)} No Miss streak bonus.`
      : kind === "pay" && r.bonusPending ? " Their No Miss bonus is still pending and isn't included; it can be sent from this row once it's settled." : "";
    if (confirm(`Send ${n0(amountOf(r, kind))} Tickets to ${r.name}${r.discordName ? ` (Discord: ${r.discordName})` : ""} for ${view?.season}?${bonus}`)) void run(() => payOne(r, kind));
  };

  // never a row whose money comes from a free miss used on an old miss, on a season already paid
  const due = view?.rows.filter((r) => r.canPay && inPayAll(r)) ?? [];
  const dueTotal = due.reduce((s, r) => s + r.payout, 0);

  const payAll = () => {
    // who gets what, by the Discord account it goes to
    const list = due.map((r) => `${r.name} (Discord: ${r.discordName || "name unknown"}): ${n0(r.payout)}${r.bonusPending ? " (streak bonus pending, not included)" : ""}`).join("\n");
    if (!confirm(`Send ${n0(dueTotal)} Tickets to ${due.length} user${due.length === 1 ? "" : "s"} for ${view?.season}?\n\n${list}`)) return;
    void run(async () => {
      const left = await oneAtATime(due, (r) => payOne(r, "pay"));
      if (left) setLog((l) => [...l, { ok: false, text: `Stopped there: ${left} not tried.` }]);
    });
  };

  const confirmMark = (r: PayoutRow) => {
    if (confirm(`Record ${n0(toMark(r))} Tickets to ${r.name} for ${view?.season} as already paid outside the site? No Tickets are sent, and this can't be undone here.`)) void run(() => markOne(r));
  };

  const confirmMarkBonus = (r: PayoutRow) => {
    if (confirm(`Record the ${n0(r.topUp)} No Miss streak bonus to ${r.name} for ${view?.season} as already paid outside the site? No Tickets are sent, and this can't be undone here.`)) void run(() => markOne(r, true));
  };

  /** With the streak bonus on, a paid row is marked too: "Now plays as" on an old gamertag's row is what settles a later streak. */
  const marksStreak = (r: PayoutRow) => Boolean(view?.streak.on) && r.status === "paid";

  /** A pending bonus paid outside the site: the admin says which tier amount it was. */
  const recordPaidBonus = (r: PayoutRow, amount: number) => {
    if (confirm(`Record a ${n0(amount)} No Miss streak bonus to ${r.name} for ${view?.season} as already paid outside the site? No Tickets are sent, and this can't be undone here.`)) {
      void run(() => markOne(r, true, amount));
    }
  };

  // like Pay all, never a used free miss's money on a season already paid: that's marked from its own row
  const unmarked = view?.rows.filter(inMarkAll) ?? [];
  const unmarkedTotal = unmarked.reduce((s, r) => s + toMark(r), 0);

  const markAll = () => {
    const gone = unmarked.filter((r) => r.status === "left").length;
    if (!confirm(`Record all ${unmarked.length} unpaid payout${unmarked.length === 1 ? "" : "s"} for ${view?.season} (${n0(unmarkedTotal)} Tickets) as already paid outside the site?${gone ? ` ${gone} of them ${gone === 1 ? "is for a user who has left or isn't" : "are for users who have left or aren't"} on a team now.` : ""} No Tickets are sent, and this can't be undone here.`)) return;
    void run(async () => {
      const left = await oneAtATime(unmarked, (r) => markOne(r));
      if (left) setLog((l) => [...l, { ok: false, text: `Stopped there: ${left} not marked.` }]);
    });
  };

  const sendMark = (r: PayoutRow, op: "here" | "left", on: boolean, tag?: string) => void run(async () => {
    const a = await post({ op, season: view?.season, key: r.key, on, tag });
    setLog([{ ok: Boolean(a.ok), text: `${r.name}: ${a.text || a.error || "That didn't work."}` }]);
  });

  const playsAs = (r: PayoutRow, tag: string) => {
    if (confirm(`Mark ${r.name} as now playing as ${tag} for ${view?.season}? They can be paid for that season while ${tag} is on a team, and the Discord account connected to ${tag} can receive the Tickets. Only pick this if ${tag} is the same person.`)) sendMark(r, "here", true, tag);
  };

  const markLeft = (r: PayoutRow) => {
    if (confirm(`Mark ${r.name} as having left the league for ${view?.season}? They won't be paid for that season, even if EA still shows them on a team. Nothing is recorded as paid, and you can undo this.`)) sendMark(r, "left", true);
  };

  const resolve = (r: PayoutRow, as: "paid" | "failed") => {
    const ask = as === "paid"
      ? `Did UnbelievaBoat show the ${n0(r.pending ?? 0)} Tickets arriving for ${r.name}? This marks them paid.`
      : `Are you sure the ${n0(r.pending ?? 0)} Tickets did NOT arrive for ${r.name}? Marking it failed lets it be sent again.`;
    if (!confirm(ask)) return;
    void run(async () => {
      const a = await post({ op: "resolve", season: view?.season, id: r.recordId, as });
      setLog([{ ok: Boolean(a.ok), text: `${r.name}: ${a.text || a.error}` }]);
    });
  };

  const saveRates = () => run(async () => {
    const a = await post({ op: "rates", base, perMiss });
    setLog([{ ok: Boolean(a.ok), text: a.text || a.error || "That didn't work." }]);
  });

  const saveStreak = () => run(async () => {
    const a = await post({ op: "streak", ...streak });
    setLog([{ ok: Boolean(a.ok), text: a.text || a.error || "That didn't work." }]);
  }, "streak");
  const streakChanged = Boolean(view) && (streak.on !== view!.streak.on || (["two", "three", "four"] as const).some((k) => Number(streak[k]) !== view!.streak[k]));
  const amountField = (k: "two" | "three" | "four", label: string) => (
    <label>{label} <input inputMode="numeric" value={streak[k]} onChange={(e) => setStreak({ ...streak, [k]: e.target.value.replace(/\D/g, "") })} /> Tickets</label>
  );

  const setChannel = (on: boolean) => {
    if (!on && !confirm("Turn off #activity-payouts? The bot deletes the channel and its posts in Discord. Payment records are kept.")) return;
    void run(async () => {
      const a = await post({ op: "channel", on });
      setLog([{ ok: Boolean(a.ok), text: a.text || a.error || "That didn't work." }]);
    });
  };

  const setPlayoffs = (choice: PlayoffChoice) => {
    if (!confirm(`${PLAYOFFS[choice].ask} The charts are redrawn, and a season already paid may then show a difference.`)) return;
    void run(async () => {
      setLog([{ ok: true, text: "Working… (recounting and redrawing the charts)" }]);
      const res = await fetch(`/api/leagues/${encodeURIComponent(slug)}/admin`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "activity", op: "playoffs", choice }) }).catch(() => null);
      const body = (await res?.json().catch(() => null)) as Answer | null;
      const said = res?.ok ? body?.text || "Done." : body?.error || "No answer from the server. Reload and check before trying again.";
      setLog([{ ok: Boolean(res?.ok), text: said.replace(/\*\*/g, "") }]);
    }, "tracking");
  };

  const rows = view?.rows ?? [];
  const streaked = Boolean(view?.streak.on && !view.owed);
  const pending = rows.filter((r) => r.bonusPending && !r.left).length;
  const sum = (f: (r: PayoutRow) => number) => n0(rows.reduce((s, r) => s + f(r), 0));

  const status = !view ? (error ? null : <p className="muted">Loading…</p>) : !view.setup
    ? <p className="muted">Activity tracking isn&apos;t set up yet: an admin runs <code>/activitychannels</code> in the league&apos;s Discord first.</p>
    : null;
  const results = (at: At) => (
    <div role="status">
      {logAt === at && log.map((l, i) => <p key={i} className={`mk-msg ${l.ok ? "ok" : "err"}`}>{l.text}</p>)}
    </div>
  );

  // the sections stay mounted while a season loads, so what's folded or open stays that way
  return (
    <>
      {error && <p className="mk-msg err" role="alert">{error} <button type="button" className="btn ghost" onClick={() => void load(season)}>Try again</button></p>}
      <ActivitySection title="Tracking">
        <div ref={scheduleSlot} />
        {status}
        {view?.setup && (
          <>
            <div className="admin-row">
              <label>Playoff games{" "}
                <select value={view.playoffs} disabled={busy} onChange={(e) => setPlayoffs(e.target.value as PlayoffChoice)}>
                  {(Object.keys(PLAYOFFS) as PlayoffChoice[]).map((c) => <option key={c} value={c}>{PLAYOFFS[c].label}</option>)}
                </select>
              </label>
            </div>
            <p className="muted small">{PLAYOFFS[view.playoffs].says} This covers the counts, charts, payouts and No Miss streak. Another choice later brings back what this one leaves out, except in seasons already closed, which stay as recorded.</p>
          </>
        )}
        {results("tracking")}
      </ActivitySection>

      <ActivitySection title="Payouts" open count={view?.setup && !view.final && !view.owed && due.length ? `${due.length} unpaid` : null}>
        <p className="muted small">
          Games played and missed in a season, and the payout for each user: the base amount less the amount for each miss, never below 0.
          Teams and misses are added up per user. A free miss takes one miss off the payout and the streak, one used later on an old miss too (where that season was already paid, send the difference from its row: Pay all leaves it out); grant them under <Link href={`/l/${slug}/admin/activity`}>Fix activity tracking</Link>. Only users who run a team in the league right now can be paid. On their row, mark who a renamed user now plays as, or that someone has left. <Link href={`/l/${slug}/admin/activity`}>Fix activity tracking</Link> if a count is wrong.
        </p>
        {status}
        {view?.setup && (
        <>
          <div className="admin-row">
            <label>Season{" "}
              <select value={view.season} disabled={busy} onChange={(e) => pick(Number(e.target.value))}>
                {view.seasons.map((s) => <option key={s} value={s}>{s}</option>)}
              </select>
            </label>
          </div>
          {view.owed && <p className="notice">{view.season} was paid by hand before the site tracked payouts, so all that&apos;s owed for it is the amount per miss ({n0(view.rates.perMiss)}, or what it was already paid at) for each free miss used on one of its old misses. Send it, or mark it paid by hand, from each row. Pay all never includes these.</p>}
          {!view.owed && <form className="admin-row" onSubmit={(e) => { e.preventDefault(); void saveRates(); }}>
            <label>Base payout <input inputMode="numeric" value={base} onChange={(e) => setBase(e.target.value.replace(/\D/g, ""))} /> Tickets</label>
            <label>Less per miss <input inputMode="numeric" value={perMiss} onChange={(e) => setPerMiss(e.target.value.replace(/\D/g, ""))} /> Tickets</label>
            <button className="btn ghost" disabled={busy || !base || !perMiss || (Number(base) === view.rates.base && Number(perMiss) === view.rates.perMiss)}>Save amounts</button>
          </form>}
          <div className="admin-row">
            <label>
              {/* without Tickets it can't be turned on; one that is on can still be turned off */}
              <input type="checkbox" checked={view.channel.on} disabled={busy || (!view.channel.tickets && !view.channel.on)} onChange={(e) => setChannel(e.target.checked)} />
              Post payouts in #activity-payouts
            </label>
          </div>
          {!view.channel.tickets && <p className="muted small">This needs Tickets set up for the league (Markets setup or /marketmode), with UnbelievaBoat and the league&apos;s linked Discord server (/link). Nothing is posted without them.</p>}
          {view.why && <p className="notice">{view.why}</p>}
          {view.freeNote && <p className="notice error">{view.freeNote}</p>}
          {view.sheetNote && <p className="notice error">{view.sheetNote}</p>}
          {view.blocked && <p className="notice error">{view.blocked}</p>}
          {pending > 0 && <p className="notice">{pending === 1 ? "1 user's No Miss bonus is" : `${pending} users' No Miss bonuses are`} pending: the streak can&apos;t be worked out yet, and each row says what&apos;s missing. The rest of their payout isn&apos;t held; once a streak is settled, send the bonus from that row. A bonus paid outside the site is recorded there too.</p>}
          {rows.length ? (
            <div className="tbl-wrap">
              <table className="tbl mk-audit">
                <thead><tr><th scope="col">User</th><th scope="col">Teams</th><th className="num" scope="col">Games</th><th className="num" scope="col">Misses</th>{streaked && <th scope="col">No Miss streak</th>}<th className="num" scope="col">{view.owed ? "Owed" : "Payout"}</th><th scope="col">Status</th><th scope="col"><span className="muted">Actions</span></th></tr></thead>
                <tbody>
                  {rows.map((r, i) => (
                    <tr key={r.key || `gone-${i}`}>
                      <td>{r.name}{r.discordName && <div className="muted small">Discord: {r.discordName}</div>}</td>
                      <td>{r.teams.join(", ")}</td>
                      <td className="num">{r.games}</td>
                      <MissesCell r={r} />
                      {streaked && (
                        <td className="small">
                          {view.final ? "No payout" : r.bonusPending ? `Pending: ${r.bonusPending}` : r.topUp ? `+${n0(r.topUp)} not sent yet` : r.bonus ? `+${n0(r.bonus)}` : "No bonus"}
                          {r.streak != null && <div className="muted">{r.streak}{r.streak >= 4 ? "+" : ""} in a row{r.streak < 2 && r.streakWhy ? `: ${r.streakWhy}` : ""}</div>}
                          {r.endStreak != null && <div className="muted">{r.endStreak}{r.endStreak >= 4 ? "+" : ""} in a row with the end-of-cycle free misses (no pay)</div>}
                        </td>
                      )}
                      <td className="num">{r.status === "final" ? "—" : n0(r.payout)}{r.status === "paid" && r.paid !== r.payout && <div className="muted small">paid {n0(r.paid)}</div>}</td>
                      <td className="small">
                        {statusText(r)}
                        {r.difference > 0 && <div>{r.left ? `${r.markedLeft ? "Left the league" : "Not on a team now"}, so ${n0(r.difference)} more isn't sent` : `Still owed ${n0(r.difference)}`}</div>}
                        {r.difference < 0 && <div>Paid {n0(-r.difference)} more than the counts now give</div>}
                        {r.note && <div className="muted">{r.note}</div>}
                      </td>
                      <td>
                        {r.canPayDifference ? <button type="button" className="btn ghost" disabled={busy} onClick={() => confirmPay(r, "difference")}>Pay difference</button>
                          : r.status === "paying" ? (r.stuck && (
                            <>
                              <button type="button" className="btn ghost" disabled={busy} onClick={() => resolve(r, "paid")}>Mark paid</button>{" "}
                              <button type="button" className="btn ghost" disabled={busy} onClick={() => resolve(r, "failed")}>Mark failed</button>
                            </>
                          )) : !view.final && r.status !== "paid" && r.status !== "left" && <button type="button" className="btn ghost" disabled={busy || !r.canPay} onClick={() => confirmPay(r, "pay")}>Pay</button>}
                        {r.canTopUp && <>{" "}<button type="button" className="btn ghost" disabled={busy} onClick={() => confirmPay(r, "bonus")}>Send {n0(r.topUp)} bonus</button></>}
                        {r.canMarkTopUp && <>{" "}<button type="button" className="btn ghost" disabled={busy} onClick={() => confirmMarkBonus(r)}>Mark bonus paid by hand</button></>}
                        {r.canEnterBonus && <>{" "}
                          <select aria-label={`Mark ${r.name}'s bonus paid by hand`} value="" disabled={busy} onChange={(e) => recordPaidBonus(r, Number(e.target.value))}>
                            <option value="" disabled>Mark bonus paid by hand…</option>
                            {tierAmounts(view.streak).map((x) => <option key={x} value={x}>{n0(x)}</option>)}
                          </select>
                        </>}
                        {offersPlaysAs(r, { final: view.final, streakOn: view.streak.on }) && <>{" "}
                          <select aria-label={`${r.name} now plays as`} value="" disabled={busy || !view.current} onChange={(e) => playsAs(r, e.target.value)}>
                            <option value="" disabled>Now plays as…</option>
                            {view.teamUsers.map((t) => <option key={`${t.team}-${t.name}`} value={t.name}>{t.name} ({t.team})</option>)}
                          </select>
                        </>}
                        {r.playsAs && (r.status !== "paid" || r.difference > 0 || marksStreak(r)) && <>{" "}<button type="button" className="btn ghost" disabled={busy} onClick={() => sendMark(r, "here", false)}>Undo now plays as</button></>}
                        {r.key && !r.markedLeft && r.status !== "paying" && (r.status !== "paid" || r.difference > 0 || (r.left && marksStreak(r))) && <>{" "}<button type="button" className="btn ghost" disabled={busy} onClick={() => markLeft(r)}>Left the league</button></>}
                        {r.markedLeft && <>{" "}<button type="button" className="btn ghost" disabled={busy} onClick={() => sendMark(r, "left", false)}>Undo left the league</button></>}
                        {r.canMark && <>{" "}<button type="button" className="btn ghost" disabled={busy} onClick={() => confirmMark(r)}>Mark paid by hand</button></>}
                      </td>
                    </tr>
                  ))}
                </tbody>
                <tfoot>
                  <tr>
                    <th scope="row">Total ({rows.length})</th><td></td>
                    <td className="num">{sum((r) => r.games)}</td>
                    <MissesTotal rows={rows} />
                    {streaked && <td className="small">{sum((r) => r.bonus)} bonus</td>}
                    <td className="num">{sum((r) => r.payout)}</td>
                    <td className="small">{sum((r) => r.paid)} paid</td><td></td>
                  </tr>
                </tfoot>
              </table>
            </div>
          ) : <p className="muted">{!view.owed ? "No games counted for this season yet." : view.freeNote || view.sheetNote || view.blocked ? "What's owed for this season can't be told just now." : "Nothing is owed for this season."}</p>}
          <UsedNote rows={rows} />
          {!view.final && !view.owed && (
            <div className="admin-row">
              <button type="button" className="btn" disabled={busy || !due.length} onClick={payAll}>{busy ? "Working…" : `Pay all unpaid${due.length ? ` (${due.length} · ${n0(dueTotal)} Tickets)` : ""}`}</button>
              <button type="button" className="btn ghost" disabled={busy || !unmarked.length} onClick={markAll}>Mark season paid by hand</button>
            </div>
          )}
        </>
        )}
        {results("payouts")}
      </ActivitySection>

      {/* a season paid by hand before the site tracked payouts has no streak bonus to set */}
      <ActivitySection title="Streak bonus" hidden={Boolean(view?.owed)}>
        {status}
        {view?.setup && (
          <>
            {!view.owed && <form className="admin-row" onSubmit={(e) => { e.preventDefault(); void saveStreak(); }}>
              <label>
                <input type="checkbox" checked={streak.on} disabled={busy} onChange={(e) => setStreak({ ...streak, on: e.target.checked })} />
                Pay a No Miss streak bonus
              </label>
              {streak.on && <>{amountField("two", "2 seasons in a row")}{amountField("three", "3 in a row")}{amountField("four", "4 or more in a row")}</>}
              <button className="btn ghost" disabled={busy || !streak.two || !streak.three || !streak.four || !streakChanged}>Save streak bonus</button>
            </form>}
            {streak.on && !view.owed && <p className="muted small">A No Miss season is a team all season, from Week 1, with 0 misses. Only the highest amount reached is paid, on top of the season payout, in the same payment. A season out of the league starts the streak over.</p>}
          </>
        )}
        {results("streak")}
      </ActivitySection>
    </>
  );
}
