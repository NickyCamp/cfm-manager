"use client";
// "Mark resolved" (or, for a stuck refund, "Refund finished" / "Not refunded") for one row of the store page's "Needs an admin" list (league admins only; the route checks again). The admin has
// checked the member's UnbelievaBoat balance and inventory and fixed them by hand; this clears the mark, which lets that member buy
// and use again. An optional note goes in the row's review note next to who and when.
import { useState } from "react";
import { useRouter } from "next/navigation";
import { toast } from "../Toaster";
import { post } from "./StoreClient";

export function ResolveButton({ slug, kind, requestId, onSite = false, grant = false }: { slug: string; kind: "purchase" | "use" | "refund"; requestId: string; /** A store item held on this site: nothing of it is in UnbelievaBoat. */ onSite?: boolean; /** A redeemed item's use (the Redemptions queue). */ grant?: boolean }) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const go = async (outcome?: "finished" | "not_refunded" | "removed") => {
    setBusy(true); setErr("");
    const r = grant ? await post(slug, "queue", { action: "resolve", requestId, note }, "redemptions")
      : await post(slug, "resolve", { kind, requestId, note, ...(outcome ? { outcome } : {}) });
    setBusy(false);
    if (!r.ok) { setErr(r.error); return; }
    toast(outcome === "finished" ? "Refund marked finished" : outcome === "not_refunded" ? "Refund marked not refunded" : outcome === "removed" ? "Purchase removed" : "Marked resolved");
    setOpen(false);
    router.refresh();
  };
  const refund = kind === "refund";
  // a purchase either stands, or never happened and is removed
  const purchase = kind === "purchase";
  if (!open) return <button type="button" className="btn btn-quiet store-btn" onClick={() => setOpen(true)}>{refund ? "Settle refund" : "Mark resolved"}</button>;
  return (
    <div className="store-resolve">
      <label className="small" htmlFor={`rs-${kind}-${requestId}`}>{grant ? "I checked this use in Madden." : `I checked the member's ${onSite ? "Tickets" : "Tickets and items"} in UnbelievaBoat.`} Note (optional):</label>
      <input id={`rs-${kind}-${requestId}`} type="text" maxLength={200} value={note} onChange={(e) => setNote(e.target.value)} placeholder="e.g. refunded 15,000 by hand" />
      {err && <p className="small store-bad" role="alert" style={{ margin: 0 }}>{err}</p>}
      <div className="store-actions" style={{ marginTop: 6 }}>
        {refund ? (
          <>
            <button type="button" className="btn btn-primary store-btn" disabled={busy} title="The item is gone from the member and the Tickets were given" onClick={() => go("finished")}>{busy ? "Saving…" : "Refund finished"}</button>
            <button type="button" className="btn btn-primary store-btn" disabled={busy} title="The member still has the item and got no Tickets: they can refund it again" onClick={() => go("not_refunded")}>Not refunded</button>
          </>
        ) : purchase ? (
          <>
            <button type="button" className="btn btn-primary store-btn" disabled={busy} title="The member has the item" onClick={() => go()}>{busy ? "Saving…" : "Tickets taken: keep it"}</button>
            <button type="button" className="btn btn-primary store-btn" disabled={busy} title="It never happened: the member doesn't have the item, and it counts in no limit or total" onClick={() => go("removed")}>No Tickets taken: remove it</button>
          </>
        ) : <button type="button" className="btn btn-primary store-btn" disabled={busy} onClick={() => go()}>{busy ? "Saving…" : "Mark resolved"}</button>}
        <button type="button" className="btn btn-quiet store-btn" disabled={busy} onClick={() => setOpen(false)}>Cancel</button>
      </div>
    </div>
  );
}
