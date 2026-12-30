"use client";
// The admin panel's Redemption items tab: the store's catalog editor over the redemption inventory, without prices, plus a button that
// copies one store item in. The copy reads the store's saved items through the Store tab's own route, in the browser; the redemption side
// of the server never reads them.
import { useState } from "react";
import { CatalogEditor, type EditorTools } from "../store/CatalogEditor";
import { copyItem } from "../store/catalogEdit";
import type { CatalogKind } from "../store/catalogKind";
import { listedItems } from "@/lib/store/catalogDoc/lookup";
import type { Catalog } from "@/lib/store/catalogDoc/types";
import { DEFAULT_REDEMPTION_CATALOG, parseInventory, REDEMPTION_PREFIX } from "@/lib/redemptions/inventory";
import { DEV_STEP_KEY, MINI_OR_BULK_KEY } from "@/lib/redemptions/specials";

export const REDEMPTION_KIND: CatalogKind = {
  id: "r", api: "redemptions/catalog", builtIn: DEFAULT_REDEMPTION_CATALOG, prefix: REDEMPTION_PREFIX, parse: parseInventory, sold: false,
  keepsShape: (key) => key === DEV_STEP_KEY || key === MINI_OR_BULK_KEY,
  title: "Redemption items", name: "redemption inventory",
  intro: "What redemption events can grant, with their own limits and rating caps (none until you add them). Separate from the store: changing one never changes the other. Changes take effect when you save.",
  link: ["admin/redemptions", "Open the redemption queue"],
};

export function RedemptionItems({ slug, onDirty }: { slug: string; onDirty: (dirty: boolean) => void }) {
  const tools: EditorTools = (p) => <CopyFromStore slug={slug} {...p} />;
  return <CatalogEditor slug={slug} onDirty={onDirty} kind={REDEMPTION_KIND} tools={tools} />;
}

function CopyFromStore({ slug, draft, saved, change, show, say }: { slug: string } & Parameters<EditorTools>[0]) {
  const [store, setStore] = useState<Catalog | null>(null);
  const [pick, setPick] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const start = async () => {
    setBusy(true); setError("");
    const res = await fetch(`/api/leagues/${encodeURIComponent(slug)}/store/catalog`, { cache: "no-store" }).catch(() => null);
    const body = (await res?.json().catch(() => null)) as { ok?: boolean; catalog?: Catalog; error?: string } | null;
    setBusy(false);
    if (body?.ok && body.catalog) { setStore(body.catalog); setPick(""); }
    else setError(body?.error || "Couldn't read the store's items.");
  };

  const copy = () => {
    const made = store && copyItem(draft, store, pick, REDEMPTION_PREFIX, saved);
    if (!made) return;
    const label = made.catalog.items.find((i) => i.key === made.key)!.label;
    change(() => made.catalog);
    say(`${label} copied from the store. Save to keep it.`);
    setStore(null);
    show(made.key);
  };

  return (
    <div className="panel cat-panel">
      {!store ? (
        <button type="button" className="btn btn-quiet" disabled={busy} onClick={() => void start()}>{busy ? "Reading the store…" : "Copy an item from the store"}</button>
      ) : (
        <div className="cat-tools">
          <label>Store item{" "}
            <select value={pick} onChange={(e) => setPick(e.target.value)}>
              <option value="">Pick one</option>
              {listedItems(store).map((i) => <option key={i.key} value={i.key}>{i.label}</option>)}
            </select>
          </label>
          <button type="button" className="btn btn-primary" disabled={!pick} onClick={copy}>Copy</button>
          <button type="button" className="btn btn-quiet" onClick={() => setStore(null)}>Cancel</button>
        </div>
      )}
      <p className="hint small">A copy is its own item: later changes in the store don&apos;t reach it.</p>
      {error && <p className="notice error" role="alert">{error}</p>}
    </div>
  );
}
