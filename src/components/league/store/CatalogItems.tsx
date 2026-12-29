"use client";
// The catalog editor's items (the Store tab's, and the Redemption items tab's): a list by group (on sale, order, delete and restore) and
// each item's editor, with what it does by kind.
import { useRef, useState } from "react";
import { OL_POSITIONS, POSITIONS, TOP_DEV, DEV_STEPS } from "@/lib/store/catalogDoc/codes";
import { orderedItems } from "@/lib/store/catalogDoc/lookup";
import { CHOICE_KEY_MAX, ITEM_KEY_MAX, PLAYERS_MAX } from "@/lib/store/catalogDoc/parse";
import type { Catalog, CatalogItem, DevEffect, EffectKind, FixedChoice, FixedEffect, ItemEffect, PointsEffect } from "@/lib/store/catalogDoc/types";
import { Check, Errors, errorsOf, Field, NumberInput, Picks } from "./CatalogFields";
import type { CatalogKind } from "./catalogKind";
import { addItem, changeItem, DEV_STEP_NAMES, effectLine, effectOfKind, inGroup, KIND_NAMES, moveItem, keyTaken, newItemKey, RATING_OPTIONS, ratingRowsError, regroup, removeItem, restoreItem, without, type NewItem, type Problem } from "./catalogEdit";

export type Change = (next: (c: Catalog) => Catalog) => void;

const POSITION_OPTIONS = POSITIONS.map((p) => ({ value: p, label: p }));
const tickets = (n: number) => (Number.isFinite(n) ? `${n.toLocaleString("en-US")} Tickets` : "no price");

