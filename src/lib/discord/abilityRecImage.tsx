/** @jsxRuntime automatic */
/** @jsxImportSource react */
// /playabilityrec as a picture (Nick, 2026-12-14: "the results generate in a chart format instead of a wall
// of text"). Same dark style as /compare and /stats. One row per unlocked ability slot (Slot, Now,
// Recommended, Action), then short panels: what works together, what to watch, small boosts, upgrade path.
//
// Made to read on a phone, where Discord shows the picture about 350-400 px wide: it is 1000 px wide and no
// text is under 24 px. No emoji, arrows or check marks: the card fonts don't have them, and Satori would
// go to the network for a font that does. Tier and action are words in colored chips, not color alone.
//
// Satori needs the picture's height up front, so every block is built together with its height, worked
// out from the real glyph widths of the fonts (fontMetrics.ts). Blocks size themselves, so a wrong guess
// can only leave a little too much or too little room at the bottom, never overlapping text.
import type { ReactNode } from "react";
import { ImageResponse } from "next/og";
import type { Player } from "../league/types";
import { DEV_LABEL } from "../league/types";
import type { AbilityRecFull, AbilityRecRow } from "./abilityRec";
import { cardArtFor } from "./cardArtLoad";
import { cardFonts } from "./cardImage";
import { woffMetrics, wrapCount, type FontMetrics } from "./fontMetrics";

export const W = 1000;
export const PAD = 28;
export const BG = "#070a14", PANEL = "#0d1324", LINE = "#222a44", INK = "#eceff8", SOFT = "#8a93b2", GOLD = "#ffd54a", SUB = "#cfd5ea";
export const GREEN = "#5fe6b5", AMBER = "#ffb547", BLUE = "#6ab7ff", TEAL = "#2de2d0", RED = "#ff7a85", VIOLET = "#b78bff";
/** Room left at the bottom beyond the worked-out height. */
const SLACK = 16;
/** Smallest text in the picture (px). */
export const MIN_TEXT = 24;

// Table columns, left to right, adding up to the full inner width.
export const INNER = W - PAD * 2;
const COL = { slot: 92, now: 258, rec: 440, act: 154 };
const CELL_PAD = 14;

export type Weight = 700 | 800;
export type Metrics = Record<Weight, FontMetrics>;
export type Blk = { h: number; node: ReactNode };

let metricsMemo: Promise<Metrics> | null = null;
/** Glyph metrics of the two Barlow Condensed weights the picture uses (read once from the loaded fonts). */
export function abilityRecMetrics(): Promise<Metrics> {
  metricsMemo ??= cardFonts().then((fonts) => {
    const of = (w: Weight) => {
      const f = fonts.find((x) => x.name === "Barlow Condensed" && x.weight === w);
      if (!f) throw new Error(`Barlow Condensed ${w} is not loaded`);
      return woffMetrics(f.data);
    };
    return { 700: of(700), 800: of(800) };
  });
  return metricsMemo;
}

const ARROWS: Record<string, string> = { "→": "to", "←": "from", "↑": "up", "↓": "down", "⇒": "to" };
/** Text the fonts can draw: arrows become words and anything else the font lacks (emoji) is dropped. */
export function safeText(m: Metrics, s: string): string {
  let out = "";
  for (const ch of s.normalize("NFC")) {
    if (m[700].has(ch) || ch === " ") out += ch;
    else if (ARROWS[ch]) out += ` ${ARROWS[ch]} `;
    else if (/\s/.test(ch)) out += " ";
  }
  return out.replace(/\s+/g, " ").trim();
}

export type Ctx = { m: Metrics };

// ---------------------------------------------------------------- building blocks

/** A paragraph of `size` px text wrapped to `width` px. */
export function para(c: Ctx, text: string, o: { size: number; weight?: Weight; color?: string; width: number; lh?: number; upper?: boolean; spacing?: number; style?: Record<string, unknown> }): Blk {
  const { size, weight = 700, color = INK, width, lh = 1.2, upper, spacing } = o;
  const t = safeText(c.m, upper ? text.toUpperCase() : text);
  // letter spacing widens every glyph: measure as if the text were that much longer
  const lines = wrapCount(c.m[weight], t, size + (spacing ?? 0) * 0.5, width);
  return {
    h: lines * size * lh,
    node: <div style={{ display: "flex", width, fontSize: size, fontWeight: weight, color, lineHeight: lh, ...(spacing ? { letterSpacing: spacing } : {}), ...o.style }}>{t}</div>,
  };
}

