// League transaction log (added 2026-11-16, Nick's request).
//
// EA's export only shows the league as it is right now, so moves are found by
// comparing each sync with the one before it. The worker appends what changed to
// league-data/<slug>/history.json.gz; the Transactions tab reads it, and the cap
// projections use its restructures (a restructure is invisible in EA's totals
// without the deal as it was before).
//
// Caught: signings, releases, extensions/new deals, restructures, trades (one
// event per player; a trade's players share the same sync and team pair), the
// draft class arriving, retirements, dev trait changes and overall changes
// (merged per league week), and position changes (since 2026-11-18). Practice-squad shuffles are left out.

import type { Contract, ExtensionInfo, LeagueData, Player, Restructure } from "./types";

/** length, years left, total salary, total bonus, cap hit */
export type C = [number, number, number, number, number];

export type TxKind =
  | "signed" | "released" | "extended" | "restructured" | "trade"
  | "drafted" | "retired" | "expired" | "dev" | "rating" | "position";

export type TxWeek = { year: number; stage: number; week: number; title: string };

export type TxEvent = {
  id: string;
  kind: TxKind;
  at: string | null;          // the sync that first saw it (null: imported, time unknown)
  wk: TxWeek;                 // league week it happened in
  p: number;                  // EA roster id (0 when an imported player couldn't be matched)
  name: string; pos: string; age: number; ovr: number; dev: number;
  from?: number; to?: number; // team ids, 0 = free agent
  before?: C; after?: C;
  caps?: [number, number];    // seasons the before/after contracts describe (capYear)
  change?: [number, number];  // dev or overall, from → to
  /** Position changes (added 2026-11-18 for the rule audits): from → to, and the player just before the move. */
  move?: [string, string];
  snap?: { wt: number; ht: number; age: number; r?: number[];
    /** Years pro at the sync that saw the move (added 2026-12-22 for the Long Snapper rookie check). */
    yp?: number };
  /** Trades imported from MyMadden's trade log: everything each team received, picks included. */
  deal?: { teams: [number, number]; got: Record<string, { name?: string; pos?: string; pick?: string }[]> };
  src?: "ncl-site";
};

/** A player whose name changed between two syncs (added 2026-12-22 for the rule audits). Kept beside the
 *  events, so the Transactions tab and posts don't see it. */
export type Rename = { id: string; at: string; wk: TxWeek; p: number; from: string; to: string };

export type LeagueHistory = { version: 1; trackedSince: string; events: TxEvent[]; renames?: Rename[] };

/** One synced trade = its players' events from the same sync between the same two teams; this is its id. */
export const tradeKey = (e: Pick<TxEvent, "at" | "from" | "to">) => `${e.at}:${[e.from || 0, e.to || 0].sort((a, b) => a - b).join("-")}`;
/** Draft picks a commissioner added to a synced trade (EA's export has none), by tradeKey, then the
 *  receiving team's id: leagues.settings.tradePicks (Nick, 2026-11-17). */
export type TradePicks = Record<string, Record<string, string[]>>;

const capOf = (d: LeagueData) => d.season.capYear ?? d.season.year;
const toC = (c: Contract): C => [c.length, c.yearsLeft, c.salary, c.bonus, c.capHit];
const fromC = (c: C): Contract => ({ length: c[0], yearsLeft: c[1], salary: c[2], bonus: c[3], capHit: c[4], releasePenalty: 0, releaseSavings: 0 });
export const weekKey = (w: TxWeek) => `${w.year}:${w.stage}:${w.week}`;
const weekOf = (d: LeagueData): TxWeek => ({ year: d.season.year, stage: d.season.stage, week: d.season.week, title: d.season.title });

/** The same length and salary, with the years left only ticked down by the season rollover (`tick`). */
const sameTerms = (o: C, c: C, tick: number) => c[0] === o[0] && c[1] === o[1] - tick && c[2] === o[2];
/** Madden zeroes a player's bonus when it trades him, and leaves the rest of the deal alone. */
const bonusReset = (o: C, c: C, tick: number) => o[3] > 0 && c[3] === 0 && sameTerms(o, c, tick);

/** Order of league weeks: year, then preseason < season < offseason. */
export const weekOrder = (w: TxWeek) => w.year * 10_000 + w.stage * 100 + w.week;

