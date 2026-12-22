// What the Rules page and /rules show for a league: its rules in words (rulesText.ts) with its store items. Server only.
// Never throws: rules that can't be read are the default's with a note; a store catalog that can't be read leaves the
// section's own text. Reads only, so a failure here touches nothing else.

import { leagueBySlug } from "@/lib/discord/links";
import { viewer } from "@/lib/marketStore";
import { loadCatalog } from "@/lib/store/catalogDoc/db";
import { buildStoreInfo } from "@/lib/store/info";
import { seasonOf } from "@/lib/store/report";
import { trackerStarts } from "@/lib/store/site";
import { DEFAULT_RULES, rulesFrom, unreadableRules } from "./rules";
import { rulesToText, STORE_SECTION, type RulesSection } from "./rulesText";

export type RulesLeague = { id: string; slug: string; name: string; settings: Record<string, unknown> };
export type LeagueRulesText = { sections: RulesSection[]; note?: string };

export const RULES_UNREAD_NOTE = "This league's saved rules couldn't be read, so these are the site's default rules.";
export const RULES_AUDIT_NOTE = "This league's full rules couldn't be read, so these come from its saved audit settings.";
export const STORE_SIGN_IN = "Sign in to see the store's items.";
export const RULES_DEFAULT_NOTE = "This league hasn't saved its own rules; these are the site's default audit rules.";

export type StoreDeps = { load: typeof loadCatalog; now: () => Date };
const realStore: StoreDeps = { load: loadCatalog, now: () => new Date() };

/** The league's store items, one line each; null: no store, or its catalog can't be read. */
export async function storeLines(lg: RulesLeague, deps: StoreDeps = realStore): Promise<string[] | null> {
  try {
    const starts = trackerStarts(lg.settings); // only a league whose store is on
    if (!starts) return null;
    const r = await deps.load(lg.id);
    if (!r.ok) return null;
    const info = buildStoreInfo(seasonOf(deps.now(), starts), r.catalog);
    return info.groups.flatMap((g) => g.items.map((i) => {
      const limit = i.limit.main === "No limit" ? "No limit" : `Limit: ${i.limit.main}`;
      return `${i.label} (${i.price.toLocaleString("en-US")} Tickets): ${i.effect.replace(/\.+$/, "")}. ${limit}${i.limit.sub ? ` (${i.limit.sub})` : ""}.`;
    }));
  } catch (e) {
    console.error(`rules: couldn't list the store items of ${lg.slug}`, (e as Error).message);
    return null;
  }
}

export type RulesTextOpts = {
  /** The reader may see the store's items: the Store page is for the league's members, so these are too. */
  seesStore?: boolean;
  store?: (lg: RulesLeague) => Promise<string[] | null>;
};

export async function leagueRulesText(lg: RulesLeague, opts: RulesTextOpts = {}): Promise<LeagueRulesText> {
  const { rules } = rulesFrom(lg.settings);
  const audit = lg.settings?.audit;
  // unreadable rules fall back to the older audit settings where there are some (rulesFrom)
  const note = unreadableRules(lg.settings) ? (audit && typeof audit === "object" && !Array.isArray(audit) ? RULES_AUDIT_NOTE : RULES_UNREAD_NOTE)
    : lg.settings?.rules == null && audit == null ? RULES_DEFAULT_NOTE : undefined;
  const listed = rules.sections.some((s) => STORE_SECTION.test(s.title.trim()));
  const items = listed && opts.seesStore ? await (opts.store ?? storeLines)(lg).catch(() => null) : null;
  const storeNote = listed && !opts.seesStore && trackerStarts(lg.settings) ? STORE_SIGN_IN : undefined;
  return { sections: rulesToText(rules, { store: items, storeNote }), ...(note ? { note } : {}) };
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
export async function rulesTextBySlug(slug: string, opts: RulesTextOpts = {}, read: typeof leagueBySlug = leagueBySlug): Promise<LeagueRulesText> {
  try {
    const lg = await read(slug);
    if (lg) return await leagueRulesText(lg, opts);
  } catch (e) {
    console.error(`rules: couldn't read ${slug}'s rules`, (e as Error).message);
  }
  return { sections: rulesToText(DEFAULT_RULES), note: RULES_UNREAD_NOTE };
}