export type ChipStyle = { bg: string; ink: string; border: string };
export const CHIP_SIZE = 26, CHIP_PAD = 10, CHIP_BORDER = 2, CHIP_LH = 1.15;
const CHIP_H = CHIP_SIZE * CHIP_LH + CHIP_BORDER * 2;

/** A small label chip. Returns its width too, so rows of chips can be wrapped by hand. */
export function chip(c: Ctx, text: string, st: ChipStyle, size = CHIP_SIZE): Blk & { w: number } {
  const t = safeText(c.m, text);
  const w = c.m[800].width(t, size) * 1.005 + CHIP_PAD * 2 + CHIP_BORDER * 2;
  return {
    w,
    h: size * CHIP_LH + CHIP_BORDER * 2,
    node: <div style={{ display: "flex", alignItems: "center", flexShrink: 0, padding: `0 ${CHIP_PAD}px`, borderRadius: 7, border: `${CHIP_BORDER}px solid ${st.border}`, backgroundColor: st.bg,
      color: st.ink, fontSize: size, fontWeight: 800, lineHeight: CHIP_LH }}>{t}</div>,
  };
}

export const solid = (bg: string, ink: string): ChipStyle => ({ bg, ink, border: bg });
export const outline = (color: string): ChipStyle => ({ bg: "transparent", ink: color, border: color });

export const TIER_CHIP: Record<string, ChipStyle> = {
  Bronze: solid("#cd7f32", "#1a0e03"),
  Silver: solid("#cfd6e4", "#10131c"),
  Gold: solid(GOLD, "#1a1406"),
  "X-Factor": solid(VIOLET, "#120a24"),
  Single: solid("#7fd1ff", "#06121a"),
};
const ACTION_CHIP: Record<string, ChipStyle> = {
  Keep: { bg: "rgba(95,230,181,.14)", ink: GREEN, border: GREEN },
  Swap: solid(AMBER, "#1a1006"),
  Move: outline(BLUE),
  Upgrade: solid(BLUE, "#07111c"),
  Fill: solid(TEAL, "#031615"),
  Fix: solid(RED, "#1f0508"),
  None: outline(SOFT),
};
const tierChip = (c: Ctx, tier: string) => chip(c, tier, TIER_CHIP[tier] ?? outline(SOFT));

/** Items laid out left to right and wrapped to `width`, like a flex row with wrap. */
export function flow(items: { w: number; h: number; node: ReactNode }[], width: number, colGap = 10, rowGap = 4): Blk {
  let rows = 1, x = 0, rowH = 0, h = 0;
  for (const it of items) {
    if (x > 0 && x + colGap + it.w > width) { h += rowH + rowGap; rows++; x = 0; rowH = 0; }
    x += (x > 0 ? colGap : 0) + it.w;
    rowH = Math.max(rowH, it.h);
  }
  h += rowH;
  void rows;
  return {
    h,
    node: <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", width, columnGap: colGap, rowGap }}>{items.map((it, i) => <div key={i} style={{ display: "flex" }}>{it.node}</div>)}</div>,
  };
}

export const stack = (blocks: Blk[], gap = 0): Blk => ({
  h: blocks.reduce((a, b) => a + b.h, 0) + gap * Math.max(0, blocks.length - 1),
  node: <div style={{ display: "flex", flexDirection: "column", gap }}>{blocks.map((b, i) => <div key={i} style={{ display: "flex" }}>{b.node}</div>)}</div>,
});

// ---------------------------------------------------------------- header

type Art = { src?: string; cutout: boolean };
const PHOTO_W = 150, PHOTO_H = 170, BOX_W = 232, HEAD_GAP = 22;
const MID_W = INNER - PHOTO_W - BOX_W - HEAD_GAP * 2;

