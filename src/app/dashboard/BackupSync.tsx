"use client";
import { useState } from "react";

export function BackupSync({ initial }: { initial: boolean }) {
  const [on, setOn] = useState(initial);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function change(next: boolean) {
    setBusy(true);
    setError("");
    try {
      const res = await fetch("/api/ea/backup", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ on: next }) });
      const out = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(out.error || "Couldn't save that.");
      setOn(next);
    } catch (err) {
      setError((err as Error).message);
    }
    setBusy(false);
  }

  return (
    <div className="panel">
      <label>
        <input type="checkbox" checked={on} disabled={busy} onChange={(e) => change(e.target.checked)} />{" "}
        Use my EA login as a backup for league syncs
      </label>
      <p>If a league&apos;s usual account can&apos;t sign in, the sync can use yours to pull that league&apos;s data. The sync report shows your EA name when it does.</p>
      {error && <span className="notice error">{error}</span>}
    </div>
  );
}
