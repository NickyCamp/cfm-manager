// Server side: who holds which pick, for the public Draft tab (holdings.ts, sheet.ts) and a team page's Draft tab.
import { loadPickLedger, pickSettings } from "../league/pickLedgerLoad";
import type { LeagueData } from "../league/types";
import { holdings, numbersLabel } from "./holdings";
import { draftYearFor, readDraft } from "./state";

const real = { settings: pickSettings, ledger: loadPickLedger };

/** The drafts that can be shown, the next one among them, and each one's picks by team (null: couldn't be read). Also
 *  what they were worked out from: `state` is null when the draft settings couldn't be read. */
export async function loadDraftPicks(slug: string, d: LeagueData, deps: typeof real = real) {
  const read = await deps.settings(slug).then((s) => ({ s }), (e) => { console.error("draft page settings", slug, (e as Error).message); return null; });
  // with the settings unread the tracker makes its own read of them, and is null too if that fails
  const ledger = await deps.ledger(slug, d, read ? read.s : undefined).catch(() => null);
  const state = readDraft(read?.s) ?? {};
  const next = state.year ?? draftYearFor(d, state);
  const years = ledger?.years ?? [state.verified?.year ?? next];
  // this draft's order comes from this season's standings, so only its picks have estimated numbers
  const held = (year: number) => holdings(d, { year, ledger, state, numbered: year === d.season.year + 1 });
  /** checked against Madden, or how firm that year's estimates are ("": it has no numbers) */
  const note = (year: number) => numbersLabel(d, { year, state });
  return { years, next: years.includes(next) ? next : years[0], held, note, ledger, state: read ? state : null };
}
