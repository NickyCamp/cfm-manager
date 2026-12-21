"use client";
// The commissioner's redemption page: make an event, edit it, post or delete the draft, and see who picked what (with Cancel).
import { useState } from "react";
import { useRouter } from "next/navigation";
import { toast } from "../Toaster";
import type { AdminEvent, AdminPick } from "@/lib/redemptions/site";
import { EventEditor } from "./EventEditor";
import { postRedemption } from "./post";
import { PHASE_TEXT, when } from "./text";

export function AdminEvents({ slug, events, storeOn }: { slug: string; events: AdminEvent[]; /** The league has the store on: only then are there limits and caps to switch. */ storeOn: boolean }) {
  const [editing, setEditing] = useState<string | null>(null);
  const [refused, setRefused] = useState<string | null>(null); // the event whose save came too late: someone had redeemed
  return (
    <div className="admin-panel">
      <section className="panel" aria-labelledby="rd-new">
        <h3 id="rd-new" className="rd-h">New event</h3>
        {editing === "new"
          ? <EventEditor slug={slug} storeOn={storeOn} onClose={() => setEditing(null)} />
          : <button type="button" className="btn btn-primary" onClick={() => setEditing("new")}>New redemption event</button>}
      </section>

      {events.length === 0 && <p className="muted">No events yet.</p>}
      {events.map(({ event, phase, locked, picks }) => {
        const active = picks.filter((p) => p.status === "active").length;
        const live = event.publishedAt != null;
        return (
          <section key={event.id} className="panel" aria-labelledby={`rd-${event.id}`}>
            <h3 id={`rd-${event.id}`} className="rd-h">{event.title} <span className={`status${live ? " synced" : ""}`}>{live ? "Live" : "Draft"}</span> <span className="chip-note">{PHASE_TEXT[phase]}</span></h3>
            <p className="muted small">
              Picking {when(event.opensAt)} to {when(event.closesAt)} · {event.useBy ? `use by ${when(event.useBy)}` : "no use-by date"}
              {storeOn && <>{" · "}{event.countLimits ? "counts toward season limits" : "doesn't count toward season limits"}{" · "}{event.applyRatingCaps ? "rating caps apply" : "no rating caps"}</>}
              {!live && " · members can't see this yet"}
            </p>
            {refused === event.id && <p className="notice error" role="alert">Your changes weren&apos;t saved: someone redeemed while you were editing, so the options{storeOn ? " and the two cap switches" : ""} are now locked. You can still change the title and dates.</p>}
            {editing === event.id
              // keyed on the lock: if it closes while the form is open, the form starts again from the saved event
              ? <EventEditor key={String(locked)} slug={slug} storeOn={storeOn} event={event} locked={locked} onClose={() => setEditing(null)} onLocked={() => { setEditing(null); setRefused(event.id); }} />
              : (
                <>
                  <ul className="rd-summary">
                    {event.options.map((o) => <li key={o.id}><strong>{o.label}:</strong> {o.items.map((i) => `${i.qty} × ${i.label}`).join(", ")}</li>)}
                  </ul>
                  <div className="rd-tools">
                    <button type="button" className="btn btn-quiet store-btn" onClick={() => { setEditing(event.id); setRefused(null); }}>{locked ? "Edit title or dates" : "Edit"}</button>
                    {!live && <Publish slug={slug} eventId={event.id} />}
                    {!live && picks.length === 0 && <DeleteDraft slug={slug} eventId={event.id} />}
                    {live && !locked && <Publish slug={slug} eventId={event.id} hide />}
                  </div>
                </>
              )}
            <h4 className="rd-h4">Who redeemed ({active})</h4>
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
          </section>
        );
      })}
    </div>
  );
}

/** "Post" for a draft, "Back to draft" (`hide`) for a live event nobody has picked from. Both ask first. */
function Publish({ slug, eventId, hide = false }: { slug: string; eventId: string; hide?: boolean }) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const go = async () => {
    if (!confirm(hide ? "Hide this event? Members won't see it until you post it again." : "Members will see this event right away")) return;
    setBusy(true); setErr("");
    const r = await postRedemption(slug, "admin", { action: hide ? "unpublish" : "publish", eventId });
    setBusy(false);
    if (r.ok) toast(hide ? "Back to draft" : "Posted"); else setErr(r.error);
    router.refresh();
  };
  return (
    <>
      <button type="button" className={`btn ${hide ? "btn-quiet" : "btn-primary"} store-btn`} disabled={busy} onClick={go}>{busy ? "Saving…" : hide ? "Back to draft" : "Post"}</button>
      {err && <span className="small store-bad" role="alert">{err}</span>}
    </>
  );
}

/** A draft nobody has picked from can be removed for good. Asks first. */
function DeleteDraft({ slug, eventId }: { slug: string; eventId: string }) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const go = async () => {
    if (!confirm("Delete this draft? This can't be undone.")) return;
    setBusy(true); setErr("");
    const r = await postRedemption(slug, "admin", { action: "delete", eventId });
    setBusy(false);
    if (r.ok) toast("Draft deleted"); else setErr(r.error);
    router.refresh();
  };
  return (
    <>
      <button type="button" className="btn btn-quiet store-btn" disabled={busy} onClick={go}>{busy ? "Deleting…" : "Delete"}</button>
      {err && <span className="small store-bad" role="alert">{err}</span>}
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
