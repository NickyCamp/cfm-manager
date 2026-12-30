"use client";
// Post, Back to draft and Delete for one redemption, shared by the Redemptions tab's lines and the event's own page. Each asks first.
import { useState } from "react";
import { useRouter } from "next/navigation";
import { toast } from "../Toaster";
import { postRedemption } from "./post";

/** "Post" for a draft, "Back to draft" (`hide`) for a live event nobody has picked from. `wheel`: a wheel's draft, posted its own way. */
export function PostButton({ slug, eventId, title, hide = false, wheel = false }: { slug: string; eventId: string; title: string; hide?: boolean; wheel?: boolean }) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const go = async () => {
    const ask = hide ? `Hide "${title}"? Members won't see it until you post it again.`
      : wheel ? `Post "${title}"? Admins can then give its rewards with /wheelassign, and its tracker goes up in Discord.` : `Post "${title}"? Members will see it right away.`;
    if (!confirm(ask)) return;
    setBusy(true); setErr("");
    const r = await postRedemption(slug, "admin", { action: hide ? "unpublish" : wheel ? "wheel_publish" : "publish", eventId });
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