/** What changed between two builds of a league. */
export function diffLeague(prev: LeagueData | null, next: LeagueData, at: string, opts: { approved?: Set<number> } = {}): TxEvent[] {
  if (!prev || prev.pulledAt === next.pulledAt) return []; // nothing new (a rebuild of the same pull)
  const wk = weekOf(next);
  const before = new Map(prev.players.filter((p) => !p.gone).map((p) => [p.id, p]));
  // Contracts ticked down a season between the two pulls (Madden's offseason rollover)?
  // Checked on the contracts themselves, since an older build may not carry capYear.
  let tick = 0;
  if (capOf(next) > capOf(prev) || prev.season.year < next.season.year) {
    let both = 0, ticked = 0;
    for (const p of next.players) {
      const o = before.get(p.id);
      if (!o || !o.team || o.contract.yearsLeft < 1 || p.gone) continue;
      both++;
      if (p.contract.length === o.contract.length && p.contract.yearsLeft === o.contract.yearsLeft - 1) ticked++;
    }
    tick = both && ticked / both > 0.5 ? 1 : 0;
  }
  const caps: [number, number] = [capOf(next) - tick, capOf(next)];
  const out: TxEvent[] = [];
  const ev = (kind: TxKind, p: Player, extra: Partial<TxEvent> = {}) => out.push({
    id: `${at}:${kind}:${p.id}`, kind, at, wk, p: p.id, name: `${p.first} ${p.last}`, pos: p.pos, age: p.age, ovr: p.ovr, dev: p.dev, ...extra,
  });
  const seen = new Set<number>();
  // Possible trades, decided after the loop: a team-to-team move with the contract untouched, or only the bonus zeroed.
  const maybe: { p: Player; from: number; to: number; deal: Partial<TxEvent>; before: C; reset: boolean }[] = [];

  for (const p of next.players) {
    if (p.gone) continue;
    seen.add(p.id);
    const o = before.get(p.id);
    if (!o) {
      if (p.yearsPro === 0) ev("drafted", p, { to: p.team, after: toC(p.contract) });
      else if (p.team && !p.ps) ev("signed", p, { from: 0, to: p.team, after: toC(p.contract) });
      continue;
    }
    if (o.dev !== p.dev) ev("dev", p, { change: [o.dev, p.dev], to: p.team });
    if (o.ovr !== p.ovr) ev("rating", p, { change: [o.ovr, p.ovr], to: p.team });
    if (o.pos !== p.pos && p.team && o.team) {
      ev("position", p, { move: [o.pos, p.pos], to: p.team, dev: o.dev, snap: { wt: o.weight, ht: o.height, age: o.age, r: o.ratings, yp: p.yearsPro } });
    }

    const c = p.contract, oc = o.contract;
    const newDeal = c.length !== oc.length || c.yearsLeft > oc.yearsLeft - tick;
    const moved = c.salary !== oc.salary || c.bonus !== oc.bonus;
    const deal = { before: toC(oc), after: toC(c), caps };
    if (o.team !== p.team) {
      if (!p.team) {
        if (o.ps) continue;
        ev(tick && oc.yearsLeft <= tick ? "expired" : "released", p, { from: o.team, to: 0, before: toC(oc) });
      } else if (!o.team) {
        if (!p.ps) ev("signed", p, { from: 0, to: p.team, ...deal });
      } else if (o.ps || p.ps) {
        if (!p.ps) ev("signed", p, { from: o.team, to: p.team, ...deal });
      } else {
        const reset = bonusReset(deal.before, deal.after, tick);
        if ((newDeal || moved) && !reset) {
          // A traded player keeps his deal, apart from the bonus. A different one on a team-to-team move means
          // he was cut and signed elsewhere between two syncs (Nick, 2026-11-19: those read as trades).
          ev("released", p, { from: o.team, to: 0, before: toC(oc) });
          ev("signed", p, { from: 0, to: p.team, ...deal });
        } else maybe.push({ p, from: o.team, to: p.team, deal, before: toC(oc), reset });
      }
      continue;
    }
    if (!p.team || p.ps || o.ps) continue;
    if (newDeal) { ev("extended", p, { to: p.team, ...deal }); continue; }
    if (moved) {
      const totalSame = Math.abs(c.salary + c.bonus - (oc.salary + oc.bonus)) <= Math.max(50_000, 0.005 * (oc.salary + oc.bonus));
      ev(totalSame && c.bonus > oc.bonus ? "restructured" : "extended", p, { to: p.team, ...deal });
    }
  }
  // Which of those were trades? A player cut and signed elsewhere between two syncs can come back on
  // the very same deal (a 1-year minimum vet at cutdown), so an unchanged contract isn't enough
  // (Nick, 2026-11-21: still seeing non-trades as trades). A pair of teams counts as a trade when
  // players went both ways, a player's bonus was zeroed (Nick, 2026-12-31: a new signing doesn't keep
  // the old salary and years), a player was mid-contract (a fresh signing always has years left =
  // length), or a player is in an admin-approved trade proposal. Otherwise: cut + signed.
  const pairs = new Map<string, typeof maybe>();
  for (const m of maybe) {
    const k = [m.from, m.to].sort((a, b) => a - b).join("-");
    if (!pairs.has(k)) pairs.set(k, []);
    pairs.get(k)!.push(m);
  }
  for (const g of pairs.values()) {
    const twoWay = new Set(g.map((m) => m.to)).size > 1;
    const real = twoWay || g.some((m) => m.reset || m.p.contract.yearsLeft < m.p.contract.length || opts.approved?.has(m.p.id));
    for (const m of g) {
      if (real) ev("trade", m.p, { from: m.from, to: m.to, ...m.deal });
      else { ev("released", m.p, { from: m.from, to: 0, before: m.before }); ev("signed", m.p, { from: 0, to: m.to, ...m.deal }); }
    }
  }
  for (const o of before.values()) {
    if (seen.has(o.id) || !o.team) continue;
    ev("retired", o, { from: o.team, to: 0, before: toC(o.contract) });
  }
  return out;
}

