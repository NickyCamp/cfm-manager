"use client";
// The commissioner's form for one redemption event: title, when picking opens, the deadline and the options' items. The deadline is one
// Madden advance, never a date: picking closes and unused items expire then. Once someone has picked, the options are read-only (the
// server refuses a change too). Mounted only after a tap, so the open time is filled in the viewer's own time zone.
import { useState } from "react";
import { useRouter } from "next/navigation";
import { toast } from "../Toaster";
import { Problems } from "../store/StoreClient";
import { ITEMS_MAX, LABEL_MAX, nextOptionLabel, optionLetter, OPTIONS_MAX, QTY_MAX, TITLE_MAX } from "@/lib/redemptions/actions";
import { advanceWords, hasAdvance, isExpired } from "@/lib/redemptions/holdings";
import { CUSTOM_KEY, CUSTOM_TEXT_MAX, DEV_STEP_KEY, MINI_OR_BULK_KEY } from "@/lib/redemptions/specials";
import { WHEEL_WEEKS } from "@/lib/redemptions/wheel";
import type { GrantChoice } from "@/lib/redemptions/inventory";
import type { EventInput, RedemptionEvent } from "@/lib/redemptions/types";
import { postRedemption } from "./post";
import { when } from "./text";

/** One thing an option can grant, from the redemption inventory. */
export type EditorItem = GrantChoice & { description?: string };

type ItemRow = { id: number; grantKey: string; qty: string; text: string };
type OptionRow = { id: number; label: string; items: ItemRow[] };

let nextId = 0;
const blankItem = (): ItemRow => ({ id: ++nextId, grantKey: "", qty: "1", text: "" });
const localInput = (iso: string | null) => {
  if (!iso) return "";
  const d = new Date(iso); const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
};
const toIso = (local: string) => (local ? new Date(local).toISOString() : "");

