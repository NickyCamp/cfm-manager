// Free Agency Frenzy (Nick, 2026-12-31): what the two Frenzy channels show, and when they stop. Nothing here talks to
// Discord or the database (frenzyRun.ts does). State: leagues.settings.frenzy, kept small: ids and hashes, no players.
//
// #free-agents is 50 fixed messages in rank order (a signing moves everyone below it up, and only the slots that changed
// are edited). #fa-signings gets every signing in the transaction log from the /frenzysync pull on.
import { classArrived, draftYearFor, rookieBase, type DraftState, type Slot } from "../draft/state";
import type { TxEvent } from "../league/history";
import { money } from "../league/format";
import { OFFSEASON_STAGE } from "../league/phase";
import type { LeagueData, Player } from "../league/types";
import { devName } from "./devEmoji";

export const BOARD_SIZE = 50;

export type FrenzyState = {
  guildId: string;
  categoryId: string;
  /** The bot made the category (so Remove may delete it), rather than finding one named "Free Agency Frenzy". */
  ownCategory?: boolean;
  agentsId: string;
  signedId: string;
  /** /frenzychannels made the channels and /frenzysync hasn't filled them: only the ids mean anything, and nothing runs. */
  waiting?: boolean;
  /** /frenzychannels' note is still to be taken down, in channels /frenzysync has since filled. */
  note?: boolean;
  /** The /frenzysync pull (data.pulledAt): signings recorded before it are never posted. */
  from: string;
  season: number;
  /** The newest rookie year before this offseason's draft: a newer whole class means the draft is done. */
  base: number;
  /** The pull that first saw the draft class: the signings up to it still go out (the board is left alone), then it closes. */
  until?: string;
  /** When it stopped (the draft class is in, or the offseason is over). Nothing more is posted. */
  closed?: string;
  /** When /frenzysync asked for the pull that will replace these channels: until then (or for a few minutes) they are left alone. */
  starting?: string;
  /** #free-agents by rank, "1" to "50". `h`: what the message shows; ending in "!" when its picture couldn't be drawn. */
  slots: Record<string, Slot & { h?: string }>;
  /** #fa-signings. Syncs up to `done` are all posted; `at` and `ids`: the sync being posted and its players posted so far. */
  signed: { done?: string; at?: string; ids?: number[]; pending?: { at: string; ids: number[]; since: string } };
  /** The last run left something to do: the next sync check goes on with it even if the league hasn't moved. */
  more?: boolean;
};

export const readFrenzy = (settings: Record<string, unknown> | null | undefined): FrenzyState | null =>
  (settings?.frenzy as FrenzyState | undefined) ?? null;

// ---------- who is on the board ----------

const askTotal = (p: Player) => (p.desired ? p.desired.salary + p.desired.bonus : 0);

/** The top free agents: best OVR first, then the bigger ask, then the id, so the order is the same every run. */
export const freeAgents = (d: LeagueData, n = BOARD_SIZE): Player[] =>
  d.players.filter((p) => p.team === 0 && !p.ps && !p.gone && !p.archived)
    .sort((a, b) => b.ovr - a.ovr || askTotal(b) - askTotal(a) || a.id - b.id)
    .slice(0, n);

const years = (n: number) => `${n} yr${n === 1 ? "" : "s"}`;

/** What starts a slot's line, whoever is in it: how a message whose answer was lost is found again. */
export const rankMark = (rank: number) => `#${rank} · `;

/** "#1 · WR 85 · age 36 · Madden's ask: 1 yr, $7.5M salary + $0 bonus". `named`: with his name, when there's no card. */
export function agentLine(rank: number, p: Player, named = false): string {
  const a = p.desired;
  const ask = a && a.length > 0 && askTotal(p) > 0
    ? `Madden's ask: ${years(a.length)}, ${money(a.salary)} salary + ${money(a.bonus)} bonus`
    : "no ask in Madden's export";
  return `${rankMark(rank)}${named ? `${p.first} ${p.last} · ` : ""}${p.pos} ${p.ovr} · age ${p.age} · ${ask}`;
}

/** For a slot that has a message but nobody left to show. */
export const emptyLine = (rank: number) => `${rankMark(rank)}no free agent in this spot`;

// ---------- the signings ----------

