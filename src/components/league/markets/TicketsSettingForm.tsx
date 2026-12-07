"use client";
// Commissioner switch on the Markets setup page (also /marketmode in Discord, Nick 2026-12-06):
//   play money · Option A: bet the server's UnbelievaBoat Tickets · Option B: weekly 10,000-chip balance whose
//   profit turns into a Ticket prize (500–15,000) in the payouts report.
import { useRouter } from "next/navigation";
import { useState } from "react";

type Mode = "play" | "tickets" | "prize";

export function TicketsSettingForm({ slug, enabled, field, mode: start }: { slug: string; enabled: boolean; field: "cash" | "bank"; mode?: Mode }) {
  const router = useRouter();
  const initial: Mode = start ?? (enabled ? "tickets" : "play");
  const [mode, setMode] = useState<Mode>(initial);
  const [f, setF] = useState(field);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const save = async () => {
    setBusy(true); setMsg(null);
    try {
      const res = await fetch(`/api/leagues/${encodeURIComponent(slug)}/markets/settings`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ tickets: mode === "tickets", field: f, mode }) });
      const j = await res.json().catch(() => ({}));
      setMsg(res.ok ? { ok: true, text: j.text } : { ok: false, text: j.error || "Couldn't save that." });
      if (res.ok) router.refresh();
    } catch { setMsg({ ok: false, text: "Couldn't reach the server." }); }
    finally { setBusy(false); }
  };
  return (
    <form className="mk-setup-form" onSubmit={(e) => { e.preventDefault(); save(); }}>
      <label><input type="radio" name="cur" checked={mode === "play"} onChange={() => setMode("play")} /> Play money (everyone starts with $1,000 each season)</label>
      <label><input type="radio" name="cur" checked={mode === "tickets"} onChange={() => setMode("tickets")} /> <strong>Option A:</strong> bet the server&apos;s real UnbelievaBoat Tickets</label>
      <label><input type="radio" name="cur" checked={mode === "prize"} onChange={() => setMode("prize")} /> <strong>Option B:</strong> a fresh chip balance every game week (10,000 by default); each week&apos;s profit becomes a Ticket prize (500 to 15,000 by default; admins change these with <code>/prizerules</code>)</label>
      <label className="small">Tickets are paid into members&apos;{" "}
        <select value={f} onChange={(e) => setF(e.target.value === "bank" ? "bank" : "cash")} aria-label="Which UnbelievaBoat balance" disabled={mode === "play"}>
          <option value="cash">cash</option><option value="bank">bank</option>
        </select> balance
      </label>
      <p className="hint small">Switching starts a separate book: bets already placed stay where they are and still settle and pay the way they were placed. Admins can also switch in Discord with <code>/marketmode</code>.</p>
      <button type="submit" className="btn" disabled={busy || (mode === initial && f === field)}>Save</button>
      {msg && <p className={`mk-msg ${msg.ok ? "ok" : "err"}`} role="status">{msg.text}</p>}
    </form>
  );
}
