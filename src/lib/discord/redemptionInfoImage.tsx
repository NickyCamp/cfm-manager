// The #redemption-info picture: one per live event, with the picking window, the use-by date and each option as a card of its items. Same
// look as the store guide (storeInfoImage.tsx): dark ledger, Barlow Condensed, green plates,
// 1000 px wide with text of 22 px and up. Cards sit two to a row and the picture grows with what is in them: every text's line count is
// measured from the fonts (fontMetrics.ts), because Satori needs the height up front.
import type { ReactElement, ReactNode } from "react";
import { ImageResponse } from "next/og";
import { cardFonts } from "./cardImage";
import { woffMetrics, wrapCount, type FontMetrics } from "./fontMetrics";
import { grantUseKeys } from "@/lib/redemptions/grantCheck";
import { advanceWords, closeTime } from "@/lib/redemptions/holdings";
import { DEFAULT_REDEMPTION_CATALOG, MANUAL_GRANT_TEXT } from "@/lib/redemptions/inventory";
import { DEV_STEP_KEY, MINI_OR_BULK_KEY } from "@/lib/redemptions/specials";
import type { RedemptionEvent, RedemptionOption } from "@/lib/redemptions/types";
import { effectOf } from "@/lib/store/info";
import { byKey, choiceShort, isLineOnly, pointsEffect } from "@/lib/store/catalogDoc/lookup";
import type { Catalog } from "@/lib/store/catalogDoc/types";

const BG = "#070a14", PANEL = "#0d1324", LINE = "#222a44", INK = "#eceff8", SOFT = "#8a93b2", GREEN = "#1f7a4d";
export const REDEMPTION_W = 1000;
const PAD = 32, GAP = 16, INNER = REDEMPTION_W - 2 * PAD;
const CARD_PAD = 18, QTY_W = 72, LABEL_W = 170;

export type RedemptionPictureOptions = {
  leagueName: string;
  /** Picking has closed: the picture stops asking for a pick. */
  closed?: boolean;
  /** The use-by date has passed. */
  expired?: boolean;
  /** The league's redemption inventory: what its items do (the built-in one when left out). */
  catalog?: Catalog;
};

/** "Thu, Dec 24, 12:00 AM ET". */
const et = (iso: string) => `${new Date(iso).toLocaleString("en-US", { timeZone: "America/New_York", weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }).replace(/\s+/g, " ")} ET`;

/** What one of an item does, in a few words; then, apart, what else it can be used as (the picture starts that on a new line). */
function effectParts(grantKey: string, catalog: Catalog): string[] {
  const item = byKey(catalog, grantKey);
  if (!item) return [MANUAL_GRANT_TEXT.slice(0, -1)];
  const e = item.effect;
  if (grantKey === DEV_STEP_KEY && e.kind === "dev" && e.from.length > 1 && !e.positions && !e.excludePositions) return ["One dev step on any player"];
  if (grantKey === MINI_OR_BULK_KEY && e.kind === "fixed") {
    return [`${e.choices.map(choiceShort).join(" or ")}, pick at use`];
  }
  // the store guide's own words for items of these kinds
  const own = effectOf(item);
  const others = grantUseKeys(grantKey, catalog).slice(1).map((k) => {
    const other = byKey(catalog, k)!, line = isLineOnly(pointsEffect(catalog, k)!.positions);
    // what the item's own words already said isn't said twice; the points always are
    const [points, ...rest] = effectOf(other).split(", ");
    const words = [points, ...rest.filter((w) => !own.split(", ").includes(w)), ...(line ? ["OL only"] : [])];
    return `or ${/^[aeio]/i.test(other.label) ? "an" : "a"} ${other.label} (${words.join(", ")})`;
  });
  return others.length ? [`${own},`, `${others.join(", ")}, pick at use`] : [own];
}

export const itemEffect = (grantKey: string, catalog: Catalog = DEFAULT_REDEMPTION_CATALOG): string => effectParts(grantKey, catalog).join(" ");

type Measure = { bold: FontMetrics; heavy: FontMetrics };
let measure: Promise<Measure> | null = null;
const metrics = () => (measure ||= cardFonts().then((all) => {
  const of = (weight: number) => woffMetrics(all.find((f) => f.name === "Barlow Condensed" && f.weight === weight)!.data);
  return { bold: of(700), heavy: of(800) };
}));

type Block = { node: ReactElement; height: number };
type Style = { size: number; line: number; weight: 700 | 800; color?: string };

/** A paragraph wrapped to `width`, with the height it takes. Characters the font doesn't have (emoji) are left out: the message text
 *  beside the picture still has them. */
function para(m: Measure, text: string, width: number, s: Style, key?: string | number): Block {
  const font = s.weight === 800 ? m.heavy : m.bold;
  const clean = [...text].filter((ch) => font.has(ch) || ch === " ").join("").replace(/\s+/g, " ").trim();
  const height = wrapCount(font, clean, s.size, width) * s.line;
  return { height, node: <div key={key} style={{ display: "flex", width, height, fontSize: s.size, fontWeight: s.weight, lineHeight: s.line / s.size, color: s.color ?? INK, wordBreak: "break-word" }}>{clean}</div> };
}

const column = (style: Record<string, unknown>, children: ReactNode, key?: string | number) => <div key={key} style={{ display: "flex", flexDirection: "column", ...style }}>{children}</div>;

