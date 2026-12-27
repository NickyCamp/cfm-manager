// /rules [section]: the league's rules in Discord, from the same text and the same cards as the site's Rules page
// (league/rulesText.ts, rulesCards.ts).
// No section: an overview picture of the sections. With one: that section as pictures (rulesImage.tsx). When a picture can't be
// drawn or sent, the reply is the text one: the list of sections, or the section in as many embeds as Discord's limits allow.

import { KNEEL_HEAD, kneelValue, timeoutWords } from "@/lib/league/kneelChart";
import { SECTION_GROUP_LABEL, SECTION_GROUPS } from "@/lib/league/ruleGroups";
import { rulesFrom } from "@/lib/league/rules";
import { cardsOrPlain, limitsOf, unchecked, type CardContent, type RulesCard } from "@/lib/league/rulesCards";
import { leagueRulesText, type LeagueRulesText, type RulesLeague } from "@/lib/league/rulesLoad";
import { nestLines, rulesToText } from "@/lib/league/rulesText";
import { BRAND, clip, type Embed, type FileUpload, type Message } from "./api";
import { drawPng } from "./pictures";
import { renderRulesPicture, rulesOverviewPictures, rulesSectionPictures, type RulesPicture } from "./rulesImage";

/** Discord's limits: one embed's description, and everything in one message's embeds together. */
const DESCRIPTION_MAX = 4096, TOTAL_MAX = 6000;

export type RulesEnv = {
  base: string;
  /** Run in the league's own server, whose people are its members: they see the store's items (/myleague can pick any league). */
  seesStore?: boolean;
  store?: (lg: RulesLeague) => Promise<string[] | null>;
  load?: (lg: RulesLeague) => Promise<LeagueRulesText>;
  draw?: typeof drawPng;
};

const say = (content: string): Message => ({ content, allowed_mentions: { parse: [] } });

/** The titles for the section box. Settings only: no database read, so it answers in time. */
export function rulesChoices(lg: RulesLeague, typed: string): { name: string; value: string }[] {
  const q = typed.trim().toLowerCase();
  const { rules } = rulesFrom(lg.settings);
  return cardsOrPlain(rulesToText(rules), rules)
    .filter((s) => s.title.toLowerCase().includes(q))
    .slice(0, 25)
    .map((s) => ({ name: s.title, value: s.title }));
}

/** The section asked for: its title whatever the capitals, or the only one with those words in it. */
function find(sections: RulesCard[], asked: string): number {
  const q = asked.trim().toLowerCase();
  const exact = sections.findIndex((s) => s.title.toLowerCase() === q);
  if (exact >= 0) return exact;
  const near = sections.flatMap((s, i) => (s.title.toLowerCase().includes(q) ? [i] : []));
  return near.length === 1 ? near[0] : -1;
}

/** `text` in pieces of at most `max` characters, cut between lines, else between words. */
function pieces(text: string, max: number): string[] {
  const out: string[] = [];
  let rest = text;
  while (rest.length > max) {
    const head = rest.slice(0, max + 1);
    let cut = head.lastIndexOf("\n");
    if (cut < max / 2) cut = head.lastIndexOf(" ");
    if (cut < max / 2) cut = max;
    out.push(rest.slice(0, cut).trimEnd());
    rest = rest.slice(cut).replace(/^\n+|^ +/, ""); // only at the start
  }
  if (rest.trim()) out.push(rest);
  return out;
}

/** A card as the text reply writes it: its limits from the settings, then the league's own words, then the kneel chart. */
function textLines(s: CardContent): string[] {
  const lines = ruleLines(s);
  if (!s.kneel) return lines;
  const chart = [`**${KNEEL_HEAD[0]} → ${KNEEL_HEAD[1].toLowerCase()}**`, ...s.kneel.map((r) => `• ${timeoutWords(r.timeouts)}: ${kneelValue(r).toLowerCase()}`)];
  return lines.length ? [...lines, "", ...chart] : chart;
}

function ruleLines(s: CardContent): string[] {
  const limits = limitsOf(s);
  if (s.checked) return limits.map((l) => `• ${l.text}`);
  // sub-points as Discord nests them, however they were indented; the same ones the pictures nest
  const own = nestLines(s.lines);
  if (!limits.length) return own;
  if (!s.lines.some((l) => l.trim())) return limits.map((l) => `• ${l.text}`);
  const checked = limits.filter((l) => !unchecked(l.part)), rest = limits.filter((l) => unchecked(l.part));
  return [
    ...(checked.length ? ["**Checked by the site**", ...checked.map((l) => `• ${l.text}`)] : []),
    ...(rest.length ? ["**Not checked by the site**", ...rest.map((l) => `• ${l.text.replace(" (not checked by the site)", "")}`)] : []),
    "**Written rules**", ...own,
  ];
}

/** The overview's list, under the Rules page's group names when there's more than one. */
function sectionList(sections: RulesCard[]): string[] {
  const groups = SECTION_GROUPS.map(([key]) => ({ key, titles: sections.filter((s) => s.group === key).map((s) => `• ${s.title}`) })).filter((g) => g.titles.length);
  return groups.flatMap((g) => (groups.length > 1 ? [`**${SECTION_GROUP_LABEL[g.key]}**`, ...g.titles] : g.titles));
}

