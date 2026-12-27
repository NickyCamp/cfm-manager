/** @jsxRuntime automatic */
// The /rules pictures: an overview with one tile per section, and a section drawn as paragraphs, bullets and tables. Same look as the store
// guide (storeInfoImage.tsx): dark ledger, Barlow Condensed, a header strip, 1000 px wide with text of 20 px and up. Satori needs the
// height up front, so every text is measured from the fonts (fontMetrics.ts), and a long one is split over several pictures.
import type { ReactElement } from "react";
import { ImageResponse } from "next/og";
import { SECTION_GROUPS } from "../league/ruleGroups";
import { limitsOf, unchecked, type CapTable, type CardContent, type CheckedLine } from "../league/rulesCards";
import { rulesBlocks, type RulesSection } from "../league/rulesText";
import { cardFonts } from "./cardImage";
import { woffMetrics, wrapCount, type FontMetrics } from "./fontMetrics";

const BG = "#070a14", PANEL = "#0d1324", LINE = "#222a44", INK = "#eceff8", SOFT = "#8a93b2", GREEN = "#1f7a4d";
export const RULES_W = 1000;
/** The tallest one picture gets, and the most pictures one reply carries. */
export const RULES_MAX_H = 1600, RULES_MAX_PAGES = 4;
export const RULES_REST = "The rest is on the site.";
const PAD = 32, INNER = RULES_W - 2 * PAD, BODY_PAD = 20;
const TEXT = 28, TEXT_LINE = 36, MARK = 30;
/** A paragraph or bullet longer than this many lines is cut there, so it can go over two pictures. */
const CHUNK = 12;
const GAP = 12, TILE_W = (INNER - GAP) / 2;

export type RulesPicture = { node: ReactElement; height: number };
type Block = { node: ReactElement; height: number };
type Measure = { bold: FontMetrics; heavy: FontMetrics };

let measure: Promise<Measure> | null = null;
const metrics = () => (measure ||= cardFonts().then((all) => {
  const of = (weight: number) => woffMetrics(all.find((f) => f.name === "Barlow Condensed" && f.weight === weight)!.data);
  return { bold: of(700), heavy: of(800) };
}));

// ---------- the words ----------

/** Symbols the font doesn't have that mean something in a rule, and how each is spelled out. */
const SPELLED = new Map(([
  ["(yes)", "✅✔✓☑"], ["(no)", "❌❎✖✗✘🚫⛔"], ["->", "→➡➔➜➝➞⇒⟶⟹"], ["<-", "←⬅⇐⟵⟸"], ["<->", "↔⇔⟷⟺"], [">=", "≥"], ["<=", "≤"], ["!=", "≠"],
] as const).flatMap(([words, symbols]) => [...symbols].map((ch) => [ch, words] as const)));
/** Characters that only change how the one before them looks: variation selectors, joiners and skin tones. */
const DECORATION = /[\p{Variation_Selector}\p{Emoji_Modifier}\u200b-\u200f\u2060]/u;

/** A line as the picture writes it: Discord's markdown marks taken off (strikethrough stays, so a struck rule doesn't read as a
 *  live one) and symbols the font doesn't have spelled out. Throws when anything else would be lost (a mention or server emoji
 *  only Discord can show, a symbol or letter the font lacks): the reply is then the text one. */
