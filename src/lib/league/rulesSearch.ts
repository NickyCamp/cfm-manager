// The Rules page's search: what's left of each section for the words typed. Pure and small: it runs in the browser.

import { KNEEL_CAPTION, KNEEL_HEAD, KNEEL_TITLE, kneelValue, timeoutWords } from "./kneelChart";
import type { RulesBlock } from "./rulesText";
import type { CapTable, Checks, Chip, Move, ViewGroup, ViewSection } from "./rulesView";

export const searchWords = (query: string) => query.toLowerCase().split(/\s+/).filter(Boolean);

const has = (text: string, words: string[]) => { const t = text.toLowerCase(); return words.every((w) => t.includes(w)); };
const some = <T>(xs: T[] | undefined) => (xs?.length ? xs : undefined);

/** A list's lines that match: a line brings its sub-points with it, and a matching sub-point keeps the line it's under. */
function linesWith(b: RulesBlock, words: string[]): RulesBlock | undefined {
  const lines: string[] = [], subs: Record<number, string[]> = {};
  let whole = true;
  b.lines.forEach((line, k) => {
    const under = b.subs?.[k] ?? [];
    const own = has(line, words);
    const hits = own ? under : under.filter((x) => has(x, words));
    if (!own && !hits.length) { whole = false; return; }
    if (hits.length < under.length) whole = false;
    if (hits.length) subs[lines.length] = hits;
    lines.push(line);
  });
  if (whole) return b;
  return lines.length ? { list: b.list, lines, ...(Object.keys(subs).length ? { subs } : {}) } : undefined;
}

/** The lines that match. A lead-in ("... when:") stays with the matches in its list, and brings its whole list when it
 *  matches itself. */
function blocksWith(blocks: RulesBlock[], words: string[]): RulesBlock[] {
  const out: RulesBlock[] = [];
  let lead: RulesBlock | undefined; // the paragraph ending in ":" just before
  for (const b of blocks) {
    const leadHit = lead !== undefined && has(lead.lines.join(" "), words);
    const found = leadHit && b.list ? b : linesWith(b, words);
    if (found) {
      if (b.list && lead && !out.includes(lead)) out.push(lead);
      out.push(found);
    }
    lead = !b.list && b.lines[b.lines.length - 1]?.trimEnd().endsWith(":") ? b : undefined;
  }
  return out;
}

// What's drawn instead of written is searched with its headings and the words the drawing left out, so that "abilities",
// "position changes" or "tickets" still find the chips, the diagram and the store's rows.

const chipsWith = (heading: string, chips: Chip[] | undefined, words: string[]) =>
  some(chips?.filter((c) => has(`${heading} ${c.name} ${c.note ?? ""} ${c.words ?? ""}`, words)));

const moveText = (m: Move) =>
  `allowed moves, position changes: ${m.words} ${m.from ?? ""} ${m.to ?? ""} ${m.condition ?? ""} ${m.approval ?? ""} ${m.from && m.from === m.to ? `any ${m.from} position` : ""}`;

function capsWith(caps: CapTable | undefined, words: string[]): CapTable | undefined {
  if (!caps) return undefined;
  const players = caps.players.filter((r) => has(`${caps.title}: each player may have at most, per player in one game. ${r.label} ${r.max}`, words));
  const points = caps.points != null && has(`${caps.title}: points a user's team scores, a user may score at most in one game. ${caps.points}`, words)
    ? caps.points : undefined;
  return players.length || points !== undefined ? { title: caps.title, players, ...(points === undefined ? {} : { points }) } : undefined;
}

/** Whether there is anything the site checks to box and tag. Asked of what's on screen, so a search can't leave a tag
 *  over nothing it checks. */
export const boxed = (c: Checks) => Boolean(c.blocks.length || c.banned || c.limited || c.moves || c.caps);

/** The rules from the settings with only what matches. A title /rules has them under keeps them all. */
function checksWith(c: Checks | undefined, words: string[]): Checks | undefined {
  if (!c || c.from.some((title) => has(title, words))) return c;
  const out: Checks = {
    ...c,
    blocks: blocksWith(c.blocks, words),
    banned: chipsWith("banned abilities", c.banned, words),
    limited: chipsWith("limited abilities, one of each per team unless marked", c.limited, words),
    moves: some(c.moves?.filter((m) => has(moveText(m), words))),
    caps: capsWith(c.caps, words),
    unchecked: some(c.unchecked?.filter((l) => has(`not checked by the site: ${l}`, words))),
  };
  return boxed(out) || out.unchecked ? out : undefined;
}

/** The section with only what matches, or null if nothing does. A matching title keeps the whole section. */
export function searchSection(s: ViewSection, words: string[]): ViewSection | null {
  if (!words.length || has(s.title, words)) return s;
  const out: ViewSection = {
    ...s,
    checks: checksWith(s.checks, words),
    blocks: blocksWith(s.blocks, words),
    // the chart is one thing: all of it or none
    kneel: s.kneel && has(`${KNEEL_TITLE} ${KNEEL_CAPTION} ${KNEEL_HEAD.join(" ")} ${s.kneel.map((r) => `${timeoutWords(r.timeouts)} ${kneelValue(r)}`).join(" ")}`, words) ? s.kneel : undefined,
    store: some(s.store?.filter((i) => has(`store items: ${i.name} ${i.price} ${i.price.toLocaleString("en-US")} Tickets ${i.effect} ${i.limit}`, words))),
    storeNote: s.storeNote && has(s.storeNote, words) ? s.storeNote : undefined,
  };
  return out.checks || out.blocks.length || out.kneel || out.store || out.storeNote ? out : null;
}

export function searchGroups(groups: ViewGroup[], query: string): ViewGroup[] {
  const words = searchWords(query);
  if (!words.length) return groups;
  return groups
    .map((g) => ({ ...g, sections: g.sections.map((s) => searchSection(s, words)).filter((s): s is ViewSection => s !== null) }))
    .filter((g) => g.sections.length);
}
