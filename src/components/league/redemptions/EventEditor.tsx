"use client";
// The commissioner's form for one redemption event: title, dates and the options' items. Once someone has picked, the options are
// read-only (the server refuses a change too). Mounted only after a tap, so the dates are filled in the viewer's own time zone.
import { useState } from "react";
import { useRouter } from "next/navigation";
import { toast } from "../Toaster";
import { Problems } from "../store/StoreClient";
import { ITEMS_MAX, LABEL_MAX, nextOptionLabel, optionLetter, OPTIONS_MAX, QTY_MAX, TITLE_MAX } from "@/lib/redemptions/actions";
import { CUSTOM_KEY, CUSTOM_TEXT_MAX, DEV_STEP_KEY, MINI_OR_BULK_KEY } from "@/lib/redemptions/specials";
import type { GrantChoice } from "@/lib/redemptions/inventory";
import type { EventInput, RedemptionEvent } from "@/lib/redemptions/types";
import { postRedemption } from "./post";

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
  const [closes, setCloses] = useState(localInput(event?.closesAt ?? null));
  const [useBy, setUseBy] = useState(localInput(event?.useBy ?? null));
  const [superBowl, setSuperBowl] = useState(Boolean(event?.useBySuperBowl));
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
    // with the Super Bowl setting on, the date is stamped by the site when that advance comes
    const head = { title, opensAt: toIso(opens), closesAt: toIso(closes), useBy: !superBowl && useBy ? toIso(useBy) : null, useBySuperBowl: superBowl };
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
        <label>Picking closes <input type="datetime-local" required value={closes} onChange={(e) => setCloses(e.target.value)} /></label>
        <label>Use items by (optional) <input type="datetime-local" value={useBy} disabled={superBowl} onChange={(e) => setUseBy(e.target.value)} /></label>
        <label className="rd-wide rd-check"><input type="checkbox" checked={superBowl} onChange={(e) => setSuperBowl(e.target.checked)} /> Use by the advance after the Super Bowl (replaces the date above)</label>
      </div>
      <p className="hint small">Times are in your time zone. No use-by date means items never expire.</p>

      {locked && <p className="notice">Someone has already redeemed, so the options can&apos;t change. The title and dates still can.</p>}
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