function plain(font: FontMetrics, line: string): string {
  if (/<(?:@[!&]?|#|t:|a?:\w+:|\/[^<>:]+:)-?\d+/.test(line)) throw new Error("the rules use something only Discord can show");
  const bare = line
    .replace(/\[([^\]]+)\]\(<?(https?:\/\/[^)\s>]+)>?\)/g, "$1 ($2)")
    .replace(/^\s*(?:-#|>)\s+/, "")
    .replace(/\*\*(.+?)\*\*/g, "$1")
    .replace(/__(.+?)__/g, "$1")
    .replace(/(?<![\w*])\*(?![\s*])([^*]+?)(?<![\s*])\*(?![\w*])/g, "$1")
    .replace(/`/g, "")
    .replace(/[\u2010-\u2012]/g, "-");
  return [...bare].map((ch) => {
    if (/\s/.test(ch)) return " ";
    if (font.has(ch)) return ch;
    const words = SPELLED.get(ch);
    if (words) return ` ${words} `;
    if (DECORATION.test(ch)) return "";
    throw new Error(`the font can't write U+${ch.codePointAt(0)!.toString(16).toUpperCase()}`);
  }).join("").replace(/\s+/g, " ").trim();
}

const lineCount = (font: FontMetrics, text: string, size: number, width: number) => wrapCount(font, text, size, width);

/** `text` in pieces of at most CHUNK lines, cut between words (a single word longer than that, inside it). */
function chunks(font: FontMetrics, text: string, size: number, width: number): string[] {
  const fits = (s: string) => lineCount(font, s, size, width) <= CHUNK;
  const out: string[] = [];
  let cur = "";
  for (const word of text.split(" ")) {
    const next = cur ? `${cur} ${word}` : word;
    if (fits(next)) { cur = next; continue; }
    if (cur) out.push(cur);
    cur = word;
    while (!fits(cur)) {
      let n = cur.length;
      while (n > 1 && !fits(cur.slice(0, n))) n = Math.floor(n * 0.9);
      out.push(cur.slice(0, n));
      cur = cur.slice(n);
    }
  }
  if (cur) out.push(cur);
  return out;
}

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1).trimEnd()}…` : s);

// ---------- the pieces ----------

/** A paragraph (no `bullet`) or a bullet, in one block or, when very long, several. */
function textBlocks(m: Measure, raw: string, bullet: boolean, gap: number): Block[] {
  const heading = !bullet && /^\s*#{1,3}\s+/.test(raw);
  const weight = heading ? 800 : 700;
  const font = heading ? m.heavy : m.bold;
  const text = plain(font, heading ? raw.replace(/^\s*#{1,3}\s+/, "") : raw);
  if (!text) return [];
  const width = bullet ? INNER - MARK : INNER;
  const parts = chunks(font, text, TEXT, width);
  return parts.map((part, i) => {
    const after = i === parts.length - 1 ? gap : 0;
    const height = lineCount(font, part, TEXT, width) * TEXT_LINE + after;
    return {
      height,
      node: (
        <div style={{ display: "flex", flexShrink: 0, paddingBottom: after }}>
          {bullet && <div style={{ display: "flex", width: MARK }}>{i === 0 && <div style={{ display: "flex", width: 10, height: 10, marginTop: 13, borderRadius: 2, backgroundColor: GREEN }} />}</div>}
          <div style={{ display: "flex", width, fontSize: TEXT, fontWeight: weight, lineHeight: TEXT_LINE / TEXT, wordBreak: "break-word" }}>{part}</div>
        </div>
      ),
    };
  });
}

/** A small table of two columns: what, and its number. */
type Table = { title: string; head: [string, string]; groups: { sub?: string; rows: [string, string][] }[] };
const TABLE_W = 640, CELL_PAD = 16, VALUE_W = 220, ROW = 40, TABLE_TITLE = 42, TABLE_HEAD = 34;

/** The whole table in one block: it is never split over two pictures. */
function tableBlock(m: Measure, t: Table): Block {
  const rows = t.groups.reduce((n, g) => n + g.rows.length, 0), subs = t.groups.filter((g) => g.sub).length;
  const height = 4 + TABLE_TITLE + TABLE_HEAD + rows * ROW + subs * TABLE_HEAD;
  const cell = (words: string, font: FontMetrics) => plain(font, words);
  const head = (left: string, right: string, key: string) => (
    <div key={key} style={{ display: "flex", flexShrink: 0, height: TABLE_HEAD, justifyContent: "space-between", alignItems: "center", padding: `0 ${CELL_PAD}px`, borderTop: `1px solid ${LINE}`, fontSize: 20, fontWeight: 700, color: SOFT }}>
      <div style={{ display: "flex" }}>{cell(left, m.bold)}</div>
      <div style={{ display: "flex" }}>{cell(right, m.bold)}</div>
    </div>
  );
  return {
    height: height + 18,
    node: (
      <div style={{ display: "flex", flexDirection: "column", flexShrink: 0, width: TABLE_W, height, marginBottom: 18, border: `2px solid ${LINE}`, borderRadius: 8, backgroundColor: PANEL }}>
        <div style={{ display: "flex", flexShrink: 0, height: TABLE_TITLE, alignItems: "center", padding: `0 ${CELL_PAD}px`, fontSize: 26, fontWeight: 800 }}>{cell(t.title, m.heavy)}</div>
        {head(t.head[0], t.head[1], "head")}
        {t.groups.flatMap((g, i) => [
          ...(g.sub ? [head(g.sub, "", `sub-${i}`)] : []),
          ...g.rows.map(([label, value], k) => (
            <div key={`${i}-${k}`} style={{ display: "flex", flexShrink: 0, height: ROW, justifyContent: "space-between", alignItems: "center", padding: `0 ${CELL_PAD}px`, borderTop: `1px solid ${LINE}` }}>
              <div style={{ display: "flex", width: TABLE_W - 4 - 2 * CELL_PAD - VALUE_W, fontSize: 26, fontWeight: 700 }}>{cell(label, m.bold)}</div>
              <div style={{ display: "flex", width: VALUE_W, justifyContent: "flex-end", fontSize: 28, fontWeight: 800 }}>{cell(value, m.heavy)}</div>
            </div>
          )),
        ])}
      </div>
    ),
  };
}

const capsTable = (c: CapTable): Table => ({
  title: c.title,
  head: ["Per player in one game", "Most"],
  groups: [
    { rows: c.players.map((r): [string, string] => [r.label, r.max.toLocaleString("en-US")]) },
    ...(c.points === undefined ? [] : [{ sub: "For the whole team in one game", rows: [["Points a user's team scores", `${c.points}`]] as [string, string][] }]),
  ],
});

/** Lines from the settings. The stat limits are one table where their sentences would be. */
function limitBlocks(m: Measure, lines: CheckedLine[], caps?: CapTable): Block[] {
  const out: Block[] = [];
  let run: string[] = [], drawn = false;
  const flush = () => { out.push(...bodyBlocks(m, { title: "", checked: true, lines: run })); run = []; };
  for (const l of lines) {
    if (!caps || l.part !== "caps") { run.push(l.text); continue; }
    if (drawn) continue;
    flush();
    out.push(tableBlock(m, capsTable(caps)));
    drawn = true;
  }
  flush();
  return out;
}

/** `blocks` under a label, which never ends a picture by itself. */
const labelled = (words: string, blocks: Block[]): Block[] => (blocks.length ? [together(label(words), blocks[0]), ...blocks.slice(1)] : []);

function bodyBlocks(m: Measure, s: RulesSection): Block[] {
  return rulesBlocks(s).flatMap((b) => b.lines.flatMap((l, i) => textBlocks(m, l, b.list, b.list && i < b.lines.length - 1 ? 8 : 18)));
}

/** The league's note about rules that aren't its saved ones, in a box. */
function noteBlock(m: Measure, note: string): Block {
  const width = INNER - 36, size = 24, line = 30;
  const text = plain(m.bold, note);
  const height = lineCount(m.bold, text, size, width) * line + 24;
  return {
    height: height + 18,
    node: (
      <div style={{ display: "flex", flexShrink: 0, height, marginBottom: 18, padding: "10px 16px", border: `2px solid ${LINE}`, borderRadius: 8, backgroundColor: PANEL }}>
        <div style={{ display: "flex", width, fontSize: size, fontWeight: 700, lineHeight: line / size, color: SOFT }}>{text}</div>
      </div>
    ),
  };
}

/** A line across the picture that starts a part of it. */
function label(words: string): Block {
  return {
    height: 56,
    node: <div style={{ display: "flex", flexShrink: 0, height: 42, marginBottom: 14, alignItems: "flex-end", borderBottom: `1px solid ${LINE}`, paddingBottom: 6, fontSize: 24, fontWeight: 800, color: SOFT, textTransform: "uppercase", letterSpacing: 1 }}>{words}</div>,
  };
}
const together = (a: Block, b: Block): Block => ({ height: a.height + b.height, node: <div style={{ display: "flex", flexDirection: "column", flexShrink: 0 }}>{a.node}{b.node}</div> });

// ---------- the pictures ----------

/** The blocks over as many pictures as they need, at most RULES_MAX_PAGES: what doesn't fit ends with a line saying where it is. */
function paginate(blocks: Block[], room: number): Block[][] {
  const tall = (page: Block[]) => page.reduce((n, b) => n + b.height, 0);
  const pages: Block[][] = [[]];
  for (const b of blocks) {
    let page = pages[pages.length - 1];
    if (page.length && tall(page) + b.height > room) pages.push(page = []);
    page.push(b);
  }
  if (pages.length > RULES_MAX_PAGES) {
    pages.length = RULES_MAX_PAGES;
    const last = pages[RULES_MAX_PAGES - 1];
    const rest: Block = { height: 48, node: <div style={{ display: "flex", flexShrink: 0, height: 48, alignItems: "center", fontSize: 26, fontWeight: 800, color: SOFT }}>{RULES_REST}</div> };
    while (last.length && tall(last) + rest.height > room) last.pop();
    last.push(rest);
  }
  return pages;
}

function pictures(m: Measure, o: { leagueName: string; title: string; badge?: string; blocks: Block[] }): RulesPicture[] {
  const titleW = INNER - (o.badge ? 190 : 0);
  const title = plain(m.heavy, o.title).toUpperCase() || "RULES";
  const titleH = lineCount(m.heavy, title, 46, titleW) * 50;
  const head = 16 + 28 + titleH + 16 + 2;
  // an emoji in the league's name is only left off here (the embed's title has it): it mustn't cost the league its pictures
  const league = clip(plain(m.bold, o.leagueName.replace(/[\p{Extended_Pictographic}\p{Regional_Indicator}]/gu, "")), 44);
  const pages = paginate(o.blocks, RULES_MAX_H - head - 2 * BODY_PAD);
  return pages.map((page, k) => {
    const height = head + 2 * BODY_PAD + page.reduce((n, b) => n + b.height, 0);
    const small = [league, "Rules", pages.length > 1 ? `${k + 1} of ${pages.length}` : ""].filter(Boolean).join(" · ");
    return {
      height,
      node: (
        <div style={{ width: RULES_W, height, display: "flex", flexDirection: "column", backgroundColor: BG, color: INK, fontFamily: "Barlow Condensed" }}>
          <div style={{ display: "flex", flexShrink: 0, justifyContent: "space-between", alignItems: "center", height: head, padding: `0 ${PAD}px`, borderBottom: `2px solid ${LINE}`, backgroundImage: `linear-gradient(90deg, ${GREEN}44, ${PANEL} 60%)` }}>
            <div style={{ display: "flex", flexDirection: "column", width: titleW }}>
              <span style={{ fontSize: 22, fontWeight: 700, color: SOFT, textTransform: "uppercase", letterSpacing: 1, lineHeight: 28 / 22 }}>{small}</span>
              <span style={{ fontSize: 46, fontWeight: 800, lineHeight: 50 / 46, wordBreak: "break-word" }}>{title}</span>
            </div>
            {o.badge && <div style={{ display: "flex", padding: "6px 16px", borderRadius: 6, border: `2px solid ${GREEN}`, fontSize: 26, fontWeight: 800, textTransform: "uppercase" }}>{o.badge}</div>}
          </div>
          <div style={{ display: "flex", flexDirection: "column", padding: `${BODY_PAD}px ${PAD}px` }}>{page.map((b, i) => <div key={i} style={{ display: "flex", flexDirection: "column", flexShrink: 0 }}>{b.node}</div>)}</div>
        </div>
      ),
    };
  });
}

/** Whether a card's tile and header say CHECKED: the site checks at least one of its lines. */
const badged = (s: CardContent) => limitsOf(s).some((l) => !unchecked(l.part));

/** One tile per section, two to a row, under the Rules page's group names when there's more than one: its title, how much is in
 *  it, and whether the site checks it. */
export async function rulesOverviewPictures(leagueName: string, sections: CardContent[], note?: string): Promise<RulesPicture[]> {
  const m = await metrics();
  const textW = TILE_W - 4 - 32;
  const lines = (s: RulesSection) => rulesBlocks(s).reduce((sum, b) => sum + b.lines.length, 0);
  const tile = (s: CardContent) => {
    const title = chunks(m.heavy, plain(m.heavy, s.title) || "Untitled", 30, textW).join(" ");
    const limits = s.checked ? 0 : limitsOf(s).length;
    const n = lines(s) + limits;
    const word = s.checked || limits ? "rule" : "line";
    const count = n ? `${n} ${word}${n === 1 ? "" : "s"}` : "Nothing written yet";
    return { title, count, checked: badged(s), height: 4 + 16 + lineCount(m.heavy, title, 30, textW) * 34 + 4 + 28 };
  };
  const tileRows = (list: CardContent[]): Block[] => {
    const tiles = list.map(tile);
    const rows: Block[] = [];
    for (let i = 0; i < tiles.length; i += 2) {
      const pair = tiles.slice(i, i + 2);
      const height = Math.max(...pair.map((t) => t.height));
      rows.push({
        height: height + GAP,
        node: (
          <div style={{ display: "flex", flexShrink: 0, height, marginBottom: GAP, gap: GAP }}>
            {pair.map((t, k) => (
              <div key={k} style={{ display: "flex", flexDirection: "column", justifyContent: "space-between", width: TILE_W, height, padding: "8px 16px", borderRadius: 10, border: `2px solid ${t.checked ? GREEN : LINE}`, backgroundColor: PANEL }}>
                <div style={{ display: "flex", width: textW, fontSize: 30, fontWeight: 800, lineHeight: 34 / 30, wordBreak: "break-word" }}>{t.title}</div>
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", height: 28 }}>
                  <span style={{ fontSize: 22, fontWeight: 700, color: SOFT }}>{t.count}</span>
                  {t.checked && <div style={{ display: "flex", padding: "1px 10px", borderRadius: 6, backgroundColor: GREEN, fontSize: 20, fontWeight: 800 }}>CHECKED</div>}
                </div>
              </div>
            ))}
          </div>
        ),
      });
    }
    return rows;
  };
  const groups = SECTION_GROUPS.map(([key, name]) => ({ name, list: sections.filter((s) => (s.group ?? "other") === key) })).filter((g) => g.list.length);
  const rows = groups.flatMap((g) => (groups.length > 1 ? labelled(g.name, tileRows(g.list)) : tileRows(g.list)));
  return pictures(m, { leagueName, title: "League rules", blocks: [...(note ? [noteBlock(m, note)] : []), ...rows] });
}

/** One section: its limits from the settings, then the league's own words. Lines that nothing checks are set apart, as the
 *  site's Rules page does. */
export async function rulesSectionPictures(leagueName: string, s: CardContent, note?: string): Promise<RulesPicture[]> {
  const m = await metrics();
  const limits = limitsOf(s);
  const written = s.checked ? [] : s.lines;
  const both = limits.length > 0 && written.some((l) => l.trim());
  const checked = limitBlocks(m, limits.filter((l) => !unchecked(l.part)), s.caps);
  const rest = limitBlocks(m, limits.filter((l) => unchecked(l.part)).map((l) => ({ ...l, text: l.text.replace(" (not checked by the site)", "") })), s.caps);
  const own = bodyBlocks(m, { title: s.title, lines: written });
  const body = [
    ...(both ? labelled("Checked by the site", checked) : checked),
    ...labelled("Not checked by the site", rest),
    ...(both ? labelled("Written rules", own) : own),
  ];
  const blocks = [...(note ? [noteBlock(m, note)] : []), ...(body.length ? body : textBlocks(m, "Nothing written here yet.", false, 0))];
  return pictures(m, { leagueName, title: s.title, badge: badged(s) ? "Checked" : undefined, blocks });
}

export async function renderRulesPicture({ node, height }: RulesPicture): Promise<ImageResponse> {
  return new ImageResponse(node, { width: RULES_W, height, fonts: await cardFonts() });
}