function Photo({ model, art }: { model: AbilityRecFull; art: Art }) {
  const team = model.team;
  const c = team?.primary ?? "#3a3f5c";
  return (
    <div style={{ width: PHOTO_W, height: PHOTO_H, display: "flex", alignItems: "flex-end", justifyContent: "center", overflow: "hidden", borderRadius: 14, flexShrink: 0,
      border: `3px solid ${team?.secondary ?? LINE}`, backgroundImage: `linear-gradient(180deg, ${c}, ${PANEL})` }}>
      {art.src
        // eslint-disable-next-line @next/next/no-img-element
        ? <img src={art.src} alt="" width={PHOTO_W} height={PHOTO_H} style={{ width: PHOTO_W, height: PHOTO_H, objectFit: art.cutout ? "contain" : "cover", objectPosition: art.cutout ? "bottom" : "top" }} />
        : <span style={{ fontSize: 88, fontWeight: 800, color: "rgba(255,255,255,.35)", alignSelf: "center" }}>{String(model.player.jersey || "?")}</span>}
    </div>
  );
}

function header(c: Ctx, model: AbilityRecFull, art: Art): Blk {
  const p = model.player;
  const first = para(c, p.first, { size: 28, color: SOFT, width: MID_W, lh: 1.1, upper: true });
  // The last name as big as fits on one line.
  const lastText = safeText(c.m, p.last.toUpperCase());
  const lastSize = [60, 50, 42].find((s) => c.m[800].width(lastText, s) * 1.005 <= MID_W) ?? 42;
  const last = para(c, p.last, { size: lastSize, weight: 800, width: MID_W, lh: 1.05, upper: true });
  const info = para(c, `${p.pos} · ${model.teamLabel} · ${p.ovr} OVR · ${DEV_LABEL[p.dev as 0 | 1 | 2 | 3] ?? ""}`, { size: 28, color: SUB, width: MID_W });

  // a free agent's role is already in the team line
  const chips = model.role === model.teamLabel ? [] : [chip(c, model.role, solid("rgba(255,255,255,.14)", INK))];
  if (model.xf) {
    chips.push(model.xf.active
      ? chip(c, `Active X-Factor #${model.xf.rank}/3`, solid(VIOLET, "#120a24"))
      : chip(c, `Bench X-Factor #${model.xf.rank}`, outline(VIOLET)));
  }
  if (model.appliedScheme) chips.push(chip(c, `Scheme: ${model.appliedScheme}`, outline(BLUE)));
  const chipRow = chips.length ? flow(chips, MID_W, 8, 6) : null;
  const stat = model.statLine ? para(c, model.statLine, { size: 26, color: SOFT, width: MID_W }) : null;
  const mid = stack([first, last, info, ...(chipRow ? [chipRow] : []), ...(stat ? [stat] : [])], 6);

  // Number of changes
  const ch = model.changes;
  const tone = ch.count === 0 ? GREEN : ch.hasRuleFix ? RED : GOLD;
  const BOX_IN = BOX_W - 2 * 3 - 2 * 14;
  const big = para(c, String(ch.count), { size: 84, weight: 800, color: tone, width: BOX_IN, lh: 1, style: { justifyContent: "center" } });
  const label = para(c, ch.count === 1 ? "change" : "changes", { size: 30, weight: 800, color: SOFT, width: BOX_IN, lh: 1.1, upper: true, style: { justifyContent: "center" } });
  const detail = para(c, ch.bits.join(", ") || "Stack optimal", { size: 26, color: ch.count === 0 ? GREEN : INK, width: BOX_IN, lh: 1.2, style: { justifyContent: "center", textAlign: "center" } });
  const box = stack([big, label, detail], 4);
  const boxH = box.h + 2 * 14 + 2 * 3;

  const bodyH = Math.max(PHOTO_H, mid.h, boxH);
  const PADV = 22;
  const team = model.team;
  return {
    h: bodyH + PADV * 2 + 2,
    node: (
      <div style={{ display: "flex", alignItems: "center", gap: HEAD_GAP, padding: `${PADV}px ${PAD}px`, width: W, borderBottom: `2px solid ${LINE}`,
        backgroundImage: `linear-gradient(90deg, ${team?.primary ?? "#6d4dff"}66, ${PANEL} 60%)` }}>
        <Photo model={model} art={art} />
        <div style={{ display: "flex", width: MID_W }}>{mid.node}</div>
        <div style={{ display: "flex", flexDirection: "column", alignItems: "center", width: BOX_W, padding: 14, borderRadius: 14, border: `3px solid ${tone}`, backgroundColor: "rgba(7,10,20,.55)" }}>{box.node}</div>
      </div>
    ),
  };
}

// ---------------------------------------------------------------- the slot table

const ROW_PADV = 12;

