// What Admin → Draft has changed and not saved yet, shared by its "By team" and "By round" views. Every pick has exactly
// one owner here (its saved one or the changed one), so moving picks never loses or doubles one. Pure, used in the browser.
import { shownNumbers, type PickNumbers } from "./numbers";

/** A pick as the admin tab was given it. `pick`: the site's estimate; `num`: the saved Madden number. */
export type EditRow = { key: string; pick: number; num: number | null; orig: number; owner: number; auto: number; skip: boolean | null };

/** Only what differs from what was loaded, so a reload after another save keeps it. `attach`: pick → the synced trade
 *  its new owner came from. */
export type Edits = { owners: Record<string, number>; skips: Record<string, boolean | null>; attach: Record<string, string>; numbers: Record<string, number | null> };
export const NO_EDITS: Edits = { owners: {}, skips: {}, attach: {}, numbers: {} };

export const ownerOf = (e: Edits, r: EditRow) => e.owners[r.key] ?? r.owner;
export const skipOf = (e: Edits, r: EditRow) => (r.key in e.skips ? e.skips[r.key] : r.skip);
export const numberOf = (e: Edits, r: EditRow) => (r.key in e.numbers ? e.numbers[r.key] : r.num);
export const editCount = (e: Edits) => Object.keys(e.owners).length + Object.keys(e.skips).length + Object.keys(e.numbers).length;

const without = <T,>(o: Record<string, T>, key: string) => Object.fromEntries(Object.entries(o).filter(([k]) => k !== key)) as Record<string, T>;
const put = <T,>(o: Record<string, T>, key: string, v: T, saved: T) => (v === saved ? without(o, key) : { ...o, [key]: v });

/** Gives the pick to `team`. A trade chosen for an earlier move of it is dropped. */
export const movePick = (e: Edits, r: EditRow, team: number): Edits => ({ ...e, owners: put(e.owners, r.key, team, r.owner), attach: without(e.attach, r.key) });
export const setSkip = (e: Edits, r: EditRow, v: boolean | null): Edits => ({ ...e, skips: put(e.skips, r.key, v, r.skip) });
export const setNumber = (e: Edits, r: EditRow, v: number | null): Edits => ({ ...e, numbers: put(e.numbers, r.key, v, r.num) });
export const chooseTrade = (e: Edits, key: string, trade: string): Edits => ({ ...e, attach: { ...e.attach, [key]: trade } });

export function typedNumbers(rows: EditRow[], e: Edits): PickNumbers {
  return Object.fromEntries(rows.flatMap((r) => { const n = numberOf(e, r); return n === null ? [] : [[r.key, n]]; }));
}

/** How a pick's number reads in a list: "#5" once typed from Madden, else "est. #5", else "" (its estimate was typed on
 *  another pick). */
export function numberLabels(rows: EditRow[], e: Edits): (r: EditRow) => string {
  const typed = typedNumbers(rows, e);
  const shown = shownNumbers(rows.map((r) => ({ key: r.key, est: r.pick })), typed);
  return (r) => (typed[r.key] !== undefined ? `#${typed[r.key]}` : shown.get(r.key) === null ? "" : `est. #${r.pick}`);
}

/** The picks the tracker gives to someone else than the saved order, leaving out any whose owner was changed on this page:
 *  the admin's own moves aren't listed as differences, or undone by "Use the tracker's owners". */
export const trackerDiffers = <T extends EditRow>(rows: T[], e: Edits): T[] => rows.filter((r) => !(r.key in e.owners) && r.owner !== r.auto);

/** The picks a number can't be saved for: anything but 1 to the number of picks. */
export const badNumbers = (rows: EditRow[], e: Edits) => Object.entries(typedNumbers(rows, e)).filter(([, n]) => n < 1 || n > rows.length).map(([k]) => k);

/** Round, then the site's estimate: a list keeps its places while numbers are typed into it. */
const byPlace = (a: EditRow, b: EditRow) => a.key.charCodeAt(0) - b.key.charCodeAt(0) || a.pick - b.pick;

/** `held`: the picks the team has now. `gone`: the ones moved off it on this page, not saved yet. */
export function teamPicks<T extends EditRow>(rows: T[], e: Edits, team: number): { held: T[]; gone: T[] } {
  return {
    held: rows.filter((r) => ownerOf(e, r) === team).sort(byPlace),
    gone: rows.filter((r) => r.owner === team && ownerOf(e, r) !== team).sort(byPlace),
  };
}

/** Every pick another team holds, grouped by holder, in the order of `teams`: what "Add a pick" offers. */
export function picksElsewhere<T extends EditRow>(rows: T[], e: Edits, team: number, teams: number[]): { holder: number; picks: T[] }[] {
  return teams.filter((t) => t !== team).map((holder) => ({ holder, picks: teamPicks(rows, e, holder).held })).filter((g) => g.picks.length);
}

/** The body of "Save and verify order". `fixed`: the changes left as "No trade (fix this draft only)", which the site's
 *  Draft tabs keep over the pick tracker. */
export function orderPayload(rows: EditRow[], e: Edits) {
  const skips: Record<string, boolean> = {};
  for (const r of rows) { const s = skipOf(e, r); if (s !== null) skips[r.key] = s; }
  const changed = rows.filter((r) => r.key in e.owners && e.owners[r.key] !== r.auto);
  return {
    owners: Object.fromEntries(rows.map((r) => [r.key, ownerOf(e, r)])),
    skips,
    attach: Object.fromEntries(changed.filter((r) => e.attach[r.key]).map((r) => [r.key, e.attach[r.key]])),
    fixed: changed.filter((r) => !e.attach[r.key]).map((r) => r.key),
    numbers: typedNumbers(rows, e),
  };
}
