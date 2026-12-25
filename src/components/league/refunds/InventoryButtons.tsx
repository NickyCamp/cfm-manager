"use client";
// The inventory tab's two buttons: Refund on an applied use (the member who made it, or a league admin) and Unlock on an expired redeemed
// item (a league admin). Both ask first; the route checks again (src/lib/refunds/site.ts).
import { useState } from "react";
import { useRouter } from "next/navigation";
import { toast } from "../Toaster";
import { postRefunds } from "./post";

function Ask({ slug, label, question, yes, body, done }: { slug: string; label: string; question: string; yes: string; body: unknown; done: string }) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const go = async () => {
    setBusy(true); setErr("");
    const r = await postRefunds(slug, body);
    setBusy(false);
    if (!r.ok) { setErr(r.error); return; }
    toast(done);
    setOpen(false);
    router.refresh();
  };
  if (!open) return <button type="button" className="btn btn-quiet store-btn" onClick={() => setOpen(true)}>{label}</button>;
  return (
    <div className="store-resolve">
      <p className="small" style={{ margin: 0 }}>{question}</p>
      {err && <p className="small store-bad" role="alert" style={{ margin: 0 }}>{err}</p>}
      <div className="store-actions" style={{ marginTop: 6 }}>
        <button type="button" className="btn btn-primary store-btn" disabled={busy} onClick={go}>{busy ? "Saving…" : yes}</button>
        <button type="button" className="btn btn-quiet store-btn" disabled={busy} onClick={() => { setOpen(false); setErr(""); }}>Back</button>
      </div>
    </div>
  );
}

export function RefundButton({ slug, kind, useId, item }: { slug: string; kind: "store" | "grant"; useId: string; item: string }) {
  return <Ask slug={slug} label="Refund" yes="Ask for the refund" body={{ action: "request", kind, useId }} done="Refund requested: an admin undoes it in Madden first"
    question={kind === "store" ? `Ask to undo this ${item}? An admin takes the boost off in Madden first, then you get the Tickets back.` : `Ask to undo this ${item}? An admin takes the boost off in Madden first, then you get the use back.`} />;
}

export function UnlockButton({ slug, redemptionId, optionItemId, item }: { slug: string; redemptionId: string; optionItemId: string; item: string }) {
  return <Ask slug={slug} label="Unlock" yes="Unlock it" body={{ action: "unlock", redemptionId, optionItemId }} done={`${item} unlocked`}
    question={`Let this expired ${item} be used again? It gets no new deadline.`} />;
}