/**
 * Trades the log took for a cut and a signing because Madden had zeroed the bonus (before 2026-12-31): each such pair
 * from one sync becomes the one trade event diffLeague writes now. So do the others that sync logged the same way
 * between the same two teams on an untouched deal, as the pair rule above now counts them. Imported moves are left
 * alone. Safe to run on every sync.
 */
export function repairBonusResetTrades(h: LeagueHistory): { hist: LeagueHistory; repaired: number } {
  const key = (e: TxEvent) => `${e.at}:${e.p}`;
  const cuts = new Map<string, TxEvent>();
  for (const e of h.events) if (e.kind === "released" && e.at && e.p && e.from && !e.src) cuts.set(key(e), e);
  const groups = new Map<string, { cut: TxEvent; signed: TxEvent; reset: boolean }[]>();
  for (const e of h.events) {
    if (e.kind !== "signed" || e.from || !e.to || !e.before || !e.after || !e.caps || e.src) continue;
    const cut = cuts.get(key(e));
    if (!cut || cut.from === e.to) continue;
    const tick = e.caps[1] - e.caps[0];
    const reset = bonusReset(e.before, e.after, tick);
    if (!reset && !(sameTerms(e.before, e.after, tick) && e.after[3] === e.before[3])) continue;
    const k = tradeKey({ at: e.at, from: cut.from, to: e.to });
    groups.set(k, [...(groups.get(k) || []), { cut, signed: e, reset }]);
  }
  const trades = new Map<TxEvent, TxEvent>(), drop = new Set<TxEvent>();
  for (const g of groups.values()) {
    if (!g.some((m) => m.reset)) continue;
    for (const { cut, signed } of g) {
      trades.set(cut, { ...signed, id: `${signed.at}:trade:${signed.p}`, kind: "trade", from: cut.from });
      drop.add(signed);
    }
  }
  if (!trades.size) return { hist: h, repaired: 0 };
  return { hist: { ...h, events: h.events.filter((e) => !drop.has(e)).map((e) => trades.get(e) ?? e) }, repaired: trades.size };
}

/** Players whose first or last name changed between two builds. Matched by id and the same birthday (else
 *  college), so an id EA hands to someone new isn't read as a rename. */
export function diffNames(prev: LeagueData | null, next: LeagueData, at: string): Rename[] {
  if (!prev || prev.pulledAt === next.pulledAt) return [];
  const before = new Map(prev.players.filter((p) => !p.gone).map((p) => [p.id, p]));
  const out: Rename[] = [];
  for (const p of next.players) {
    const o = before.get(p.id);
    if (!o || p.gone || (o.first === p.first && o.last === p.last)) continue;
    const same = o.born && p.born ? o.born === p.born : o.college === p.college && o.height === p.height;
    if (!same || p.yearsPro < o.yearsPro) continue;
    out.push({ id: `${at}:name:${p.id}`, at, wk: weekOf(next), p: p.id, from: `${o.first} ${o.last}`, to: `${p.first} ${p.last}` });
  }
  return out;
}

/**
 * Adds a sync's events. Overall and dev changes are kept as one event per player
 * per league week (first value → latest value), so several syncs in a week don't
 * pile up, and a change that reverses itself disappears.
 */
