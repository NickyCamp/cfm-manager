// One card a topic, for the public Rules page (rulesView.ts) and /rules in Discord (discord/rulesCommand.ts) alike: a rule
// from the settings is shown at the top of the written section about it, and only where the league has none does it keep a
// card of its own. The kneel chart goes with the mercy rule. Pure.

import { KNEEL_TITLE, type KneelRow } from "./kneelChart";
import { SECTION_GROUPS, type SectionGroup } from "./ruleGroups";
import { CAP_STATS, type CapStat, type LeagueRules } from "./rules";
import { sectionAnchor, type LinePart, type LineTopic, type RulesSection } from "./rulesText";

/** The written section each topic belongs in: the first in its group with these words in the title. */
const HOMES: Record<LineTopic, [SectionGroup, RegExp]> = {
  abilities: ["abilities", /abilit/i],
  positions: ["roster", /position/i],
  roster: ["roster", /roster|salary|\bcap\b/i],
  preseason: ["roster", /roster|salary|\bcap\b/i],
  cuts: ["roster", /\bcuts?\b|waiver/i],
  trades: ["roster", /\btrad(e|es|ing)\b/i],
  resign: ["roster", /re-?sign/i],
  names: ["roster", /\bedit|\bnames?\b/i],
  skillPoints: ["roster", /skill points?/i],
  padding: ["stats", /padding/i],
  playCall: ["game", /play.?call/i],
  cpu: ["stats", /\bcpu\b/i],
};

// ---------- the stat limits as a table ----------

/** `players`: the most each player may have in one game. `points`: the most a user's team may score in one. */
export type CapTable = { title: string; players: { label: string; max: number }[]; points?: number };

const capital = (s: string) => s[0].toUpperCase() + s.slice(1);

export function capTableOf(r: LeagueRules): CapTable | undefined {
  const { on, scope, caps, teamPoints } = r.padding.playerCaps;
  if (!on) return undefined;
  const players = (Object.keys(CAP_STATS) as CapStat[]).filter((k) => caps[k] != null).map((k) => ({ label: capital(CAP_STATS[k].label), max: caps[k]! }));
  if (!players.length && teamPoints == null) return undefined;
  return { title: scope === "vsCpuPlayed" ? "Limits when playing the CPU" : "Limits in every game", players, ...(teamPoints == null ? {} : { points: teamPoints }) };
}

// ---------- the cards ----------

/** A line from the settings. `from`: the title of the checked section it came from. */
export type CheckedLine = { text: string; part?: LinePart; from: string };

/** What a card holds. A checked card's lines are its limits; a written one's are the league's own words. */
export type CardContent = RulesSection & {
  /** A written card's limits from the settings, shown above its own lines. */
  limits?: CheckedLine[];
  /** The stat limits as numbers, on the card that has their lines: drawn instead of the sentences. */
  caps?: CapTable;
  /** The kneel-out chart, on the mercy rule's card or a card of its own. */
  kneel?: KneelRow[];
};
export type RulesCard = CardContent & {
  /** Its id on the Rules page (/rules links there). */
  anchor: string;
  group: SectionGroup;
  /** Anchors of checked sections now shown in this card. */
  aliases?: string[];
};

/** A line the site doesn't check: words typed under a checked section, and settings' lines that say so. */
export const unchecked = (part: LinePart | undefined) => part === "manual" || part === "unchecked";

/** The card's lines from the settings. */
export const limitsOf = (s: CardContent): CheckedLine[] =>
  s.checked ? s.lines.map((text, i) => ({ text, part: s.parts?.[i], from: s.title })) : s.limits ?? [];

const push = <T>(map: Map<string, T[]>, key: string, value: T) => { map.set(key, [...(map.get(key) ?? []), value]); };
const GROUP_ORDER = new Map(SECTION_GROUPS.map(([key], i) => [key, i]));

/** rulesToText's sections as cards, by group. `rules`: what they were made from, for the tables. */
export function rulesCards(sections: RulesSection[], rules?: LeagueRules): RulesCard[] {
  // the anchors are numbered in the order rulesToText has them, so links made before still land
  const all = sections.map((s, i) => ({ s, anchor: sectionAnchor(s.title, i), group: s.group ?? "other" as SectionGroup }));
  const written = all.filter((x) => !x.s.checked);
  const homeOf = (topic: LineTopic) => written.find((w) => w.group === HOMES[topic][0] && HOMES[topic][1].test(w.s.title))?.anchor;

  const moved = new Map<string, CheckedLine[]>(), aliases = new Map<string, string[]>(), kept = new Map<string, CheckedLine[]>();
  for (const { s, anchor } of all.filter((x) => x.s.checked)) {
    let first: string | undefined;
    s.lines.forEach((text, k) => {
      const line = { text, part: s.parts?.[k], from: s.title };
      const home = s.topics && homeOf(s.topics[k]);
      if (!home) return push(kept, anchor, line);
      first ??= home;
      push(moved, home, line);
    });
    // a section that keeps lines keeps its anchor; else the anchor goes with its first line
    if (first && !kept.has(anchor)) push(aliases, first, anchor);
  }

  const table = rules && capTableOf(rules);
  const capsFor = (limits: CheckedLine[]) => (table && limits.some((l) => l.part === "caps") ? { caps: table } : {});

  // under the first written section about the mercy rule, else a section of its own at the end of the game day rules
  const chart = rules?.kneelChart?.on ? rules.kneelChart.rows : undefined;
  const mercy = chart && written.find((w) => /mercy/i.test(w.s.title))?.anchor;

  const cards = all.flatMap(({ s, anchor, group }): RulesCard[] => {
    const limits = (s.checked ? kept : moved).get(anchor);
    if (s.checked) {
      if (!limits) return [];
      const parts = Object.fromEntries(limits.flatMap((l, i) => (l.part ? [[i, l.part]] : [])));
      return [{ title: s.title, lines: limits.map((l) => l.text), checked: true, parts, group, anchor, ...capsFor(limits) }];
    }
    return [{
      title: s.title, lines: s.lines, group, anchor,
      ...(aliases.has(anchor) ? { aliases: aliases.get(anchor) } : {}),
      ...(limits ? { limits, ...capsFor(limits) } : {}),
      ...(anchor === mercy ? { kneel: chart } : {}),
    }];
  });
  if (chart && !mercy) {
    const title = sections.some((s) => s.title.toLowerCase() === KNEEL_TITLE.toLowerCase()) ? `${KNEEL_TITLE} (2)` : KNEEL_TITLE;
    cards.push({ title, lines: [], group: "game", anchor: sectionAnchor(title, sections.length), kneel: chart });
  }
  return cards.sort((a, b) => GROUP_ORDER.get(a.group)! - GROUP_ORDER.get(b.group)!);
}

/** rulesCards, or if that fails, the sections as they are: a fault here mustn't cost a league its rules. */
export function cardsOrPlain(sections: RulesSection[], rules?: LeagueRules): RulesCard[] {
  try {
    return rulesCards(sections, rules);
  } catch (e) {
    console.error("rules: couldn't merge the sections", (e as Error).message);
    return sections.map((s, i) => ({ ...s, group: s.group ?? "other", anchor: sectionAnchor(s.title, i) }));
  }
}
