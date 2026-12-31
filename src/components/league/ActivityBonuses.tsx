"use client";
// The admin panel's Activity tab, its Weekly bonuses section and (in Tracking) the advance schedule: the weekly Ticket bonuses (clean week, Canadian clean week, extreme early
// advance), paying them, the three amounts and the normal advance schedule.
// Reads and writes /api/leagues/<slug>/admin/activity-bonuses (src/lib/activityPayouts/bonusApi.ts).
import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { ActivitySection } from "@/components/league/ActivitySection";
import type { BonusView } from "@/lib/activityPayouts/bonusApi";
import { KIND_LABEL, toMark, toSend, type BonusEvent, type BonusRow } from "@/lib/activityPayouts/bonusRules";
import { oneAtATime } from "@/lib/activityPayouts/rules";

type Answer = { ok?: boolean; result?: string; text?: string; error?: string };
type Line = { ok: boolean; text: string };

const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const n0 = (x: number) => Math.round(x).toLocaleString("en-US");
const eastern = (iso: string) => `${new Date(iso).toLocaleString("en-US", { timeZone: "America/New_York", weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })} ET`;

function rowText(r: BonusRow) {
  switch (r.status) {
    case "unpaid": return "Unpaid";
    case "failed": return "Failed";
    case "unlinked": return "Not linked to Discord";
    case "unknown": return "Unknown";
    case "paying": return r.stuck ? "Stuck: check UnbelievaBoat before retrying" : "Paying";
    case "paid": return `${r.byHand ? "Paid by hand" : "Paid"}${r.paidBy ? ` by ${r.paidBy}` : ""}`;
  }
}

function summary(e: BonusEvent) {
  if (e.early === "check") return "Early advance (check)";
  if (e.early === "rejected") return "Rejected";
  const count = (s: BonusRow["status"]) => e.rows.filter((r) => r.status === s).length;
  const parts = [`${count("paid")} of ${e.rows.length} paid`];
  if (count("unlinked")) parts.push(`${count("unlinked")} not linked`);
  if (count("paying")) parts.push(`${count("paying")} waiting`);
  if (e.rows.some((r) => r.difference)) parts.push(`${e.rows.filter((r) => r.difference).length} owed a difference`);
  if (count("failed")) parts.push(`${count("failed")} failed`);
  return parts.join(" · ");
}

