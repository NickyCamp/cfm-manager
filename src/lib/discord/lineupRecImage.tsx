/** @jsxRuntime automatic */
/** @jsxImportSource react */
// /playabilityrec with a team, as a picture: the recommended lineup, one block per player. Same dark style,
// width (1000 px) and rules as the player chart (abilityRecImage.tsx): no text under 24 px, no emoji or
// arrows, and every block is built together with its height, worked out from the real glyph widths, because
// Satori needs the height up front.
//
// A player's block: position and name on the left, his recommended abilities as chips in slot order in the
// middle, his number of changes on the right. A chip has a colored square with the tier's letter (B Bronze,
// S Silver, G Gold, X X-Factor, 1 Single) so tier never rests on color alone, and a word when the ability
// changes: NEW (swap or fill), UP (same ability, higher tier), MOVE (same ability, another slot), FIX (a rule
// fix). EST marks a tier whose requirements are estimated. Abilities he already has in place are dimmed. Below the players: how the abilities help each other,
// gaps the team could fill, and the starters with no slots.
import type { ReactNode } from "react";
import { ImageResponse } from "next/og";
import { DEV_LABEL } from "../league/types";
import {
  AMBER, BG, BLUE, bullet, flow, GREEN, GOLD, INK, INNER, LINE, MIN_TEXT, outline, PAD, PANEL, panel, para, RED, safeText, SOFT, stack, SUB, TEAL, TIER_CHIP, W,
  abilityRecMetrics, type Blk, type Ctx, type Metrics,
} from "./abilityRecImage";
import { cardFonts } from "./cardImage";
import {
  CHIP_STATE_WORD, type ChipState, type LineupChip, type LineupPart, type LineupRecModel, type LineupRow,
} from "./lineupRec";

/** The tallest picture we draw. A whole team that is taller is drawn as an Offense and a Defense picture. */
export const MAX_HEIGHT = 2400;
const SLACK = 16;

const TIER_LETTER: Record<string, string> = { Bronze: "B", Silver: "S", Gold: "G", "X-Factor": "X", Single: "1" };
const STATE_STYLE: Record<Exclude<ChipState, "keep">, { border: string; tag: string; tagInk: string }> = {
  new: { border: GREEN, tag: GREEN, tagInk: "#04150f" },
  up: { border: BLUE, tag: BLUE, tagInk: "#07111c" },
  move: { border: AMBER, tag: AMBER, tagInk: "#1a1006" },
  fix: { border: RED, tag: RED, tagInk: "#1f0508" },
};

// ---------------------------------------------------------------- an ability chip

/**
 * How tight the picture is drawn. 0 is the normal layout. A picture that would be taller than MAX_HEIGHT is drawn at
 * 1 (less space between players) and then 2 (and smaller chip text, 24 px, the same floor as everywhere else).
 */
export type Density = 0 | 1 | 2;
const DENSITY = {
  0: { rowPadv: 12, chipSize: 26, chipPadv: 4, rowGap: 8 },
  1: { rowPadv: 6, chipSize: 26, chipPadv: 3, rowGap: 6 },
  2: { rowPadv: 5, chipSize: 24, chipPadv: 2, rowGap: 5 },
} as const;
const A_LH = 1.15, A_BORDER = 2, A_GAP = 8, A_PADL = 4, A_PADR = 10;

