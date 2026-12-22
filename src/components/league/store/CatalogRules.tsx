"use client";
// The catalog editor's rules (the Store tab's, and the Redemption items tab's): limits, the settings for all items and the groups.
import { useState } from "react";
import { orderedItems } from "@/lib/store/catalogDoc/lookup";
import type { Catalog, CatalogLimit, LimitCounts, LimitScope } from "@/lib/store/catalogDoc/types";
import { Check, Errors, errorsOf, Field, NumberInput, Picks, SeasonList } from "./CatalogFields";
import type { Change } from "./CatalogItems";
import type { CatalogKind } from "./catalogKind";
import { deleteGroup, limitLine, newKey, RATING_OPTIONS, without, type Placed, type Problem } from "./catalogEdit";

export function CatalogLimits({ kind, catalog, change, open, toggle, problems }: {
  kind: CatalogKind; catalog: Catalog; change: Change; open: Set<string>; toggle: (id: string) => void; problems: Record<string, Problem[]>;
}) {
  const set = (id: string, patch: Partial<CatalogLimit>) => change((c) => ({ ...c, limits: c.limits.map((l) => (l.id === id ? { ...l, ...patch } : l)) }));
  const add = () => {
    const id = newKey("limit", catalog.limits.map((l) => l.id));
    change((c) => ({ ...c, limits: [...c.limits, { id, label: "New limit", keys: [], scope: "season", counts: "uses", limit: 1 }] }));
    toggle(`limit:${id}`);
  };
  const remove = (l: CatalogLimit) => {
    if (!confirm(`Delete the limit "${l.label}"? Its items are no longer limited by it.`)) return;
    change((c) => ({ ...c, limits: c.limits.filter((x) => x.id !== l.id) }));
  };
  return (
    <section className="panel cat-panel" aria-labelledby={`${kind.id}cat-limits`}>
      <h3 id={`${kind.id}cat-limits`}>Limits</h3>
      <p className="muted small">How many of an item, or of a set of items together, one member gets. An item in no limit has none.{kind.sold ? "" : " Only redeemed items count here: store purchases and uses never do."}</p>
      {catalog.limits.length === 0 && <p className="muted small">No limits.</p>}
      <ul className="cat-list">
        {catalog.limits.map((l) => {
          const shown = open.has(`limit:${l.id}`), bad = problems[l.id], err = (f: string) => errorsOf(bad, f);
          // a deleted item is offered only while it is still ticked
          const items = orderedItems(catalog).filter((i) => !i.archived || l.keys.includes(i.key)).map((i) => ({ value: i.key, label: i.archived ? `${i.label} (deleted)` : i.label }));
          const mode = l.limit === "season" ? "season" : Array.isArray(l.limit) ? "list" : "number";
          return (
            <li key={l.id} className={bad ? "cat-entry cat-bad" : "cat-entry"}>
              <div className="cat-row">
                <div className="cat-main">
                  <p className="cat-name"><strong>{l.label || "No name"}</strong></p>
                  <p className="muted small">{limitLine(l, kind.sold)} · {items.filter((i) => l.keys.includes(i.value)).map((i) => i.label).join(", ") || "no items"}</p>
                </div>
                <div className="cat-tools">
                  <button type="button" className="btn btn-quiet" aria-expanded={shown} aria-label={`${shown ? "Close" : "Edit"} the limit ${l.label}`} onClick={() => toggle(`limit:${l.id}`)}>{shown ? "Close" : "Edit"}</button>
                  <button type="button" className="btn btn-quiet" aria-label={`Delete the limit ${l.label}`} onClick={() => remove(l)}>Delete</button>
                </div>
              </div>
              {bad && !shown && <Errors errors={bad.map((p) => p.text)} />}
              {shown && (
                <div className="cat-edit">
                  <Errors errors={err("")} />
                  <Field label="Name members see" wide errors={err("label")}>{(a) => <input type="text" {...a} maxLength={60} value={l.label} onChange={(e) => set(l.id, { label: e.target.value })} />}</Field>
                  <Picks legend="Items it covers" options={items} value={l.keys} onChange={(keys) => set(l.id, { keys })} errors={err("keys")} />
                  <Field label="How many">{(a) => (
                    <select {...a} value={mode} onChange={(e) => set(l.id, { limit: e.target.value === "season" ? "season" : e.target.value === "list" ? [typeof l.limit === "number" ? l.limit : 1] : 1 })}>
                      <option value="number">A number</option>
                      <option value="season">The season&apos;s number (1, 2, 3…)</option>
                      <option value="list">A number for each season</option>
                    </select>
                  )}</Field>
                  {typeof l.limit === "number" && <Field label="Number" errors={err("limit")}>{(a) => <NumberInput {...a} min={1} max={999} value={l.limit as number} onChange={(limit) => set(l.id, { limit })} />}</Field>}
                  <Field label="Starts over" hint={l.scope === "cycle" ? "Counted from the cycle start date under Store-wide." : undefined}>{(a) => (
                    <select {...a} value={l.scope} onChange={(e) => set(l.id, { scope: e.target.value as LimitScope })}>
                      <option value="season">Each season</option>
                      <option value="cycle">Each Madden cycle</option>
                      <option value="ever">Never</option>
                    </select>
                  )}</Field>
                  {kind.sold && <Field label="What it counts">{(a) => (
                    <select {...a} value={l.counts} onChange={(e) => set(l.id, { counts: e.target.value as LimitCounts })}>
                      <option value="uses">Items used (checked when using)</option>
                      <option value="purchases">Items bought (checked when buying)</option>
                      <option value="both">Owned at once (bought, used or held)</option>
                    </select>
                  )}</Field>}
                  {Array.isArray(l.limit) && (
                    <div className="cat-wide"><SeasonList values={l.limit} onChange={(limit) => set(l.id, { limit })} min={1} max={999} most={20} noun="number" /><Errors errors={err("limit")} /></div>
                  )}
                </div>
              )}
            </li>
          );
        })}
      </ul>
      {catalog.limits.length < 50 && <button type="button" className="btn btn-quiet" onClick={add}>Add limit</button>}
    </section>
  );
}

