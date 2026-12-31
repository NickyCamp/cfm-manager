// Draft pick ownership reconstructed from recorded trades and commissioner corrections.
//
// EA's export has no pick list, so who owns which pick is worked out here by replaying every pick that
// changed hands, oldest first, on top of "every team owns its own picks":
//   1. Trades imported from MyMadden's trade log (the old NCL site), picks included (history `deal`).
//   2. Trades the sync found (players moved between two teams). Their picks are in
//      settings.tradePicks: filled in by the worker from the admin-approved proposal the trade matches,
//      or added by a commissioner on the Transactions tab.
//   3. settings.pickMoves: approved pick-only trades (no player moves, so a sync can never see them) and
//      moves a commissioner records or fixes by hand on the admin panel's Draft tab.
// Nothing is stored as "the standing": change or remove a move and the standing follows.
//
// A pick is (draft year, round, original team). Imported MyMadden picks without a year belong to the draft
// after their logged season; newer records without a year are flagged. An unnamed pick is the giver's own while held,
// otherwise the sole pick of that year and round it holds; zero or multiple candidates are flagged.
//   - The same trade recorded twice (an approved pick-only trade, then picks added to the synced trade; or the worker's
//     copy of an approved proposal and a commissioner's) moves the pick once: a pick that already went from this team to
//     that one isn't moved again, even if it has moved on since.

import type { LeagueData, Team } from "./types";
import type { TradePicks, TxEvent, TxWeek } from "./history";
import { tradeKey, weekOrder } from "./history";
import { nextDraftYear } from "./derive";
import { parsePickParam } from "./tradeMath";

export const PICK_ROUNDS = [1, 2, 3, 4, 5, 6, 7];
const ROUND = ["", "1st", "2nd", "3rd", "4th", "5th", "6th", "7th"];
/** How many drafts ahead the standing covers (the Trade Tool offers the same ones). */
const PICK_YEARS = 3;

/** A pick move a commissioner recorded (or an approved pick-only trade): leagues.settings.pickMoves. */
export type PickMove = {
  id: string;
  at: string;                 // when it was recorded (ISO); moves replay in this order with the trades
  y: number; r: number;
  o?: number;                 // original team id; missing = the giving team's own (or its only one)
  from: number; to: number;   // team ids
  src: "manual" | "proposal";
  note?: string;
  by?: string;                // who recorded it (name)
  ref?: string;               // proposal id for approved pick-only trades
};

export type PickStep = { from: number; to: number; at: string | null; wk?: TxWeek; src: "mymadden" | "trade" | "proposal" | "manual"; text: string; ref?: string };
export type LedgerPick = { y: number; r: number; o: number; owner: number; n?: number; trail: PickStep[] };
export type PickLedger = {
  firstDraft: number;
  years: number[];
  /** every pick in `years`, plus any other traded pick, by pickId */
  picks: Map<string, LedgerPick>;
  /** things a commissioner should look at (a team traded a pick it didn't have, a draft that doesn't add up...) */
  notes: string[];
};

export const pickId = (y: number, r: number, o: number) => `${y}-${r}-${o}`;

/** "2029 2nd round pick (#12, via PHI)": the text stored for a pick and parsed back by parsePickText. */
function pickText(k: { y: number; r: number; n?: number }, via?: string | null) {
  const extra = [k.n ? `#${k.n}` : "", via ? `via ${via}` : ""].filter(Boolean).join(", ");
  return `${k.y} ${ROUND[k.r] || k.r} round pick${extra ? ` (${extra})` : ""}`;
}

