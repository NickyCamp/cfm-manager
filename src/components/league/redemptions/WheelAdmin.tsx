"use client";
// The commissioner's Wheels page: make a wheel, edit it, post it, put it back to draft or delete it, and see who got which reward, the
// coin flip and whether it was used (with Cancel). Rewards are given in Discord (/wheelassign).
import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { toast } from "../Toaster";
import type { AdminWheel, AdminWheelPick } from "@/lib/redemptions/wheelSite";
import { rollText } from "@/lib/redemptions/wheel";
import { dropQuery } from "./EventStatus";
import { postRedemption } from "./post";
import { when } from "./text";
import { WheelEditor, type WheelItemChoice } from "./WheelEditor";

const USED = { yes: "Used", no: "Not used", returned: "Use returned" } as const;

export function WheelAdmin({ slug, wheels, items, open = null, asking = null }: { slug: string; wheels: AdminWheel[]; items: WheelItemChoice[]; /** The form to start with: "new", or a wheel's id. */ open?: string | null; /** The reward whose "Cancel it?" question is already up. */ asking?: string | null }) {
  const [editing, setEditing] = useState<string | null>(open);
  useEffect(() => dropQuery(window), []);
  return (
    <div className="admin-panel">
      <section className="panel" aria-labelledby="wh-new">
        <h3 id="wh-new" className="rd-h">New wheel</h3>
        {editing === "new"
          ? <WheelEditor slug={slug} items={items} onClose={() => setEditing(null)} />
          : <button type="button" className="btn btn-primary" onClick={() => setEditing("new")}>New wheel</button>}
      </section>

      {wheels.length === 0 && <p className="muted">No wheels yet.</p>}
      {wheels.map(({ event, live, expired, locked, weekHeld, picks }) => {
        // a passed wheel stays closed: no Post and no Back to draft
        const closed = weekHeld === "passed";
        return (
        <section key={event.id} className="panel" aria-labelledby={`wh-${event.id}`}>
          <h3 id={`wh-${event.id}`} className="rd-h">{event.title} <span className={`status${live ? " synced" : ""}`}>{live ? "Posted" : "Draft"}</span>{event.storeCaps && <> <span className="status">Store caps</span></>}</h3>
          <p className="muted small">
            {expired ? `The use-by (the advance out of Week ${event.useByWeek}) passed ${when(event.useBy!)}.`
              : closed ? `The use-by (the advance out of Week ${event.useByWeek}) has passed.` : `Use by the advance out of Week ${event.useByWeek}${live && event.useBySeason ? `, ${event.useBySeason} season` : ""}.`}
            {closed && !live && " A passed wheel stays closed: make a new one."}
          </p>
          {editing === event.id
            // keyed on the locks: if one closes while the form is open, the form starts again from the saved wheel
            ? <WheelEditor key={`${locked} ${weekHeld}`} slug={slug} items={items} wheel={event} locked={locked} weekHeld={weekHeld} onClose={() => setEditing(null)} />
            : (
              <>
                <ul className="rd-summary">
                  {event.options.map((o) => <li key={o.id}><strong>{o.roll ? `${rollText(o.roll)} · ` : ""}{o.label}:</strong> {o.items.map((i) => `${i.qty} × ${i.label}`).join(", ")}</li>)}
                </ul>
                <div className="rd-tools">
                  <button type="button" className="btn btn-quiet store-btn" onClick={() => setEditing(event.id)}>{!locked ? "Edit" : weekHeld ? "Edit title" : "Edit title or week"}</button>
                  {!live && !closed && <Act slug={slug} eventId={event.id} action="wheel_publish" label="Post" ask="Post this wheel? Admins can then give its rewards with /wheelassign, and its tracker goes up in Discord." done="Posted" primary />}
                  {!live && !locked && <Act slug={slug} eventId={event.id} action="delete" label="Delete" ask="Delete this draft? This can't be undone." done="Draft deleted" />}
                  {live && !locked && !closed && <Act slug={slug} eventId={event.id} action="unpublish" label="Back to draft" ask="Put this wheel back to draft? /wheelassign won't offer it until you post it again." done="Back to draft" />}
                </div>
              </>
            )}
          {(live || picks.length > 0) && (
            <>
              <h4 className="rd-h4">Who got what ({picks.filter((p) => p.status === "active").length})</h4>
              {picks.length === 0 ? <p className="muted store-note">Nobody yet. Give rewards in Discord with /wheelassign.</p> : (
                <div className="tbl-wrap"><table className="tbl">
                  <thead><tr><th scope="col">Member</th><th scope="col">Reward, flip and use</th></tr></thead>
                  <tbody>
                    {picks.map((p) => (
                      <tr key={p.id}>
                        <td>{p.member}<div className="muted small">{when(p.assignedAt)}</div></td>
                        <td>{p.option}{p.roll && <span className="muted small"> (roll {p.roll})</span>}{p.held && <div className="muted small">{p.held}</div>}
                          <div className="muted small">{p.flip === "doubled" ? "Doubled" : p.flip === "busted" ? "Busted" : "Not flipped"} · {USED[p.used]}</div>
                          {/* under the reward, not in a column of its own: on a phone that column was cut off */}
                          <div className="rd-wheel-act">{p.status === "cancelled" ? <span className="muted small">Cancelled</span> : p.cancellable ? <CancelReward slug={slug} pick={p} closed={closed} start={asking === p.id} /> : <span className="muted small">Used: cancel its uses first</span>}</div></td>
                      </tr>
                    ))}
                  </tbody>
                </table></div>
              )}
            </>
          )}
        </section>
        );
      })}
    </div>
  );
}