function tableHead(c: Ctx): Blk {
  const h = 46;
  const cell = (t: string, w: number, right = false) => (
    <div key={t} style={{ display: "flex", width: w, paddingRight: CELL_PAD, justifyContent: right ? "flex-end" : "flex-start", fontSize: MIN_TEXT, fontWeight: 800, color: SOFT, letterSpacing: 1.5 }}>{safeText(c.m, t.toUpperCase())}</div>
  );
  return {
    h: h + 2,
    node: (
      <div style={{ display: "flex", alignItems: "center", height: h, width: INNER, borderBottom: `2px solid ${GOLD}66` }}>
        {cell("Slot", COL.slot)}{cell("Now", COL.now)}{cell("Recommended", COL.rec)}{cell("Action", COL.act)}
      </div>
    ),
  };
}

function slotRow(c: Ctx, r: AbilityRecRow): Blk {
  // Slot: "S1" over its unlock OVR
  const slot = r.unlockOvr == null
    ? [para(c, r.slotLabel, { size: 40, weight: 800, width: COL.slot - CELL_PAD, lh: 1.05 })]
    : [para(c, r.slotLabel, { size: 40, weight: 800, width: COL.slot - CELL_PAD, lh: 1.05 }), para(c, `${r.unlockOvr} OVR`, { size: MIN_TEXT, color: SOFT, width: COL.slot - CELL_PAD, lh: 1.1 })];
  const slotB = stack(slot, 2);

  // Now: what is equipped
  const nowW = COL.now - CELL_PAD;
  let nowB: Blk;
  if (!r.now) {
    nowB = para(c, "Empty", { size: 30, color: SOFT, width: nowW, lh: 1.15 });
  } else {
    const t = para(c, r.now.title, { size: 30, color: r.now.banned ? RED : SUB, width: nowW, lh: 1.15 });
    const items: { w: number; h: number; node: ReactNode }[] = [];
    if (r.now.tier) items.push(tierChip(c, r.now.tier));
    if (r.now.banned) items.push(chip(c, "Banned", solid(RED, "#1f0508")));
    nowB = items.length ? stack([t, flow(items, nowW, 8, 4)], 4) : t;
  }

  // Recommended: ability, tier and limited chips, then the one-line reason
  const recW = COL.rec - CELL_PAD;
  let recB: Blk;
  if (!r.rec) {
    recB = para(c, "No eligible legal ability", { size: 30, color: SOFT, width: recW, lh: 1.15 });
  } else {
    const titleT = safeText(c.m, r.rec.title);
    const titleW = c.m[800].width(titleT, 34) * 1.005;
    const parts: Blk[] = [];
    const items: { w: number; h: number; node: ReactNode }[] = [tierChip(c, r.rec.tier)];
    if (r.rec.estimated) items.push(chip(c, "Estimated", outline(AMBER)));
    if (r.rec.limited) items.push(chip(c, "Limited", outline(AMBER)));
    if (r.rec.borderline) items.push(chip(c, "Borderline", outline(SOFT)));
    // title and chips share a line when they fit; otherwise the chips go under the title
    const chipsW = items.reduce((a, it) => a + it.w, 0) + 8 * (items.length - 1);
    if (titleW + 12 + chipsW <= recW) {
      const t = para(c, r.rec.title, { size: 34, weight: 800, width: Math.ceil(titleW), lh: 1.15, style: { flexShrink: 0 } });
      parts.push({ h: Math.max(t.h, CHIP_H), node: <div style={{ display: "flex", alignItems: "center", gap: 12, width: recW }}>{t.node}{flow(items, chipsW + 4, 8, 4).node}</div> });
    } else {
      parts.push(para(c, r.rec.title, { size: 34, weight: 800, width: recW, lh: 1.15 }), flow(items, recW, 8, 4));
    }
    if (r.rec.reason) parts.push(para(c, r.rec.reason, { size: 26, color: SOFT, width: recW, lh: 1.2 }));
    recB = stack(parts, 4);
  }

  // Action
  const ac = chip(c, r.action, ACTION_CHIP[r.action] ?? outline(SOFT), 26);

  const h = Math.max(slotB.h, nowB.h, recB.h, ac.h) + ROW_PADV * 2 + 1;
  const cell = (w: number, node: ReactNode) => <div style={{ display: "flex", width: w, paddingRight: CELL_PAD }}>{node}</div>;
  return {
    h,
    node: (
      <div style={{ display: "flex", alignItems: "center", width: INNER, padding: `${ROW_PADV}px 0`, borderBottom: `1px solid ${LINE}` }}>
        {cell(COL.slot, slotB.node)}{cell(COL.now, nowB.node)}{cell(COL.rec, recB.node)}{cell(COL.act, ac.node)}
      </div>
    ),
  };
}