export function EventEditor({ slug, items, event, locked = false, onClose, onLocked }: {
  slug: string; items: EditorItem[]; /** Absent: a new event. */ event?: RedemptionEvent; locked?: boolean; onClose: () => void;
  /** A save was refused because someone redeemed while the form was open. */
  onLocked?: () => void;
}) {
  const router = useRouter();
  const [title, setTitle] = useState(event?.title ?? "");
  const [opens, setOpens] = useState(localInput(event?.opensAt ?? null));
  // an event from before deadlines, already live, may keep its calendar dates; any other has to be given a deadline
  const dated = Boolean(event?.publishedAt) && !hasAdvance(event!);
  // a live event whose deadline has come can't be given another
  const [over] = useState(() => Boolean(event?.publishedAt) && event!.useBy != null && (hasAdvance(event!) || isExpired(event!.useBy, new Date())));
  // nor can one on old dates whose picking has closed: an advance would open it again
  const [shut] = useState(() => dated && !over && Date.parse(event!.closesAt) <= Date.now());
  const [deadline, setDeadline] = useState(event?.useBySuperBowl ? "superBowl" : event?.useByWeek != null ? "week" : dated ? "keep" : "");
  const [week, setWeek] = useState(event?.useByWeek != null ? String(event.useByWeek) : "");
  const [options, setOptions] = useState<OptionRow[]>(() => event
    ? event.options.map((o) => ({ id: ++nextId, label: o.label, items: o.items.map((i) => ({ id: ++nextId, grantKey: i.grantKey, qty: String(i.qty), text: i.special?.kind === "custom" ? i.special.text : "" })) }))
    : [0, 1].map((n) => ({ id: ++nextId, label: optionLetter(n), items: [blankItem()] })));
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<{ error: string; errors: string[] }>({ error: "", errors: [] });

  const changeOption = (id: number, change: (o: OptionRow) => OptionRow) => setOptions((all) => all.map((o) => (o.id === id ? change(o) : o)));
  const changeItem = (option: number, id: number, patch: Partial<ItemRow>) =>
    changeOption(option, (o) => ({ ...o, items: o.items.map((i) => (i.id === id ? { ...i, ...patch } : i)) }));

  const groups = [...new Set(items.map((c) => c.group))];
  const had = new Map((event?.options ?? []).flatMap((o) => o.items.map((i) => [i.grantKey, i.label] as const)));

  const save = async () => {
    setBusy(true); setErr({ error: "", errors: [] });
    // left out: the event keeps what it has
    const chosen = over || deadline === "keep" ? {} : { deadline: deadline === "week" ? { kind: "week" as const, week: Number(week) } : { kind: "superBowl" as const } };
    const head = { title, opensAt: toIso(opens), ...chosen };
    const rest: Pick<EventInput, "options"> = {
      options: options.map((o) => ({ label: o.label, items: o.items.map((i) => ({ grantKey: i.grantKey, qty: Number(i.qty), ...(i.grantKey === CUSTOM_KEY ? { text: i.text } : {}) })) })),
    };
    // a locked event sends only what can still change
    const body = event ? { action: "update", eventId: event.id, event: locked ? head : { ...head, ...rest } } : { action: "create", event: { ...head, ...rest } };
    const r = await postRedemption(slug, "admin", body);
    // a new event's form stays busy until the page has moved on: a second tap would make a second draft
    if (event || !r.ok) setBusy(false);
    // someone redeemed while the form was open: nothing was saved, and the form holds changes that can't be made any more, so it closes
    if (!r.ok && r.code === "locked" && event) { router.refresh(); onLocked?.(); return; }
    if (!r.ok) { setErr(r); return; }
    toast(event ? "Event saved" : "Draft saved");
    router.refresh();
    onClose();
  };

  return (
    <form className="rd-editor" onSubmit={(e) => { e.preventDefault(); void save(); }}>
      <p className="hint small">
        {!event ? "Saved as a draft: members don't see it until you post it." : event.publishedAt ? "Live: members see your changes as soon as you save." : "Draft: members don't see it yet."}
      </p>
      <div className="admin-row">
        <label className="rd-wide">Title <input type="text" required maxLength={TITLE_MAX} value={title} onChange={(e) => setTitle(e.target.value)} placeholder="e.g. Special redemption" /></label>
      </div>
      <div className="admin-row">
        <label>Picking opens <input type="datetime-local" required value={opens} onChange={(e) => setOpens(e.target.value)} /></label>
        {!over && !shut && (
          <label>Picking closes and items expire
            <select required value={deadline} onChange={(e) => setDeadline(e.target.value)}>
              {dated ? <option value="keep">On its old calendar dates</option> : <option value="">Choose an advance</option>}
              <option value="superBowl">At the advance after the Super Bowl</option>
              <option value="week">At the advance out of a week</option>
            </select>
          </label>
        )}
        {!over && deadline === "week" && (
          <label>Week <input className="rd-qty" type="number" min={1} max={WHEEL_WEEKS} required value={week} onChange={(e) => setWeek(e.target.value)} /></label>
        )}
      </div>
      <p className="hint small">
        {over
          ? `Picking closed and unused items expired ${advanceWords(event!) ? `at ${advanceWords(event!)}, ` : ""}${when(event!.useBy!)}. That can't change.`
          : shut
            ? `Picking closed ${when(event!.closesAt)} under this event's old calendar dates, so it can't be given an advance: that would reopen picking. Make a new redemption instead.`
            : "Picking and the use of items end together, when the league advances. The opening time is in your time zone."}
      </p>

      {locked && <p className="notice">Someone has already redeemed, so the options can&apos;t change. The title and deadline still can.</p>}
      <fieldset className="rd-fields" disabled={locked}>
        {options.map((o, n) => (
          <div key={o.id} className="rd-option-edit">
            <div className="admin-row">
              <label>Name <input type="text" maxLength={LABEL_MAX} value={o.label} onChange={(e) => changeOption(o.id, (x) => ({ ...x, label: e.target.value }))} placeholder={optionLetter(n)} /></label>
              {!locked && options.length > 1 && <button type="button" className="btn btn-quiet store-btn" onClick={() => setOptions((all) => all.filter((x) => x.id !== o.id))}>Remove option</button>}
            </div>
            {o.items.map((i, m) => (
              <div key={i.id} className="rd-item-row">
                <select required value={i.grantKey} onChange={(e) => changeItem(o.id, i.id, { grantKey: e.target.value })} aria-label={`${o.label || optionLetter(n)} item ${m + 1}`}>
                  <option value="">Pick an item</option>
                  {groups.map((g) => (
                    <optgroup key={g} label={g}>
                      {items.filter((c) => c.group === g).map((c) => <option key={c.key} value={c.key}>{c.label}</option>)}
                    </optgroup>
                  ))}
                  {/* an item the event already grants that the inventory no longer offers: it stays as it was */}
                  {had.has(i.grantKey) && !items.some((c) => c.key === i.grantKey) && <option value={i.grantKey}>{had.get(i.grantKey)} (not offered any more)</option>}
                </select>
                <input className="rd-qty" type="number" min={1} max={QTY_MAX} required value={i.qty} onChange={(e) => changeItem(o.id, i.id, { qty: e.target.value })} aria-label="Quantity" />
                {!locked && o.items.length > 1 && <button type="button" className="btn btn-quiet rd-remove" onClick={() => changeOption(o.id, (x) => ({ ...x, items: x.items.filter((y) => y.id !== i.id) }))} aria-label={`Remove item ${m + 1}`} title="Remove item">×</button>}
                {i.grantKey === CUSTOM_KEY && <input className="rd-custom" type="text" required maxLength={CUSTOM_TEXT_MAX} value={i.text} onChange={(e) => changeItem(o.id, i.id, { text: e.target.value })} aria-label="What the custom item is" placeholder="What an admin does, e.g. +1 Kick Power on one player" />}
                {(i.grantKey === DEV_STEP_KEY || i.grantKey === MINI_OR_BULK_KEY) && <span className="rd-desc muted small">{items.find((c) => c.key === i.grantKey)?.description}</span>}
              </div>
            ))}
            {!locked && o.items.length < ITEMS_MAX && <button type="button" className="btn btn-quiet store-btn" onClick={() => changeOption(o.id, (x) => ({ ...x, items: [...x.items, blankItem()] }))}>Add item</button>}
          </div>
        ))}
        {!locked && options.length < OPTIONS_MAX && (
          <button type="button" className="btn btn-quiet store-btn" onClick={() => setOptions((all) => [...all, { id: ++nextId, label: nextOptionLabel(all.map((o) => o.label)), items: [blankItem()] }])}>Add option</button>
        )}
      </fieldset>

      <Problems error={err.error} errors={err.errors} />
      <div className="store-actions">
        <button type="submit" className="btn btn-primary" disabled={busy}>{busy ? "Saving…" : event ? "Save changes" : "Save draft"}</button>
        <button type="button" className="btn btn-quiet" disabled={busy} onClick={onClose}>Close</button>
      </div>
    </form>
  );
}