/** One section as embeds: each description within 4096 and everything within 6000, the rest left to the site. */
export function sectionEmbeds(league: string, s: CardContent, url: string, note?: string): Embed[] {
  const footer = `${clip(league, 100)} rules`;
  const more = `\n… [The rest is on the site](${url})`;
  const body = [note ? `*${note}*` : "", ...textLines(s)].filter((l, i) => i > 0 || l).join("\n").trim() || "Nothing written here yet.";
  let room = TOTAL_MAX - s.title.length - footer.length;
  const out: string[] = [];
  for (let rest = body; rest;) {
    const max = Math.min(DESCRIPTION_MAX, room);
    if (rest.length <= max) { out.push(rest); break; }
    let [first] = pieces(rest, max);
    // Discord trims the start of a description, so the next one mustn't open on a sub-point: it takes the line it's under
    if (/^\s*\n {2}- /.test(rest.slice(first.length))) {
      const line = first.search(/\n(?! {2}- )[^\n]*(?:\n {2}- [^\n]*)*$/);
      if (line > max / 2) first = first.slice(0, line).trimEnd();
    }
    // past a line break the indent is the line's own; a cut inside a line leaves only the space between its words
    const after = rest.slice(first.length);
    const left = /^\s*\n/.test(after) ? after.replace(/^\s*\n/, "") : after.replace(/^ +/, "");
    // room for another embed, or this is the last one and it says where the rest is
    if (room - first.length > 200) { out.push(first); room -= first.length; rest = left; }
    else { out.push(pieces(rest, max - more.length)[0] + more); break; }
  }
  return out.map((description, i) => ({
    color: BRAND,
    ...(i === 0 ? { title: s.title, url } : {}),
    description,
    ...(i === out.length - 1 ? { footer: { text: footer } } : {}),
  }));
}

/** `text` (today's reply) as pictures: one embed each, the title and link on the first and the footer on the last (embeds that
 *  share a link would be merged into a thumbnail grid). The text reply when any picture can't be drawn, and again when Discord
 *  refuses the upload (fileFallback). Never throws. */
async function pictured(text: Message, layout: () => Promise<RulesPicture[]>, env: RulesEnv): Promise<Message> {
  let files: FileUpload[];
  try {
    const drawn = await Promise.all((await layout()).map((p, i) => (env.draw ?? drawPng)(() => renderRulesPicture(p), `rules-${i + 1}.png`)));
    files = drawn.filter((f): f is FileUpload => Boolean(f));
    if (!files.length || files.length < drawn.length) return text;
  } catch (e) {
    console.error("/rules picture failed", (e as Error).message);
    return text;
  }
  const { title, url } = text.embeds![0], footer = text.embeds![text.embeds!.length - 1].footer;
  return {
    embeds: files.map((f, i) => ({
      color: BRAND,
      ...(i === 0 ? { title, url } : {}),
      image: { url: `attachment://${f.filename}` },
      ...(i === files.length - 1 ? { footer } : {}),
    })),
    files,
    fileFallback: () => text,
    allowed_mentions: { parse: [] },
  };
}

export async function rulesCmd(lg: RulesLeague, asked: string, env: RulesEnv): Promise<Message> {
  const url = `${env.base}/l/${lg.slug}/rules`;
  try {
    const { sections: plain, note, rules } = await (env.load ? env.load(lg) : leagueRulesText(lg, { seesStore: env.seesStore, store: env.store }));
    const sections = cardsOrPlain(plain, rules);
    if (!sections.length) return say(`**${lg.name}** has no rules written yet: ${url}`);
    if (!asked.trim()) {
      const list = [note ? `*${note}*\n` : "", ...sectionList(sections)].filter(Boolean).join("\n");
      const link = `\n\n[Read them all on the site](${url})`;
      const text: Message = {
        embeds: [{ color: BRAND, title: clip(`${lg.name}: league rules`, 256), url, description: clip(list, DESCRIPTION_MAX - link.length) + link, footer: { text: "/rules section: shows one here" } }],
        allowed_mentions: { parse: [] },
      };
      return await pictured(text, () => rulesOverviewPictures(lg.name, sections, note), env);
    }
    const i = find(sections, asked);
    if (i < 0) return say(`There's no section called **${clip(asked.replace(/[*`_~|]/g, ""), 100)}**. Pick one from the list as you type, or read them all: ${url}`);
    const text: Message = { embeds: sectionEmbeds(lg.name, sections[i], `${url}#${sections[i].anchor}`, note), allowed_mentions: { parse: [] } };
    return await pictured(text, () => rulesSectionPictures(lg.name, sections[i], note), env);
  } catch (e) {
    console.error(`/rules failed for ${lg.slug}`, (e as Error).message);
    return say(`Couldn't read the rules just now. They're on the site: ${url}`);
  }
}