function abilityChip(c: Ctx, ch: LineupChip, density: Density): Blk & { w: number } {
  const A_SIZE = DENSITY[density].chipSize, WORD_SIZE = Math.max(MIN_TEXT, A_SIZE - 2), A_PADV = DENSITY[density].chipPadv, A_SQ = A_SIZE + 8;
  const A_H = A_SIZE * A_LH + A_PADV * 2 + A_BORDER * 2;
  const title = safeText(c.m, ch.title);
  const letter = TIER_LETTER[ch.tier] ?? "?";
  const tierStyle = TIER_CHIP[ch.tier] ?? outline(SOFT);
  const word = ch.state === "keep" ? null : CHIP_STATE_WORD[ch.state];
  const st = ch.state === "keep" ? null : STATE_STYLE[ch.state];
  const titleW = Math.ceil(c.m[800].width(title, A_SIZE) * 1.01);
  const wordW = word ? Math.ceil(c.m[800].width(word, WORD_SIZE) * 1.01) + 12 : 0;
  const estW = ch.estimated ? Math.ceil(c.m[800].width("EST", WORD_SIZE) * 1.01) + 12 + A_BORDER * 2 : 0;
  const w = A_BORDER * 2 + A_PADL + A_SQ + A_GAP + titleW + (estW ? A_GAP + estW : 0) + (word ? A_GAP + wordW : 0) + A_PADR;
  const dim = ch.state === "keep";
  return {
    w, h: A_H,
    node: (
      <div style={{ display: "flex", alignItems: "center", flexShrink: 0, width: w, height: A_H, padding: `0 ${A_PADR}px 0 ${A_PADL}px`, borderRadius: 8,
        border: `${A_BORDER}px solid ${st ? st.border : LINE}`, backgroundColor: dim ? "rgba(255,255,255,.04)" : "rgba(255,255,255,.1)" }}>
        <div style={{ display: "flex", alignItems: "center", justifyContent: "center", width: A_SQ, height: A_SQ, borderRadius: 6, backgroundColor: tierStyle.bg,
          color: tierStyle.ink, fontSize: A_SIZE, fontWeight: 800, lineHeight: 1 }}>{letter}</div>
        <div style={{ display: "flex", marginLeft: A_GAP, fontSize: A_SIZE, fontWeight: 800, lineHeight: A_LH, color: dim ? SUB : INK, whiteSpace: "nowrap" }}>{title}</div>
        {estW ? (
          <div style={{ display: "flex", justifyContent: "center", width: estW, marginLeft: A_GAP, borderRadius: 5, border: `${A_BORDER}px solid ${AMBER}`, color: AMBER, fontSize: WORD_SIZE, fontWeight: 800, lineHeight: 1.2, whiteSpace: "nowrap" }}>EST</div>
        ) : null}
        {word && st ? (
          <div style={{ display: "flex", marginLeft: A_GAP, padding: "0 6px", borderRadius: 5, backgroundColor: st.tag, color: st.tagInk, fontSize: WORD_SIZE, fontWeight: 800, lineHeight: 1.2, whiteSpace: "nowrap" }}>{word}</div>
        ) : null}
      </div>
    ),
  };
}

// ---------------------------------------------------------------- one player's block

const COL_WHO = 292, COL_CHANGES = 118, COL_GAP = 14;
const COL_CHIPS = INNER - COL_WHO - COL_CHANGES - COL_GAP * 2;

function playerRow(c: Ctx, r: LineupRow, density: Density): Blk {
  const ROW_PADV = DENSITY[density].rowPadv;
  const dev = DEV_LABEL[r.dev as 2 | 3] ?? "";
  const who = stack([
    para(c, `${r.pos}  ${r.name}`, { size: 30, weight: 800, width: COL_WHO, lh: 1.1 }),
    para(c, `${r.ovr} OVR · ${dev}${r.role === "Starter" ? "" : ` · ${r.role}`}`, { size: MIN_TEXT, color: SOFT, width: COL_WHO, lh: 1.15 }),
  ], 2);

  const chipItems = r.chips.map((ch) => abilityChip(c, ch, density));
  const chips: Blk = chipItems.length
    ? flow(chipItems, COL_CHIPS, 8, DENSITY[density].rowGap)
    : para(c, "No abilities to place", { size: 26, color: SOFT, width: COL_CHIPS, lh: 1.15 });

  const tone = r.changes === 0 ? GREEN : GOLD;
  const changes = para(c, r.changes === 0 ? "No change" : `${r.changes} change${r.changes === 1 ? "" : "s"}`, { size: 26, weight: 800, color: tone, width: COL_CHANGES, lh: 1.15, style: { justifyContent: "flex-end", textAlign: "right" } });

  const h = Math.max(who.h, chips.h, changes.h) + ROW_PADV * 2 + 1;
  return {
    h,
    node: (
      <div style={{ display: "flex", alignItems: "center", width: INNER, padding: `${ROW_PADV}px 0`, borderBottom: `1px solid ${LINE}`, gap: COL_GAP }}>
        <div style={{ display: "flex", width: COL_WHO }}>{who.node}</div>
        <div style={{ display: "flex", width: COL_CHIPS }}>{chips.node}</div>
        <div style={{ display: "flex", width: COL_CHANGES, justifyContent: "flex-end" }}>{changes.node}</div>
      </div>
    ),
  };
}