/** One muted line for every locked slot, with the OVR that opens each. */
function lockedRow(c: Ctx, ovrs: number[]): Blk {
  const list = ovrs.length === 1 ? `${ovrs[0]}` : `${ovrs.slice(0, -1).join(", ")} and ${ovrs[ovrs.length - 1]}`;
  const t = para(c, `${ovrs.length === 1 ? "Locked slot opens" : "Locked slots open"} at ${list} OVR`, { size: 26, color: SOFT, width: INNER - 2 * CELL_PAD, lh: 1.2 });
  return {
    h: t.h + 2 * 10 + 1,
    node: <div style={{ display: "flex", width: INNER, padding: `10px ${CELL_PAD}px`, borderBottom: `1px solid ${LINE}`, backgroundColor: "rgba(255,255,255,.025)" }}>{t.node}</div>,
  };
}

// ---------------------------------------------------------------- panels

export const PANEL_PAD = 20, PANEL_BORDER = 1;
export const PANEL_IN = INNER - 2 * (PANEL_PAD + PANEL_BORDER);
const ROW_GAP = 8;

export function panel(c: Ctx, title: string, color: string, rows: Blk[]): Blk {
  const head = para(c, title, { size: 30, weight: 800, color, width: PANEL_IN, lh: 1.1, upper: true, spacing: 1 });
  const body = stack(rows, ROW_GAP);
  const inner = stack([head, body], 10);
  return {
    h: inner.h + 2 * 14 + 2 * PANEL_BORDER,
    node: <div style={{ display: "flex", flexDirection: "column", width: INNER, padding: `14px ${PANEL_PAD}px`, borderRadius: 12, border: `${PANEL_BORDER}px solid ${LINE}`, backgroundColor: PANEL }}>{inner.node}</div>,
  };
}

/** A bullet row: a colored dot, then wrapped text. */
export function bullet(c: Ctx, text: string, color: string): Blk {
  const TW = PANEL_IN - 26;
  const t = para(c, text, { size: 28, color: INK, width: TW, lh: 1.22 });
  return {
    h: t.h,
    node: <div style={{ display: "flex", alignItems: "flex-start", width: PANEL_IN }}>
      <div style={{ display: "flex", width: 12, height: 12, borderRadius: 6, backgroundColor: color, marginTop: 11, marginRight: 14, flexShrink: 0 }} />
      {t.node}
    </div>,
  };
}

/** Two columns: a label on the left (what to do or what it is), the result on the right. */
function pairRow(c: Ctx, left: string, right: string, o: { leftW: number; leftColor: string; leftUpper?: boolean }): Blk {
  const GAP = 20;
  const rightW = PANEL_IN - o.leftW - GAP;
  const l = para(c, left, { size: 28, weight: 800, color: o.leftColor, width: o.leftW, lh: 1.22, upper: o.leftUpper, spacing: o.leftUpper ? 1 : undefined });
  const r = para(c, right, { size: 28, color: INK, width: rightW, lh: 1.22 });
  return { h: Math.max(l.h, r.h), node: <div style={{ display: "flex", alignItems: "flex-start", width: PANEL_IN, gap: GAP }}>{l.node}{r.node}</div> };
}