export function CatalogSettings({ kind, catalog, change, problems }: { kind: CatalogKind; catalog: Catalog; change: Change; problems: Placed }) {
  return (
    <section className="panel cat-panel" aria-labelledby={`${kind.id}cat-wide`}>
      <h3 id={`${kind.id}cat-wide`}>{kind.sold ? "Store-wide" : "All items"}</h3>
      <div className="cat-edit">
        <fieldset className="cat-set cat-wide">
          <legend>Season rating caps</legend>
          <p className="hint small">The highest an OTA takes a rating in each season.{kind.sold ? "" : " They apply to the items with \"The season's rating cap applies\" ticked. Season caps and season limits need the league's season calendar, which the store tracker keeps."}</p>
          <SeasonList values={catalog.seasonCaps} onChange={(seasonCaps) => change((c) => ({ ...c, seasonCaps }))} min={1} max={99} most={20} noun="cap" />
          <Errors errors={problems.seasonCaps} />
        </fieldset>
        <Picks legend="OTA ratings" fold hint="The ratings an OTA can raise." options={RATING_OPTIONS} value={catalog.otaAttributes}
          onChange={(otaAttributes) => change((c) => ({ ...c, otaAttributes }))} errors={problems.ota} />
        {kind.sold && (
          <Field label="Early-buy days" errors={problems.earlyBuy} hint="A limited item bought this many days or fewer before the next season can count in it.">
            {(a) => <NumberInput {...a} min={0} max={30} value={catalog.earlyBuyDays} onChange={(earlyBuyDays) => change((c) => ({ ...c, earlyBuyDays }))} />}
          </Field>
        )}
        <Field label="Madden cycle start (optional)" errors={problems.cycleStart} hint="“Each Madden cycle” limits count nothing older. Empty: everything on record.">
          {(a) => (
            <input type="date" {...a} value={catalog.cycleStart?.slice(0, 10) ?? ""}
              onChange={(e) => change((c) => (e.target.value ? { ...c, cycleStart: e.target.value } : without(c, "cycleStart")))} />
          )}
        </Field>
        <div className="cat-wide">
          <Check label="Count a season's first day in the season before, while that one has room" checked={catalog.startDayCarryback}
            onChange={(startDayCarryback) => change((c) => ({ ...c, startDayCarryback }))} />
        </div>
      </div>
    </section>
  );
}

export function CatalogGroups({ kind, catalog, change, problems }: { kind: CatalogKind; catalog: Catalog; change: Change; problems: Record<string, Problem[]> }) {
  const [name, setName] = useState("");
  const [refused, setRefused] = useState("");
  const add = () => {
    const label = name.trim();
    if (!label) return;
    change((c) => ({ ...c, groups: [...c.groups, { key: newKey(label, c.groups.map((g) => g.key)), label }] }));
    setName(""); setRefused("");
  };
  const remove = (key: string) => {
    const r = deleteGroup(catalog, key, kind.name);
    if ("error" in r) return setRefused(r.error);
    setRefused("");
    change(() => r.catalog);
  };
  return (
    <section className="panel cat-panel" aria-labelledby={`${kind.id}cat-groups`}>
      <h3 id={`${kind.id}cat-groups`}>Groups</h3>
      <p className="muted small">The headings items are listed under.</p>
      <ul className="cat-list">
        {catalog.groups.map((g, i) => (
          <li key={g.key} className="cat-groupline">
            <input type="text" aria-label={`Group ${i + 1} name`} aria-invalid={problems[g.key] ? true : undefined} maxLength={60} value={g.label}
              onChange={(e) => change((c) => ({ ...c, groups: c.groups.map((x) => (x.key === g.key ? { ...x, label: e.target.value } : x)) }))} />
            <button type="button" className="btn btn-quiet" aria-label={`Delete the group ${g.label}`} onClick={() => remove(g.key)}>Delete</button>
            <Errors errors={(problems[g.key] || []).map((p) => p.text)} />
          </li>
        ))}
      </ul>
      {refused && <p className="notice error" role="alert">{refused}</p>}
      {catalog.groups.length < 20 && (
        <div className="cat-groupline">
          <input type="text" aria-label="New group name" placeholder="New group name" maxLength={60} value={name} onChange={(e) => setName(e.target.value)}
            onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); add(); } }} />
          <button type="button" className="btn btn-quiet" disabled={!name.trim()} onClick={add}>Add group</button>
        </div>
      )}
    </section>
  );
}
