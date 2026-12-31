// Server side: who holds which pick, for the public Draft tab and a team page's Draft tab (holdings.ts).
import { loadPickLedger, pickSettings } from "../league/pickLedgerLoad";
import type { LeagueData } from "../league/types";
import { holdings, pickNumbersNote } from "./holdings";
import { draftYearFor, readDraft } from "./state";

/** The drafts that can be shown, the next one among them, and each one's picks by team (null: couldn't be read). */
export async function loadDraftPicks(slug: string, d: LeagueData) {
  const read = await pickSettings(slug).then((s) => ({ s }), (e) => { console.error("draft page settings", slug, (e as Error).message); return null; });
  const ledger = read ? await loadPickLedger(slug, d, read.s).catch(() => null) : null;
  const state = readDraft(read?.s) ?? {};
  const next = state.year ?? draftYearFor(d, state);
  const years = ledger?.years ?? [state.verified?.year ?? next];
  // this draft's order comes from this season's standings, so only its picks have numbers
  const held = (year: number) => holdings(d, { year, ledger, state, numbered: year === d.season.year + 1 });
  /** how firm that year's pick numbers are ("": it has none) */
  const note = (year: number) => (year === d.season.year + 1 ? pickNumbersNote(d) : "");
  return { years, next: years.includes(next) ? next : years[0], held, note };
}
