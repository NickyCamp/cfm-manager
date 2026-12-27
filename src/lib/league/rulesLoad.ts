// What the Rules page and /rules show for a league: its rules in words (rulesText.ts) with its store items. Server only.
// Never throws: rules that can't be read are the default's with a note; a store catalog that can't be read leaves the
// section's own text. Reads only, so a failure here touches nothing else.

import { leagueBySlug } from "@/lib/discord/links";
import { viewer } from "@/lib/marketStore";
import { loadCatalog } from "@/lib/store/catalogDoc/db";
import { buildStoreInfo } from "@/lib/store/info";
import { seasonOf } from "@/lib/store/report";
import { trackerStarts } from "@/lib/store/site";
import { DEFAULT_RULES, rulesFrom, unreadableRules, type LeagueRules } from "./rules";
import { rulesToText, STORE_SECTION, type RulesSection } from "./rulesText";

export type RulesLeague = { id: string; slug: string; name: string; settings: Record<string, unknown> };
/** `rules`: what the sections were made from. */
export type LeagueRulesText = { sections: RulesSection[]; note?: string; rules?: LeagueRules };

export const RULES_UNREAD_NOTE = "This league's saved rules couldn't be read, so these are the site's default rules.";
export const RULES_AUDIT_NOTE = "This league's full rules couldn't be read, so these come from its saved audit settings.";
export const STORE_SIGN_IN = "Sign in to see the store's items.";
export const RULES_DEFAULT_NOTE = "This league hasn't saved its own rules; these are the site's default audit rules.";

export type StoreDeps = { load: typeof loadCatalog; now: () => Date };
const realStore: StoreDeps = { load: loadCatalog, now: () => new Date() };

export type StoreRow = { name: string; price: number; effect: string; limit: string };

/** The league's store items; null: no store, or its catalog can't be read. */
export async function storeRows(lg: RulesLeague, deps: StoreDeps = realStore): Promise<StoreRow[] | null> {
  try {
    const starts = trackerStarts(lg.settings); // only a league whose store is on
    if (!starts) return null;
    const r = await deps.load(lg.id);
    if (!r.ok) return null;
    const info = buildStoreInfo(seasonOf(deps.now(), starts), r.catalog);
    return info.groups.flatMap((g) => g.items.map((i) => {
      const limit = i.limit.main === "No limit" ? "No limit" : `Limit: ${i.limit.main}`;
      return { name: i.label, price: i.price, effect: i.effect.replace(/\.+$/, ""), limit: `${limit}${i.limit.sub ? ` (${i.limit.sub})` : ""}` };
    }));
  } catch (e) {
    console.error(`rules: couldn't list the store items of ${lg.slug}`, (e as Error).message);
    return null;
  }
}

/** The same, one line each. */
export async function storeLines(lg: RulesLeague, deps: StoreDeps = realStore): Promise<string[] | null> {
  const rows = await storeRows(lg, deps);
  return rows && rows.map((i) => `${i.name} (${i.price.toLocaleString("en-US")} Tickets): ${i.effect}. ${i.limit}.`);
}

export type RulesTextOpts = {
  /** The reader may see the store's items: the Store page is for the league's members, so these are too. */
  seesStore?: boolean;
  store?: (lg: RulesLeague) => Promise<string[] | null>;
};

/** The league's rules, the label for rules that aren't its saved ones, and what a reader gets about the store: its items
 *  (`listed`), or the line asking him to sign in. */
function read(lg: RulesLeague, seesStore: boolean | undefined): { rules: LeagueRules; note?: string; listed: boolean; storeNote?: string } {
  const { rules } = rulesFrom(lg.settings);
  const audit = lg.settings?.audit;
  // unreadable rules fall back to the older audit settings where there are some (rulesFrom)
  const note = unreadableRules(lg.settings) ? (audit && typeof audit === "object" && !Array.isArray(audit) ? RULES_AUDIT_NOTE : RULES_UNREAD_NOTE)
    : lg.settings?.rules == null && audit == null ? RULES_DEFAULT_NOTE : undefined;
  const has = rules.sections.some((s) => STORE_SECTION.test(s.title.trim()));
  const storeNote = has && !seesStore && trackerStarts(lg.settings) ? STORE_SIGN_IN : undefined;
  return { rules, note, listed: has && Boolean(seesStore), storeNote };
}

export async function leagueRulesText(lg: RulesLeague, opts: RulesTextOpts = {}): Promise<LeagueRulesText> {
  const { rules, note, listed, storeNote } = read(lg, opts.seesStore);
  const items = listed ? await (opts.store ?? storeLines)(lg).catch(() => null) : null;
  return { rules, sections: rulesToText(rules, { store: items, storeNote }), ...(note ? { note } : {}) };
}

/** What the Rules page draws from: the sections without the store's items in their lines, the settings they were made
 *  from, and the items or the sign-in line by themselves. */
export type LeagueRulesPage = LeagueRulesText & { rules: LeagueRules; store: StoreRow[] | null; storeNote?: string };
export type RulesPageOpts = { seesStore?: boolean; store?: (lg: RulesLeague) => Promise<StoreRow[] | null> };

export async function leagueRulesPage(lg: RulesLeague, opts: RulesPageOpts = {}): Promise<LeagueRulesPage> {
  const { rules, note, listed, storeNote } = read(lg, opts.seesStore);
  const store = listed ? await (opts.store ?? storeRows)(lg).catch(() => null) : null;
  return { rules, sections: rulesToText(rules), store, ...(storeNote ? { storeNote } : {}), ...(note ? { note } : {}) };
}

/** Whether the Rules page lists the store's items for this visitor: the Store page's check, a signed-in member of the league. */
export async function storeVisible(slug: string, who: typeof viewer = viewer): Promise<boolean> {
  try {
    return (await who(slug)).member;
  } catch (e) {
    console.error(`rules: couldn't check who is reading ${slug}'s rules`, (e as Error).message);
    return false;
  }
}

/** The same by slug, for the page. */
export async function rulesPageBySlug(slug: string, opts: RulesPageOpts = {}, find: typeof leagueBySlug = leagueBySlug): Promise<LeagueRulesPage> {
  try {
    const lg = await find(slug);
    if (lg) return await leagueRulesPage(lg, opts);
  } catch (e) {
    console.error(`rules: couldn't read ${slug}'s rules`, (e as Error).message);
  }
  return { rules: DEFAULT_RULES, sections: rulesToText(DEFAULT_RULES), store: null, note: RULES_UNREAD_NOTE };
}