// ---------------------------------------------------------------- header

function header(c: Ctx, m: LineupRecModel, part: LineupPart, partNote: string | null): Blk {
  const team = m.team;
  const BOX_W = 232, PADV = 20, GAP = 22;
  const MID_W = INNER - BOX_W - GAP;
  const teamText = safeText(c.m, m.teamLabel.toUpperCase());
  const size = [56, 48, 42].find((s) => c.m[800].width(teamText, s) * 1.005 <= MID_W) ?? 42;
  const name = para(c, m.teamLabel, { size, weight: 800, width: MID_W, lh: 1.05, upper: true });
  const what = para(c, `${partNote ?? m.filterLabel}${m.schemeLabel ? ` · Scheme: ${m.schemeLabel}` : ""}`, { size: 30, color: SUB, width: MID_W });
  const sub = para(c, partNote ? `Whole team: ${m.changes} changes in all` : `${part.rows.length} player${part.rows.length === 1 ? "" : "s"} · ${part.rows.filter((r) => r.changes > 0).length} with changes`, { size: 26, color: SOFT, width: MID_W });
  const mid = stack([name, what, sub], 6);

  const ch = part.changes;
  const tone = ch === 0 ? GREEN : GOLD;
  const BOX_IN = BOX_W - 2 * 3 - 2 * 14;
  const big = para(c, String(ch), { size: 84, weight: 800, color: tone, width: BOX_IN, lh: 1, style: { justifyContent: "center" } });
  const label = para(c, ch === 1 ? "change" : "changes", { size: 30, weight: 800, color: SOFT, width: BOX_IN, lh: 1.1, upper: true, style: { justifyContent: "center" } });
  const box = stack([big, label], 4);
  const boxH = box.h + 2 * 14 + 2 * 3;
  const bodyH = Math.max(mid.h, boxH);
  return {
    h: bodyH + PADV * 2 + 2,
    node: (
      <div style={{ display: "flex", alignItems: "center", gap: GAP, padding: `${PADV}px ${PAD}px`, width: W, borderBottom: `2px solid ${LINE}`,
        backgroundImage: `linear-gradient(90deg, ${team.primary}66, ${PANEL} 60%)` }}>
        <div style={{ display: "flex", width: MID_W }}>{mid.node}</div>
        <div style={{ display: "flex", flexDirection: "column", alignItems: "center", width: BOX_W, padding: 14, borderRadius: 14, border: `3px solid ${tone}`, backgroundColor: "rgba(7,10,20,.55)" }}>{box.node}</div>
      </div>
    ),
  };
}

// ---------------------------------------------------------------- the rest

/** The legend, the estimate note and any "nobody holds" line: small text under the panels. */
function footnotes(c: Ctx, part: LineupPart): Blk {
  const lines: string[] = [];
  lines.push("B Bronze, S Silver, G Gold, X X-Factor. NEW is a swap or a fill, UP is a higher tier, MOVE is another slot, FIX is a rule fix. Dim abilities stay as they are.");
  if (part.rows.some((r) => r.chips.some((ch) => ch.estimated))) lines.push("EST is a tier whose requirements we estimated from league data.");
  lines.push("The pairing bonuses are our estimates. EA does not publish them, so they only break close calls.");
  if (part.moreLinks > 0) lines.push(`${part.moreLinks} smaller link${part.moreLinks === 1 ? "" : "s"} not shown. The team planner on the site lists every one.`);
  return stack(lines.map((t) => para(c, t, { size: MIN_TEXT, color: SOFT, width: INNER, lh: 1.25 })), 4);
}

export type LineupLayout = { height: number; body: ReactNode[] };

/**
 * Every block of one lineup picture, and how tall it has to be. `partNote` names what this picture is when the
 * whole team is drawn as two ("Offense, picture 1 of 2").
 */
