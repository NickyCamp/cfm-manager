// /rules [section]: the league's rules in Discord, from the same text as the site's Rules page (league/rulesText.ts).
// No section: the list of sections and the link. With one: that section, in as many embeds as Discord's limits allow.

import { rulesFrom } from "@/lib/league/rules";
import { leagueRulesText, type LeagueRulesText, type RulesLeague } from "@/lib/league/rulesLoad";
import { rulesToText, sectionAnchor, type RulesSection } from "@/lib/league/rulesText";
import { BRAND, clip, type Embed, type Message } from "./api";

/** Discord's limits: one embed's description, and everything in one message's embeds together. */
const DESCRIPTION_MAX = 4096, TOTAL_MAX = 6000;

export type RulesEnv = {
  base: string;
  /** Run in the league's own server, whose people are its members: they see the store's items (/myleague can pick any league). */
  seesStore?: boolean;
  store?: (lg: RulesLeague) => Promise<string[] | null>;
  load?: (lg: RulesLeague) => Promise<LeagueRulesText>;
};

const say = (content: string): Message => ({ content, allowed_mentions: { parse: [] } });

/** The titles for the section box. Settings only: no database read, so it answers in time. */
export function rulesChoices(lg: RulesLeague, typed: string): { name: string; value: string }[] {
  const q = typed.trim().toLowerCase();
  return rulesToText(rulesFrom(lg.settings).rules)
    .filter((s) => s.title.toLowerCase().includes(q))
    .slice(0, 25)
    .map((s) => ({ name: s.title, value: s.title }));
}

/** The section asked for: its title whatever the capitals, or the only one with those words in it. */
function find(sections: RulesSection[], asked: string): number {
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
    rest = rest.slice(cut).replace(/^\n+| +/, "");
  }
  if (rest.trim()) out.push(rest);
  return out;
}

/** One section as embeds: each description within 4096 and everything within 6000, the rest left to the site. */
export function sectionEmbeds(league: string, s: RulesSection, url: string, note?: string): Embed[] {
  const footer = `${clip(league, 100)} rules`;
  const more = `\n… [The rest is on the site](${url})`;
  const body = [note ? `*${note}*` : "", ...s.lines.map((l) => (s.checked ? `• ${l}` : l))].filter((l, i) => i > 0 || l).join("\n").trim() || "Nothing written here yet.";
  let room = TOTAL_MAX - s.title.length - footer.length;
  const out: string[] = [];
  for (let rest = body; rest;) {
    const max = Math.min(DESCRIPTION_MAX, room);
    if (rest.length <= max) { out.push(rest); break; }
    const [first] = pieces(rest, max);
    const left = rest.slice(first.length).replace(/^\s*\n/, "").replace(/^ +/, "");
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

export async function rulesCmd(lg: RulesLeague, asked: string, env: RulesEnv): Promise<Message> {
  const url = `${env.base}/l/${lg.slug}/rules`;
  try {
    const { sections, note } = await (env.load ? env.load(lg) : leagueRulesText(lg, { seesStore: env.seesStore, store: env.store }));
    if (!sections.length) return say(`**${lg.name}** has no rules written yet: ${url}`);
    if (!asked.trim()) {
      const list = [note ? `*${note}*\n` : "", ...sections.map((s) => `• ${s.title}`)].filter(Boolean).join("\n");
      const link = `\n\n[Read them all on the site](${url})`;
      return {
        embeds: [{ color: BRAND, title: clip(`${lg.name}: league rules`, 256), url, description: clip(list, DESCRIPTION_MAX - link.length) + link, footer: { text: "/rules section: shows one here" } }],
        allowed_mentions: { parse: [] },
      };
    }
    const i = find(sections, asked);
    if (i < 0) return say(`There's no section called **${clip(asked.replace(/[*`_~|]/g, ""), 100)}**. Pick one from the list as you type, or read them all: ${url}`);
    return { embeds: sectionEmbeds(lg.name, sections[i], `${url}#${sectionAnchor(sections[i].title, i)}`, note), allowed_mentions: { parse: [] } };
  } catch (e) {
    console.error(`/rules failed for ${lg.slug}`, (e as Error).message);
    return say(`Couldn't read the rules just now. They're on the site: ${url}`);
  }
}