export function appendEvents(h: LeagueHistory, events: TxEvent[]): LeagueHistory {
  const merged = [...h.events];
  const idx = new Map<string, number>();
  merged.forEach((e, i) => { if (e.kind === "rating" || e.kind === "dev") idx.set(`${e.kind}:${e.p}:${weekKey(e.wk)}`, i); });
  const drop = new Set<number>();
  const have = new Set(h.events.map((e) => e.id));
  for (const e of events) {
    if (have.has(e.id)) continue; // already logged (the same pull, seen again)
    have.add(e.id);
    if (e.kind === "rating" || e.kind === "dev") {
      const k = `${e.kind}:${e.p}:${weekKey(e.wk)}`;
      const i = idx.get(k);
      if (i != null && merged[i].change) {
        const first = merged[i].change![0];
        merged[i] = { ...merged[i], ovr: e.ovr, dev: e.dev, age: e.age, to: e.to, change: [first, e.change![1]] };
        if (first === e.change![1]) drop.add(i); else drop.delete(i);
        continue;
      }
      idx.set(k, merged.length);
    }
    merged.push(e);
  }
  return { ...h, events: merged.filter((_, i) => !drop.has(i)) };
}

/**
 * The worker saves the log before the league data. If the data then doesn't save, the next sync compares with the same
 * old data and finds the same moves again, stamped with its own time (so their ids differ). Before those go in, this
 * takes out the earlier copies: anything stamped later than the saved data (`savedAt`) that's among the new moves.
 * Overall and dev changes are left alone: appendEvents keeps one per league week.
 */
export function dropRefound(h: LeagueHistory, savedAt: string | undefined, events: TxEvent[], renames: Rename[]): LeagueHistory {
  const saved = Date.parse(savedAt || "");
  if (!saved) return h;
  const late = (at: string | null) => at != null && Date.parse(at) > saved;
  const move = (e: TxEvent) => JSON.stringify([e.kind, e.p, e.from, e.to, e.move]);
  const name = (r: Rename) => JSON.stringify([r.p, r.from, r.to]);
  const found = new Set(events.filter((e) => e.kind !== "rating" && e.kind !== "dev").map(move));
  const renamed = new Set(renames.map(name));
  return {
    ...h,
    events: h.events.filter((e) => !(late(e.at) && found.has(move(e)))),
    ...(h.renames ? { renames: h.renames.filter((r) => !(late(r.at) && renamed.has(name(r)))) } : {}),
  };
}

/** Salary turned into bonus on the same deal: same length, years left and total, more bonus. */
const sameTotal = (a: NonNullable<TxEvent["after"]>, b: NonNullable<TxEvent["after"]>) => Math.abs(a[2] + a[3] - b[2] - b[3]) <= Math.max(50_000, 0.005 * (b[2] + b[3]));
/** Restructures, including ones the log filed as "extended". */
export function isRestructure(e: TxEvent): boolean {
  if (!e.before || !e.after || !e.caps) return false;
  if (e.kind === "restructured") return true;
  const [b, a] = [e.before, e.after];
  return e.kind === "extended" && a[0] !== a[1] && a[0] === b[0] && a[1] === b[1] - (e.caps[1] - e.caps[0]) && a[3] > b[3] && sameTotal(a, b);
}

/**
 * The restructure behind each player's current deal, when the log saw it:
 * the latest restructure whose resulting deal is still his deal.
 */
function restructures(h: LeagueHistory | null): Map<number, { e: TxEvent }> {
  const out = new Map<number, { e: TxEvent }>();
  if (!h) return out;
  for (const e of h.events) if (e.p && isRestructure(e)) out.set(e.p, { e });
  return out;
}

/** Sets player.restructure for players still on the deal a logged restructure produced. */
export function attachRestructures(d: LeagueData, h: LeagueHistory | null) {
  const map = restructures(h);
  if (!map.size) return;
  const near = (a: number, b: number) => Math.abs(a - b) <= 20_000;
  for (const p of d.players) {
    const r = map.get(p.id);
    if (!r) continue;
    const { e } = r;
    const a = e.after!, c = p.contract;
    const elapsed = capOf(d) - e.caps![1];
    if (a[0] !== c.length || !near(a[2], c.salary) || !near(a[3], c.bonus) || a[1] - elapsed !== c.yearsLeft) continue;
    const x: Restructure = { before: fromC(e.before!), fromYear: e.caps![0], year: e.caps![1] };
    p.restructure = x;
  }
}

