"use client";
// The admin panel's catalog editor: the Store tab, and (with another `kind`) the Redemption items tab. Loads the league's document, edits a
// copy and saves it whole with the version it was loaded at. Anything that goes wrong stays inside its tab. The admin panel keeps it mounted
// while another tab is open, so unsaved changes stay; leaving the page with some asks first.
import Link from "next/link";
import { Component, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { Catalog } from "@/lib/store/catalogDoc/types";
import { toast } from "../Toaster";
import { CatalogItems, type Change } from "./CatalogItems";
import { CatalogGroups, CatalogLimits, CatalogSettings } from "./CatalogRules";
import { STORE_KIND, type CatalogKind } from "./catalogKind";
import { addedKeys, forSaving, placeProblems, resetToBuiltIn, stable, tidy } from "./catalogEdit";

/** `saved`: what the server holds (null: a stored document it can't read). `stored` false: nothing saved yet, it is the built-in store. */
type Doc = { saved: Catalog | null; draft: Catalog; version: number; stored: boolean };
type State =
  | { at: "loading" }
  | { at: "failed"; error: string }
  | { at: "broken"; error: string; errors: string[]; version: number }
  | ({ at: "ready" } & Doc);
type Failure = { code: string; error: string; errors: string[] };
type Reply = { status: number; ok?: boolean; code?: string; error?: string; errors?: string[]; catalog?: Catalog; version?: number; saved?: boolean; /** What the save changed on its own (a bought item was kept). */ note?: string };

/** What a kind adds above the items (the redemption inventory's "Copy an item from the store"). */
export type EditorTools = (tools: { draft: Catalog; saved: Catalog | null; change: Change; show: (key: string) => void; say: (text: string) => void }) => ReactNode;

/** Unsaved changes by document and league, so going Back to the page doesn't lose them. */
const kept = new Map<string, Doc>();
const dirtyDoc = (d: Doc) => !d.saved || stable(d.saved) !== stable(d.draft);
const NONE: Failure = { code: "", error: "", errors: [] };

async function call(api: string, slug: string, init?: RequestInit): Promise<Reply> {
  const res = await fetch(`/api/leagues/${encodeURIComponent(slug)}/${api}`, { cache: "no-store", ...init }).catch(() => null);
  if (!res) return { status: 0, error: "Couldn't reach the server." };
  const body = (await res.json().catch(() => null)) as Omit<Reply, "status"> | null;
  return { status: res.status, ...(body || { error: "Something went wrong. Try again shortly." }) };
}

type EditorProps = { slug: string; onDirty: (dirty: boolean) => void; kind?: CatalogKind; tools?: EditorTools };

function Editor({ slug, onDirty, kind = STORE_KIND, tools }: EditorProps) {
  const { name, builtIn: base } = kind, keptAs = `${kind.id}:${slug}`;
  const [state, setState] = useState<State>({ at: "loading" });
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<Failure>(NONE);
  const [tried, setTried] = useState(false); // a save was refused as invalid: problems are now checked as you type
  const [note, setNote] = useState("");
  const [said, say] = useState("");
  const [open, setOpen] = useState<Set<string>>(new Set());
  const list = useRef<HTMLDivElement>(null);

  const load = useCallback(async () => {
    kept.delete(keptAs);
    setState({ at: "loading" }); setFailure(NONE); setTried(false); setNote("");
    const r = await call(kind.api, slug);
    if (r.ok && r.catalog) setState({ at: "ready", saved: r.catalog, draft: r.catalog, version: r.version ?? 0, stored: Boolean(r.saved) });
    else if (r.version != null && r.errors) setState({ at: "broken", error: r.error || "", errors: r.errors, version: r.version });
    else setState({ at: "failed", error: r.error || `Couldn't load the ${name}.` });
  }, [slug, keptAs, kind.api, name]);

  useEffect(() => {
    const old = kept.get(keptAs);
    if (old) { setState({ at: "ready", ...old }); setNote("Your unsaved changes are still here."); return; }
    void load();
  }, [keptAs, load]);

  const doc = state.at === "ready" ? state : null;
  const dirty = doc ? dirtyDoc(doc) : false;

  useEffect(() => {
    onDirty(dirty);
    if (state.at !== "ready") return;
    const { saved, draft, version, stored } = state;
    if (dirty) kept.set(keptAs, { saved, draft, version, stored });
    else kept.delete(keptAs);
  }, [dirty, state, keptAs, onDirty]);

  // closing or reloading the tab, and following a link inside the site
  useEffect(() => {
    if (!dirty) return;
    const unload = (e: BeforeUnloadEvent) => { e.preventDefault(); e.returnValue = ""; };
    const click = (e: MouseEvent) => {
      if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
      const a = (e.target as Element | null)?.closest?.("a[href]") as HTMLAnchorElement | null;
      if (!a || (a.target && a.target !== "_self") || a.origin !== window.location.origin || (a.pathname === window.location.pathname && a.hash)) return;
      if (confirm(`The ${name} has unsaved changes. Leave without saving them?`)) { kept.delete(keptAs); return; }
      e.preventDefault(); e.stopPropagation();
    };
    window.addEventListener("beforeunload", unload);
    window.addEventListener("click", click, true);
    return () => { window.removeEventListener("beforeunload", unload); window.removeEventListener("click", click, true); };
  }, [dirty, keptAs, name]);

  const change: Change = useCallback((next) => {
    setState((s) => (s.at === "ready" ? { ...s, draft: next(s.draft) } : s));
    setNote("");
    // a conflict stays up until reload; anything else was about the document before this change
    setFailure((f) => (f.code === "conflict" || f === NONE ? f : NONE));
  }, []);
  const toggle = useCallback((id: string) => setOpen((o) => { const n = new Set(o); if (!n.delete(id)) n.add(id); return n; }), []);

  const draft = doc?.draft;
  const live = useMemo(() => {
    if (!tried || !draft) return [];
    const p = kind.parse(forSaving(draft));
    return p.ok ? [] : p.errors;
  }, [tried, draft, kind]);
  const errors = live.length ? live : failure.errors;
  const placed = useMemo(() => placeProblems(errors, draft ?? base), [errors, draft, base]);

  /** A refused document: every problem listed, and the entries they are about opened. */
  const refuse = (catalog: Catalog, found: string[]) => {
    const p = placeProblems(found, catalog);
    setOpen((o) => new Set([...o, ...Object.keys(p.items), ...Object.keys(p.limits).map((id) => `limit:${id}`)]));
    setTried(true);
    setFailure({ code: "invalid", error: "", errors: found });
    requestAnimationFrame(() => { list.current?.scrollIntoView({ block: "start" }); list.current?.focus({ preventScroll: true }); });
  };

  const save = async () => {
    if (!doc) return;
    setNote(""); say(""); setFailure(NONE);
    const catalog = forSaving(doc.draft);
    const local = kind.parse(catalog);
    if (!local.ok) return refuse(doc.draft, local.errors);
    setBusy(true);
    const r = await call(kind.api, slug, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ catalog, version: doc.version, added: addedKeys(catalog, doc.saved, kind.prefix) }) });
    setBusy(false);
    if (r.ok && r.catalog) {
      kept.delete(keptAs);
      setState({ at: "ready", saved: r.catalog, draft: r.catalog, version: r.version ?? doc.version + 1, stored: true });
      setTried(false); setNote(r.note ? `Saved. ${r.note}` : "Saved."); say(r.note ?? ""); toast(`${kind.title} saved`);
      return;
    }
    if (r.code === "invalid" && r.errors?.length) return refuse(doc.draft, r.errors);
    setFailure({
      code: r.code || "",
      error: r.code === "conflict" ? `Someone else saved the ${name} since you opened it. Reload, then make your changes again.`
        : r.status === 0 ? "Couldn't reach the server. Your changes are still here." : r.error || "That didn't save.",
      errors: [],
    });
  };

  const reset = () => {
    if (!doc || !confirm(`Replace everything here with the built-in ${name}? Items, limits, groups and settings all go back. Items you added are moved to Deleted, so members who hold one can still use it. Nothing changes until you save.`)) return;
    const next = resetToBuiltIn(doc.draft, doc.saved, base, kind.prefix);
    change(() => next);
    setTried(false); setNote(doc.saved && stable(doc.saved) === stable(next) ? `This is already the built-in ${name}.` : `The built-in ${name} is loaded. Save to use it.`);
  };
  const show = (key: string) => {
    if (!open.has(key)) toggle(key);
    requestAnimationFrame(() => document.getElementById(`${kind.id}cat-item-${key}`)?.scrollIntoView({ block: "start" }));
  };

  return (
    <div className="cat">
      <section className="panel cat-panel">
        <h3>{kind.title}</h3>
        <p className="muted small">{kind.intro}</p>
        <p><Link className="btn btn-quiet" href={`/l/${slug}/${kind.link[0]}`}>{kind.link[1]}</Link></p>
        {doc && !doc.stored && <p className="hint small">Nothing has been saved yet: this is the built-in {name}.</p>}
      </section>

      {state.at === "loading" && <p className="muted" role="status">Loading the {name}…</p>}
      {state.at === "failed" && (
        <div className="notice error" role="alert">
          <p>{state.error}</p>
          <button type="button" className="btn btn-quiet" onClick={() => void load()}>Try again</button>
        </div>
      )}
      {state.at === "broken" && (
        <div className="notice error" role="alert">
          <p>{state.error} The saved settings have problems, so the {name} can&apos;t be edited as it is.</p>
          <ul>{state.errors.map((e, i) => <li key={i}>{e}</li>)}</ul>
          <p>You can start over from the built-in {name}. Saving replaces the broken settings.</p>
          <div className="cat-tools">
            <button type="button" className="btn btn-quiet" onClick={() => setState({ at: "ready", saved: null, draft: base, version: state.version, stored: true })}>Start from the built-in {name}</button>
            <button type="button" className="btn btn-quiet" onClick={() => void load()}>Try again</button>
          </div>
        </div>
      )}

      {doc && (
        <>
          {errors.length > 0 && (
            <div ref={list} tabIndex={-1} className="notice error cat-problems" role="alert">
              <p><strong>Not saved. Fix {errors.length === 1 ? "this" : `these ${errors.length} things`}:</strong></p>
              <ul>{errors.map((e, i) => <li key={`${i}-${e}`}>{tidy(e)}</li>)}</ul>
            </div>
          )}
          <fieldset className="cat-all" disabled={busy}>
            {tools?.({ draft: doc.draft, saved: doc.saved, change, show, say })}
            <CatalogItems kind={kind} catalog={doc.draft} saved={doc.saved} change={change} open={open} toggle={toggle} problems={placed.items} said={said} say={say} />
            <CatalogLimits kind={kind} catalog={doc.draft} change={change} open={open} toggle={toggle} problems={placed.limits} />
            <CatalogSettings kind={kind} catalog={doc.draft} change={change} problems={placed} />
            <CatalogGroups kind={kind} catalog={doc.draft} change={change} problems={placed.groups} />
            <p><button type="button" className="btn btn-quiet" onClick={reset}>Reset to the built-in {name}</button></p>
          </fieldset>

          <div className="cat-bar">
            <p role="status" className={failure.error || errors.length ? "cat-bar-text cat-bar-bad" : "cat-bar-text"}>
              {failure.error || (errors.length ? `Not saved: ${errors.length === 1 ? "1 problem" : `${errors.length} problems`} listed above.` : note || (dirty ? "Unsaved changes." : "No unsaved changes."))}
            </p>
            <div className="cat-tools">
              {failure.code === "conflict" && <button type="button" className="btn btn-quiet" onClick={() => { if (confirm(`Reload the saved ${name}? Your unsaved changes will be lost.`)) void load(); }}>Reload</button>}
              {dirty && doc.saved && failure.code !== "conflict" && (
                <button type="button" className="btn btn-quiet" disabled={busy}
                  onClick={() => { if (confirm("Throw away your unsaved changes?")) { change(() => doc.saved!); setTried(false); setFailure(NONE); } }}>Discard</button>
              )}
              <button type="button" className="btn btn-primary" disabled={busy || !dirty} onClick={() => void save()}>{busy ? "Saving…" : "Save"}</button>
            </div>
          </div>
        </>
      )}
    </div>
  );
}

/** A crash in the editor stays in this tab. */
class Boundary extends Component<{ title: string; children: ReactNode }, { broke: boolean }> {
  state = { broke: false };
  static getDerivedStateFromError() { return { broke: true }; }
  componentDidCatch(error: unknown) { console.error(`${this.props.title} tab`, error); }
  render() {
    return this.state.broke ? <div className="notice error" role="alert"><p>The {this.props.title} tab ran into a problem. Reload the page to try again.</p></div> : this.props.children;
  }
}

export function CatalogEditor(props: EditorProps) {
  return <Boundary title={(props.kind ?? STORE_KIND).title}><Editor {...props} /></Boundary>;
}
