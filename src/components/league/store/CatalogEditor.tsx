"use client";
// The admin panel's Store tab: loads the league's catalog from /api/leagues/<slug>/store/catalog, edits a copy and saves it whole with
// the version it was loaded at. Anything that goes wrong stays inside this tab. The admin panel keeps it mounted while another tab is
// open, so unsaved changes stay; leaving the page with some asks first.
import Link from "next/link";
import { Component, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { DEFAULT_CATALOG } from "@/lib/store/catalogDoc/defaults";
import { parseCatalog } from "@/lib/store/catalogDoc/parse";
import type { Catalog } from "@/lib/store/catalogDoc/types";
import { toast } from "../Toaster";
import { CatalogItems, type Change } from "./CatalogItems";
import { CatalogGroups, CatalogLimits, CatalogSettings } from "./CatalogRules";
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

/** Unsaved changes by league, so going Back to the page doesn't lose them. */
const kept = new Map<string, Doc>();
const dirtyDoc = (d: Doc) => !d.saved || stable(d.saved) !== stable(d.draft);
const NONE: Failure = { code: "", error: "", errors: [] };

async function call(slug: string, init?: RequestInit): Promise<Reply> {
  const res = await fetch(`/api/leagues/${encodeURIComponent(slug)}/store/catalog`, { cache: "no-store", ...init }).catch(() => null);
  if (!res) return { status: 0, error: "Couldn't reach the server." };
  const body = (await res.json().catch(() => null)) as Omit<Reply, "status"> | null;
  return { status: res.status, ...(body || { error: "Something went wrong. Try again shortly." }) };
}

function Editor({ slug, onDirty }: { slug: string; onDirty: (dirty: boolean) => void }) {
  const [state, setState] = useState<State>({ at: "loading" });
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<Failure>(NONE);
  const [tried, setTried] = useState(false); // a save was refused as invalid: problems are now checked as you type
  const [note, setNote] = useState("");
  const [said, say] = useState("");
  const [open, setOpen] = useState<Set<string>>(new Set());
  const list = useRef<HTMLDivElement>(null);

  const load = useCallback(async () => {
    kept.delete(slug);
    setState({ at: "loading" }); setFailure(NONE); setTried(false); setNote("");
    const r = await call(slug);
    if (r.ok && r.catalog) setState({ at: "ready", saved: r.catalog, draft: r.catalog, version: r.version ?? 0, stored: Boolean(r.saved) });
    else if (r.version != null && r.errors) setState({ at: "broken", error: r.error || "", errors: r.errors, version: r.version });
    else setState({ at: "failed", error: r.error || "Couldn't load the store's settings." });
  }, [slug]);

  useEffect(() => {
    const old = kept.get(slug);
    if (old) { setState({ at: "ready", ...old }); setNote("Your unsaved changes are still here."); return; }
    void load();
  }, [slug, load]);

  const doc = state.at === "ready" ? state : null;
  const dirty = doc ? dirtyDoc(doc) : false;

  useEffect(() => {
    onDirty(dirty);
    if (state.at !== "ready") return;
    const { saved, draft, version, stored } = state;
    if (dirty) kept.set(slug, { saved, draft, version, stored });
    else kept.delete(slug);
  }, [dirty, state, slug, onDirty]);

  // closing or reloading the tab, and following a link inside the site
  useEffect(() => {
    if (!dirty) return;
    const unload = (e: BeforeUnloadEvent) => { e.preventDefault(); e.returnValue = ""; };
    const click = (e: MouseEvent) => {
      if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
      const a = (e.target as Element | null)?.closest?.("a[href]") as HTMLAnchorElement | null;
      if (!a || (a.target && a.target !== "_self") || a.origin !== window.location.origin || (a.pathname === window.location.pathname && a.hash)) return;
      if (confirm("The store has unsaved changes. Leave without saving them?")) { kept.delete(slug); return; }
      e.preventDefault(); e.stopPropagation();
    };
    window.addEventListener("beforeunload", unload);
    window.addEventListener("click", click, true);
    return () => { window.removeEventListener("beforeunload", unload); window.removeEventListener("click", click, true); };
  }, [dirty, slug]);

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
    const p = parseCatalog(forSaving(draft));
    return p.ok ? [] : p.errors;
  }, [tried, draft]);
  const errors = live.length ? live : failure.errors;
  const placed = useMemo(() => placeProblems(errors, draft ?? DEFAULT_CATALOG), [errors, draft]);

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
    const local = parseCatalog(catalog);
    if (!local.ok) return refuse(doc.draft, local.errors);
    setBusy(true);
    const r = await call(slug, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ catalog, version: doc.version, added: addedKeys(catalog, doc.saved) }) });
    setBusy(false);
    if (r.ok && r.catalog) {
      kept.delete(slug);
      setState({ at: "ready", saved: r.catalog, draft: r.catalog, version: r.version ?? doc.version + 1, stored: true });
      setTried(false); setNote(r.note ? `Saved. ${r.note}` : "Saved."); say(r.note ?? ""); toast("Store saved");
      return;
    }
    if (r.code === "invalid" && r.errors?.length) return refuse(doc.draft, r.errors);
    setFailure({
      code: r.code || "",
      error: r.code === "conflict" ? "Someone else saved the store since you opened it. Reload, then make your changes again."
        : r.status === 0 ? "Couldn't reach the server. Your changes are still here." : r.error || "That didn't save.",
      errors: [],
    });
  };

  const builtIn = () => {
    if (!doc || !confirm("Replace everything here with the built-in store? Items, limits, groups and settings all go back. Items you added are moved to Deleted, so members who hold one can still use it. Nothing changes until you save.")) return;
    const next = resetToBuiltIn(doc.draft, doc.saved);
    change(() => next);
    setTried(false); setNote(doc.saved && stable(doc.saved) === stable(next) ? "This is already the built-in store." : "The built-in store is loaded. Save to use it.");
  };

  return (
    <div className="cat">
      <section className="panel cat-panel">
        <h3>Store</h3>
        <p className="muted small">The items, prices and rules of the store, for the site and Discord. Changes take effect when you save.</p>
        <p><Link className="btn btn-quiet" href={`/l/${slug}/admin/store`}>Open the store queue</Link></p>
        {doc && !doc.stored && <p className="hint small">Nothing has been saved yet: this is the built-in store.</p>}
      </section>

      {state.at === "loading" && <p className="muted" role="status">Loading the store&apos;s settings…</p>}
      {state.at === "failed" && (
        <div className="notice error" role="alert">
          <p>{state.error}</p>
          <button type="button" className="btn btn-quiet" onClick={() => void load()}>Try again</button>
        </div>
      )}
      {state.at === "broken" && (
        <div className="notice error" role="alert">
          <p>{state.error} The saved settings have problems, so the store can&apos;t be edited as it is.</p>
          <ul>{state.errors.map((e, i) => <li key={i}>{e}</li>)}</ul>
          <p>You can start over from the built-in store. Saving replaces the broken settings.</p>
          <div className="cat-tools">
            <button type="button" className="btn btn-quiet" onClick={() => setState({ at: "ready", saved: null, draft: DEFAULT_CATALOG, version: state.version, stored: true })}>Start from the built-in store</button>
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
            <CatalogItems catalog={doc.draft} saved={doc.saved} change={change} open={open} toggle={toggle} problems={placed.items} said={said} say={say} />
            <CatalogLimits catalog={doc.draft} change={change} open={open} toggle={toggle} problems={placed.limits} />
            <CatalogSettings catalog={doc.draft} change={change} problems={placed} />
            <CatalogGroups catalog={doc.draft} change={change} problems={placed.groups} />
            <p><button type="button" className="btn btn-quiet" onClick={builtIn}>Reset to the built-in store</button></p>
          </fieldset>

          <div className="cat-bar">
            <p role="status" className={failure.error || errors.length ? "cat-bar-text cat-bar-bad" : "cat-bar-text"}>
              {failure.error || (errors.length ? `Not saved: ${errors.length === 1 ? "1 problem" : `${errors.length} problems`} listed above.` : note || (dirty ? "Unsaved changes." : "No unsaved changes."))}
            </p>
            <div className="cat-tools">
              {failure.code === "conflict" && <button type="button" className="btn btn-quiet" onClick={() => { if (confirm("Reload the saved store? Your unsaved changes will be lost.")) void load(); }}>Reload</button>}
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
class Boundary extends Component<{ children: ReactNode }, { broke: boolean }> {
  state = { broke: false };
  static getDerivedStateFromError() { return { broke: true }; }
  componentDidCatch(error: unknown) { console.error("store tab", error); }
  render() {
    return this.state.broke ? <div className="notice error" role="alert"><p>The Store tab ran into a problem. Reload the page to try again.</p></div> : this.props.children;
  }
}

export function CatalogEditor(props: { slug: string; onDirty: (dirty: boolean) => void }) {
  return <Boundary><Editor {...props} /></Boundary>;
}
