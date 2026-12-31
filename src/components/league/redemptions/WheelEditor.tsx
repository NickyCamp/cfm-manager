"use client";
// The commissioner's form for one wheel: title, use-by week, whether it follows the store's OTA caps and the rewards (a name, the roll
// numbers that land on it and its items). Once someone has been given a reward, the rewards are read-only, once the week has passed so
// is the week, and once it is posted so is the caps box (the server refuses all three).
import { useState } from "react";
import { useRouter } from "next/navigation";
import { toast } from "../Toaster";
import { Problems } from "../store/StoreClient";
import { ITEMS_MAX, LABEL_MAX, QTY_MAX, TITLE_MAX } from "@/lib/redemptions/actions";
import { CUSTOM_KEY, CUSTOM_TEXT_MAX, DEV_STEP_KEY, MINI_OR_BULK_KEY } from "@/lib/redemptions/specials";
import type { GrantChoice } from "@/lib/redemptions/inventory";
import type { RedemptionEvent } from "@/lib/redemptions/types";
import { ROLL_MAX, WHEEL_OPTIONS_MAX, WHEEL_WEEKS } from "@/lib/redemptions/wheel";
import { postRedemption } from "./post";

export type WheelItemChoice = GrantChoice & { description?: string };

type ItemRow = { id: number; grantKey: string; qty: string; text: string };
type RewardRow = { id: number; label: string; rollMin: string; rollMax: string; items: ItemRow[] };

let nextId = 0;
const blankItem = (): ItemRow => ({ id: ++nextId, grantKey: "", qty: "1", text: "" });
const blankReward = (): RewardRow => ({ id: ++nextId, label: "", rollMin: "", rollMax: "", items: [blankItem()] });