export function lineupRecLayout(m: Metrics, model: LineupRecModel, part: LineupPart, partNote: string | null = null, density: Density = 0): LineupLayout {
  const c: Ctx = { m };
  const blocks: ReactNode[] = [];
  let h = 0;
  const add = (b: Blk, wrap?: (n: ReactNode) => ReactNode, extra = 0) => { blocks.push(wrap ? wrap(b.node) : b.node); h += b.h + extra; };

  add(header(c, model, part, partNote));

  // One block per player, in lineup order
  const rows = part.rows.length
    ? part.rows.map((r) => playerRow(c, r, density))
    : [para(c, "No players with ability slots here.", { size: 30, color: SOFT, width: INNER, lh: 1.2 })];
  add(stack(rows), (n) => <div style={{ display: "flex", flexDirection: "column", padding: `6px ${PAD}px 0` }}>{n}</div>, 6);

  // Panels: how abilities help each other, gaps, starters with no slots
  const panels: Blk[] = [];
  if (part.sentences.length) panels.push(panel(c, "Helps each other", GREEN, part.sentences.map((s) => bullet(c, s.text, GREEN))));
  if (part.gaps.length) panels.push(panel(c, "Gaps", AMBER, part.gaps.map((t) => bullet(c, t, AMBER))));
  if (part.noSlots.length) panels.push(panel(c, "No ability slots", TEAL, [bullet(c, `${part.noSlots.join(", ")}: no slots unlocked yet.`, TEAL)]));
  if (panels.length) add(stack(panels, 16), (n) => <div style={{ display: "flex", flexDirection: "column", padding: `18px ${PAD}px 0` }}>{n}</div>, 18);

  add(footnotes(c, part), (n) => <div style={{ display: "flex", flexDirection: "column", padding: `16px ${PAD}px 0` }}>{n}</div>, 16);
  h += 18;
  return { height: Math.ceil(h + SLACK), body: blocks };
}

export type LineupPicture = { id: LineupPart["id"]; part: LineupPart; note: string | null; layout: LineupLayout; density: Density };

/** One part at the loosest density that fits MAX_HEIGHT (or the tightest, when none does). */
function fitted(m: Metrics, model: LineupRecModel, part: LineupPart, note: string | null): LineupPicture {
  let layout = lineupRecLayout(m, model, part, note, 0), density: Density = 0;
  for (const d of [1, 2] as const) {
    if (layout.height <= MAX_HEIGHT) break;
    layout = lineupRecLayout(m, model, part, note, d);
    density = d;
  }
  return { id: part.id, part, note, layout, density };
}

const splitNote = (model: LineupRecModel, part: LineupPart) => `${part.title} (picture ${(model.split ?? []).indexOf(part) + 1} of ${(model.split ?? []).length})`;

/**
 * The pictures a lineup is drawn as: one, or Offense, Defense and (when a kicker or punter has slots) Special teams
 * when the whole team would be taller than MAX_HEIGHT. A single side or group that is too tall is drawn tighter
 * (Density) rather than cut: every player stays.
 */
export function lineupPictures(m: Metrics, model: LineupRecModel): LineupPicture[] {
  const whole = lineupRecLayout(m, model, model.whole);
  if (!model.split) return [fitted(m, model, model.whole, null)];
  if (whole.height <= MAX_HEIGHT) return [{ id: "all", part: model.whole, note: null, layout: whole, density: 0 }];
  return model.split.map((part) => fitted(m, model, part, splitNote(model, part)));
}

/**
 * The picture for one requested part. An old signed link keeps working after a sync changes how tall the team is:
 * any part that exists for the filter is drawn, whether or not it is the plan today's data would choose.
 */
export function lineupPictureFor(m: Metrics, model: LineupRecModel, which: LineupPart["id"]): LineupPicture | null {
  if (which === "all") return fitted(m, model, model.whole, null);
  const part = model.split?.find((p) => p.id === which);
  return part ? fitted(m, model, part, splitNote(model, part)) : null;
}

export function lineupRecNode(layout: LineupLayout, height = layout.height) {
  return (
    <div style={{ width: W, height, display: "flex", flexDirection: "column", backgroundColor: BG, color: INK, fontFamily: "Barlow Condensed" }}>
      {layout.body.map((b, i) => <div key={i} style={{ display: "flex", flexDirection: "column" }}>{b}</div>)}
    </div>
  );
}

/** One picture as a PNG response. Null when the lineup has no such part (a position group has only "all"). */
export async function renderLineupRec(model: LineupRecModel, which: LineupPart["id"]) {
  const m = await abilityRecMetrics();
  const pic = lineupPictureFor(m, model, which);
  if (!pic) return null;
  const fonts = await cardFonts();
  return new ImageResponse(lineupRecNode(pic.layout), { width: W, height: pic.layout.height, fonts, headers: { "cache-control": "public, max-age=600, s-maxage=3600" } });
}
