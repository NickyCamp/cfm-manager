"use client";
// Admin → Draft, in folding sections: the date and time, who's coming, every pick in order (checked against Madden team
// by team or round by round, and saved together), the pick trades, the time per pick and reminders, and what has been
// posted. The same draft the Discord channels show (src/lib/discord/draft.ts).
// Pick edits stay on this page until "Save and verify order"; nothing redraws before that.
import { useCallback, useEffect, useRef, useState } from "react";
import { ActivitySection } from "@/components/league/ActivitySection";
import { ByRound, ByTeam, type OrderProps, type Pick } from "./DraftOrderViews";
import { PickMovesEditor } from "./PickMovesEditor";
import type { DraftView } from "@/lib/discord/draft";
import { badNumbers, chooseTrade, editCount, movePick, NO_EDITS, numberOf, orderPayload, ownerOf, setNumber, setSkip, typedNumbers, type Edits } from "@/lib/draft/adminEdits";
import { flagLines, flagsOf, numberFlags } from "@/lib/draft/numbers";
import { clockText, PICK_MAX, PICK_STEP, ROUNDS, whenET } from "@/lib/draft/state";

type Note = { text: string; bad: boolean };
type Where = "date" | "order" | "settings";
const TIMES = [0, ...Array.from({ length: PICK_MAX / PICK_STEP }, (_, i) => (i + 1) * PICK_STEP)];