/** `scheduleSlot`: the place in Tracking where the advance schedule is drawn; its state and save stay here. */
export function ActivityBonuses({ slug, scheduleSlot }: { slug: string; scheduleSlot: HTMLElement | null }) {
  const api = `/api/leagues/${encodeURIComponent(slug)}/admin/activity-bonuses`;
  const [view, setView] = useState<BonusView | null>(null);
  const [season, setSeason] = useState<number | null>(null); // asked for; actions use the loaded view's own season
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [log, setLog] = useState<Line[]>([]);
  const [logInSchedule, setLogInSchedule] = useState(false); // the last result is the schedule's: it shows with it
  const [open, setOpen] = useState<boolean>();
  const [amounts, setAmounts] = useState({ clean: "", canadian: "", early: "" });
  const [days, setDays] = useState<number[]>([]);
  const [time, setTime] = useState("");
  const asked = useRef(0);

  const load = useCallback(async (s: number | null) => {
    const mine = ++asked.current;
    const res = await fetch(`${api}${s == null ? "" : `?season=${s}`}`, { cache: "no-store" }).catch(() => null);
    const body = (await res?.json().catch(() => null)) as (BonusView & Answer) | null;
    if (mine !== asked.current) return; // a later season was asked for meanwhile
    if (!body?.ok) { setError(body?.error || "Couldn't reach the server."); return; }
    setError(""); setView(body); setSeason(body.season);
    setAmounts({ clean: String(body.amounts.clean), canadian: String(body.amounts.canadian), early: String(body.amounts.early) });
    setDays(body.schedule?.days ?? []); setTime(body.schedule?.time ?? "");
  }, [api]);
  useEffect(() => { void load(null); }, [load]);
  // the old season's rows go away at once, so a Pay can't be aimed at the wrong season
  const pick = (s: number) => { setLog([]); setError(""); setSeason(s); setView(null); void load(s); };

  const post = async (input: Record<string, unknown>): Promise<Answer> => {
    const res = await fetch(api, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(input) }).catch(() => null);
    const body = (await res?.json().catch(() => null)) as Answer | null;
    return body || { ok: false, result: "unsure", error: "No answer from the server. Reload and check before trying again." };
  };
  const run = async (work: () => Promise<unknown>, schedule = false) => {
    setBusy(true); setLog([]); setLogInSchedule(schedule);
    try { await work(); await load(view?.season ?? season); } finally { setBusy(false); }
  };
  const say = (a: Answer, who?: string) => setLog((l) => [...l, { ok: Boolean(a.ok), text: `${who ? `${who}: ` : ""}${a.text || a.error || "That didn't work."}` }]);
  const send = (input: Record<string, unknown>) => void run(async () => say(await post(input)), input.op === "schedule");

  const name = (e: BonusEvent) => `${e.title} ${KIND_LABEL[e.kind].toLowerCase()}`;
  type Due = { e: BonusEvent; r: BonusRow };
  const one = async (op: "pay" | "mark", { e, r }: Due) => {
    const a = await post({ op, season: view?.season, week: e.week, kind: e.kind, key: r.key, expect: op === "pay" ? toSend(r) : toMark(r) });
    say(a, `${r.name} (${name(e)})`);
    return a;
  };
  const each = (op: "pay" | "mark", list: Due[]) => void run(async () => {
    const left = await oneAtATime(list, (x) => one(op, x));
    if (left) setLog((l) => [...l, { ok: false, text: `Stopped there: ${left} not ${op === "pay" ? "tried" : "marked"}.` }]);
  });

  const events = view?.events ?? [];
  const payable = (e: BonusEvent): Due[] => e.rows.filter((r) => toSend(r) > 0).map((r) => ({ e, r }));
  const markable = (e: BonusEvent): Due[] => e.rows.filter((r) => r.canMark).map((r) => ({ e, r }));
  const allDue = events.flatMap(payable);
  const total = (list: Due[], of: (r: BonusRow) => number) => n0(list.reduce((s, x) => s + of(x.r), 0));

  const confirmPay = (list: Due[], what: string) => {
    const lines = list.map(({ e, r }) => `${r.name} (Discord: ${r.discordName || "name unknown"}): ${n0(toSend(r))}, ${name(e)}${r.canPayDifference ? " difference" : ""}`);
    const shown = lines.length > 40 ? [...lines.slice(0, 40), `… and ${lines.length - 40} more`] : lines;
    if (confirm(`Send ${total(list, toSend)} Tickets for ${what} (${view?.season})?\n\n${shown.join("\n")}`)) each("pay", list);
  };
  const confirmMark = (list: Due[], what: string) => {
    if (confirm(`Record ${total(list, toMark)} Tickets for ${what} (${view?.season}) as already paid outside the site? No Tickets are sent, and this can't be undone here.`)) each("mark", list);
  };
  const resolve = (r: BonusRow, as: "paid" | "failed") => {
    const ask = as === "paid"
      ? `Did UnbelievaBoat show the ${n0(r.pending ?? 0)} Tickets arriving for ${r.name}? This marks them paid.`
      : `Are you sure the ${n0(r.pending ?? 0)} Tickets did NOT arrive for ${r.name}? Marking it failed lets it be sent again.`;
    if (confirm(ask)) send({ op: "resolve", season: view?.season, id: r.recordId, as });
  };
  const decide = (e: BonusEvent, decision: "confirmed" | "rejected") => send({ op: "early", season: view?.season, week: e.week, decision });
  const earlySent = (e: BonusEvent) => e.kind === "early" && e.rows.some((r) => r.status === "paying" || r.status === "failed" || (r.status === "paid" && !r.difference));

  const savedAmounts = view && (["clean", "canadian", "early"] as const).every((k) => Number(amounts[k]) === view.amounts[k]);
  const savedSchedule = view && JSON.stringify([view.schedule?.days ?? [], view.schedule?.time ?? ""]) === JSON.stringify([days, days.length ? time : ""]);

  const toConfirm = events.filter((e) => e.early === "check").length;
  // open on the first load if something is waiting; after that it stays as the admin left it
  if (open === undefined && view?.setup) setOpen(Boolean(allDue.length || toConfirm || view.blocked || events.some((e) => e.rows.some((r) => r.status === "paying" && r.stuck))));

  const results = (schedule: boolean) => (
    <div role="status">
      {logInSchedule === schedule && log.map((l, i) => <p key={i} className={`mk-msg ${l.ok ? "ok" : "err"}`}>{l.text}</p>)}
    </div>
  );

  return (
    <>
      {error && <p className="mk-msg err" role="alert">{error} <button type="button" className="btn ghost" onClick={() => void load(season)}>Try again</button></p>}
      {scheduleSlot && view?.setup && createPortal(
        <>
          <form className="admin-row" onSubmit={(e) => { e.preventDefault(); send({ op: "schedule", days, time }); }}>
            <span>Normal advance schedule</span>
            {DAYS.map((label, d) => (
              <label key={label}>
                <input type="checkbox" checked={days.includes(d)} disabled={busy} onChange={(e) => setDays(e.target.checked ? [...days, d].sort((a, b) => a - b) : days.filter((x) => x !== d))} />
                {label}
              </label>
            ))}
            <label>at <input type="time" value={time} disabled={busy} onChange={(e) => setTime(e.target.value)} /> ET</label>
            <button className="btn ghost" disabled={busy || (days.length > 0 && !time) || Boolean(savedSchedule)}>Save schedule</button>
          </form>
          <p className="muted small">
            An extreme early advance is flagged when a week ends on an earlier day (Eastern) than its scheduled advance, going by the
            first sync that shows the next week (syncs run about every 3 hours). With no schedule nothing is flagged, and a flagged week is paid only
            after you confirm it.
          </p>
          {results(true)}
        </>,
        scheduleSlot,
      )}
    <ActivitySection title="Weekly bonuses" open={open} onToggle={(e) => setOpen(e.currentTarget.open)} count={[allDue.length && `${allDue.length} unpaid`, toConfirm && `${toConfirm} to confirm`].filter(Boolean).join(" · ")}>
      <p className="muted small">
        Regular season weeks only, paid to every user who runs a team when you pay. A clean week: every user game was played. A Canadian
        clean week: exactly one was forced or simmed. Bonuses don&apos;t stack: a week pays one, the highest. Weeks are judged from the activity tracker after the advance. A disconnect
        doesn&apos;t count against a week, and a game EA simmed counts as played until an admin runs <code>/set force</code> Force Sim on it.
      </p>
      {!view ? (error ? null : <p className="muted">Loading…</p>) : !view.setup ? (
        <p className="muted">Activity tracking isn&apos;t set up yet: an admin runs <code>/activitychannels</code> in the league&apos;s Discord first.</p>
      ) : (
        <>
          <div className="admin-row">
            <label>Season{" "}
              <select value={view.season} disabled={busy} onChange={(e) => pick(Number(e.target.value))}>
                {view.seasons.map((s) => <option key={s} value={s}>{s}</option>)}
              </select>
            </label>
          </div>
          <form className="admin-row" onSubmit={(e) => { e.preventDefault(); send({ op: "rates", ...amounts }); }}>
            {(["clean", "canadian", "early"] as const).map((k) => (
              <label key={k}>{KIND_LABEL[k]} <input inputMode="numeric" value={amounts[k]} onChange={(e) => setAmounts({ ...amounts, [k]: e.target.value.replace(/\D/g, "") })} /> Tickets</label>
            ))}
            <button className="btn ghost" disabled={busy || !amounts.clean || !amounts.canadian || !amounts.early || Boolean(savedAmounts)}>Save amounts</button>
          </form>
          <div className="admin-row">
            <label>
              {/* without Tickets it can't be turned on; one that is on can still be turned off */}
              <input type="checkbox" checked={view.news.on} disabled={busy || ((!view.news.tickets || !view.ready) && !view.news.on)} onChange={(e) => send({ op: "news", on: e.target.checked })} />
              Congratulate bonus weeks in the news channel
            </label>
          </div>
          <p className="muted small">
            {view.news.tickets ? "Posts in the /notify channel with a LeagueMember mention and a Pay bonus button for admins. Only weeks that end after you turn it on are posted." : "This needs Tickets set up for the league, with UnbelievaBoat and the league's linked Discord server (/link). Nothing is posted without them."}
            {view.news.on && !view.news.channel ? " There's no news channel yet: an admin runs /notify." : ""}
          </p>
          {view.blocked && <p className="notice error">{view.blocked}</p>}
          {events.length ? (
            <div className="tbl-wrap">
              <table className="tbl mk-audit">
                <thead><tr><th scope="col">Week</th><th scope="col">Bonus</th><th className="num" scope="col">Users</th><th className="num" scope="col">Each</th><th scope="col">Status</th><th scope="col"><span className="muted">Actions</span></th></tr></thead>
                <tbody>
                  {events.map((e) => (
                    <tr key={e.week}>
                      <td>{e.title}</td>
                      <td>
                        {KIND_LABEL[e.kind]}
                        {e.seenAt && e.dueAt && <div className="muted small">Next week seen {eastern(e.seenAt)}; advance was due {eastern(e.dueAt)}</div>}
                      </td>
                      <td className="num">{e.rows.length}</td>
                      <td className="num">{n0(e.amount)}</td>
                      <td className="small">
                        {summary(e)}
                        {e.note && <div className="muted">{e.note}</div>}
                        {e.rows.length > 0 && (
                          <details>
                            <summary>Users</summary>
                            {e.rows.map((r, i) => (
                              <div key={r.key || `gone-${i}`}>
                                {r.name}: {rowText(r)}{r.amount !== e.amount ? ` (${n0(r.amount)})` : ""}{r.difference ? `, ${n0(r.difference)} owed` : ""}
                                {r.note && <span className="muted"> {r.note}</span>}
                                {toSend(r) > 0 && <>{" "}<button type="button" className="btn ghost" disabled={busy} onClick={() => confirmPay([{ e, r }], `${r.name}, ${name(e)}`)}>{r.canPayDifference ? "Pay difference" : "Pay"}</button></>}
                                {r.canMark && <>{" "}<button type="button" className="btn ghost" disabled={busy} onClick={() => confirmMark([{ e, r }], `${r.name}, ${name(e)}`)}>Mark paid by hand</button></>}
                                {r.status === "paying" && r.stuck && (
                                  <>
                                    {" "}<button type="button" className="btn ghost" disabled={busy} onClick={() => resolve(r, "paid")}>Mark paid</button>
                                    {" "}<button type="button" className="btn ghost" disabled={busy} onClick={() => resolve(r, "failed")}>Mark failed</button>
                                  </>
                                )}
                              </div>
                            ))}
                          </details>
                        )}
                      </td>
                      <td>
                        {(e.early === "check" || e.early === "rejected") && <button type="button" className="btn ghost" disabled={busy} onClick={() => decide(e, "confirmed")}>{e.early === "check" ? "Confirm" : "Confirm early advance"}</button>}
                        {(e.early === "check" || (e.early === "confirmed" && !earlySent(e))) && <>{" "}<button type="button" className="btn ghost" disabled={busy} onClick={() => decide(e, "rejected")}>Reject</button></>}
                        {e.payable && <>{" "}<button type="button" className="btn ghost" disabled={busy || !payable(e).length} onClick={() => confirmPay(payable(e), name(e))}>Pay week</button></>}
                        {markable(e).length > 0 && <>{" "}<button type="button" className="btn ghost" disabled={busy} onClick={() => confirmMark(markable(e), name(e))}>Mark week paid by hand</button></>}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : <p className="muted">No week has earned a bonus in this season yet.</p>}
          <div className="admin-row">
            <button type="button" className="btn" disabled={busy || !allDue.length} onClick={() => confirmPay(allDue, "every unpaid bonus")}>{busy ? "Working…" : `Pay all unpaid${allDue.length ? ` (${allDue.length} · ${total(allDue, toSend)} Tickets)` : ""}`}</button>
          </div>
          {results(false)}
        </>
      )}
    </ActivitySection>
    </>
  );
}
