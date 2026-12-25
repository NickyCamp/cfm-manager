"use client";
// The refunds waiting on an admin, on the admin Store and Redemptions pages (the same requests are in the admins' Discord channel). The
// admin takes the boost off in Madden, then taps Applied: only then is anything given back. Cancel leaves the use applied.
import { useState } from "react";
import { useRouter } from "next/navigation";
import { toast } from "../Toaster";
import { postRefunds } from "./post";
import type { RefundView } from "@/lib/refunds/text";

const when = (iso: string) => new Date(iso).toLocaleString("en-US", { timeZone: "America/New_York", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }) + " ET";

export function RefundQueue({ slug, refunds, names = {}, willGive }: { slug: string; refunds: RefundView[]; names?: Record<string, string>; /** Per request id: what Applied gives back, in words. */ willGive: Record<string, string> }) {
  return (
    <section className="panel tbl-wrap" aria-labelledby="rf-todo">
      <h3 id="rf-todo" className="store-h">Refunds to undo ({refunds.length})</h3>
      {refunds.length === 0 ? <p className="muted store-note">Nothing waiting.</p> : (
        <table className="tbl">
          <thead><tr><th>Asked</th><th>Member</th><th>What to undo</th><th aria-label="Handle" /></tr></thead>
          <tbody>
            {refunds.map((r) => (
              <tr key={r.requestId}>
                <td className="nw">{when(r.requestedAt)}</td>
                <td>{names[r.discordUserId] || r.discordUserId}{r.team ? <div className="muted small">{r.team}</div> : null}</td>
                <td>
                  <strong>{r.item}</strong>
                  <ul className="store-effect" style={{ margin: "4px 0 0" }}>
                    {r.players.map((p) => <li key={`${p.name}-${p.position}`}><strong>{p.name}</strong> ({p.position}): {p.todo}{p.note ? <div className="muted small">{p.note}</div> : null}</li>)}
                  </ul>
                  <div className="muted small">Applied gives {willGive[r.requestId]}. Request id <code>{r.requestId}</code></div>
                  {r.note && <p className="small store-bad" style={{ margin: "4px 0 0" }}>{r.note}</p>}
                </td>
                <td><Buttons slug={slug} r={r} /></td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </section>
  );
}

function Buttons({ slug, r }: { slug: string; r: RefundView }) {
  const router = useRouter();
  const [mode, setMode] = useState<"none" | "apply" | "cancel">("none");
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const send = async (body: Record<string, unknown>, done: string) => {
    setBusy(true); setErr("");
    const res = await postRefunds(slug, { ...body, requestId: r.requestId });
    setBusy(false);
    if (res.ok) { toast(done); setMode("none"); router.refresh(); return; }
    setErr(res.error);
    router.refresh();
  };
  // an item going back that nobody can be sure of, or one to give by hand
  // once it was seen back in the inventory ("given") there is nothing to settle: "not given back" would let Applied add it again
  const settle = r.pay === "item" && r.giveState !== "given" && (r.giveState === "giving" || r.note != null);
  // an Applied that stopped before anything was given back: the boost is already off in Madden
  const undone = r.undo != null || r.handledBy != null;
  if (mode === "none") {
    return (
      <div className="store-resolve">
        {err && <p className="small store-bad" role="alert" style={{ margin: 0 }}>{err}</p>}
        <div className="store-actions" style={{ marginTop: 0 }}>
          <button type="button" className="btn btn-primary store-btn" onClick={() => setMode("apply")}>Applied</button>
          {r.status === "pending" && !r.giveState && <button type="button" className="btn btn-quiet store-btn" onClick={() => setMode("cancel")}>Cancel</button>}
          {settle && (
            <>
              <button type="button" className="btn btn-quiet store-btn" disabled={busy} onClick={() => send({ action: "settle", outcome: "given" }, "Marked as given back")}>Item was given back</button>
              <button type="button" className="btn btn-quiet store-btn" disabled={busy} onClick={() => send({ action: "settle", outcome: "not_given" }, "Marked as not given back")}>Not given back</button>
            </>
          )}
        </div>
      </div>
    );
  }
  return (
    <div className="store-resolve">
      {mode === "apply"
        ? <p className="small" style={{ margin: 0 }}>{undone ? `The ${r.item} was already undone in Madden (don't remove it again). Try giving it back now?` : `Is the ${r.item} undone in Madden?`}</p>
        : (
          <>
            <label className="small" htmlFor={`rf-${r.requestId}`}>{undone ? "It was already undone in Madden: re-apply the boost there first. " : ""}Cancel the refund: the use stays applied. Reason (optional):</label>
            <input id={`rf-${r.requestId}`} type="text" maxLength={200} value={reason} onChange={(e) => setReason(e.target.value)} placeholder="e.g. already played with it" />
          </>
        )}
      {err && <p className="small store-bad" role="alert" style={{ margin: 0 }}>{err}</p>}
      <div className="store-actions" style={{ marginTop: 6 }}>
        <button type="button" className="btn btn-primary store-btn" disabled={busy} onClick={() => send(mode === "apply" ? { action: "apply" } : { action: "cancel", reason }, mode === "apply" ? "Refund applied" : "Refund cancelled")}>{busy ? "Saving…" : mode === "apply" ? "Yes, it's undone" : "Cancel the refund"}</button>
        <button type="button" className="btn btn-quiet store-btn" disabled={busy} onClick={() => { setMode("none"); setErr(""); }}>Back</button>
      </div>
    </div>
  );
}