export function WheelEditor({ slug, items, wheel, locked = false, weekHeld = null, onClose }: {
  slug: string; items: WheelItemChoice[]; /** Absent: a new wheel. */ wheel?: RedemptionEvent; locked?: boolean;
  /** Why the week can't change (wheel.ts). */ weekHeld?: "passed" | "unknown" | null; onClose: () => void;
}) {
  const router = useRouter();
  const [title, setTitle] = useState(wheel?.title ?? "");
  const [week, setWeek] = useState(wheel?.useByWeek ? String(wheel.useByWeek) : "");
  const [storeCaps, setStoreCaps] = useState(Boolean(wheel?.storeCaps));
  const posted = Boolean(wheel?.publishedAt);
  const [rewards, setRewards] = useState<RewardRow[]>(() => wheel
    ? wheel.options.map((o) => ({ id: ++nextId, label: o.label, rollMin: String(o.roll?.min ?? ""), rollMax: String(o.roll?.max ?? ""), items: o.items.map((i) => ({ id: ++nextId, grantKey: i.grantKey, qty: String(i.qty), text: i.special?.kind === "custom" ? i.special.text : "" })) }))
    : [blankReward(), blankReward()]);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<{ error: string; errors: string[] }>({ error: "", errors: [] });

  const change = (id: number, patch: Partial<RewardRow>) => setRewards((all) => all.map((o) => (o.id === id ? { ...o, ...patch } : o)));
  const changeItem = (reward: RewardRow, id: number, patch: Partial<ItemRow>) => change(reward.id, { items: reward.items.map((i) => (i.id === id ? { ...i, ...patch } : i)) });
  const groups = [...new Set(items.map((c) => c.group))];
  const had = new Map((wheel?.options ?? []).flatMap((o) => o.items.map((i) => [i.grantKey, i.label] as const)));

  const save = async () => {
    setBusy(true); setErr({ error: "", errors: [] });
    const head = { title, useByWeek: Number(week), ...(posted ? {} : { storeCaps }) };
    const options = rewards.map((o) => ({
      label: o.label, rollMin: o.rollMin, rollMax: o.rollMax,
      items: o.items.map((i) => ({ grantKey: i.grantKey, qty: Number(i.qty), ...(i.grantKey === CUSTOM_KEY ? { text: i.text } : {}) })),
    }));
    const body = wheel ? { action: "wheel_update", eventId: wheel.id, wheel: locked ? head : { ...head, options } } : { action: "wheel_create", wheel: { ...head, options } };
    const r = await postRedemption(slug, "admin", body);
    setBusy(false);
    if (!r.ok) { setErr(r); if (r.code === "locked") router.refresh(); return; }
    toast(wheel ? "Wheel saved" : "Draft saved");
    router.refresh();
    onClose();
  };

  return (
    <form className="rd-editor" onSubmit={(e) => { e.preventDefault(); void save(); }}>
      <p className="hint small">
        {!wheel ? "Saved as a draft: it does nothing until you post it." : wheel.publishedAt ? "Posted: changes apply as soon as you save." : "Draft: /wheelassign can't use it yet."}
      </p>
      <div className="admin-row">
        <label className="rd-wide">Title <input type="text" required maxLength={TITLE_MAX} value={title} onChange={(e) => setTitle(e.target.value)} placeholder="e.g. Week 4 wheel" /></label>
        <label>Use items by the advance out of
          <select required value={week} disabled={weekHeld != null} aria-describedby={weekHeld ? "wh-week-held" : undefined} onChange={(e) => setWeek(e.target.value)}>
            <option value="">Pick a week</option>
            {Array.from({ length: WHEEL_WEEKS }, (_, i) => <option key={i + 1} value={i + 1}>Week {i + 1}</option>)}
          </select>
        </label>
      </div>

      <label className="rd-check">
        <input type="checkbox" checked={posted ? Boolean(wheel!.storeCaps) : storeCaps} disabled={posted} aria-describedby="wh-caps-why" onChange={(e) => setStoreCaps(e.target.checked)} /> Follow the store&apos;s OTA caps
      </label>
      <p className="muted small" id="wh-caps-why">
        {posted ? "Posted, so this can't change." : "OTAs stop at the store's limit per rating and at the season cap of the season the wheel is posted for (posted in the playoffs or offseason, that's next season). Store limits don't count. Locked once posted."}
      </p>

      {weekHeld && (
        <p className="notice" id="wh-week-held">
          {weekHeld === "passed" ? `Week ${wheel!.useByWeek} has passed, so this wheel stays closed. To give rewards for a later week, make a new wheel.`
            : "Couldn't read the league data, so the week can't be changed right now. Reload to try again."}
        </p>
      )}
      {locked && <p className="notice">Someone has already been given a reward, so the rewards and roll numbers can&apos;t change. {weekHeld ? "The title still can." : "The title and week still can."}</p>}
      <fieldset className="rd-fields" disabled={locked}>
        {rewards.map((o, n) => (
          <div key={o.id} className="rd-option-edit">
            <div className="admin-row">
              <label>Reward name <input type="text" maxLength={LABEL_MAX} value={o.label} onChange={(e) => change(o.id, { label: e.target.value })} placeholder={`Reward ${n + 1}`} /></label>
              <label className="rd-roll">Roll from <input type="number" inputMode="numeric" min={0} max={ROLL_MAX} required value={o.rollMin} onChange={(e) => change(o.id, { rollMin: e.target.value })} /></label>
              <label className="rd-roll">to <input type="number" inputMode="numeric" min={0} max={ROLL_MAX} value={o.rollMax} onChange={(e) => change(o.id, { rollMax: e.target.value })} placeholder={o.rollMin} /></label>
              {!locked && rewards.length > 1 && <button type="button" className="btn btn-quiet store-btn" onClick={() => setRewards((all) => all.filter((x) => x.id !== o.id))}>Remove reward</button>}
            </div>
            {o.items.map((i, m) => (
              <div key={i.id} className="rd-item-row">
                <select required value={i.grantKey} onChange={(e) => changeItem(o, i.id, { grantKey: e.target.value })} aria-label={`${o.label || `Reward ${n + 1}`} item ${m + 1}`}>
                  <option value="">Pick an item</option>
                  {groups.map((g) => (
                    <optgroup key={g} label={g}>
                      {items.filter((c) => c.group === g).map((c) => <option key={c.key} value={c.key}>{c.label}</option>)}
                    </optgroup>
                  ))}
                  {had.has(i.grantKey) && !items.some((c) => c.key === i.grantKey) && <option value={i.grantKey}>{had.get(i.grantKey)} (not offered any more)</option>}
                </select>
                <input className="rd-qty" type="number" min={1} max={QTY_MAX} required value={i.qty} onChange={(e) => changeItem(o, i.id, { qty: e.target.value })} aria-label="Quantity" />
                {!locked && o.items.length > 1 && <button type="button" className="btn btn-quiet rd-remove" onClick={() => change(o.id, { items: o.items.filter((y) => y.id !== i.id) })} aria-label={`Remove item ${m + 1}`} title="Remove item">×</button>}
                {i.grantKey === CUSTOM_KEY && <input className="rd-custom" type="text" required maxLength={CUSTOM_TEXT_MAX} value={i.text} onChange={(e) => changeItem(o, i.id, { text: e.target.value })} aria-label="What the custom item is" placeholder="What an admin does, e.g. +1 Kick Power on one player" />}
                {(i.grantKey === DEV_STEP_KEY || i.grantKey === MINI_OR_BULK_KEY) && <span className="rd-desc muted small">{items.find((c) => c.key === i.grantKey)?.description}</span>}
              </div>
            ))}
            {!locked && o.items.length < ITEMS_MAX && <button type="button" className="btn btn-quiet store-btn" onClick={() => change(o.id, { items: [...o.items, blankItem()] })}>Add item</button>}
          </div>
        ))}
        {!locked && rewards.length < WHEEL_OPTIONS_MAX && <button type="button" className="btn btn-quiet store-btn" onClick={() => setRewards((all) => [...all, blankReward()])}>Add reward</button>}
      </fieldset>

      <Problems error={err.error} errors={err.errors} />
      <div className="store-actions">
        <button type="submit" className="btn btn-primary" disabled={busy}>{busy ? "Saving…" : wheel ? "Save changes" : "Save draft"}</button>
        <button type="button" className="btn btn-quiet" disabled={busy} onClick={onClose}>Close</button>
      </div>
    </form>
  );
}
