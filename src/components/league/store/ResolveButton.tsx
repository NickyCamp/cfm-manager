"use client";
// "Mark resolved" for one row of the store page's "Needs an admin" list (league admins only; the route checks again). The admin has
// checked the member's UnbelievaBoat balance and inventory and fixed them by hand; this clears the mark, which lets that member buy
// and use again. An optional note goes in the row's review note next to who and when.
import { useState } from "react";
import { useRouter } from "next/navigation";
import { toast } from "../Toaster";
import { post } from "./StoreClient";

export function ResolveButton({ slug, kind, requestId }: { slug: string; kind: "purchase" | "use"; requestId: string }) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const go = async () => {
    setBusy(true); setErr("");
    const r = await post(slug, "resolve", { kind, requestId, note });
    setBusy(false);
    if (!r.ok) { setErr(r.error); return; }
    toast("Marked resolved");
    setOpen(false);
    router.refresh();
  };
  if (!open) return <button type="button" className="btn btn-quiet store-btn" onClick={() => setOpen(true)}>Mark resolved</button>;
  return (
    <div className="store-resolve">
      <label className="small" htmlFor={`rs-${kind}-${requestId}`}>I checked the member&apos;s Tickets and items in UnbelievaBoat. Note (optional):</label>
      <input id={`rs-${kind}-${requestId}`} type="text" maxLength={200} value={note} onChange={(e) => setNote(e.target.value)} placeholder="e.g. refunded 15,000 by hand" />
      {err && <p className="small store-bad" role="alert" style={{ margin: 0 }}>{err}</p>}
      <div className="store-actions" style={{ marginTop: 6 }}>
        <button type="button" className="btn btn-primary store-btn" disabled={busy} onClick={go}>{busy ? "Saving…" : "Mark resolved"}</button>
        <button type="button" className="btn btn-quiet store-btn" disabled={busy} onClick={() => setOpen(false)}>Cancel</button>
      </div>
    </div>
  );
}
