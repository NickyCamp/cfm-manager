"use client";
// Card builder (Nick's requests, 2026-11-13): the player page's card, plus, for whoever can edit
// this card (team owner or commissioner): switches for each built-in layer, fonts for the name and
// the overall/position (colors never change: white, gold at 99), an uploaded custom border, and what
// the back lists (CardBackPicker).
// Changes preview live on the card and are saved for everyone (site and Discord). Default: everything
// on, Nick's dev-trait borders, the rating art.

import { useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { PlayerCard, type PlayerCardProps } from "./PlayerCard";
import { toast } from "./Toaster";
import { CardBackPicker } from "./CardBackPicker";
import { CARD_FONTS, CARD_LAYERS, DEFAULT_LAYOUT, STOCK_FRAMES, artSize, frameTurned, isDefaultLayout, normalizeLayout, stockFramePath, type CardLayout } from "@/lib/league/cardLayout";

/** One border choice's picture, shaped like the card (tall border art is turned on a horizontal card, never stretched). */
function Thumb({ src, turn, lazy }: { src: string; turn: boolean; lazy?: boolean }) {
  // eslint-disable-next-line @next/next/no-img-element
  return <i className={`cb-thumb${turn ? " turn" : ""}`}><img src={src} alt="" loading={lazy ? "lazy" : undefined} /></i>;
}

/** An uploaded border drawn at the card's size (width × height), turned a quarter when its shape differs from the card's. */
export function fitBorder(ctx: CanvasRenderingContext2D, img: HTMLImageElement, width: number, height: number) {
  if ((img.naturalWidth > img.naturalHeight) === (width > height)) { ctx.drawImage(img, 0, 0, width, height); return; }
  ctx.translate(width, 0);
  ctx.rotate(Math.PI / 2);
  ctx.drawImage(img, 0, 0, height, width);
}

export function CardBuilder({ card, slug, playerId, canEdit }: { card: PlayerCardProps; slug: string; playerId: number; canEdit: boolean }) {
  const router = useRouter();
  const saved = card.layout ?? DEFAULT_LAYOUT;
  const [layout, setLayout] = useState<CardLayout>(saved);
  const [frame, setFrame] = useState<{ url: string; blob: Blob } | null>(null); // new border picked, not saved yet
  const [dropFrame, setDropFrame] = useState(false);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [backEdits, setBackEdits] = useState(0); // each change to the back turns the preview over to it
  const fileRef = useRef<HTMLInputElement>(null);
  const dirty = JSON.stringify(layout) !== JSON.stringify(saved) || !!frame || dropFrame;
  const set = (patch: Partial<CardLayout>) => setLayout((l) => ({ ...l, ...patch }));
  const frameArt = dropFrame ? undefined : frame?.url ?? card.frameArt;
  const size = artSize(layout.horizontal);

  const pickFrame = (f: File | undefined) => {
    if (!f) return;
    if (f.type !== "image/png") { toast("Borders need to be a PNG with a see-through middle.", "error"); return; }
    const img = new Image();
    img.onload = () => {
      // Fit the card's shape so it lines up edge to edge, like the built-in frames.
      const wide = layout.horizontal;
      const c = document.createElement("canvas"); c.width = size.width; c.height = size.height;
      fitBorder(c.getContext("2d")!, img, size.width, size.height);
      c.toBlob((b) => {
        if (!b) { toast("Couldn't read that image.", "error"); return; }
        setFrame({ url: URL.createObjectURL(b), blob: b }); setDropFrame(false);
        set({ customFrame: true, stockFrame: "", frame: true, frameWide: wide });
      }, "image/png");
    };
    img.onerror = () => toast("Couldn't open that image.", "error");
    img.src = URL.createObjectURL(f);
  };

  const save = async (next: CardLayout, reset = false) => {
    setBusy(true);
    const fail = (m: string) => { setBusy(false); toast(m, "error"); };
    if (frame && !reset) {
      const body = new FormData();
      body.append("file", new File([frame.blob], "frame.png", { type: "image/png" }));
      body.append("inset", String(next.frameInset));
      const r = await fetch(`/api/leagues/${slug}/card-art/${playerId}/frame`, { method: "POST", body }).catch(() => null);
      if (!r?.ok) return fail((await r?.json().catch(() => ({})))?.error || "Couldn't upload the border.");
    }
    if ((dropFrame || reset) && card.frameArt) {
      const r = await fetch(`/api/leagues/${slug}/card-art/${playerId}/frame`, { method: "DELETE" }).catch(() => null);
      if (!r?.ok) return fail((await r?.json().catch(() => ({})))?.error || "Couldn't remove the border.");
    }
    const sent = reset ? DEFAULT_LAYOUT : { ...next, customFrame: !!(frame || (card.frameArt && !dropFrame)) && next.customFrame };
    const res = await fetch(`/api/leagues/${slug}/card-art/${playerId}/layout`, {
      method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ layout: sent }),
    }).catch(() => null);
    if (!res?.ok) return fail((await res?.json().catch(() => ({})))?.error || "Couldn't save. Try again.");
    setBusy(false); setOpen(false); setFrame(null); setDropFrame(false);
    setLayout(normalizeLayout(sent)); // what's now saved (after a reset the preview would otherwise keep the old card)
    toast("Card saved");
    router.refresh();
  };
  const cancel = () => { setLayout(saved); setFrame(null); setDropFrame(false); setOpen(false); };

  return (
    <>
      <PlayerCard {...card} layout={layout} frameArt={frameArt} showBack={backEdits} />
      {canEdit && !open && <button type="button" className="pcard-flip" onClick={() => setOpen(true)}>Customize card</button>}
      {canEdit && open && (
        <div className="card-builder">
          <p className="muted small">Build this card your way. Everyone sees it, on the site and in Discord.</p>

          <h4 className="cb-h">Card shape</h4>
          <div className="cb-presets">
            {([["Tall", false], ["Horizontal", true]] as const).map(([label, h]) => (
              <button type="button" key={label} className={`chip ${layout.horizontal === h ? "on" : ""}`} aria-pressed={layout.horizontal === h} onClick={() => set({ horizontal: h })}>{label}</button>
            ))}
          </div>
          {layout.horizontal && <p className="muted small">The art is cropped to fit. Save the card, then use Change card art to add a wide picture.</p>}

          <h4 className="cb-h">Show on the card</h4>
          <div className="cb-presets">
            <button type="button" className="chip" onClick={() => set(Object.fromEntries(CARD_LAYERS.map((l) => [l.key, true])))}>Everything</button>
            <button type="button" className="chip" onClick={() => set(Object.fromEntries(CARD_LAYERS.map((l) => [l.key, false])))}>Art only</button>
          </div>
          <ul className="cb-list">
            {CARD_LAYERS.map((l) => (
              <li key={l.key}>
                <label className="cb-row">
                  <input type="checkbox" checked={layout[l.key]} onChange={(e) => set({ [l.key]: e.target.checked })} />
                  <span className="cb-switch" aria-hidden />
                  <span><b>{l.label}</b><span className="muted small">{l.hint}</span></span>
                </label>
              </li>
            ))}
          </ul>

          <h4 className="cb-h">Border</h4>
          <input ref={fileRef} type="file" accept="image/png" hidden onChange={(e) => { pickFrame(e.target.files?.[0]); e.target.value = ""; }} />
          <div className={`cb-frames${layout.horizontal ? " wide" : ""}`}>
            {/* Default: the dev-trait frame (Normal bronze … X-Factor ruby) */}
            <button type="button" className={`cb-frame ${!layout.stockFrame && !(layout.customFrame && frameArt) ? "on" : ""}`} title="Default border for this dev trait"
              onClick={() => { if (card.frameArt || frame) { setFrame(null); setDropFrame(true); } set({ stockFrame: "", customFrame: false }); }}>
              <Thumb src={`/frames/${["bronze", "silver", "gold", "xf"][card.dev] ?? "bronze"}.webp`} turn={layout.horizontal} /><span>Default</span>
            </button>
            {STOCK_FRAMES.map((f) => (
              <button type="button" key={f.key} className={`cb-frame ${layout.stockFrame === f.key ? "on" : ""}`} title={f.label}
                onClick={() => set({ stockFrame: f.key, frameInset: f.inset, frame: true })}>
                <Thumb src={stockFramePath(f.key)} turn={layout.horizontal} lazy /><span>{f.label}</span>
              </button>
            ))}
            {layout.customFrame && frameArt ? (
              <button type="button" className={`cb-frame ${!layout.stockFrame ? "on" : ""}`} title="Your uploaded border" onClick={() => set({ stockFrame: "" })}>
                <Thumb src={frameArt} turn={frameTurned({ ...layout, stockFrame: "" }, frameArt)} /><span>Yours</span>
              </button>
            ) : null}
            <button type="button" className="cb-frame upload" onClick={() => fileRef.current?.click()}><b>+</b><span>{layout.customFrame && frameArt ? "Replace" : "Upload"}</span></button>
          </div>
          <p className="muted small">Upload your own: a PNG with a see-through middle, ideally {size.width}×{size.height}.</p>
          {(layout.stockFrame || (layout.customFrame && frameArt)) && (
            <label className="cb-slider">Card inset<input type="range" min={0} max={10} step={0.1} value={layout.frameInset} onChange={(e) => set({ frameInset: +e.target.value })} /><span>{layout.frameInset.toFixed(1)}</span></label>
          )}

          <h4 className="cb-h">Name font</h4>
          <div className="cb-fonts">
            {CARD_FONTS.map((f) => (
              <button type="button" key={f.key} className={`cb-font ${layout.nameFont === f.key ? "on" : ""}`} style={{ fontFamily: `"${f.family}"`, fontWeight: f.weight }}
                onClick={() => set({ nameFont: f.key })}>{f.label}</button>
            ))}
          </div>

          <h4 className="cb-h">Overall + position</h4>
          <p className="muted small">Colors stay the same: white, and gold at 99.</p>
          <div className="cb-fonts">
            <button type="button" className={`cb-font ${layout.numFont === "art" ? "on" : ""}`} onClick={() => set({ numFont: "art" })}>Card art</button>
            {CARD_FONTS.map((f) => (
              <button type="button" key={f.key} className={`cb-font ${layout.numFont === f.key ? "on" : ""}`} style={{ fontFamily: `"${f.family}"`, fontWeight: f.weight }}
                onClick={() => set({ numFont: f.key })}>{f.label} 87</button>
            ))}
          </div>

          <CardBackPicker layout={layout} pos={card.pos} ratings={card.ratings} played={Object.keys(card.season?.choices ?? {}).length > 0}
            onChange={(patch) => { set(patch); setBackEdits((n) => n + 1); }} />

          <div className="art-editor-actions">
            <button type="button" className="btn-primary" disabled={busy || !dirty} onClick={() => save(layout)}>{busy ? "Saving…" : "Save card"}</button>
            <button type="button" className="pcard-flip" disabled={busy} onClick={cancel}>Cancel</button>
            {(!isDefaultLayout(saved) || card.frameArt) && <button type="button" className="pcard-flip" disabled={busy} onClick={() => save(DEFAULT_LAYOUT, true)}>Reset to default</button>}
          </div>
        </div>
      )}
    </>
  );
}
