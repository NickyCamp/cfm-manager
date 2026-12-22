"use client";
// Applied and Cancel for one waiting use on the admin Store page (league admins only; the route checks again). Both ask first. Cancel
// gives the item back to the member in UnbelievaBoat and takes an optional reason. A use that was already handled (another admin, or in
// Discord) answers "already handled" and the page reloads to show where it stands.
import { useState } from "react";
import { useRouter } from "next/navigation";
import { toast } from "../Toaster";
import { post } from "./StoreClient";

export function QueueButtons({ slug, requestId, item, cancelReady, canCancel = true, grant = false, onSite = false }: { slug: string; requestId: string; item: string; cancelReady: boolean; /** false: the use was flagged at some point, so it can't be cancelled here */ canCancel?: boolean; /** A redeemed item's use (the Redemptions queue): cancelling frees the item, nothing is in UnbelievaBoat. */ grant?: boolean; /** A store item an admin added, held on this site: nothing is in UnbelievaBoat either. */ onSite?: boolean }) {
  const router = useRouter();
  const [mode, setMode] = useState<"none" | "apply" | "cancel">("none");
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const [stuck, setStuck] = useState(false);
  const go = async (action: "apply" | "cancel") => {
    setBusy(true); setErr("");
    const r = await post(slug, "queue", { action, requestId, ...(action === "cancel" ? { reason } : {}) }, grant ? "redemptions" : "store");
    setBusy(false);
    if (r.ok) { toast(action === "apply" ? "Marked applied" : grant ? `Cancelled: the member can use ${item} again` : `Cancelled: ${item} went back to the member`); setMode("none"); router.refresh(); return; }
    setErr(r.error);
    // handled already, or the outcome is unknown: the row changed, so show the page as it is now (and never offer a retry on an unknown outcome)
    if (r.needsAdmin) setStuck(true);
    if (r.code === "handled" || r.needsAdmin) router.refresh();
  };
  if (stuck) return <p className="small store-bad" role="alert" style={{ margin: 0 }}>{err}</p>;
  if (mode === "none") {
    return (
      <div className="store-actions" style={{ marginTop: 0 }}>
        <button type="button" className="btn btn-primary store-btn" onClick={() => setMode("apply")}>Applied</button>
        {canCancel && <button type="button" className="btn btn-quiet store-btn" disabled={!cancelReady} title={cancelReady ? (grant ? "Frees the item for the member to use again" : "Gives the item back to the member") : "Cancelling needs a database update (migration 0021)"} onClick={() => setMode("cancel")}>Cancel</button>}
        {canCancel && !cancelReady && <span className="muted small">Cancel is off until migration 0021 is run.</span>}
        {!canCancel && <span className="muted small">Flagged earlier: can&apos;t be cancelled here. Give the item back by hand if needed; it can still be marked Applied.</span>}
      </div>
    );
  }
  return (
    <div className="store-resolve">
      {mode === "apply"
        ? <p className="small" style={{ margin: 0 }}>Mark this {item} as done in Madden?</p>
        : (
          <>
            <label className="small" htmlFor={`qc-${requestId}`}>{grant ? `Cancel this use so the member can use the ${item} again.` : `Cancel this use and give the ${item} back to the member${onSite ? "" : " in UnbelievaBoat"}.`} Reason (optional):</label>
            <input id={`qc-${requestId}`} type="text" maxLength={200} value={reason} onChange={(e) => setReason(e.target.value)} placeholder="e.g. wrong player" />
          </>
        )}
      {err && <p className="small store-bad" role="alert" style={{ margin: 0 }}>{err}</p>}
      <div className="store-actions" style={{ marginTop: 6 }}>
        <button type="button" className="btn btn-primary store-btn" disabled={busy} onClick={() => go(mode)}>{busy ? "Saving…" : mode === "apply" ? "Yes, it's applied" : grant ? "Cancel this use" : "Cancel it and give the item back"}</button>
        <button type="button" className="btn btn-quiet store-btn" disabled={busy} onClick={() => { setMode("none"); setErr(""); }}>Back</button>
      </div>
    </div>
  );
}