/**
 * The extension behind each player's current deal, when the log saw it: the latest "extended" event.
 * k = the old deal's seasons still to run when it was signed (kept inside the new deal at their old
 * hits), counted in the season the new deal starts: before.yearsLeft, less one when the cap season
 * ticked between the two syncs (caps). first = the old deal's cap hit in that season (the new
 * deal's hit then, since the old deal's years come first).
 */
export function extensionInfo(e: TxEvent): ExtensionInfo | null {
  if (e.kind !== "extended" || !e.before || !e.after || !e.caps) return null;
  // A real extension restarts the contract. The log also says "extended" when a trade or restructure
  // changed the money on a deal already under way, and for fifth-year options: none start a new deal.
  if (e.after[0] !== e.after[1]) return null;
  const k = Math.max(0, e.before[1] - (e.caps[1] - e.caps[0]));
  return k >= 1 && e.after[4] > 0 ? { k, first: e.after[4] } : { k };
}

function extensions(h: LeagueHistory | null): Map<number, { e: TxEvent; info: ExtensionInfo }> {
  const out = new Map<number, { e: TxEvent; info: ExtensionInfo }>();
  if (!h) return out;
  for (const e of h.events) {
    const info = e.p ? extensionInfo(e) : null;
    if (info) out.set(e.p, { e, info });
  }
  return out;
}

/** Sets player.extension for players still on the deal a logged extension produced (or the one a logged restructure came from). */
export function attachExtensions(d: LeagueData, h: LeagueHistory | null) {
  const map = extensions(h);
  if (!map.size) return;
  const near = (a: number, b: number) => Math.abs(a - b) <= 20_000;
  for (const p of d.players) {
    const r = map.get(p.id);
    if (!r) continue;
    const a = r.e.after!, L = a[0];
    // his deal now, or (if restructured since) the deal the restructure started from
    const same = (c: { length: number; salary: number; bonus: number; yearsLeft: number }, year: number) =>
      a[0] === c.length && near(a[2], c.salary) && near(a[3], c.bonus) && a[1] - (year - r.e.caps![1]) === c.yearsLeft;
    const now = same(p.contract, capOf(d));
    const before = p.restructure ? same(p.restructure.before, p.restructure.fromYear) : false;
    if ((now || before) && r.info.k < L) p.extension = r.info;
  }
}

// ---------- imported history (NCL, from the old NCL site's logs) ----------

/** A seed event names its player by name + birthday and its teams by abbreviation; mapped on first use. */
export type SeedEvent = Omit<TxEvent, "p" | "from" | "to" | "deal"> & {
  who?: { first: string; last: string; born: string | null };
  fromAbbr?: string; toAbbr?: string;
  deal?: { teams: [string, string]; got: Record<string, { name?: string; pos?: string; pick?: string }[]> };
};

export function seedHistory(seed: { trackedSince: string; events: SeedEvent[] }, d: LeagueData): LeagueHistory {
  const teamId = new Map(d.teams.map((t) => [t.abbr.toUpperCase(), t.id]));
  const norm = (s: string) => s.toLowerCase().replace(/[^a-z]/g, "");
  const byBorn = new Map<string, Player[]>();
  const byName = new Map<string, Player[]>();
  for (const p of d.players) {
    if (p.born) byBorn.set(p.born, [...(byBorn.get(p.born) || []), p]);
    const k = norm(p.first + p.last);
    byName.set(k, [...(byName.get(k) || []), p]);
  }
  const find = (w: SeedEvent["who"]): number => {
    if (!w) return 0;
    const cands = (w.born && byBorn.get(w.born)) || [];
    const hit = cands.find((p) => norm(p.last) === norm(w.last)) || cands.find((p) => norm(p.first + p.last) === norm(w.first + w.last));
    if (hit) return hit.id;
    const named = byName.get(norm(w.first + w.last)) || [];
    return named.length === 1 ? named[0].id : 0;
  };
  const events: TxEvent[] = seed.events.map((s) => {
    const { who, fromAbbr, toAbbr, deal, ...rest } = s;
    const e: TxEvent = { ...rest, p: find(who), src: "ncl-site" };
    if (fromAbbr != null) e.from = fromAbbr ? teamId.get(fromAbbr) ?? 0 : 0;
    if (toAbbr != null) e.to = toAbbr ? teamId.get(toAbbr) ?? 0 : 0;
    if (deal) {
      const ids = deal.teams.map((a) => teamId.get(a) ?? 0) as [number, number];
      e.deal = { teams: ids, got: Object.fromEntries(Object.entries(deal.got).map(([a, v]) => [String(teamId.get(a) ?? 0), v])) };
    }
    return e;
  });
  return { version: 1, trackedSince: seed.trackedSince, events };
}