export function DraftAdmin({ slug, onDirty }: { slug: string; onDirty: (dirty: boolean) => void }) {
  const [view, setView] = useState<DraftView | null>(null);
  const [loadError, setLoadError] = useState("");
  const [busy, setBusy] = useState<Where | null>(null);
  const [notes, setNotes] = useState<Partial<Record<Where, Note>>>({});
  // only what has been changed on this page, so a reload after another save keeps it
  const [edits, setEdits] = useState<Edits>(NO_EDITS);
  // picks filled in by "Use the tracker's owners", not yet saved
  const fromTracker = useRef(new Set<string>());
  const [mode, setMode] = useState<"team" | "round">("team");
  const [team, setTeam] = useState(0);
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

  const dirty = editCount(edits);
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
      setEdits((e) => ({ ...e, owners: Object.fromEntries(Object.entries(e.owners).filter(([k]) => !taken.has(k))) }));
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
  const compare = Boolean(view.verified) && !view.trackerDown;
  const differs = compare ? rows.filter((p) => ownerOf(edits, p) !== p.auto) : [];
  const move = (p: Pick, to: number) => { fromTracker.current.delete(p.key); setEdits((e) => movePick(e, p, to)); };
  const acceptTracker = () => differs.forEach((p) => { move(p, p.auto); fromTracker.current.add(p.key); });
  const order: OrderProps = {
    view, edits, move,
    flags: numberFlags(view.rounds.map((r) => r.picks), typedNumbers(rows, edits)),
    skip: (p, v) => setEdits((e) => setSkip(e, p, v)),
    number: (p, v) => setEdits((e) => setNumber(e, p, v)),
    trade: (key, v) => setEdits((e) => chooseTrade(e, key, v)),
  };
  const pickName = (key: string) => {
    const p = rows.find((x) => x.key === key)!;
    return `R${key[0]} ${abbr.get(p.orig)}'s`;
  };
  const toCheck = flagLines(order.flags, pickName);
  const flagged = rows.filter((p) => flagsOf(order.flags, p.key).length).length;
  const bad = badNumbers(rows, edits);
  const teamId = abbr.has(team) ? team : view.teams[0]?.id ?? 0;

  const saveOrder = async () => {
    if (toCheck.length && !confirm(`Check these pick numbers against Madden:\n\n${toCheck.join("\n")}\n\nSave anyway?`)) return;
    const done = await send("order", { action: "order", year: view.year, seenAt: view.verified?.at ?? "", ...orderPayload(rows, edits) });
    if (done) setEdits(NO_EDITS);
  };

  const saveSettings = () => send("settings", {
    action: "settings",
    reminders: form.reminderText.filter((x) => x.trim()).map(Number),
    tag: form.tag, event: form.event, recap: form.recap, attend: form.attend, times: form.times,
  }).then((v) => v && fill(v));

  const count = (a: "in" | "out" | null) => view.attendance.filter((t) => t.answer === a).length;
  const toSee = view.tracker?.notes.length ?? 0;

  return (
    <div className="draft-admin">
      {view.waiting
        ? <p className="notice">The {view.waiting} class is in. Run <code>/draftsync</code> {view.settings.recap && view.channels ? "to post it in #draftrecap." : "to finish the draft; nothing is posted in #draftrecap."}</p>
        : null}
      {!view.channels && <p className="notice">Run <code>/draftchannels</code> in the league&apos;s Discord server to post the draft there.</p>}

      <ActivitySection title="Draft date" count={view.at ? whenET(view.at) : "not set"}>
        <p className="draft-when">{view.year} draft: {view.at ? whenET(view.at) : "no date set yet"}{view.started ? " · started" : ""} <span className="muted small">(/draft set)</span></p>
        <form className="admin-row" onSubmit={(e) => { e.preventDefault(); void send("date", { action: "date", date, time }).then((v) => v && fill(v)); }}>
          <label>Date <input type="date" value={date} onChange={(e) => setDate(e.target.value)} required /></label>
          <label>Time (Eastern) <input type="time" value={time} onChange={(e) => setTime(e.target.value)} required /></label>
          <button className="btn" disabled={busy !== null || !date || !time}>{view.at ? "Move the draft" : "Set the draft time"}</button>
        </form>
        <p className="hint small">{view.settings.tag === "none"
          ? "Setting it posts the time in #draft without tagging anyone (change that under Settings); moving it edits the post and the calendar event. Answers are kept."
          : "Setting it tags members in #draft; moving it edits the post and the calendar event and tags them again. Answers are kept."}</p>
        {note("date")}
        {!view.waiting && <p className="hint small">Once the draft has finished in Madden, an admin runs <code>/draftsync</code> in Discord to pull the class and post the recaps. Nothing is posted until then.</p>}
      </ActivitySection>

      <ActivitySection title="Who's coming" count={`${count("in")} attending · ${count("out")} missing`}>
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
      </ActivitySection>

      <ActivitySection title="Pick order" open count={[view.verified ? "checked" : "not checked yet", dirty && `${dirty} unsaved`, flagged && `${flagged} flagged`].filter(Boolean).join(" · ")}>
        <p className="muted small">
          {view.verified
            ? <>Checked by {view.verified.name}, {whenET(view.verified.at)}. #draftskips shows this order, and a pick traded since then changes nothing until you save again.</>
            : <>Not checked yet: #draftskips follows the pick tracker. Check the picks below and save to lock the order in.</>}
        </p>
        {view.trackerDown && <p className="notice error">The pick tracker couldn&apos;t be read, so trades may be missing below. Reload before saving.</p>}
        {differs.length > 0 && (
          <div className="notice">
            <p>The pick tracker now gives {differs.length === 1 ? "1 pick" : `${differs.length} picks`} to a different team than this order:</p>
            <ul>
              {differs.slice(0, 8).map((p) => <li key={p.key}>Pick {numberOf(edits, p) ?? p.pick} (R{p.key[0]}, {abbr.get(p.orig)}&apos;s): tracker says {abbr.get(p.auto)}, this order says {abbr.get(ownerOf(edits, p))}</li>)}
              {differs.length > 8 && <li>and {differs.length - 8} more, marked in the rounds under By round</li>}
            </ul>
            <button type="button" className="btn btn-quiet" onClick={acceptTracker}>Use the tracker&apos;s owners</button> <span className="muted small">then save to accept.</span>
          </div>
        )}
        <div className="seg" role="group" aria-label="Pick order view">
          <button type="button" aria-pressed={mode === "team"} onClick={() => setMode("team")}>By team</button>
          <button type="button" aria-pressed={mode === "round"} onClick={() => setMode("round")}>By round</button>
        </div>
        {toCheck.length > 0 && (
          <div className="notice draft-flags" role="status">
            <p><strong>Check these pick numbers</strong></p>
            <ul>{toCheck.map((l) => <li key={l}>{l}</li>)}</ul>
          </div>
        )}
        {mode === "team" ? <ByTeam {...order} team={teamId} setTeam={setTeam} /> : <ByRound {...order} />}
        <div className="draft-save">
          <button type="button" className="btn btn-primary" disabled={busy !== null || view.trackerDown || bad.length > 0} onClick={() => void saveOrder()}>{busy === "order" ? "Saving…" : "Save and verify order"}</button>
          {dirty > 0 && <button type="button" className="btn btn-quiet" disabled={busy !== null} onClick={() => setEdits(NO_EDITS)}>Discard changes</button>}
          <span className="muted small">{dirty > 0 ? `${dirty} unsaved change${dirty === 1 ? "" : "s"}` : "No unsaved changes"}</span>
          {bad.length > 0 && <span className="small neg">Pick numbers run from 1 to {rows.length}: check {bad.slice(0, 3).map(pickName).join(", ")}.</span>}
        </div>
        {note("order")}
      </ActivitySection>

      <ActivitySection title="Pick trades" count={!view.tracker ? "couldn't load" : toSee ? `${toSee} to check` : null}>
        {view.tracker ? (
          <PickMovesEditor slug={slug} years={view.tracker.years} teams={view.teams} owners={view.tracker.owners} moves={view.tracker.moves} trades={view.trades} onSaved={() => void load()}>
            {view.tracker.notes.length > 0 && (
              <div className="notice">
                <p><strong>Check these</strong></p>
                <ul>{view.tracker.notes.map((n, i) => <li key={i}>{n}</li>)}</ul>
              </div>
            )}
          </PickMovesEditor>
        ) : <p className="notice error">Couldn&apos;t load pick trades right now. Reload to try again.</p>}
      </ActivitySection>

      <ActivitySection title="Settings">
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
      </ActivitySection>

      <ActivitySection title="What's been posted">
        <dl className="draft-status">
          {view.status.map((s) => <div key={s.label}><dt>{s.label}</dt><dd>{s.value}</dd></div>)}
        </dl>
      </ActivitySection>
    </div>
  );
}