export function CatalogItems({ kind, catalog, saved, change, open, toggle, problems, said, say }: {
  kind: CatalogKind; catalog: Catalog; /** As saved: going back to an item's old kind brings its settings back. */ saved: Catalog | null; change: Change;
  open: Set<string>; toggle: (id: string) => void; problems: Record<string, Problem[]>; said: string; say: (text: string) => void;
}) {
  const deleted = orderedItems(catalog).filter((i) => i.archived);
  const drop = (item: CatalogItem, ask: string) => {
    if (!confirm(ask)) return;
    change((c) => removeItem(c, item.key, kind.prefix));
    say(`${item.label || "The item"} removed.`);
  };
  const own = (key: string) => key.startsWith(kind.prefix);
  const remove = (item: CatalogItem) => {
    // one added and never saved can't have been bought: it just goes
    if (own(item.key) && !saved?.items.some((i) => i.key === item.key)) return drop(item, `Remove ${item.label || "this item"}? It hasn't been saved yet.`);
    if (!confirm(`Delete ${item.label || "this item"}? ${kind.sold ? "It stops being sold and listed." : "It can't be added to new events."} Members who hold one can still use it. You can restore it under Deleted.`)) return;
    change((c) => changeItem(c, item.key, { archived: true }));
    say(`${item.label} deleted. It's under Deleted until you restore it.`);
  };

  return (
    <section className="panel cat-panel" aria-labelledby={`${kind.id}cat-items`}>
      <h3 id={`${kind.id}cat-items`}>Items</h3>
      <p className="muted small">{kind.sold ? "What the store sells. An item turned off isn't sold; members who hold one can still use it."
        : "What a redemption event can grant. One that isn't offered can't be added to an event; members who hold one can still use it."}</p>
      <p className="muted small" role="status">{said}</p>
      {catalog.groups.map((g) => {
        const items = inGroup(catalog, g.key);
        return (
          <div key={g.key} className="cat-group">
            <h4>{g.label || "Unnamed group"}</h4>
            {items.length === 0 ? <p className="muted small">No items in this group.</p> : (
              <ul className="cat-list">
                {items.map((item, n) => {
                  const shown = open.has(item.key), bad = problems[item.key];
                  return (
                    <li key={item.key} id={`${kind.id}cat-item-${item.key}`} className={bad ? "cat-entry cat-bad" : "cat-entry"}>
                      <div className="cat-row">
                        <div className="cat-main">
                          <p className="cat-name"><strong>{item.label || "No name"}</strong> {kind.sold && <span className="cat-price">{tickets(item.price)}</span>}{!item.enabled && <span className="cat-off">{kind.sold ? "Off" : "Not offered"}</span>}{own(item.key) && <span className="cat-added">Added by you</span>}</p>
                          {item.description && <p className="small">{item.description}</p>}
                          <p className="muted small">{effectLine(item.effect)}</p>
                        </div>
                        <div className="cat-tools">
                          <Check label={<>{kind.sold ? "On sale" : "Offered"}<span className="sr-only">: {item.label}</span></>} checked={item.enabled} onChange={(enabled) => change((c) => changeItem(c, item.key, { enabled }))} />
                          <button type="button" className="btn btn-quiet cat-icon" aria-label={`Move ${item.label} up`} title="Move up" aria-disabled={n === 0} onClick={() => change((c) => moveItem(c, item.key, -1))}>↑</button>
                          <button type="button" className="btn btn-quiet cat-icon" aria-label={`Move ${item.label} down`} title="Move down" aria-disabled={n === items.length - 1} onClick={() => change((c) => moveItem(c, item.key, 1))}>↓</button>
                          <button type="button" className="btn btn-quiet" aria-expanded={shown} aria-label={`${shown ? "Close" : "Edit"} ${item.label}`} onClick={() => toggle(item.key)}>{shown ? "Close" : "Edit"}</button>
                          <button type="button" className="btn btn-quiet" aria-label={`Delete ${item.label}`} onClick={() => remove(item)}>Delete</button>
                        </div>
                      </div>
                      {bad && !shown && <Errors errors={bad.map((p) => p.text)} />}
                      {shown && <ItemEditor kind={kind} item={item} catalog={catalog} saved={saved?.items.find((i) => i.key === item.key)} change={change} problems={bad} />}
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        );
      })}

      <AddItem kind={kind} catalog={catalog} saved={saved} add={(n) => {
        change((c) => addItem(c, n));
        if (!open.has(n.key)) toggle(n.key);
        say(n.add ? `${n.label.trim()} added. Check it below, then Save.` : `${n.label.trim()} added. Set up what it does below, then Save.`);
        requestAnimationFrame(() => document.getElementById(`${kind.id}cat-item-${n.key}`)?.scrollIntoView({ block: "start" }));
      }} />

      {deleted.length > 0 && (
        <details className="cat-fold cat-deleted">
          <summary>Deleted ({deleted.length})</summary>
          <ul className="cat-list">
            {deleted.map((item) => (
              <li key={item.key} className={problems[item.key] ? "cat-entry cat-bad" : "cat-entry"}>
                <div className="cat-row">
                  <div className="cat-main"><p className="cat-name"><strong>{item.label}</strong> {kind.sold && <span className="cat-price">{tickets(item.price)}</span>}</p></div>
                  <div className="cat-tools">
                    <button type="button" className="btn btn-quiet" aria-label={`Restore ${item.label}`} onClick={() => { change((c) => restoreItem(c, item.key)); say(`${item.label} restored.`); }}>Restore</button>
                    {own(item.key) && (kind.sold || !saved?.items.some((i) => i.key === item.key)) && <button type="button" className="btn btn-quiet" aria-label={`Remove ${item.label} for good`} onClick={() => drop(item, `Remove ${item.label} for good? ${kind.sold ? "One somebody has bought stays under Deleted." : "It hasn't been saved yet."}`)}>Remove</button>}
                  </div>
                </div>
                <Errors errors={(problems[item.key] || []).map((p) => p.text)} />
              </li>
            ))}
          </ul>
        </details>
      )}
    </section>
  );
}

/** One line per rating a boost changes: the rating from a list and by how much. `name`: what the lines belong to, for their labels.
 *  A line with no rating yet ("") only comes from the New item form. */
function RatingRows({ name, rows, set }: { name: string; rows: [string, number][]; set: (rows: [string, number][]) => void }) {
  const used = new Set(rows.map((r) => r[0]));
  // by place, not by rating: the row must stay the same element when its rating changes, or the select loses focus
  return rows.map(([code, amount], i) => (
    <div key={i} className="cat-rating">
      <select aria-label={`${name}, rating ${i + 1}`} value={code} onChange={(x) => set(rows.map((r, j) => (j === i ? [x.target.value, r[1]] : r)))}>
        {code === "" && <option value="">Pick a rating…</option>}
        {RATING_OPTIONS.filter((o) => o.value === code || !used.has(o.value)).map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
      </select>
      <NumberInput aria-label={`${name}, change to ${code || `rating ${i + 1}`} (minus lowers it)`} min={-99} max={99} value={amount} onChange={(v) => set(rows.map((r, j) => (j === i ? [r[0], v] : r)))} />
      <button type="button" className="btn btn-quiet cat-icon" aria-label={`Remove ${code || `rating ${i + 1}`} from ${name.toLowerCase()}`} title="Remove rating" onClick={() => set(rows.filter((_, j) => j !== i))}>×</button>
    </div>
  ));
}

/** A new item's name, key, group, price and kind, and for a fixed boost the ratings it changes. The rest is set in its editor, which opens
 *  once it is added. */
function AddItem({ kind, catalog, saved, add }: { kind: CatalogKind; catalog: Catalog; saved: Catalog | null; add: (n: NewItem) => void }) {
  const { prefix, sold } = kind;
  const [form, setForm] = useState<{ label: string; /** The key after the prefix when typed by hand; null: made from the name. */ key: string | null; group: string; price: number; kind: EffectKind; /** A fixed boost's lines. */ rows: [string, number][] } | null>(null);
  const [tried, setTried] = useState(false);
  if (!form) {
    return <p><button type="button" className="btn btn-quiet" onClick={() => { setForm({ label: "", key: null, group: catalog.groups[0]?.key ?? "", price: sold ? 1_000 : 0, kind: "fixed", rows: [["", 1]] }); setTried(false); }}>Add item</button></p>;
  }
  const set = (patch: Partial<NonNullable<typeof form>>) => setForm({ ...form, ...patch });
  // the suggested key skips the saved ones too, removed from the draft or not
  const used = { ...catalog, items: [...catalog.items, ...(saved?.items ?? [])] };
  const key = form.key === null ? (form.label.trim() ? newItemKey(form.label, used, prefix) : prefix) : prefix + form.key;
  const taken = keyTaken(key, catalog, saved);
  const group = catalog.groups.some((g) => g.key === form.group) ? form.group : catalog.groups[0]?.key ?? "";
  const errors = {
    label: form.label.trim() ? [] : ["Give it a name."],
    key: key === prefix ? ["Give it a key."] : taken ? [taken] : [],
    price: Number.isInteger(form.price) && form.price >= 0 ? [] : ["The price is a whole number of Tickets."],
    rows: form.kind === "fixed" ? [ratingRowsError(form.rows)].filter((x): x is string => x != null) : [],
  };
  const show = (e: string[]) => (tried ? e : []);
  return (
    <form className="cat-new" aria-labelledby={`${kind.id}cat-new-h`} noValidate onSubmit={(e) => {
      e.preventDefault();
      if (errors.label.length || errors.key.length || errors.price.length || errors.rows.length) { setTried(true); return; }
      add({ key, label: form.label, group, price: form.price, kind: form.kind, ...(form.kind === "fixed" ? { add: Object.fromEntries(form.rows) } : {}) });
      setForm(null);
    }}>
      <h4 id={`${kind.id}cat-new-h`}>New item</h4>
      <p className="muted small">{sold ? "Members buy it with Tickets here or with /store buy. It is held on this site, not in UnbelievaBoat." : "Once saved, a redemption event can grant it."}</p>
      <div className="cat-edit">
        <Field label="Name" errors={show(errors.label)}>{(a) => <input type="text" {...a} autoFocus maxLength={60} value={form.label} onChange={(e) => set({ label: e.target.value })} />}</Field>
        <Field label="Item key" errors={show(errors.key)} hint={`Starts with ${prefix}, at most ${ITEM_KEY_MAX} characters. It can't change later: records use it.`}>
          {(a) => (
            <span className="cat-key">
              <code aria-hidden="true">{prefix}</code>
              <input type="text" {...a} maxLength={ITEM_KEY_MAX - prefix.length} autoCapitalize="none" autoCorrect="off" spellCheck={false}
                value={key.slice(prefix.length)} onChange={(e) => set({ key: e.target.value.toLowerCase().replace(/[^a-z0-9_]/g, "") })} />
            </span>
          )}
        </Field>
        <Field label="Group">{(a) => (
          <select {...a} value={group} onChange={(e) => set({ group: e.target.value })}>
            {catalog.groups.map((g) => <option key={g.key} value={g.key}>{g.label || "Unnamed group"}</option>)}
          </select>
        )}</Field>
        {sold && <Field label="Price (Tickets)" errors={show(errors.price)}>{(a) => <NumberInput {...a} min={0} value={form.price} onChange={(price) => set({ price })} />}</Field>}
        <Field label="What it does" wide hint={form.kind === "manual" ? (sold ? "You type what the admin does. The site doesn't check it and the archetype calculator doesn't use it." : "You type what the admin does. The site doesn't check it.") : undefined}>{(a) => (
          <select {...a} value={form.kind} onChange={(e) => set({ kind: e.target.value as EffectKind })}>
            {(Object.keys(KIND_NAMES) as EffectKind[]).map((k) => <option key={k} value={k}>{KIND_NAMES[k]}</option>)}
          </select>
        )}</Field>
        {form.kind === "fixed" && (
          <fieldset className="cat-set cat-wide">
            <legend>Ratings it changes</legend>
            <RatingRows name="Boost" rows={form.rows} set={(rows) => set({ rows })} />
            <div className="cat-tools">
              {form.rows.length < RATING_OPTIONS.length && <button type="button" className="btn btn-quiet" onClick={() => set({ rows: [...form.rows, ["", 1]] })}>Add rating</button>}
            </div>
            <p className="hint small">{sold ? "For example, Speed and 2 makes a +2 Speed upgrade. The archetype calculator plans it, unless it lowers a rating." : "For example, Speed and 2 gives +2 Speed. A minus number lowers the rating."}</p>
            <Errors errors={show(errors.rows)} />
          </fieldset>
        )}
      </div>
      <div className="cat-tools">
        <button type="submit" className="btn btn-primary">Add</button>
        <button type="button" className="btn btn-quiet" onClick={() => setForm(null)}>Cancel</button>
      </div>
    </form>
  );
}

function ItemEditor({ kind, item, catalog, saved, change, problems }: { kind: CatalogKind; item: CatalogItem; catalog: Catalog; saved?: CatalogItem; change: Change; problems?: Problem[] }) {
  const set = (patch: Partial<CatalogItem>) => change((c) => changeItem(c, item.key, patch));
  const setEffect = (effect: ItemEffect) => set({ effect });
  // what was set up under each kind, so switching to another and back loses nothing
  const had = useRef<Partial<Record<EffectKind, ItemEffect>>>({});
  const setKind = (next: EffectKind) => {
    had.current[item.effect.kind] = item.effect;
    setEffect(had.current[next] ?? effectOfKind(next, item, saved?.effect));
  };
  const kept = kind.keepsShape(item.key);
  const err = (field: string) => errorsOf(problems, field);
  return (
    <div className="cat-edit">
      <Errors errors={err("")} />
      <Field label="Name" errors={err("label")}>{(a) => <input type="text" {...a} maxLength={60} value={item.label} onChange={(e) => set({ label: e.target.value })} />}</Field>
      {kind.sold && (
        <Field label="Price (Tickets)" errors={err("price")}
          hint={item.holding === "ub" ? "UnbelievaBoat's own store has its own price for this item: change it there too." : undefined}>
          {(a) => <NumberInput {...a} min={0} value={item.price} onChange={(price) => set({ price })} />}
        </Field>
      )}
      <Field label="Group">{(a) => (
        <select {...a} value={item.group} onChange={(e) => change((c) => regroup(c, item.key, e.target.value))}>
          {catalog.groups.map((g) => <option key={g.key} value={g.key}>{g.label || "Unnamed group"}</option>)}
        </select>
      )}</Field>
      <Field label="Description (optional)" wide errors={err("description")}>
        {(a) => <input type="text" {...a} maxLength={300} value={item.description ?? ""} onChange={(e) => set({ description: e.target.value })} />}
      </Field>
      {kind.sold && <div className="cat-wide"><Check label="Members can refund it for its Tickets" checked={item.refundable} onChange={(refundable) => set({ refundable })} /></div>}

      {!kept && <Field label="What it does" wide hint="Changing this doesn't change earlier uses: they keep their old effect.">{(a) => (
        <select {...a} value={item.effect.kind} onChange={(e) => setKind(e.target.value as EffectKind)}>
          {(Object.keys(KIND_NAMES) as EffectKind[]).map((k) => <option key={k} value={k}>{KIND_NAMES[k]}</option>)}
        </select>
      )}</Field>}
      {item.effect.kind === "points" && <Points effect={item.effect} catalog={catalog} set={setEffect} err={err} />}
      {item.effect.kind === "fixed" && <Fixed effect={item.effect} set={setEffect} errors={err("choices")} kept={kept} />}
      {item.effect.kind === "dev" && <Dev effect={item.effect} set={setEffect} err={err} />}
      {item.effect.kind === "manual" && (() => {
        const e = item.effect;
        return (
          <>
            <Field label="What the admin does" wide errors={err("text")}>{(a) => <textarea {...a} maxLength={300} value={e.text} onChange={(x) => setEffect({ ...e, text: x.target.value })} />}</Field>
            <div className="cat-wide"><Check label="Ask the member for a note saying what they want" checked={e.note} onChange={(note) => setEffect({ ...e, note })} /></div>
            <p className="hint small cat-wide">The Madden check doesn&apos;t look at these{kind.sold ? ", and the archetype calculator doesn't use them" : ""}.</p>
          </>
        );
      })()}
      <p className="muted small cat-wide">Item key <code>{item.key}</code> ({ITEM_KEY_MAX} characters at most; it can&apos;t change, records use it).{kind.sold && item.key.startsWith(kind.prefix) ? " Held on this site, not in UnbelievaBoat." : ""}</p>
    </div>
  );
}

function Points({ effect: e, catalog, set, err }: { effect: PointsEffect; catalog: Catalog; set: (e: ItemEffect) => void; err: (f: string) => string[] }) {
  return (
    <>
      <Field label="Points" errors={err("points")}>{(a) => <NumberInput {...a} min={1} max={99} value={e.points} onChange={(points) => set({ ...e, points })} />}</Field>
      <Field label="Players it can be split across" errors={err("maxPlayers")} hint={`1 to ${PLAYERS_MAX}. The site and the bot can only ask for 2 so far.`}>
        {(a) => <NumberInput {...a} min={1} max={PLAYERS_MAX} value={e.maxPlayers} onChange={(maxPlayers) => set({ ...e, maxPlayers })} />}
      </Field>
      <div className="cat-wide"><Check label="Limit the points on one rating of one player" checked={e.perAttribute !== null} onChange={(on) => set({ ...e, perAttribute: on ? Math.min(4, e.points || 4) : null })} /></div>
      {e.perAttribute !== null && (
        <Field label="Most points on one rating" errors={err("perAttribute")}>{(a) => <NumberInput {...a} min={1} max={99} value={e.perAttribute as number} onChange={(perAttribute) => set({ ...e, perAttribute })} />}</Field>
      )}
      <Field label="Ratings it can raise" wide>{(a) => (
        <select {...a} value={e.attributes === "ota" ? "ota" : "own"} onChange={(x) => set({ ...e, attributes: x.target.value === "ota" ? "ota" : [...catalog.otaAttributes] })}>
          <option value="ota">The OTA list (under Store-wide)</option>
          <option value="own">Its own list</option>
        </select>
      )}</Field>
      {e.attributes === "ota" ? <Errors errors={err("attributes")} /> : (
        <Picks legend="Its ratings" fold options={RATING_OPTIONS} value={e.attributes} onChange={(attributes) => set({ ...e, attributes })} errors={err("attributes")} />
      )}
      <Positions value={e.positions} set={(positions) => set({ ...e, positions })} errors={err("positions")} />
      <div className="cat-wide"><Check label="The season's rating cap applies" checked={e.seasonCap} onChange={(seasonCap) => set({ ...e, seasonCap })} /></div>
    </>
  );
}

function Positions({ value, set, errors }: { value: string[] | null; set: (v: string[] | null) => void; errors: string[] }) {
  return (
    <>
      <Field label="Who it can be used on" wide>{(a) => (
        <select {...a} value={value === null ? "any" : "some"} onChange={(x) => set(x.target.value === "any" ? null : [])}>
          <option value="any">Players at any position</option>
          <option value="some">Only some positions</option>
        </select>
      )}</Field>
      {value === null ? <Errors errors={errors} /> : (
        <Picks legend="Positions it can be used on" options={POSITION_OPTIONS} value={value} onChange={set} errors={errors}>
          <button type="button" className="btn btn-quiet" onClick={() => set(POSITIONS.filter((p) => OL_POSITIONS.includes(p)))}>Offensive line only</button>
        </Picks>
      )}
    </>
  );
}

function Dev({ effect: e, set, err }: { effect: DevEffect; set: (e: ItemEffect) => void; err: (f: string) => string[] }) {
  const steps = DEV_STEPS.slice(0, TOP_DEV).map((s) => ({ value: s as string, label: DEV_STEP_NAMES[s] }));
  return (
    <>
      <Picks legend="Steps it gives" options={steps} value={e.from} onChange={(from) => set({ ...e, from: from as DevEffect["from"] })} errors={err("from")} />
      <Positions value={e.positions} set={(positions) => set({ ...e, positions })} errors={err("positions")} />
      <Picks legend="Never these positions" fold options={POSITION_OPTIONS} value={e.excludePositions ?? []} onChange={(v) => set({ ...e, excludePositions: v.length ? v : null })} errors={err("excludePositions")} />
    </>
  );
}

/** `kept`: its choices stay as they are; only what each gives can change. */
function Fixed({ effect: e, set, errors, kept }: { effect: FixedEffect; set: (e: ItemEffect) => void; errors: string[]; kept: boolean }) {
  const choices = (next: FixedChoice[]) => set({ ...e, choices: next });
  const at = (i: number, c: FixedChoice) => choices(e.choices.map((x, j) => (j === i ? c : x)));
  const freeKey = () => { let n = e.choices.length + 1; while (e.choices.some((c) => c.key === `choice_${n}`)) n++; return `choice_${n}`; };
  return (
    <div className="cat-wide">
      <Errors errors={errors} />
      {e.choices.length > 1 && <p className="hint small">{kept ? "The member says how many of each when using it." : "The member picks one of these when using it."}</p>}
      {e.choices.map((c, i) => <Choice key={i} n={i + 1} choice={c} set={(next) => at(i, next)} kept={kept} remove={!kept && e.choices.length > 1 ? () => choices(e.choices.filter((_, j) => j !== i)) : undefined} />)}
      {!kept && e.choices.length < 10 && <button type="button" className="btn btn-quiet" onClick={() => choices([...e.choices, { key: freeKey(), label: "", add: {} }])}>Add choice</button>}
    </div>
  );
}

function Choice({ n, choice: c, set, remove, kept }: { n: number; choice: FixedChoice; set: (c: FixedChoice) => void; remove?: () => void; kept: boolean }) {
  const rows = Object.entries(c.add);
  // rebuilt row by row, so a rating changed in place keeps its place
  const setAdd = (next: [string, number][]) => set({ ...c, add: Object.fromEntries(next) });
  const unused = RATING_OPTIONS.filter((o) => !(o.value in c.add));
  // an empty box is no weight; the check's tick stays for the next number typed (saving without a weight drops it, forSaving)
  const setWeight = (weight: number) => set(Number.isNaN(weight) ? without(c, "weight") : { ...c, weight });
  return (
    <fieldset className="cat-set cat-choice">
      <legend>Choice {n}</legend>
      <div className="cat-edit">
        <Field label="Name">{(a) => <input type="text" {...a} maxLength={100} value={c.label} onChange={(x) => set({ ...c, label: x.target.value })} />}</Field>
        {!kept && (
          <Field label="Key" hint={`Up to ${CHOICE_KEY_MAX}: a-z, 0-9 and _. Uses record it, so leave it once someone has picked it.`}>
            {(a) => <input type="text" {...a} maxLength={CHOICE_KEY_MAX} autoCapitalize="none" autoCorrect="off" value={c.key} onChange={(x) => set({ ...c, key: x.target.value.toLowerCase().replace(/[^a-z0-9_]/g, "") })} />}
          </Field>
        )}
        <div className="cat-wide">
          <RatingRows name={`Choice ${n}`} rows={rows} set={setAdd} />
          <div className="cat-tools">
            {unused.length > 0 && <button type="button" className="btn btn-quiet" onClick={() => setAdd([...rows, [unused[0].value, 1]])}>Add rating</button>}
            {remove && <button type="button" className="btn btn-quiet" onClick={remove}>Remove choice {n}</button>}
          </div>
          <p className="hint small">A minus number lowers the rating.</p>
        </div>
        <Field label="Weight gained, lbs (optional)">{(a) => <NumberInput {...a} min={1} max={200} value={c.weight ?? NaN} onChange={setWeight} />}</Field>
        {c.weight !== undefined && <div className="cat-wide"><Check label="The Madden check looks for the weight too" checked={c.checkWeight ?? false} onChange={(checkWeight) => set({ ...c, checkWeight })} /></div>}
      </div>
    </fieldset>
  );
}
