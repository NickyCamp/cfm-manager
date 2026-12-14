// Text measuring for the Discord pictures, read from the same .woff files Satori draws with.
// Satori needs the picture's height up front, so a picture that wraps text has to know how many
// lines each paragraph takes. This reads each glyph's advance width (and which characters the font
// has at all) from a WOFF file, so the line counts match what gets drawn.
import { inflateSync } from "node:zlib";

export type FontMetrics = {
  /** True when the font has a glyph for this character (Satori would fall back to a network emoji font otherwise). */
  has(ch: string): boolean;
  /** Width in pixels of text drawn at `size` px, one line, no kerning. */
  width(text: string, size: number): number;
};

function tables(buf: Buffer): Map<string, Buffer> {
  if (buf.toString("latin1", 0, 4) !== "wOFF") throw new Error("not a WOFF font");
  const n = buf.readUInt16BE(12);
  const out = new Map<string, Buffer>();
  for (let i = 0; i < n; i++) {
    const at = 44 + i * 20;
    const off = buf.readUInt32BE(at + 4), comp = buf.readUInt32BE(at + 8), orig = buf.readUInt32BE(at + 12);
    const raw = buf.subarray(off, off + comp);
    out.set(buf.toString("latin1", at, at + 4), comp < orig ? inflateSync(raw) : raw);
  }
  return out;
}

/** Glyph index for a code point from a cmap table (formats 4 and 12), 0 when the font has none. */
function cmapLookup(cmap: Buffer): (cp: number) => number {
  const count = cmap.readUInt16BE(2);
  let best: { off: number; format: number } | null = null;
  for (let i = 0; i < count; i++) {
    const platform = cmap.readUInt16BE(4 + i * 8), enc = cmap.readUInt16BE(6 + i * 8), off = cmap.readUInt32BE(8 + i * 8);
    const format = cmap.readUInt16BE(off);
    const unicode = platform === 0 || (platform === 3 && (enc === 1 || enc === 10));
    if (unicode && (format === 4 || format === 12) && (!best || format > best.format)) best = { off, format };
  }
  if (!best) throw new Error("font has no Unicode cmap");
  const { off, format } = best;
  if (format === 12) {
    const groups = cmap.readUInt32BE(off + 12);
    return (cp) => {
      for (let g = 0; g < groups; g++) {
        const at = off + 16 + g * 12;
        const start = cmap.readUInt32BE(at), end = cmap.readUInt32BE(at + 4);
        if (cp >= start && cp <= end) return cmap.readUInt32BE(at + 8) + (cp - start);
      }
      return 0;
    };
  }
  const segs = cmap.readUInt16BE(off + 6) / 2;
  const endAt = off + 14, startAt = endAt + segs * 2 + 2, deltaAt = startAt + segs * 2, rangeAt = deltaAt + segs * 2;
  return (cp) => {
    if (cp > 0xffff) return 0;
    for (let s = 0; s < segs; s++) {
      if (cp > cmap.readUInt16BE(endAt + s * 2)) continue;
      const start = cmap.readUInt16BE(startAt + s * 2);
      if (cp < start) return 0;
      const delta = cmap.readInt16BE(deltaAt + s * 2), range = cmap.readUInt16BE(rangeAt + s * 2);
      if (range === 0) return (cp + delta) & 0xffff;
      const g = cmap.readUInt16BE(rangeAt + s * 2 + range + (cp - start) * 2);
      return g === 0 ? 0 : (g + delta) & 0xffff;
    }
    return 0;
  };
}

/** Reads a WOFF font's character coverage and advance widths. */
export function woffMetrics(buf: Buffer): FontMetrics {
  const t = tables(buf);
  const head = t.get("head"), hhea = t.get("hhea"), hmtx = t.get("hmtx"), cmap = t.get("cmap");
  if (!head || !hhea || !hmtx || !cmap) throw new Error("font is missing a table");
  const upm = head.readUInt16BE(18);
  const metrics = hhea.readUInt16BE(34);
  const glyphOf = cmapLookup(cmap);
  const advance = (g: number) => hmtx.readUInt16BE(Math.min(g, metrics - 1) * 4);
  const memo = new Map<string, number>();
  const cp = (ch: string) => ch.codePointAt(0) ?? 0;
  return {
    has: (ch) => glyphOf(cp(ch)) !== 0,
    width(text, size) {
      let units = 0;
      for (const ch of text) {
        let a = memo.get(ch);
        if (a === undefined) { a = advance(glyphOf(cp(ch))); memo.set(ch, a); }
        units += a;
      }
      return (units / upm) * size;
    },
  };
}

/**
 * How many lines `text` takes when wrapped to `maxWidth` px. Breaks at spaces and after hyphens, and
 * counts a word wider than the line as several lines. The widths match what Satori draws to within a pixel
 * or two, so the allowance is small (0.5%): a bigger one counted lines that really fit on one.
 */
export function wrapCount(m: FontMetrics, text: string, size: number, maxWidth: number): number {
  const limit = maxWidth / 1.005;
  const words = text.split(/\s+/).filter(Boolean);
  if (!words.length) return 1;
  const space = m.width(" ", size);
  let lines = 1, line = 0;
  for (const word of words) {
    const parts = word.split(/(?<=-)/); // a hyphenated word can break after the hyphen
    for (const [k, part] of parts.entries()) {
      const w = m.width(part, size);
      const gap = line === 0 ? 0 : k === 0 ? space : 0;
      if (line > 0 && line + gap + w > limit) { lines++; line = 0; }
      if (w > limit) { lines += Math.ceil(w / limit) - 1; line = w % limit; } else line += (line === 0 ? 0 : gap) + w;
    }
  }
  return lines;
}
