"use client";
// Admin → Rules: copy the Discord rules category onto the site, read-only (src/lib/discord/rulesImport.ts).
// It loads itself when the tab is opened, so a failure here touches nothing else on the admin page.
import { useEffect, useState } from "react";
import type { RulesCategory, RulesImport } from "@/lib/discord/rulesImport";

type Reply = { error?: string; import?: RulesImport | null; pick?: RulesCategory[] };

export function RulesImportPanel({ slug }: { slug: string }) {
  const url = `/api/leagues/${encodeURIComponent(slug)}/admin/rules-import`;
  const [saved, setSaved] = useState<RulesImport | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [pick, setPick] = useState<RulesCategory[] | null>(null);
  const [category, setCategory] = useState("");

  useEffect(() => {
    let gone = false;
    fetch(url).then(async (res) => {
      const j = (await res.json().catch(() => ({}))) as Reply;
      if (gone) return;
      if (res.ok) { setSaved(j.import ?? null); setLoaded(true); }
      else setMsg({ ok: false, text: j.error || "Couldn't load the last import." });
    }).catch(() => { if (!gone) setMsg({ ok: false, text: "Couldn't reach the server." }); });
    return () => { gone = true; };
  }, [url]);

  const run = async (categoryId?: string) => {
    setBusy(true); setMsg({ ok: true, text: "Reading Discord…" });
    try {
      const res = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(categoryId ? { categoryId } : {}) });
      const j = (await res.json().catch(() => ({}))) as Reply;
      if (j.pick) {
        setPick(j.pick);
        setCategory(j.pick.some((c) => c.id === saved?.categoryId) ? saved!.categoryId : j.pick[0].id);
        setMsg({ ok: true, text: "Pick the category that holds the rules." });
      } else if (res.ok && j.import) {
        setSaved(j.import); setLoaded(true); setPick(null);
        setMsg({ ok: true, text: "Imported." });
      } else setMsg({ ok: false, text: j.error || "That didn't work." });
    } catch { setMsg({ ok: false, text: "Couldn't reach the server." }); }
    finally { setBusy(false); }
  };

  return (
    <section className="panel mk-setup">
      <h3>Rules from Discord</h3>
      <p className="muted small">A copy of your Discord rules category, to work from when setting up the rules. Only the commissioner is shown it, and it doesn&apos;t change any audit. Importing again replaces the copy.</p>
      <div className="admin-row">
        <button type="button" className="btn" disabled={busy} onClick={() => run()}>Import from Discord</button>
        {pick && (
          <>
            <select value={category} onChange={(e) => setCategory(e.target.value)} aria-label="Discord category">
              {pick.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
            </select>
            <button type="button" className="btn ghost" disabled={busy || !category} onClick={() => run(category)}>Import this category</button>
          </>
        )}
      </div>
      {msg && <p className={`mk-msg ${msg.ok ? "ok" : "err"}`} role="status">{msg.text}</p>}

      {saved ? (
        <>
          <p>Imported {new Date(saved.importedAt).toLocaleString()} from <strong>{saved.categoryName}</strong>.</p>
          {saved.notes?.map((n) => <p key={n} className="muted small">{n}</p>)}
          {saved.channels.map((c) => (
            <details key={c.channelId} className="mk-how">
              <summary><strong>#{c.channelName}</strong> <span className="muted small">{c.messages.length} message{c.messages.length === 1 ? "" : "s"}</span></summary>
              <div className="mk-how-body">
                {c.messages.map((m) => <p key={m.id} className="rules-msg">{m.text}</p>)}
              </div>
            </details>
          ))}
        </>
      ) : loaded ? <p className="muted">Nothing imported yet.</p> : !msg && <p className="muted">Loading…</p>}
    </section>
  );
}
