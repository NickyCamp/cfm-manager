// The Rules page's search: what's left of each section for the words typed. Pure and small: it runs in the browser.

import type { RulesBlock } from "./rulesText";
import type { Chip, ViewGroup, ViewSection } from "./rulesView";

export const searchWords = (query: string) => query.toLowerCase().split(/\s+/).filter(Boolean);

const has = (text: string, words: string[]) => { const t = text.toLowerCase(); return words.every((w) => t.includes(w)); };
const some = <T>(xs: T[] | undefined) => (xs?.length ? xs : undefined);

/** The lines that match. A lead-in ("... when:") stays with the matches in its list, and brings its whole list when it
 *  matches itself. */
function blocksWith(blocks: RulesBlock[], words: string[]): RulesBlock[] {
  const out: RulesBlock[] = [];
  let lead: RulesBlock | undefined; // the paragraph ending in ":" just before
  for (const b of blocks) {
    const leadHit = lead !== undefined && has(lead.lines.join(" "), words);
    const lines = leadHit && b.list ? b.lines : b.lines.filter((l) => has(l, words));
    if (lines.length) {
      if (b.list && lead && !out.includes(lead)) out.push(lead);
      out.push(lines.length === b.lines.length ? b : { ...b, lines });
    }
    lead = !b.list && b.lines[b.lines.length - 1]?.trimEnd().endsWith(":") ? b : undefined;
  }
  return out;
}

/** The section with only what matches, or null if nothing does. A matching title keeps the whole section. */
export function searchSection(s: ViewSection, words: string[]): ViewSection | null {
  if (!words.length || has(s.title, words)) return s;
  const chips = (label: string, xs?: Chip[]) => some(xs?.filter((c) => has(`${label} ${c.name} ${c.note ?? ""}`, words)));
  const out: ViewSection = {
    ...s,
    blocks: blocksWith(s.blocks, words),
    banned: chips("banned", s.banned),
    limited: chips("limited", s.limited),
    moves: some(s.moves?.filter((m) => has(`${m.words} ${m.from ?? ""} ${m.to ?? ""} ${m.condition ?? ""} ${m.approval ?? ""}`, words))),
    caps: s.caps && some(s.caps.rows.filter((r) => has(`${s.caps!.title} ${r.label} ${r.max}`, words)))
      ? { title: s.caps.title, rows: s.caps.rows.filter((r) => has(`${s.caps!.title} ${r.label} ${r.max}`, words)) } : undefined,
    manual: some(s.manual?.filter((l) => has(l, words))),
    store: some(s.store?.filter((i) => has(`${i.name} ${i.effect} ${i.limit}`, words))),
    storeNote: s.storeNote && has(s.storeNote, words) ? s.storeNote : undefined,
  };
  const left = out.blocks.length || out.banned || out.limited || out.moves || out.caps || out.manual || out.store || out.storeNote;
  return left ? out : null;
}

export function searchGroups(groups: ViewGroup[], query: string): ViewGroup[] {
  const words = searchWords(query);
  if (!words.length) return groups;
  return groups
    .map((g) => ({ ...g, sections: g.sections.map((s) => searchSection(s, words)).filter((s): s is ViewSection => s !== null) }))
    .filter((g) => g.sections.length);
}