/** The signings to post that aren't all posted yet: from the /frenzysync pull on, and no later than the saved data.
 *  (The log is saved before the data: if that save then fails, the next sync records the same moves again, later.)
 *  Once the class is in: no later than the pull that first saw it, and never one of the new class, even under an id EA
 *  has used before. */
export function openSignings(events: TxEvent[], st: Pick<FrenzyState, "from" | "signed" | "until" | "base">, d: Pick<LeagueData, "pulledAt" | "players">): TxEvent[] {
  const from = Date.parse(st.from), until = Date.parse(st.until ?? d.pulledAt), done = Date.parse(st.signed.done ?? "") || 0;
  const rookies = new Set(st.until && st.base ? d.players.filter((p) => (p.draft.ea ?? 0) > st.base).map((p) => p.id) : []);
  return events.filter((e) => {
    const at = Date.parse(e.at ?? "");
    return e.kind === "signed" && at >= from && at <= until && at > done && !rookies.has(e.p);
  });
}

/** One signing, as text: the team, the player and the whole contract. */
export function signingText(e: TxEvent, d: LeagueData, url: (path: string) => string): string {
  const abbr = (id: number | undefined) => d.teams.find((t) => t.id === id)?.abbr || "?";
  const name = e.p ? `[**${e.name}**](${url(`/players/${e.p}`)})` : `**${e.name}**`;
  const from = e.from ? ` off ${abbr(e.from)}'s practice squad` : "";
  const c = e.after;
  const deal = c
    ? `${years(c[0])} · total ${money(c[2] + c[3])} · signing bonus ${money(c[3])} · salary ${money(Math.round(c[2] / (c[0] || 1)))} per year · cap hit ${money(c[4])}`
    : "no contract in Madden's export";
  return `✍️ **${abbr(e.to)}** signed ${name} (${e.pos}, ${e.ovr} OVR, ${devName(e.dev)}, age ${e.age})${from}\n${deal}`;
}

const MESSAGE_MAX = 1900;

/** One message's worth of signings, from the front of the list. Always takes at least one. */
export function signingChunk(events: TxEvent[], d: LeagueData, url: (path: string) => string): { ids: number[]; content: string } {
  const ids: number[] = [], texts: string[] = [];
  let size = 0;
  for (const e of events) {
    const text = signingText(e, d, url);
    if (texts.length && size + text.length + 2 > MESSAGE_MAX) break;
    ids.push(e.p);
    texts.push(text);
    size += text.length + 2;
  }
  return { ids, content: texts.join("\n\n").slice(0, 2000) };
}

// ---------- when it stops ----------

/** Has the draft feature seen the class of the draft after `season`? */
function draftSeen(ds: DraftState | null, season: number): boolean {
  if (!ds) return false;
  const running = ds.recap && !ds.recap.apart ? ds.year : undefined;
  return [ds.lastYear, ds.last?.year, ds.held?.year, ds.recap?.apart, running].some((y) => (y ?? 0) > season);
}

/** Why the Frenzy that started in `season` is over, or null. (The callers skip an export with nobody in it.) */
export function frenzyOver(d: LeagueData, st: Pick<FrenzyState, "season" | "base">, ds: DraftState | null): "draft" | "season" | null {
  if (classArrived(d, st.base) || draftSeen(ds, st.season)) return "draft";
  return d.season.stage !== OFFSEASON_STAGE || d.season.year > st.season ? "season" : null;
}

/** The season and rookie year a Frenzy started on this data would go by. */
export function frenzyStart(d: LeagueData, ds: DraftState | null): { season: number; base: number } {
  // the draft feature's own mark, when it is this offseason's
  const base = ds?.year === d.season.year + 1 && ds.base ? ds.base : rookieBase(d);
  return { season: d.season.year, base };
}

/** Why /frenzysync isn't open on this data, or null when it is. */
export function frenzyClosed(d: LeagueData, ds: DraftState | null): string | null {
  if (d.season.stage !== OFFSEASON_STAGE) {
    return `\`/frenzysync\` opens in the offseason, before the draft (the saved data is at ${d.season.title}). If the Super Bowl is done, run \`/sync\` first.`;
  }
  // the second check: a whole class with this draft's year, whatever the mark says
  if (frenzyOver(d, frenzyStart(d, ds), ds) || draftYearFor(d, {}) > d.season.year + 1) {
    return "This offseason's draft class is already in, so free agency is over. `/frenzysync` opens again next offseason.";
  }
  return null;
}