/** Post, Back to draft or Delete. All ask first. */
function Act({ slug, eventId, action, label, ask, done, primary = false }: { slug: string; eventId: string; action: string; label: string; ask: string; done: string; primary?: boolean }) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const go = async () => {
    if (!confirm(ask)) return;
    setBusy(true); setErr("");
    const r = await postRedemption(slug, "admin", { action, eventId });
    setBusy(false);
    if (r.ok) toast(done); else setErr(r.error);
    router.refresh();
  };
  return (
    <>
      <button type="button" className={`btn ${primary ? "btn-primary" : "btn-quiet"} store-btn`} disabled={busy} onClick={go}>{busy ? "Saving…" : label}</button>
      {err && <span className="small store-bad" role="alert">{err}</span>}
    </>
  );
}

export const cancelAsk = (member: string, option: string, closed: boolean): string =>
  closed
    ? `Cancel ${member}'s ${option}? This wheel is closed, so they can't get another reward from it: the items are lost for good.`
    : `Cancel ${member}'s ${option}? They lose its items. You can then give them another with /wheelassign.`;

/** `closed`: the wheel's week has passed, so no other reward can be given in its place. */
function CancelReward({ slug, pick, closed, start }: { slug: string; pick: AdminWheelPick; closed: boolean; start: boolean }) {
  const router = useRouter();
  const [asking, setAsking] = useState(start);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const go = async () => {
    setBusy(true); setErr("");
    const r = await postRedemption(slug, "admin", { action: "cancel", redemptionId: pick.id });
    setBusy(false);
    if (r.ok) { toast("Reward cancelled"); setAsking(false); router.refresh(); return; }
    setErr(r.error);
    if (r.code === "already" || r.code === "has_uses") router.refresh();
  };
  if (!asking) return <button type="button" className="btn btn-quiet store-btn" onClick={() => setAsking(true)}>Cancel reward</button>;
  return (
    <div className="rd-confirm">
      <p className="small">{cancelAsk(pick.member, pick.option, closed)}</p>
      {err && <p className="small store-bad" role="alert">{err}</p>}
      <div className="store-actions">
        <button type="button" className="btn btn-primary store-btn" disabled={busy} onClick={go}>{busy ? "Saving…" : "Yes, cancel it"}</button>
        <button type="button" className="btn btn-quiet store-btn" disabled={busy} onClick={() => { setAsking(false); setErr(""); }}>Keep it</button>
      </div>
    </div>
  );
}
