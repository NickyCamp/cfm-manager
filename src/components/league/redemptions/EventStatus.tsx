"use client";
// One redemption event's page: its dates and options, Edit, Back to draft (or Post and Delete for a draft), who redeemed (with Cancel pick),
// and for a published event who hasn't and what is still unused.
import { useEffect, useState, useSyncExternalStore } from "react";
import { useRouter } from "next/navigation";
import { toast } from "../Toaster";
import type { AdminEvent, AdminItem, AdminPick, AdminStatus } from "@/lib/redemptions/site";
import { NO_CLOSE } from "@/lib/redemptions/actions";
import { advanceWords, closeTime } from "@/lib/redemptions/holdings";
import type { UseBy } from "@/lib/redemptions/status";
import { DeleteDraft, PostButton } from "./EventActions";
import { EventEditor } from "./EventEditor";
import { postRedemption } from "./post";
import { PHASE_TEXT, when } from "./text";

const never = () => () => {};

/** Takes the query off the address, so a reload doesn't open the editor again. Call it once, as the page comes up, never after a save: Next
 *  treats a replaceState as a restore and drops a router.refresh() still on its way, and the page would go on showing the old event.
 *  A tick late, because on a first load Next patches history in a parent's effect, which runs after this one. Returns how to call it off. */
export function dropQuery(win: { location: { search: string; pathname: string }; history: Pick<History, "replaceState"> }): () => void {
  if (!win.location.search) return () => {};
  const later = setTimeout(() => win.history.replaceState(null, "", win.location.pathname));
  return () => clearTimeout(later);
}

export function EventStatus({ slug, row, items, startEditing = false }: { slug: string; row: AdminEvent; items: AdminItem[]; /** Opened from a draft's Edit button. */ startEditing?: boolean }) {
  const { event, phase, locked, picks, status } = row;
  const router = useRouter();
  const [editing, setEditing] = useState(startEditing);
  const [refused, setRefused] = useState(false); // a save came too late: someone had redeemed
  // the editor fills its dates in the viewer's own time zone, so it is never drawn on the server
  const mounted = useSyncExternalStore(never, () => true, () => false);
  // current managers, where that could be told; else every pick
  const counted = status && !("error" in status) ? status : null;
  const redeemed = counted ? counted.redeemed : picks.filter((p) => p.status === "active").length, others = counted?.others ?? 0;
  const live = event.publishedAt != null;
  useEffect(() => dropQuery(window), []);
  const close = () => setEditing(false);
  const closes = closeTime(event), advance = advanceWords(event);
  // a draft whose deadline was never saved holds the placeholder close time, which is nobody's date
  const unset = !advance && Date.parse(event.closesAt) >= Date.parse(NO_CLOSE);
  return (
    <section className="panel" aria-labelledby="rd-event">
      <h3 id="rd-event" className="rd-h">{event.title} <span className={`status${live ? " synced" : ""}`}>{live ? "Live" : "Draft"}</span> <span className="chip-note">{PHASE_TEXT[phase]}</span></h3>
      <p className="muted small">
        {unset ? `Picking from ${when(event.opensAt)} · no deadline yet` : <>Picking {when(event.opensAt)} to {closes ? when(closes) : advance} · {event.useBy ? `use by ${when(event.useBy)}${advance ? ` (${advance})` : ""}` : advance ? "unused items expire then too" : "no use-by date"}</>}
        {!live && " · members can't see this yet"}
      </p>
      {refused && <p className="notice error" role="alert">Your changes weren&apos;t saved: someone redeemed while you were editing, so the options are now locked. You can still change the title and deadline.</p>}
      {editing && mounted
        // keyed on the lock: if it closes while the form is open, the form starts again from the saved event
        ? <EventEditor key={String(locked)} slug={slug} items={items} event={event} locked={locked} onClose={close} onLocked={() => { close(); setRefused(true); }} />
        : (
          <>
            <ul className="rd-summary">
              {event.options.map((o) => <li key={o.id}><strong>{o.label}:</strong> {o.items.map((i) => `${i.qty} × ${i.label}`).join(", ")}</li>)}
            </ul>
            <div className="rd-tools">
              <button type="button" className="btn btn-quiet store-btn" onClick={() => { setEditing(true); setRefused(false); }}>{locked ? "Edit title or deadline" : "Edit"}</button>
              {!live && picks.length === 0 && <DeleteDraft slug={slug} eventId={event.id} title={event.title} onDeleted={() => router.replace(`/l/${slug}/admin?tab=redemptions`)} />}
              {!live && <PostButton slug={slug} eventId={event.id} title={event.title} />}
              {live && !locked && <PostButton slug={slug} eventId={event.id} title={event.title} hide />}
            </div>
          </>
        )}
      <h4 className="rd-h4">{redeemed} {redeemed === 1 ? "has" : "have"} redeemed</h4>
      {others > 0 && <p className="muted store-note">Also redeemed (not a current manager): {others}</p>}
      {picks.length === 0 ? <p className="muted store-note">Nobody yet.</p> : (
        <div className="tbl-wrap"><table className="tbl">
          <thead><tr><th scope="col">Member</th><th scope="col">Option</th><th scope="col" aria-label="Cancel" /></tr></thead>
          <tbody>
            {picks.map((p) => (
              <tr key={p.id}>
                <td>{p.member}<div className="muted small">{when(p.redeemedAt)}</div></td>
                <td>{p.option}</td>
                <td className="num">{p.status === "cancelled" ? <span className="muted small">Cancelled</span> : <CancelPick slug={slug} pick={p} />}</td>
              </tr>
            ))}
          </tbody>
        </table></div>
      )}
      {status && <Missing status={status} />}
    </section>
  );
}