/** One option: a green plate with its name, then its items. */
function card(m: Measure, option: RedemptionOption, width: number, catalog?: Catalog): { head: Block; items: Block[]; height: number } {
  const text = width - 4 - 2 * CARD_PAD;
  const name = para(m, option.label.toUpperCase(), text, { size: 34, line: 40, weight: 800 });
  const head: Block = { height: name.height + 20, node: <div style={{ display: "flex", height: name.height + 20, padding: `10px ${CARD_PAD}px`, backgroundColor: GREEN }}>{name.node}</div> };
  const items = option.items.map((it, n): Block => {
    const title = para(m, it.label, text - QTY_W, { size: 30, line: 34, weight: 800 }, "t");
    const effect = effectParts(it.grantKey, catalog ?? DEFAULT_REDEMPTION_CATALOG).map((part, i) => para(m, part, text - QTY_W, { size: 22, line: 27, weight: 700, color: SOFT }, `e${i}`));
    const height = 20 + title.height + effect.reduce((n, p) => n + p.height, 0) + 1;
    return {
      height,
      node: (
        <div key={it.id} style={{ display: "flex", height, padding: `10px ${CARD_PAD}px`, borderTop: `1px solid ${n ? LINE : "transparent"}` }}>
          <div style={{ display: "flex", width: QTY_W, fontSize: 34, fontWeight: 800, lineHeight: 1 }}>{`${it.qty}×`}</div>
          {column({ width: text - QTY_W }, [title.node, ...effect.map((p) => p.node)])}
        </div>
      ),
    };
  });
  return { head, items, height: head.height + items.reduce((n, i) => n + i.height, 0) + 8 + 4 };
}

/** The picture's tree and the height Satori needs up front. */
export async function redemptionInfoLayout(event: RedemptionEvent, o: RedemptionPictureOptions): Promise<Block> {
  const m = await metrics();

  const league = para(m, `${o.leagueName} · Special redemption`.toUpperCase(), INNER, { size: 22, line: 28, weight: 700, color: SOFT }, "l");
  const title = para(m, event.title.toUpperCase(), INNER, { size: 46, line: 50, weight: 800 }, "t");
  const headH = 24 + league.height + title.height + 22;

  const value = INNER - LABEL_W;
  const close = closeTime(event), advance = advanceWords(event);
  const useBy: readonly [string, string] = !event.useBy && advance ? ["Use by", `${advance.replace(/^the/, "The")}. Anything unused expires then.`]
    : !event.useBy ? ["Use by", "No use-by date: your items don't expire."]
    : o.expired ? ["Expired", `Use-by passed ${et(event.useBy)}: unused items have expired.`]
    : ["Use by", `${et(event.useBy)}. Anything unused expires then.`];
  const dates = [["Picking", `${et(event.opensAt)} to ${close ? et(close) : advance}`] as const, useBy].map(([label, words]) => {
    const p = para(m, words, value, { size: 30, line: 36, weight: 800 });
    return {
      height: p.height + 10,
      node: (
        <div key={label} style={{ display: "flex", height: p.height + 10, alignItems: "flex-start" }}>
          <div style={{ display: "flex", width: LABEL_W, fontSize: 24, fontWeight: 800, lineHeight: 1.5, color: SOFT, textTransform: "uppercase" }}>{label}</div>
          {p.node}
        </div>
      ),
    };
  });
  const datesH = 14 + dates.reduce((n, d) => n + d.height, 0) + 8;

  const perRow = event.options.length > 1 ? 2 : 1;
  const cardW = (INNER - GAP * (perRow - 1)) / perRow;
  const cards = event.options.map((opt) => ({ id: opt.id, ...card(m, opt, cardW, o.catalog) }));
  const rows: Block[] = [];
  for (let i = 0; i < cards.length; i += perRow) {
    const inRow = cards.slice(i, i + perRow);
    const height = Math.max(...inRow.map((c) => c.height));
    rows.push({
      height,
      node: (
        <div key={i} style={{ display: "flex", height, gap: GAP }}>
          {inRow.map((c) => column({ width: cardW, height, border: `2px solid ${LINE}`, borderRadius: 10, backgroundColor: PANEL, overflow: "hidden" }, [c.head.node, ...c.items.map((x) => x.node)], c.id))}
        </div>
      ),
    });
  }
  const gridH = GAP + rows.reduce((n, r) => n + r.height + GAP, 0);
  // the pick line, gone once picking has closed
  const FOOT = o.closed ? 0 : 58;

  const height = headH + 2 + datesH + gridH + FOOT;
  const node = (
    <div style={{ width: REDEMPTION_W, height, display: "flex", flexDirection: "column", backgroundColor: BG, color: INK, fontFamily: "Barlow Condensed" }}>
      {column({ height: headH + 2, padding: `24px ${PAD}px 0`, borderBottom: `2px solid ${LINE}`, backgroundImage: `linear-gradient(90deg, ${GREEN}44, ${PANEL} 60%)` }, [league.node, title.node])}
      {column({ height: datesH, padding: `14px ${PAD}px 0` }, dates.map((d) => d.node))}
      {column({ height: gridH, padding: `${GAP}px ${PAD}px 0`, gap: GAP, borderTop: `1px solid ${LINE}` }, rows.map((r) => r.node))}
      {FOOT > 0 && <div style={{ display: "flex", height: FOOT, padding: `0 ${PAD}px`, alignItems: "center", fontSize: 24, fontWeight: 700, color: SOFT }}>Pick one option on the site or with /redeem pick. Your pick is final.</div>}
    </div>
  );
  return { node, height };
}

export async function renderRedemptionInfo(event: RedemptionEvent, o: RedemptionPictureOptions): Promise<ImageResponse> {
  const { node, height } = await redemptionInfoLayout(event, o);
  return new ImageResponse(node, { width: REDEMPTION_W, height, fonts: await cardFonts() });
}
