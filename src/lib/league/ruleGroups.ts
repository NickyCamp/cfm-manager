// The groups the Rules page puts its sections under. A written section may name its group (the Rules editor's select);
// one without, as every document saved before groups, is placed by the words in its title. Pure, and safe in the browser.

export const SECTION_GROUPS = [
  ["game", "Game day"],
  ["roster", "Roster & moves"],
  ["abilities", "Abilities"],
  ["stats", "Stats & the CPU"],
  ["conduct", "League conduct"],
  ["store", "Store"],
  ["other", "Other"],
] as const;
export type SectionGroup = (typeof SECTION_GROUPS)[number][0];

export const SECTION_GROUP_LABEL = Object.fromEntries(SECTION_GROUPS) as Record<SectionGroup, string>;
export const isSectionGroup = (x: unknown): x is SectionGroup => SECTION_GROUPS.some(([key]) => key === x);

/** Title words for each group; the first group that matches wins. */
const TITLE_WORDS: [SectionGroup, RegExp][] = [
  ["store", /\bstore\b|long snapper|bulking|\bdiet\b|\bOTAs?\b|steroid|amnesty/i],
  ["stats", /\bcpu\b|stat ?padding|\bpadding\b|\bstats?\b|breakout/i],
  ["abilities", /abilit|x-?factor|\btraits?\b/i],
  ["game", /gameplay|play.?call|\boffen[cs]|\bdefen[cs]|special teams|\b(4th|fourth) down|\bmercy\b|\bchew\b|\bclock\b|disconnect|onside|no.?huddle/i],
  ["conduct", /general|setting|playbook|switch|swap|communicat|schedul|advance|stream|punish|penalt|ticket|conduct|activity|sportsmanship|force win|\badmins?\b/i],
  ["roster", /roster|\bcap\b|salary|\bcuts?\b|\bcutting\b|waiver|\b(re-?)?sign|\btrad(e|es|ing)\b|position|depth chart|formation sub|\bedit|coach|scout|coordinator|\bdraft\b|skill points?|contract|free agen|injur/i],
];

export const groupForTitle = (title: string): SectionGroup => TITLE_WORDS.find(([, words]) => words.test(title))?.[0] ?? "other";

/** The group a written section is shown under. */
export const sectionGroup = (s: { title: string; group?: SectionGroup }): SectionGroup => s.group ?? groupForTitle(s.title);
