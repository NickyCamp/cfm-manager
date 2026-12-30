"use client";
// Post, Back to draft and Delete for one redemption event, shared by the Redemptions tab's lines and the event's own page. Each asks first.
import { useState } from "react";
import { useRouter } from "next/navigation";
import { toast } from "../Toaster";
import { postRedemption } from "./post";

/** "Post" for a draft, "Back to draft" (`hide`) for a live event nobody has picked from. */
export function PostButton({ slug, eventId, title, hide = false }: { slug: string; eventId: string; title: string; hide?: boolean }) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const go = async () => {
    if (!confirm(hide ? `Hide "${title}"? Members won't see it until you post it again.` : `Post "${title}"? Members will see it right away.`)) return;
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

/** A draft nobody has picked from can be removed for good. `onDeleted`: what the page shows next. */
export function DeleteDraft({ slug, eventId, title, onDeleted }: { slug: string; eventId: string; title: string; onDeleted: () => void }) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const go = async () => {
    if (!confirm(`Delete the draft "${title}"? This can't be undone.`)) return;
    setBusy(true); setErr("");
    const r = await postRedemption(slug, "admin", { action: "delete", eventId });
    setBusy(false);
    if (r.ok) { toast("Draft deleted"); onDeleted(); return; }
    setErr(r.error);
    router.refresh();
  };
  return (
    <>
      <button type="button" className="btn btn-quiet store-btn" disabled={busy} onClick={go}>{busy ? "Deleting…" : "Delete"}</button>
      {err && <span className="small store-bad" role="alert">{err}</span>}
    </>
  );
}