/** Reads a pick text: "2029 2nd round pick (#12, via PHI)", "Round 2 pick", "2028 1st". Year may be missing. */
export function parsePickText(s: string): { y?: number; r: number; n?: number; via?: string } | null {
  const r = Number(s.match(/\b([1-7])(?:st|nd|rd|th)\b/i)?.[1] || s.match(/round\s*([1-7])\b/i)?.[1] || 0);
  if (!r) return null;
  const y = Number(s.match(/\b(20\d\d)\b/)?.[1] || 0) || undefined;
  const n = Number(s.match(/#\s*(\d{1,3})/)?.[1] || 0) || undefined;
  // The team a pick is "via": an abbreviation, a nickname, a city or a full name ("via PHI", "via Rams"). Resolved by teamFromText.
  const via = s.match(/\bvia\s+([^,()#]+)/i)?.[1]?.trim() || undefined;
  return { y, r, n, via };
}

/**
 * The one team a name in a pick text points at (abbreviation, "City Nickname", nickname or city, each only when it
 * matches exactly one team), or undefined when it matches none or several (an old abbreviation, "New York").
 */
export function teamFromText(teams: Pick<Team, "id" | "abbr" | "city" | "name">[], text: string): number | undefined {
  const k = text.trim().toLowerCase().replace(/\s+/g, " ");
  if (!k) return undefined;
  const tries: ((t: Pick<Team, "id" | "abbr" | "city" | "name">) => string)[] = [(t) => t.abbr, (t) => `${t.city} ${t.name}`, (t) => t.name, (t) => t.city];
  for (const f of tries) {
    const hit = teams.filter((t) => f(t).toLowerCase() === k);
    if (hit.length === 1) return hit[0].id;
    if (hit.length > 1) return undefined;
  }
  return undefined;
}

type Raw = {
  order: number;              // sort key
  at: string | null; wk?: TxWeek;
  from: number; to: number;
  y: number; r: number; o?: number; n?: number;
  /** the text said via X but X is not a current team: the move is skipped and flagged */
  badVia?: string;
  src: PickStep["src"]; text: string; ref?: string;
};

export type LedgerInput = {
  d: LeagueData;
  events: TxEvent[];
  tradePicks?: TradePicks;
  moves?: PickMove[];
};

/** Who owns every pick right now. */
export function buildPickLedger({ d, events, tradePicks = {}, moves = [] }: LedgerInput): PickLedger {
  const firstDraft = nextDraftYear(d);
  const years = Array.from({ length: PICK_YEARS }, (_, i) => firstDraft + i);
  const teamIds = new Set(d.teams.map((t) => t.id));
  const abbrOf = new Map(d.teams.map((t) => [t.id, t.abbr]));
  // via X: the team's id, or badVia when X is not a current team (never read as no team named, which would move the sender's own pick).
  const viaOf = (via?: string) => (via ? { o: teamFromText(d.teams, via), badVia: teamFromText(d.teams, via) == null ? via : undefined } : {});
  const notes: string[] = [];
  const raws: Raw[] = [];
  const ms = (s: string | null) => (s ? Date.parse(s) || 0 : 0);

  // 1 + 2: trades in the transaction log
  const deals = new Set<string>();
  const synced = new Map<string, TxEvent[]>();
  for (const e of events) {
    if (e.kind !== "trade") continue;
    if (e.deal) {
      const key = JSON.stringify([weekOrder(e.wk), e.deal]);
      if (deals.has(key)) continue; // one event per player, same deal
      deals.add(key);
      const [ta, tb] = e.deal.teams;
      for (const [to, items] of Object.entries(e.deal.got)) {
        const toId = Number(to), fromId = toId === ta ? tb : ta;
        for (const it of items) {
          if (!it.pick) continue;
          const p = parsePickText(it.pick);
          if (!p) continue;
          // Legacy MyMadden exports omitted the draft year; those picks belong to the draft after the logged season.
          raws.push({ order: weekOrder(e.wk) * 1e3, at: e.at, wk: e.wk, from: fromId, to: toId, y: p.y ?? e.wk.year + 1, r: p.r, n: p.n, ...viaOf(p.via), src: "mymadden", text: it.pick });
        }
      }
    } else {
      const k = tradeKey(e);
      synced.set(k, [...(synced.get(k) || []), e]);
    }
  }
  for (const [key, list] of synced) {
    const got = tradePicks[key];
    if (!got) continue;
    const e = list[0];
    const pair = [e.from || 0, e.to || 0];
    for (const [to, texts] of Object.entries(got)) {
      const toId = Number(to), fromId = pair[0] === toId ? pair[1] : pair[0];
      for (const text of texts) {
        const p = parsePickText(text);
        if (!p) continue;
        if (p.y == null) { notes.push(`The picks added to the ${e.wk.year} ${e.wk.title} trade include "${text}" with no draft year, so the tracker didn't place it. Edit the trade's picks or record the move by hand.`); continue; }
        raws.push({ order: ms(e.at) || weekOrder(e.wk) * 1e3, at: e.at, wk: e.wk, from: fromId, to: toId, y: p.y, r: p.r, n: p.n, ...viaOf(p.via), src: "trade", text, ref: key });
      }
    }
  }
  // 3: recorded moves
  for (const m of moves) {
    raws.push({ order: ms(m.at), at: m.at, from: m.from, to: m.to, y: m.y, r: m.r, o: m.o, src: m.src, text: `${pickText(m)}${m.note ? ` (${m.note})` : ""}`, ref: m.ref || m.id });
  }
  // Imported trades (no time) go first by league week; then everything by when it happened.
  raws.sort((a, b) => a.order - b.order);

  const picks = new Map<string, LedgerPick>();
  const get = (y: number, r: number, o: number) => {
    const id = pickId(y, r, o);
    let p = picks.get(id);
    if (!p) { p = { y, r, o, owner: o, trail: [] }; picks.set(id, p); }
    return p;
  };
  for (const y of years) for (const r of PICK_ROUNDS) for (const t of teamIds) get(y, r, t);

  const name = (id: number) => abbrOf.get(id) || "a team no longer in the league";
  for (const x of raws) {
    if (!x.from || !x.to || x.from === x.to) continue;
    // Problems with a draft that's already happened don't matter any more.
    const note = (s: string) => { if (x.y >= firstDraft) notes.push(s); };
    // The same trade written down twice (say an approved pick-only trade and then picks added to the synced trade):
    // a pick that already went from this team to that one is not moved again, even if it has moved on since.
    if (x.badVia) {
      note(`${name(x.from)} sent "${x.text}" to ${name(x.to)}, but "${x.badVia}" isn't a team in this league now (an old abbreviation or a typo?). Not moved; record it by hand.`);
      continue;
    }
    const again = (q: LedgerPick) => q.trail.some((t) => t.from === x.from && t.to === x.to);
    let p: LedgerPick | undefined;
    if (x.o) p = get(x.y, x.r, x.o);
    else {
      // No team named: use the sender's own pick while it holds it. If its own is gone, the one other pick it holds
      // is unambiguous. A repeat of an already-recorded own-pick trade must not consume a different pick.
      const own = get(x.y, x.r, x.from);
      if (own.owner === x.from) p = own;
      else if (again(own)) continue;
      else {
        const held = [...picks.values()].filter((q) => q.y === x.y && q.r === x.r && q.owner === x.from);
        if (held.length === 1) p = held[0];
        else note(`${name(x.from)} sent "${x.text}" to ${name(x.to)}, but the tracker shows ${name(x.from)}'s own ${x.y} ${ROUND[x.r]} with ${name(own.owner)}${held.length ? ` (${name(x.from)} holds ${held.map((q) => `${name(q.o)}'s`).join(" and ")})` : ""}. Not moved, since the text doesn't identify one pick; record it by hand.`);
      }
      if (!p) continue;
    }
    if (p.owner !== x.from) {
      if (again(p)) continue; // the same trade recorded twice
      note(`${name(x.from)} sent ${x.y} ${ROUND[x.r]} (${name(p.o)}'s) to ${name(x.to)}, but the tracker had it with ${name(p.owner)}. Moved anyway; check it.`);
    }
    p.owner = x.to;
    if (x.n) p.n = x.n;
    p.trail.push({ from: x.from, to: x.to, at: x.at, wk: x.wk, src: x.src, text: x.text, ref: x.ref });
  }

  return { firstDraft, years, picks, notes };
}

/**
 * Who holds each team's pick in one round of one draft: original team id → holder. The draft order picture and
 * /draftorder both read it, so they always agree. Only the draft the ledger starts at (nextDraftYear) is tracked;
 * for any other year every team holds its own.
 */
export function roundHolders(l: PickLedger | null, year: number, round: number, teams: Pick<Team, "id">[]): Map<number, number> {
  const tracked = Boolean(l) && l!.firstDraft === year;
  return new Map(teams.map((t) => [t.id, (tracked ? l!.picks.get(pickId(year, round, t.id))?.owner : undefined) ?? t.id]));
}

/** A short code for who holds which pick (the traded ones), so a picture's link changes when a pick moves. */
export function ownersKey(holders: Map<number, number>): string {
  const s = [...holders].filter(([o, h]) => o !== h).sort((a, b) => a[0] - b[0]).map(([o, h]) => `${o}>${h}`).join(",");
  let h = 2166136261; // FNV-1a
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
  return (h >>> 0).toString(36);
}

/** The picks a team holds in the covered drafts, by year then round, own pick first. */
export function teamPicks(l: PickLedger, team: number) {
  return [...l.picks.values()]
    .filter((p) => p.owner === team && l.years.includes(p.y))
    .sort((a, b) => a.y - b.y || a.r - b.r || (a.o === team ? -1 : b.o === team ? 1 : a.o - b.o));
}

/** The team's own picks it no longer has, and who has them. */
export function picksGone(l: PickLedger, team: number) {
  return [...l.picks.values()].filter((p) => p.o === team && p.owner !== team && l.years.includes(p.y)).sort((a, b) => a.y - b.y || a.r - b.r);
}

/** Short label: "2029 2nd" or "2029 2nd (via PHI)". */
export function pickShort(p: { y: number; r: number; o: number }, holder: number, teams: Pick<Team, "id" | "abbr">[]) {
  const via = p.o !== holder ? teams.find((t) => t.id === p.o)?.abbr : null;
  return `${p.y} ${ROUND[p.r]}${via ? ` (via ${via})` : ""}`;
}

// ---------------------------------------------------------------- from approved proposals

type ProposalLike = { id: string; a: string; b: string; query: Record<string, string>; decidedAt?: string };

/** The picks each side of a proposal sends, as [from, to, pick]. */
function proposalPicks(p: ProposalLike, teams: Pick<Team, "id" | "abbr">[]) {
  const id = (abbr: string) => teams.find((t) => t.abbr === abbr)?.id;
  const a = id(p.a), b = id(p.b);
  if (!a || !b) return [];
  const side = (q: string | undefined, from: number, to: number) => (q || "").split(",").filter(Boolean)
    .map((x) => parsePickParam(x, teams)).filter((k): k is NonNullable<typeof k> => Boolean(k))
    .map((k) => ({ from, to, k: { ...k, o: k.o ?? from } }));
  return [...side(p.query.ka, a, b), ...side(p.query.kb, b, a)];
}

/** An approved trade with picks but no players (a sync can never see it): its pick moves. */
export function proposalPickMoves(p: ProposalLike, teams: Pick<Team, "id" | "abbr">[]): PickMove[] {
  return proposalPicks(p, teams).map(({ from, to, k }, i) => ({
    id: `${p.id}-${i}`, at: p.decidedAt || new Date().toISOString(), y: k.y, r: k.r, o: k.o, from, to, src: "proposal", ref: p.id,
    note: `approved pick-only trade ${p.a} ⇄ ${p.b}`,
  }));
}

/**
 * Does an approved proposal describe a trade where `moved` players went between team abbreviations abbrA and abbrB?
 * (The same two teams, and every player the proposal lists moved.) The one rule syncedTrades() (the #trade-transactions
 * post and the worker's pick recording) and syncedTradeForProposal() (recording at approval) both use.
 */
export function proposalMatchesTrade(p: { a: string; b: string; pa: number[]; pb: number[] }, abbrA: string, abbrB: string, moved: Set<number>) {
  const pair = [p.a, p.b].sort().join("|") === [abbrA, abbrB].sort().join("|");
  const ids = [...p.pa, ...p.pb];
  return pair && ids.length > 0 && ids.every((id) => moved.has(id));
}

/**
 * The transaction-log trade (its tradeKey) an approved proposal was already made as, for a proposal approved after
 * the sync that saw the trade: between its two teams, in a sync after the proposal was created, with all its players
 * (proposalMatchesTrade), each listed player going the way the proposal sends him (so a trade sent back isn't it).
 * The earliest such trade whose key isn't in `taken` (a trade already spoken for).
 */
function syncedTradeForProposal(p: { a: string; b: string; pa: number[]; pb: number[]; at?: string }, teams: Pick<Team, "id" | "abbr">[], events: TxEvent[], taken: Set<string> = new Set()): string | null {
  const created = Date.parse(p.at || "");
  const abbr = new Map(teams.map((t) => [t.id, t.abbr]));
  const groups = new Map<string, TxEvent[]>();
  for (const e of events) {
    if (e.kind !== "trade" || e.deal || !e.at || !e.from || !e.to) continue;
    if (!(Date.parse(e.at) > created)) continue; // before the proposal existed (or no usable time): a different trade
    const k = tradeKey(e);
    groups.set(k, [...(groups.get(k) || []), e]);
  }
  const hits = [...groups].filter(([k, list]) => {
    if (taken.has(k)) return false;
    const ids = [...new Set(list.flatMap((e) => [e.from!, e.to!]))];
    if (ids.length !== 2) return false;
    const sentBy = (players: number[], team: string) => list.every((e) => !players.includes(e.p) || abbr.get(e.from!) === team);
    if (!sentBy(p.pa, p.a) || !sentBy(p.pb, p.b)) return false;
    return proposalMatchesTrade(p, abbr.get(ids[0]) || "", abbr.get(ids[1]) || "", new Set(list.map((e) => e.p)));
  }).sort((x, y) => Date.parse(x[1][0].at!) - Date.parse(y[1][0].at!));
  return hits[0]?.[0] ?? null;
}

/** What the pick tracker should record when a proposal is approved, or null when there is nothing to record (yet). */
export type ApprovalPicks = { kind: "moves"; moves: PickMove[] } | { kind: "trade"; key: string; got: Record<string, string[]> };

/**
 * Picks only (no players): a sync can never see the trade, so its pick moves are recorded now. With players: the worker
 * records the picks when a sync first sees a trade that matches an approved proposal, but a proposal approved after that
 * sync would be missed, so if the log already has the trade (syncedTradeForProposal) its tradePicks entry is written now.
 * An entry that already exists is never replaced.
 */
export function planApprovalPicks(p: ProposalLike & { pa: number[]; pb: number[]; at?: string }, teams: Pick<Team, "id" | "abbr">[], events: TxEvent[], tradePicks: TradePicks = {}): ApprovalPicks | null {
  if (!p.pa.length && !p.pb.length) {
    const moves = proposalPickMoves(p, teams);
    return moves.length ? { kind: "moves", moves } : null;
  }
  const got = proposalTradePicks(p, teams);
  if (!Object.keys(got).length) return null;
  const key = syncedTradeForProposal(p, teams, events, new Set(Object.keys(tradePicks)));
  return key ? { kind: "trade", key, got } : null;
}

/** settings.tradePicks entry for a synced trade that matched an approved proposal: receiving team id → pick texts. */
export function proposalTradePicks(p: ProposalLike, teams: Pick<Team, "id" | "abbr">[]): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const { from, to, k } of proposalPicks(p, teams)) {
    const via = k.o !== from ? teams.find((t) => t.id === k.o)?.abbr : teams.find((t) => t.id === from)?.abbr;
    (out[String(to)] ||= []).push(pickText({ y: k.y, r: k.r, n: k.s }, via));
  }
  return out;
}

// ---------------------------------------------------------------- catching up (every sync)

/** leagues.settings.proposalPicks: what became of each approved proposal, by proposal id. The synced trade it is (its
 *  tradeKey), "moves" (picks only, recorded), or "unmatched" (said once in a sync report, still looked for). An entry
 *  other than "unmatched" is final: picks a commissioner then removes or changes are never written again. */
export type ProposalPicks = Record<string, string>;

type ApprovedProposal = ProposalLike & { status: string; pa: number[]; pb: number[]; at?: string };

/** Why an approved proposal's picks can't be recorded: no such trade in the log, its trade belongs to another approved
 *  proposal, or a pick in it can't be read. */
export type Unmatched = "no-trade" | "taken" | "unreadable";

export type PickCatchUp = {
  tradePicks: TradePicks;
  pickMoves: PickMove[];
  done: ProposalPicks;
  /** proposals whose picks are written now, with the trade's key ("moves" for picks only) */
  recorded: { p: ApprovedProposal; key: string }[];
  /** proposals with picks seen for the first time as not recordable */
  unmatched: { p: ApprovedProposal; why: Unmatched }[];
  changed: boolean;
};

/**
 * Every approved proposal whose picks aren't recorded yet, matched to its synced trade (syncedTradeForProposal) or, for
 * picks only, turned into its pick moves. A trade belongs to one proposal: the most recently decided one that fits (as
 * the #trade-transactions post picks it), including one with no picks. Existing tradePicks entries are never replaced.
 * Pure: nothing passed in is changed.
 */
export function planPickCatchUp(proposals: Record<string, ApprovedProposal> | undefined, teams: Pick<Team, "id" | "abbr">[], events: TxEvent[],
  have: { tradePicks?: TradePicks; pickMoves?: PickMove[]; proposalPicks?: ProposalPicks } = {}): PickCatchUp {
  const out: PickCatchUp = { tradePicks: { ...have.tradePicks }, pickMoves: [...(have.pickMoves || [])], done: { ...have.proposalPicks }, recorded: [], unmatched: [], changed: false };
  const claimed = new Set(Object.values(out.done));
  const approved = Object.values(proposals || {})
    .filter((p) => p.status === "approved" && Array.isArray(p.pa) && Array.isArray(p.pb) && p.query)
    .sort((x, y) => (y.decidedAt || "").localeCompare(x.decidedAt || ""));
  const settle = (p: ApprovedProposal, value: string) => { out.done[p.id] = value; out.changed = true; };
  const giveUp = (p: ApprovedProposal, why: Unmatched) => {
    if (out.done[p.id]) return;
    settle(p, "unmatched");
    out.unmatched.push({ p, why });
  };
  for (const p of approved) {
    if (out.done[p.id] && out.done[p.id] !== "unmatched") continue;
    const asked = [p.query.ka, p.query.kb].join(",").split(",").filter(Boolean).length;
    // a pick that can't be read (a team since renamed) would leave part of the trade out: record none of it
    const readable = proposalPicks(p, teams).length === asked;
    if (!p.pa.length && !p.pb.length) {
      if (!asked) continue;
      if (!readable) { giveUp(p, "unreadable"); continue; }
      // recorded at approval already: leave it
      if (!out.pickMoves.some((m) => m.ref === p.id)) {
        out.pickMoves.push(...proposalPickMoves(p, teams));
        out.recorded.push({ p, key: "moves" });
      }
      settle(p, "moves");
      continue;
    }
    const key = syncedTradeForProposal(p, teams, events, claimed);
    if (!key) {
      if (asked) giveUp(p, syncedTradeForProposal(p, teams, events) ? "taken" : "no-trade");
      continue;
    }
    claimed.add(key);
    // an entry already there (a commissioner's, or recorded at approval) stays as it is
    if (asked && !out.tradePicks[key]) {
      if (!readable) { giveUp(p, "unreadable"); continue; }
      out.tradePicks[key] = proposalTradePicks(p, teams);
      out.recorded.push({ p, key });
    }
    settle(p, key);
  }
  return out;
}
