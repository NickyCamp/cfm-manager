"use client";
// Approve / Reject (and Undo) for a position change that needs an admin's approval, on /l/<slug>/admin/audit.
// Saves through the admin API, which checks that the viewer is the league's commissioner.
import { useRouter } from "next/navigation";
import { useState } from "react";

export function ApprovalButtons({ slug, id, status }: { slug: string; id: string; status?: "approved" | "rejected" }) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const decide = async (decision: "approved" | "rejected" | "clear") => {
    setBusy(true); setError("");
    try {
      const res = await fetch(`/api/leagues/${encodeURIComponent(slug)}/admin`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "ruleapproval", key: id, decision }) });
      const j = await res.json().catch(() => ({}));
      if (res.ok) router.refresh(); else setError(j.error || "That didn't work.");
    } catch { setError("Couldn't reach the server."); }
    finally { setBusy(false); }
  };

  return (
    <span className="audit-decide">
      {status !== "approved" && <button type="button" className="btn btn-primary" disabled={busy} onClick={() => decide("approved")}>Approve</button>}
      {!status && <button type="button" className="btn btn-quiet" disabled={busy} onClick={() => decide("rejected")}>Reject</button>}
      {status && <button type="button" className="btn btn-quiet" disabled={busy} onClick={() => decide("clear")}>Undo</button>}
      {error && <span className="mk-msg err" role="status">{error}</span>}
    </span>
  );
}
