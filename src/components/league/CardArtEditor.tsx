"use client";

import { useEffect, useRef, useState, type Ref } from "react";
import { useRouter } from "next/navigation";
import { HoldButton } from "./HoldButton";
import { toast } from "./Toaster";
import { artSize } from "@/lib/league/cardLayout";

/** The crop frame, in the card's shape: the canvas once a photo is picked (what's on it is what gets saved). */
export function ArtFrame({ horizontal, hasImage, canvasRef, onPick }: { horizontal?: boolean; hasImage: boolean; canvasRef?: Ref<HTMLCanvasElement>; onPick?: () => void }) {
  const { width, height } = artSize(horizontal);
  return (
    <div className={`art-editor-frame${horizontal ? " wide" : ""}`}>
      {hasImage ? <canvas ref={canvasRef} width={width} height={height} /> : <button type="button" className="art-editor-empty" onClick={onPick}>Choose a photo</button>}
    </div>
  );
}

/** Members-only: pick a photo, line it up in the card's frame (5:7, or 7:5 for a horizontal card), upload the crop. */
export function CardArtEditor({ slug, playerId, hasArt, horizontal }: { slug: string; playerId: number; hasArt: boolean; horizontal?: boolean }) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [img, setImg] = useState<HTMLImageElement | null>(null);
  const [fit, setFit] = useState({ x: 50, y: 30, zoom: 100 });
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState("");
  const canvas = useRef<HTMLCanvasElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const c = canvas.current;
    if (!c || !img) return;
    renderCrop(c, img, fit, horizontal);
  }, [img, fit, open, horizontal]);

  const pick = (f: File | undefined) => {
    if (!f) return;
    if (!f.type.startsWith("image/")) { setMsg("Pick an image file."); return; }
    const url = URL.createObjectURL(f);
    const i = new Image();
    i.onload = () => { setImg(i); setFit({ x: 50, y: 30, zoom: 100 }); setMsg(""); };
    i.onerror = () => setMsg("Couldn't open that image.");
    i.src = url;
  };

  const save = async () => {
    if (!img) { setMsg("Choose a photo first."); return; }
    setBusy(true); setMsg("");
    const c = document.createElement("canvas");
    renderCrop(c, img, fit, horizontal);
    const blob = await new Promise<Blob | null>((r) => c.toBlob(r, "image/jpeg", 0.86));
    if (!blob) { setBusy(false); setMsg("Couldn't prepare the image."); return; }
    const body = new FormData();
    body.append("file", new File([blob], "card.jpg", { type: "image/jpeg" }));
    const res = await fetch(`/api/leagues/${slug}/card-art/${playerId}`, { method: "POST", body }).catch(() => null);
    const j = res ? await res.json().catch(() => ({})) : {};
    setBusy(false);
    if (!res?.ok) { setMsg(j.error || "Couldn't save. Try again."); return; }
    setOpen(false); setImg(null);
    toast("Card art saved");
    router.refresh();
  };

  const remove = async () => {
    setBusy(true);
    const res = await fetch(`/api/leagues/${slug}/card-art/${playerId}`, { method: "DELETE" }).catch(() => null);
    setBusy(false);
    if (!res?.ok) { setMsg((await res?.json().catch(() => ({})))?.error || "Couldn't remove it. Try again."); return; }
    setOpen(false);
    toast("Card art removed");
    router.refresh();
  };

  if (!open) {
    return <button type="button" className="pcard-flip" onClick={() => setOpen(true)}>{hasArt ? "Change card art" : "Add card art"}</button>;
  }
  return (
    <div className="art-editor">
      <p className="muted small">Only members of this league can see card art.</p>
      {horizontal && <p className="muted small">This card is horizontal, so the photo is cropped wide.</p>}
      <input ref={fileRef} type="file" accept="image/*" hidden onChange={(e) => { pick(e.target.files?.[0]); e.target.value = ""; }} />
      <div className="art-editor-row">
        <ArtFrame horizontal={horizontal} hasImage={!!img} canvasRef={canvas} onPick={() => fileRef.current?.click()} />
        {img && (
          <div className="art-editor-controls">
            <label>Left / right<input type="range" min={0} max={100} value={fit.x} onChange={(e) => setFit({ ...fit, x: +e.target.value })} /></label>
            <label>Up / down<input type="range" min={0} max={100} value={fit.y} onChange={(e) => setFit({ ...fit, y: +e.target.value })} /></label>
            <label>Zoom<input type="range" min={100} max={250} value={fit.zoom} onChange={(e) => setFit({ ...fit, zoom: +e.target.value })} /></label>
            <button type="button" className="pcard-flip" onClick={() => fileRef.current?.click()}>Pick a different photo</button>
          </div>
        )}
      </div>
      {msg && <p className="art-editor-err" role="alert">{msg}</p>}
      <div className="art-editor-actions">
        <button type="button" className="btn-primary" disabled={busy} onClick={save}>{busy ? "Saving…" : "Save card art"}</button>
        <button type="button" className="pcard-flip" disabled={busy} onClick={() => { setOpen(false); setImg(null); setMsg(""); }}>Cancel</button>
        {hasArt && <HoldButton disabled={busy} onConfirm={remove}>Hold to remove art</HoldButton>}
      </div>
    </div>
  );
}

/** Size the canvas to the card's shape, cover-fit the image into it, then zoom around the chosen focus point. */
export function renderCrop(c: HTMLCanvasElement, img: HTMLImageElement, fit: { x: number; y: number; zoom: number }, horizontal?: boolean) {
  const { width, height } = artSize(horizontal);
  if (c.width !== width || c.height !== height) { c.width = width; c.height = height; }
  const ctx = c.getContext("2d");
  if (!ctx) return;
  const s = Math.max(c.width / img.naturalWidth, c.height / img.naturalHeight) * (fit.zoom / 100);
  const dw = img.naturalWidth * s, dh = img.naturalHeight * s;
  const x = (c.width - dw) * (fit.x / 100), y = (c.height - dh) * (fit.y / 100);
  ctx.fillStyle = "#0a0f18";
  ctx.fillRect(0, 0, c.width, c.height);
  ctx.drawImage(img, x, y, dw, dh);
}