function panels(c: Ctx, model: AbilityRecFull): Blk[] {
  const out: Blk[] = [];
  if (model.works.length) out.push(panel(c, "Works together", GREEN, model.works.map((t) => bullet(c, t, GREEN))));

  const watch = [
    ...model.ruleIssues.map((t) => `Rule issue: ${t}`),
    ...model.watch,
    ...model.overlaps.map((o) => `Overlap: ${o} share effects.`),
  ];
  if (watch.length) out.push(panel(c, "Watch out", AMBER, watch.map((t) => bullet(c, t, AMBER))));

  if (model.boosts.length) {
    out.push(panel(c, "Small boosts", BLUE, model.boosts.map((b) => pairRow(c, b.need, b.result || "Changes the stack", { leftW: 340, leftColor: BLUE }))));
  }

  const u = model.upgrade;
  if (u) {
    const rows: Blk[] = [];
    const lab = { leftW: 210, leftColor: SOFT, leftUpper: true } as const;
    if (u.allTop) rows.push(bullet(c, "Every recommended ability is already at its top tier.", TEAL));
    for (const b of u.madden) {
      rows.push(pairRow(c, "Madden XP", `${b.name} (${b.covers.join("/")})${b.helps.length ? ` helps ${b.helps.join(", ")}` : ""}`, lab));
    }
    for (const s of u.store) {
      rows.push(pairRow(c, "Store", `${s.label} +${s.delta}${s.have != null ? ` (${s.have} to ${s.need})` : ""} for ${s.unlock}`, lab));
    }
    if (u.nextSlot) rows.push(pairRow(c, "Next slot", `+${u.nextSlot.ovrNeeded} OVR (${u.nextSlot.ovr} to ${u.nextSlot.unlockOvr} OVR)`, lab));
    if (rows.length) out.push(panel(c, "Upgrade path", TEAL, rows));
  }
  return out;
}

// ---------------------------------------------------------------- the whole picture

export type AbilityRecLayout = { height: number; body: ReactNode[] };

/** Builds every block of the picture and works out how tall it has to be. */
export function abilityRecLayout(m: Metrics, model: AbilityRecFull, art: Art = { cutout: false }): AbilityRecLayout {
  const c: Ctx = { m };
  const blocks: ReactNode[] = [];
  let h = 0;
  const add = (b: Blk, wrap?: (n: ReactNode) => ReactNode, extra = 0) => { blocks.push(wrap ? wrap(b.node) : b.node); h += b.h + extra; };

  add(header(c, model, art));

  // Table
  const rows = [tableHead(c), ...model.rows.map((r) => slotRow(c, r)), ...(model.lockedOvrs.length ? [lockedRow(c, model.lockedOvrs)] : [])];
  const table = stack(rows);
  add(table, (n) => <div style={{ display: "flex", flexDirection: "column", padding: `10px ${PAD}px 0` }}>{n}</div>, 10);

  // Panels
  const ps = panels(c, model);
  if (ps.length) {
    const col = stack(ps, 16);
    add(col, (n) => <div style={{ display: "flex", flexDirection: "column", padding: `20px ${PAD}px 0` }}>{n}</div>, 20);
  }

  // Footnotes
  const notes: string[] = [];
  if (model.rows.some((r) => r.rec?.limited)) notes.push("Limited: the league caps how many players can hold this ability.");
  for (const t of model.teammateHeld) notes.push(`Limited, held by a teammate: ${t}.`);
  for (const t of [model.notes.standalone, model.notes.schemeIgnored, model.notes.noRatings]) if (t) notes.push(`${t}.`);
  if (notes.length) {
    const foot = stack(notes.map((t) => para(c, t, { size: MIN_TEXT, color: SOFT, width: INNER, lh: 1.25 })), 4);
    add(foot, (n) => <div style={{ display: "flex", flexDirection: "column", padding: `16px ${PAD}px 0` }}>{n}</div>, 16);
  }
  h += 18; // bottom padding
  return { height: Math.ceil(h + SLACK), body: blocks };
}

/** The picture's root element, `height` px tall (the layout's own height unless a taller canvas is wanted). */
export function abilityRecNode(layout: AbilityRecLayout, height = layout.height) {
  return (
    <div style={{ width: W, height, display: "flex", flexDirection: "column", backgroundColor: BG, color: INK, fontFamily: "Barlow Condensed" }}>
      {layout.body.map((b, i) => <div key={i} style={{ display: "flex", flexDirection: "column" }}>{b}</div>)}
    </div>
  );
}

/** The chart for one player, as a PNG response. `player` is only used to find his card art. */
export async function renderAbilityRec(slug: string, model: AbilityRecFull, player: Player) {
  const [m, fonts, art] = await Promise.all([
    abilityRecMetrics(),
    cardFonts(),
    cardArtFor(slug, player).catch(() => ({ art: undefined, cutout: false })),
  ]);
  const layout = abilityRecLayout(m, model, { src: art.art, cutout: art.cutout });
  return new ImageResponse(abilityRecNode(layout), { width: W, height: layout.height, fonts, headers: { "cache-control": "public, max-age=600, s-maxage=3600" } });
}
