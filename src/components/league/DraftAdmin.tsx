"use client";
// Admin → Draft: the date and time, who's coming, every pick in order (checked and saved together), the time per pick,
// the reminders and what has been posted. The same draft the Discord channels show (src/lib/discord/draft.ts).
// Pick edits stay on this page until "Save and verify order"; nothing redraws before that.
import { useCallback, useEffect, useRef, useState } from "react";
import { PickMovesEditor } from "./PickMovesEditor";
import { TradeChoice } from "./TradeChoice";
import type { DraftView } from "@/lib/discord/draft";
import { clockText, PICK_MAX, PICK_STEP, ROUNDS, whenET } from "@/lib/draft/state";

type Note = { text: string; bad: boolean };
type Where = "date" | "order" | "settings";
const TIMES = [0, ...Array.from({ length: PICK_MAX / PICK_STEP }, (_, i) => (i + 1) * PICK_STEP)];
const MARK = { skip: "Skip", sim: "Simmed", cpu: "CPU", "": "Picking" } as const;
const skipValue = (s: boolean | null) => (s === null ? "" : s ? "skip" : "pick");

export function DraftAdmin({ slug, onDirty }: { slug: string; onDirty: (dirty: boolean) => void }) {
  const [view, setView] = useState<DraftView | null>(null);
  const [loadError, setLoadError] = useState("");
  const [busy, setBusy] = useState<Where | null>(null);
  const [notes, setNotes] = useState<Partial<Record<Where, Note>>>({});
  // only what has been changed on this page, so a reload after another save keeps it
  const [owners, setOwners] = useState<Record<string, number>>({});
  const [skips, setSkips] = useState<Record<string, boolean | null>>({});
  // pick → the synced trade its new owner came from
  const [attach, setAttach] = useState<Record<string, string>>({});
  // picks filled in by "Use the tracker's owners", not yet saved
  const fromTracker = useRef(new Set<string>());
  const [date, setDate] = useState("");
  const [time, setTime] = useState("");
  const [form, setForm] = useState<DraftView["settings"] & { reminderText: [string, string] } | null>(null);

  const load = useCallback(async () => {
    try {
      const res = await fetch(`/api/leagues/${slug}/admin/draft`, { cache: "no-store" });
      const j = (await res.json()) as { view?: DraftView; error?: string };
      if (!res.ok || !j.view) throw new Error(j.error || "Couldn't load the draft.");
      setLoadError("");
      setView(j.view);
      return j.view;
    } catch (e) {
      setLoadError((e as Error).message);
      return null;
    }
  }, [slug]);

  const fill = useCallback((v: DraftView) => {
    setDate(v.date);
    setTime(v.time);
    setForm({ ...v.settings, reminderText: [String(v.settings.reminders[0] ?? ""), String(v.settings.reminders[1] ?? "")] });
  }, []);
  useEffect(() => { void load().then((v) => v && fill(v)); }, [load, fill]);

  const dirty = Object.keys(owners).length + Object.keys(skips).length;
  useEffect(() => { onDirty(dirty > 0); }, [dirty, onDirty]);
  useEffect(() => {
    if (!dirty) return;
    const warn = (e: BeforeUnloadEvent) => { e.preventDefault(); };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [dirty]);

  async function send(where: Where, body: Record<string, unknown>) {
    setBusy(where);
    setNotes((n) => ({ ...n, [where]: undefined }));
    let ok = false;
    try {
      const res = await fetch(`/api/leagues/${slug}/admin/draft`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
      const j = (await res.json().catch(() => ({}))) as { text?: string; error?: string };
      ok = res.ok;
      setNotes((n) => ({ ...n, [where]: { text: j.text || j.error || "That didn't work.", bad: !res.ok } }));
    } catch {
      setNotes((n) => ({ ...n, [where]: { text: "Couldn't reach the site. Check your connection and try again.", bad: true } }));
    }
    const next = await load();
    // the tracker went unreadable: what "Use the tracker's owners" filled in is taken back
    if (next?.trackerDown) {
      const taken = fromTracker.current;
      fromTracker.current = new Set();
      setOwners((o) => Object.fromEntries(Object.entries(o).filter(([k]) => !taken.has(k))));
    }
    setBusy(null);
    return ok ? next : null;
  }
  const note = (where: Where) => notes[where] && <p className={`notice${notes[where]!.bad ? " error" : ""}`} role="status">{notes[where]!.text}</p>;

  if (!view || !form) {
    return (
      <section className="panel mk-setup">
        <h3>Draft</h3>
        {loadError ? <><p className="notice error" role="alert">{loadError}</p><button type="button" className="btn btn-quiet" onClick={() => void load().then((v) => v && fill(v))}>Try again</button></> : <p className="muted">Loading the draft…</p>}
      </section>
    );
  }

  const abbr = new Map(view.teams.map((t) => [t.id, t.abbr]));
  const rows = view.rounds.flatMap((r) => r.picks);
  const ownerOf = (key: string, saved: number) => owners[key] ?? saved;
  const skipOf = (key: string, saved: boolean | null) => (key in skips ? skips[key] : saved);
  const dropTrade = (key: string) => setAttach((o) => Object.fromEntries(Object.entries(o).filter(([k]) => k !== key)));
  const setOwner = (key: string, saved: number, v: number) => { fromTracker.current.delete(key); dropTrade(key); setOwners((o) => { const n = { ...o }; if (v === saved) delete n[key]; else n[key] = v; return n; }); };
  const setSkip = (key: string, saved: boolean | null, v: boolean | null) => setSkips((o) => { const n = { ...o }; if (v === saved) delete n[key]; else n[key] = v; return n; });
  const compare = Boolean(view.verified) && !view.trackerDown;
  const differs = compare ? rows.filter((p) => ownerOf(p.key, p.owner) !== p.auto) : [];
  const acceptTracker = () => differs.forEach((p) => { setOwner(p.key, p.owner, p.auto); fromTracker.current.add(p.key); });

  const saveOrder = async () => {
    const skipsOut: Record<string, boolean> = {};
    for (const p of rows) { const s = skipOf(p.key, p.skip); if (s !== null) skipsOut[p.key] = s; }
    const attachOut = Object.fromEntries(rows.filter((p) => attach[p.key] && p.key in owners && owners[p.key] !== p.auto).map((p) => [p.key, attach[p.key]]));
    // the changes left as "No trade (fix this draft only)": the site's Draft tabs keep these over the pick tracker
    const fixed = rows.filter((p) => p.key in owners && !attach[p.key] && owners[p.key] !== p.auto).map((p) => p.key);
    const done = await send("order", { action: "order", year: view.year, seenAt: view.verified?.at ?? "", owners: Object.fromEntries(rows.map((p) => [p.key, ownerOf(p.key, p.owner)])), skips: skipsOut, attach: attachOut, fixed });
    if (done) { setOwners({}); setSkips({}); setAttach({}); }
  };

  const saveSettings = () => send("settings", {
    action: "settings",
    reminders: form.reminderText.filter((x) => x.trim()).map(Number),
    tag: form.tag, event: form.event, recap: form.recap, attend: form.attend, times: form.times,
  }).then((v) => v && fill(v));

  const count = (a: "in" | "out" | null) => view.attendance.filter((t) => t.answer === a).length;

  return (
    <div className="draft-admin">
      <section className="panel mk-setup">
        <h3>{view.year} draft <span className="muted small">(/draft set)</span></h3>
        <p className="draft-when">{view.at ? whenET(view.at) : "No date set yet"}{view.started ? " · started" : ""}</p>
        <form className="admin-row" onSubmit={(e) => { e.preventDefault(); void send("date", { action: "date", date, time }).then((v) => v && fill(v)); }}>
          <label>Date <input type="date" value={date} onChange={(e) => setDate(e.target.value)} required /></label>
          <label>Time (Eastern) <input type="time" value={time} onChange={(e) => setTime(e.target.value)} required /></label>
          <button className="btn" disabled={busy !== null || !date || !time}>{view.at ? "Move the draft" : "Set the draft time"}</button>
        </form>
        <p className="hint small">{view.settings.tag === "none"
          ? "Setting it posts the time in #draft without tagging anyone (change that under Settings); moving it edits the post and the calendar event. Answers are kept."
          : "Setting it tags members in #draft; moving it edits the post and the calendar event and tags them again. Answers are kept."}</p>
        {note("date")}
        {view.waiting
          ? <p className="notice">The {view.waiting} class is in. Run <code>/draftsync</code> {view.settings.recap && view.channels ? "to post it in #draftrecap." : "to finish the draft; nothing is posted in #draftrecap."}</p>
          : <p className="hint small">Once the draft has finished in Madden, an admin runs <code>/draftsync</code> in Discord to pull the class and post the recaps. Nothing is posted until then.</p>}
        {!view.channels && <p className="notice">Run <code>/draftchannels</code> in the league&apos;s Discord server to post the draft there.</p>}
      </section>

      <section className="panel mk-setup">
        <h3>Who&apos;s coming</h3>
        <p className="muted small">{count("in")} attending · {count("out")} missing · {count(null)} no answer (counts as {view.settings.attend ? "attending" : "missing"}). Members answer with the buttons in #draft until the draft starts.</p>
        <ul className="draft-people">
          {view.attendance.map((t) => (
            <li key={t.id}>
              <strong>{t.abbr}</strong>
              <span className="draft-user">{t.user}</span>
              <span className={`draft-mark ${t.answer === "out" ? "skip" : t.answer === "in" ? "in" : ""}`}>{t.answer === "out" ? "Missing" : t.answer === "in" ? "Attending" : "No answer"}</span>
            </li>
          ))}
          {!view.attendance.length && <li className="muted">No team has a user.</li>}
        </ul>
      </section>

      <section className="panel mk-setup">
        <h3>Pick order</h3>
        <p className="muted small">
          {view.verified
            ? <>Checked by {view.verified.name}, {whenET(view.verified.at)}. #draftskips shows this order, and a pick traded since then changes nothing until you save again.</>
            : <>Not checked yet: #draftskips follows the pick tracker. Check the owners below and save to lock the order in.</>}
        </p>
        {view.trackerDown && <p className="notice error">The pick tracker couldn&apos;t be read, so trades may be missing below. Reload before saving.</p>}
        {differs.length > 0 && (
          <div className="notice">
            <p>The pick tracker now gives {differs.length === 1 ? "1 pick" : `${differs.length} picks`} to a different team than this order:</p>
            <ul>
              {differs.slice(0, 8).map((p) => <li key={p.key}>Pick {p.pick} (R{p.key[0]}, {abbr.get(p.orig)}&apos;s): tracker says {abbr.get(p.auto)}, this order says {abbr.get(ownerOf(p.key, p.owner))}</li>)}
              {differs.length > 8 && <li>and {differs.length - 8} more, marked in the rounds below</li>}
            </ul>
            <button type="button" className="btn btn-quiet" onClick={acceptTracker}>Use the tracker&apos;s owners</button> <span className="muted small">then save to accept.</span>
          </div>
        )}
        {view.rounds.map((r) => (
          <details key={r.round} className="draft-round">
            <summary>
              Round {r.round} <span className="muted small">{r.time === "Simmed" ? "simmed" : `${r.time} per pick`}{r.picks.some((p) => p.key in owners || p.key in skips) ? " · unsaved changes" : ""}{compare && r.picks.some((p) => ownerOf(p.key, p.owner) !== p.auto) ? " · differs from tracker" : ""}</span>
            </summary>
            <ol className="draft-picks">
              {r.picks.map((p) => {
                const owner = ownerOf(p.key, p.owner), skip = skipOf(p.key, p.skip), edited = p.key in owners || p.key in skips;
                return (
                  <li key={p.key} className={edited ? "edited" : ""}>
                    <span className="draft-no">{p.pick}</span>
                    <select value={owner} aria-label={`Pick ${p.pick}: owner`} onChange={(e) => setOwner(p.key, p.owner, Number(e.target.value))}>
                      {view.teams.map((t) => <option key={t.id} value={t.id}>{t.abbr}</option>)}
                    </select>
                    <select value={skipValue(skip)} aria-label={`Pick ${p.pick}: skip`} onChange={(e) => setSkip(p.key, p.skip, e.target.value === "" ? null : e.target.value === "skip")}>
                      <option value="">Auto</option>
                      <option value="skip">Skip</option>
                      <option value="pick">Don&apos;t skip</option>
                    </select>
                    <span className={`draft-mark ${p.mark === "skip" ? "skip" : ""}`}>{edited ? "Unsaved" : MARK[p.mark]}</span>
                    <span className="draft-detail muted small">
                      {[owner !== p.orig && `via ${abbr.get(p.orig)}`, edited ? "save to update" : p.mark !== "cpu" && p.user, !view.trackerDown && owner !== p.auto && `tracker: ${abbr.get(p.auto)}`].filter(Boolean).join(" · ")}
                    </span>
                    {p.key in owners && !view.trackerDown && owner !== p.auto && (
                      <TradeChoice trades={view.trades.filter((t) => t.teams.includes(p.auto) && t.teams.includes(owner))} value={attach[p.key] ?? ""}
                        onChange={(v) => setAttach((o) => ({ ...o, [p.key]: v }))} label={`Pick ${p.pick}: which trade?`} />
                    )}
                  </li>
                );
              })}
            </ol>
          </details>
        ))}
        <div className="draft-save">
          <button type="button" className="btn" disabled={busy !== null || view.trackerDown} onClick={() => void saveOrder()}>{busy === "order" ? "Saving…" : "Save and verify order"}</button>
          {dirty > 0 && <button type="button" className="btn btn-quiet" disabled={busy !== null} onClick={() => { setOwners({}); setSkips({}); setAttach({}); }}>Discard changes</button>}
          <span className="muted small">{dirty > 0 ? `${dirty} unsaved change${dirty === 1 ? "" : "s"}` : "No unsaved changes"}</span>
        </div>
        {note("order")}
      </section>

      {view.tracker ? (
        <PickMovesEditor slug={slug} years={view.tracker.years} teams={view.teams} owners={view.tracker.owners} moves={view.tracker.moves} trades={view.trades} onSaved={() => void load()}>
          {view.tracker.notes.length > 0 && (
            <div className="notice">
              <p><strong>Check these</strong></p>
              <ul>{view.tracker.notes.map((n, i) => <li key={i}>{n}</li>)}</ul>
            </div>
          )}
        </PickMovesEditor>
      ) : (
        <section className="panel mk-setup">
          <h3>Pick trades</h3>
          <p className="notice error">Couldn&apos;t load pick trades right now. Reload to try again.</p>
        </section>
      )}

      <section className="panel mk-setup">
        <h3>Settings</h3>
        <form onSubmit={(e) => { e.preventDefault(); void saveSettings(); }}>
          <fieldset className="draft-set">
            <legend>Time per pick</legend>
            {Array.from({ length: ROUNDS }, (_, i) => (
              <label key={i}>Round {i + 1}
                <select value={form.times[i]} onChange={(e) => setForm({ ...form, times: form.times.map((t, k) => (k === i ? Number(e.target.value) : t)) })}>
                  {TIMES.map((s) => <option key={s} value={s}>{clockText(s)}</option>)}
                </select>
              </label>
            ))}
          </fieldset>
          <fieldset className="draft-set">
            <legend>Reminders (minutes before)</legend>
            {[0, 1].map((i) => (
              <label key={i}>{i ? "Second" : "First"}
                <input inputMode="numeric" placeholder="none" value={form.reminderText[i]} onChange={(e) => { const next: [string, string] = [...form.reminderText]; next[i] = e.target.value.replace(/\D/g, ""); setForm({ ...form, reminderText: next }); }} />
              </label>
            ))}
            <p className="hint small">Leave a box empty for no reminder. They can arrive up to 5 minutes late.</p>
          </fieldset>
          <fieldset className="draft-set">
            <legend>Discord</legend>
            <label>Who is tagged
              <select value={form.tag} onChange={(e) => setForm({ ...form, tag: e.target.value })}>
                <option value="">LeagueMember role</option>
                <option value="none">Nobody</option>
                {view.roles?.map((r) => <option key={r.id} value={r.id}>{r.name}</option>)}
                {form.tag && form.tag !== "none" && !view.roles?.some((r) => r.id === form.tag) && <option value={form.tag}>A role that can&apos;t be read right now</option>}
              </select>
            </label>
            <label className="draft-check"><input type="checkbox" checked={form.event} onChange={(e) => setForm({ ...form, event: e.target.checked })} /> Put the draft on the server&apos;s events</label>
            <label className="draft-check"><input type="checkbox" checked={form.recap} onChange={(e) => setForm({ ...form, recap: e.target.checked })} /> Post each team&apos;s class in #draftrecap when /draftsync finds it</label>
            <label className="draft-check"><input type="checkbox" checked={form.attend} onChange={(e) => setForm({ ...form, attend: e.target.checked })} /> No answer counts as attending</label>
          </fieldset>
          <button className="btn" disabled={busy !== null}>{busy === "settings" ? "Saving…" : "Save settings"}</button>
          {note("settings")}
        </form>
      </section>

      <section className="panel mk-setup">
        <h3>What&apos;s been posted</h3>
        <dl className="draft-status">
          {view.status.map((s) => <div key={s.label}><dt>{s.label}</dt><dd>{s.value}</dd></div>)}
        </dl>
      </section>
    </div>
  );
}
