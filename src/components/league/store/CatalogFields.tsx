"use client";
// The Store tab's form pieces: a labelled box with its hint and problem, a whole-number box and a set of tick boxes.
import { useId, type ReactNode } from "react";
import type { Problem } from "./catalogEdit";

export const errorsOf = (problems: Problem[] | undefined, field: string): string[] => (problems || []).filter((p) => p.field === field).map((p) => p.text);

export function Errors({ errors, id }: { errors: string[]; id?: string }) {
  if (!errors.length) return null;
  return <div id={id} className="cat-err">{errors.map((e, i) => <p key={i}>{e}</p>)}</div>;
}

type Aria = { id: string; "aria-describedby"?: string; "aria-invalid"?: true };

/** A label over its control, with a hint and the field's problems under it. */
export function Field({ label, hint, errors = [], wide, children }: { label: string; hint?: ReactNode; errors?: string[]; wide?: boolean; children: (aria: Aria) => ReactNode }) {
  const id = useId();
  const describedby = [hint ? `${id}h` : "", errors.length ? `${id}e` : ""].filter(Boolean).join(" ");
  return (
    <div className={wide ? "cat-f cat-wide" : "cat-f"}>
      <label htmlFor={id}>{label}</label>
      {children({ id, ...(describedby ? { "aria-describedby": describedby } : {}), ...(errors.length ? { "aria-invalid": true as const } : {}) })}
      {hint && <p id={`${id}h`} className="hint small">{hint}</p>}
      <Errors errors={errors} id={`${id}e`} />
    </div>
  );
}

/** A whole number. An empty box is NaN, which the check refuses by name. */
export function NumberInput({ value, onChange, ...rest }: { value: number; onChange: (n: number) => void; min?: number; max?: number } & Partial<Aria> & { "aria-label"?: string }) {
  return <input type="number" step={1} value={Number.isNaN(value) ? "" : value} onChange={(e) => onChange(e.target.value === "" ? NaN : Number(e.target.value))} {...rest} />;
}

export function Check({ label, checked, onChange }: { label: ReactNode; checked: boolean; onChange: (on: boolean) => void }) {
  return <label className="rd-check"><input type="checkbox" checked={checked} onChange={(e) => onChange(e.target.checked)} /> <span>{label}</span></label>;
}

/** Tick boxes for a list of codes. What comes back is in the options' order. `fold`: closed behind a line naming what is ticked. */
export function Picks({ legend, options, value, onChange, errors = [], fold, hint, children }: {
  legend: string; options: { value: string; label: string }[]; value: string[]; onChange: (v: string[]) => void; errors?: string[]; fold?: boolean; hint?: ReactNode; children?: ReactNode;
}) {
  const toggle = (v: string, on: boolean) => onChange(options.map((o) => o.value).filter((x) => (x === v ? on : value.includes(x))));
  const grid = (
    <>
      {children}
      <div className="cat-picks">
        {options.map((o) => <Check key={o.value} label={o.label} checked={value.includes(o.value)} onChange={(on) => toggle(o.value, on)} />)}
      </div>
    </>
  );
  const named = options.filter((o) => value.includes(o.value)).map((o) => o.label.replace(/ \([A-Z]+\)$/, ""));
  return (
    <fieldset className="cat-set cat-wide">
      <legend>{legend}</legend>
      {hint && <p className="hint small">{hint}</p>}
      {fold ? (
        <details className="cat-fold">
          <summary>{named.length === 0 ? "None picked" : named.length <= 4 ? named.join(", ") : `${named.slice(0, 3).join(", ")} and ${named.length - 3} more`} <span className="muted small">(change)</span></summary>
          {grid}
        </details>
      ) : grid}
      <Errors errors={errors} />
    </fieldset>
  );
}

/** One number per season, season 1 first. */
export function SeasonList({ values, onChange, min, max, most, noun }: { values: number[]; onChange: (v: number[]) => void; min: number; max: number; most: number; noun: string }) {
  return (
    <div className="cat-seasons">
      {values.map((n, i) => (
        <label key={i} className="cat-season">Season {i + 1}
          <NumberInput value={n} min={min} max={max} onChange={(x) => onChange(values.map((v, j) => (j === i ? x : v)))} />
        </label>
      ))}
      <div className="cat-tools">
        {values.length < most && <button type="button" className="btn btn-quiet" onClick={() => onChange([...values, values[values.length - 1] ?? min])}>Add season {values.length + 1}</button>}
        {values.length > 1 && <button type="button" className="btn btn-quiet" onClick={() => onChange(values.slice(0, -1))}>Remove season {values.length}</button>}
      </div>
      <p className="hint small">Later seasons keep season {values.length}&apos;s {noun}.</p>
    </div>
  );
}