const dueText = (u: UseBy) => (u.kind === "date" ? when(u.at) : u.kind === "superBowl" ? "the advance after the Super Bowl" : u.kind === "week" ? `the advance out of Week ${u.week}`
  : u.kind === "reopened" ? "no date (unlocked or refunded)" : "no use-by date");

/** The managers who haven't redeemed, and the items still unused. */
function Missing({ status }: { status: AdminStatus }) {
  if ("error" in status) return <p className="notice error" role="alert">{status.error}</p>;
  const { notRedeemed, unmatched, unused } = status;
  return (
    <>
      <h4 className="rd-h4">{notRedeemed.length} {notRedeemed.length === 1 ? "has" : "have"} not</h4>
      {unmatched.length > 0 && <p className="muted store-note">{unmatched.length} more couldn&apos;t be matched to a site account, so their redemption can&apos;t be checked.</p>}
      {notRedeemed.length + unmatched.length === 0 ? <p className="muted store-note">Every team&apos;s manager has redeemed.</p> : (
        <div className="tbl-wrap"><table className="tbl">
          <thead><tr><th scope="col">Team</th><th scope="col">User</th><th scope="col">Discord</th></tr></thead>
          <tbody>
            {notRedeemed.map((m) => <tr key={m.teams}><td>{m.teams}</td><td>{m.user}</td><td>{m.linked ? "Linked" : "Not linked"}</td></tr>)}
            {unmatched.map((m) => <tr key={m.teams}><td>{m.teams}</td><td>{m.user}</td><td>Not matched</td></tr>)}
          </tbody>
        </table></div>
      )}
      <h4 className="rd-h4">Unused items</h4>
      {unused.length === 0 ? <p className="muted store-note">Nobody holds an item that can still be used.</p> : (
        <div className="tbl-wrap"><table className="tbl">
          <thead><tr><th scope="col">Member</th><th scope="col">Item</th><th scope="col" className="num">Left</th><th scope="col">Use by</th></tr></thead>
          <tbody>
            {unused.map((u, n) => <tr key={n}><td>{u.member}</td><td>{u.item}</td><td className="num">{u.left}</td><td>{dueText(u.useBy)}</td></tr>)}
          </tbody>
        </table></div>
      )}
    </>
  );
}

/** Asks first. The member can pick again while the event is open. */
function CancelPick({ slug, pick }: { slug: string; pick: AdminPick }) {
  const router = useRouter();
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const go = async () => {
    setBusy(true); setErr("");
    const r = await postRedemption(slug, "admin", { action: "cancel", redemptionId: pick.id });
    setBusy(false);
    if (r.ok) { toast("Pick cancelled"); setAsking(false); router.refresh(); return; }
    setErr(r.error);
    if (r.code === "already") router.refresh();
  };
  if (!asking) return <button type="button" className="btn btn-quiet store-btn" onClick={() => setAsking(true)}>Cancel pick</button>;
  return (
    <div className="rd-confirm">
      <p className="small">Cancel {pick.member}&apos;s {pick.option}? They lose its items and can pick again while picking is open.</p>
      {err && <p className="small store-bad" role="alert">{err}</p>}
      <div className="store-actions">
        <button type="button" className="btn btn-primary store-btn" disabled={busy} onClick={go}>{busy ? "Saving…" : "Yes, cancel it"}</button>
        <button type="button" className="btn btn-quiet store-btn" disabled={busy} onClick={() => { setAsking(false); setErr(""); }}>Keep it</button>
      </div>
    </div>
  );
}
