// Every pick of the draft in order, with who holds it, their user and whether it is skipped: what #draftskips draws and
// the admin panel's Draft tab lists. Pure.
//
// The order: EA's export has no pick list, so it is worked out from the standings (playoffs.ts). Teams tied on record keep round 1's
// order in every round, as Madden does. Owners are the pick tracker's (picks.ts: trades logged on the site) until an admin saves the
// order as checked; from then on the saved owners are used (state.ts Verified).
import { teamUserName, userRunTeam, type ActivityState } from "../discord/activity";
import { pickId, PICK_ROUNDS, type PickLedger } from "../league/picks";
import { draftOrder, roundOrder } from "../league/playoffs";
import type { LeagueData, Team } from "../league/types";
import { checkedNote, shownNumbers } from "./numbers";
import { pickKey, settingsOf, type DraftState, type Verified } from "./state";

/** "skip": the team's user can't make it (or an admin said so); "sim": the whole round is simmed; "cpu": a computer
 *  team; "": they pick. */
export type Mark = "skip" | "sim" | "cpu" | "";

export type BoardRow = {
  key: string;
  round: number;
  /** overall, 1 to 224: the number typed in from Madden, else the site's estimate. Null: its estimate is a number typed
   *  on another pick. */
  pick: number | null;
  /** the site's estimate */
  est: number;
  orig: Team;
  owner: Team;
  /** who the trade tracker says holds it (the original team when it can't be read) */
  auto: Team;
  user: string;
  mark: Mark;
  /** the admin's Skip switch, when set */
  skip: boolean | null;
};
export type Board = {
  year: number;
  rounds: BoardRow[][];
  /** seconds per pick, rounds 1-7 (0: simmed) */
  times: number[];
  realPlayoffs: boolean;
  throughWeek: number;
  /** the pick tracker couldn't be read and there is no saved order: every team is shown on its own pick */
  trackerDown: boolean;
  /** the saved order this board shows, if any */
  verified: Verified | null;
};

export function buildBoard(d: LeagueData, o: { year: number; ledger: PickLedger | null; state: DraftState; activity: ActivityState | null }): Board {
  const { slots, realPlayoffs, pic } = draftOrder(d);
  const { times, attend } = settingsOf(o.state);
  const teams = new Map(d.teams.map((t) => [t.id, t]));
  const userRun = new Map(d.teams.map((t) => [t.id, userRunTeam(o.activity, d, t)]));
  const userName = new Map(d.teams.map((t) => [t.id, userRun.get(t.id) ? teamUserName(o.activity, d, t) || t.user : "CPU"]));
  const verified = o.state.verified?.year === o.year ? o.state.verified : null;
  const places = PICK_ROUNDS.map((round) => roundOrder(slots, round).map((slot, i): BoardRow => {
    const orig = slot.c.team;
    const key = pickKey(round, orig.id);
    const auto = teams.get(o.ledger?.picks.get(pickId(o.year, round, orig.id))?.owner ?? orig.id) ?? orig;
    const owner = verified ? teams.get(verified.owners[key] ?? orig.id) ?? orig : auto;
    const cpu = !userRun.get(owner.id);
    const answer = o.state.answers?.[String(owner.id)]?.a;
    // with no date set yet, everyone is attending
    const out = Boolean(o.state.at) && (answer === "out" || (!attend && answer !== "in"));
    const skip = verified?.skips[key] ?? null;
    // the admin's switch first; then what nobody can change (a simmed round, a computer team); then the answer
    const mark: Mark = skip === true ? "skip" : times[round - 1] === 0 ? "sim" : cpu ? "cpu" : skip === false ? "" : out ? "skip" : "";
    const est = (round - 1) * slots.length + i + 1;
    return { key, round, pick: est, est, orig, owner, auto, user: userName.get(owner.id) || "", mark, skip };
  }));
  // Madden's numbers set the order within a round
  const typed = verified?.numbers ?? {};
  const shown = shownNumbers(places.flat(), typed);
  const rounds = places.map((rows) => rows.map((r) => ({ ...r, pick: shown.get(r.key)! })).sort((a, b) => (typed[a.key] ?? a.est) - (typed[b.key] ?? b.est)));
  return { year: o.year, rounds, times, realPlayoffs, throughWeek: pic.throughWeek, trackerDown: o.ledger === null && !verified, verified };
}

/** Picks where the trade tracker now disagrees with the saved order. */
export const trackerChanges = (b: Board) => (b.verified ? b.rounds.flat().filter((r) => r.auto.id !== r.owner.id) : []);

/** What the picture shows, as text: it is drawn again only when this changes. */
export function boardText(b: Board): string {
  // numbers only once an admin has typed some, so a board drawn before this stays as it is. The note is in too: typing the
  // rest of them changes what the picture calls itself even when no number moves
  const note = checkedNote(b.verified?.numbers, b.rounds.flat().length);
  return JSON.stringify([b.year, b.realPlayoffs, b.throughWeek, b.trackerDown, b.times, Boolean(b.verified),
    b.rounds.map((r) => r.map((x) => [x.orig.id, x.owner.id, x.owner.abbr, x.user, x.mark, ...(note ? [x.pick] : [])])), ...(note ? [note] : [])]);
}
