// Season reports from the counted purchases (pure). The Discord chart draws one; a site admin page can use the same function.
import { easternMidnight } from "./time";
import { DEV_CAP_ITEMS, EARLY_BUY_DAYS, ITEMS, ONE_PER_CYCLE, ONE_PER_SEASON, OTHER_KEY, ITEM_BY_KEY } from "./items";

/** A stored purchase (a store_purchases row, camelCased). */
export type StoredPurchase = { discordUserId: string; itemKey: string; rawName: string; qty: number; amount: number; priceMismatch: boolean; boughtAt: string };

/** A person who gets a row even with no purchases (a team's user with a linked Discord). */
export type Member = { discordId: string; name: string; teamAbbr?: string; /** No longer in the server (Discord said 404). */ former?: boolean };

export type ReportRow = {
  discordId: string;
  name: string;
  teamAbbr?: string;
  /** Left the server: listed last. */
  former?: boolean;
  /** This season's units per item key (plus "other"). */
  counts: Record<string, number>;
  /** Keys whose count includes a price-mismatch line. */
  mismatch: string[];
  /** Keys shown in red (over a rule's limit). */
  over: string[];
  /** Tickets spent this season. */
  tickets: number;
};

export type Report = {
  season: number;
  rows: ReportRow[];
  /** One line per rule breach, for under the chart. */
  breaches: string[];
  /** Raw log names that matched no item, with how many lines. */
  other: { name: string; lines: number }[];
  /** Lines whose amount didn't fit the price (counted as 1). */
  mismatches: { name: string; item: string; amount: number }[];
  purchaseCount: number;
  /** Lines about the roster for under the current season's chart (a team's role with no single holder). Set by the caller. */
  notes?: string[];
  /** Purchases counted in this season though bought in another. "early": bought just before this season's start, counted here (over
   *  the previous season's limit). "startday": bought on the next season's start day, counted here because this season had room.
   *  `fromSeason` is the season whose calendar it was bought in; `daysEarly` is 0 for "startday". */
  moved: { name: string; item: string; qty: number; daysEarly: number; fromSeason: number; kind: "early" | "startday" }[];
};

/** A purchase with the season it counts in (usually the one it was bought in). */
export type Placed = StoredPurchase & { season: number; movedFrom?: number; movedKind?: "early" | "startday" };

/** The season a time belongs to: the latest whose start is at or before it (1-based). 0 = before season 1. */
export function seasonOf(at: string | number | Date, starts: string[]): number {
  const t = new Date(at).getTime();
  let n = 0;
  starts.forEach((s, i) => { if (Date.parse(s) <= t) n = i + 1; });
  return n;
}

const DAY = 86_400_000;

/** The end (exclusive, ms) of a season's start day: the next US Eastern midnight after the start (DST-safe, not start + 24 h). */
export const startDayEnd = (start: string | number): number => Date.parse(easternMidnight(new Date(start).getTime() + 30 * 3_600_000));

/**
 * The season each purchase counts in. A limited item (Bulking Diet, Steroid, SS/XF dev upgrades) is limited per season, and two
 * rules move units across a season boundary (Nick, 2026-12-16). Only the units that break or use up a limit move; seasons are done
 * in order, so a moved purchase counts toward its new season's limit like any other.
 *  1. Early buy: one bought within EARLY_BUY_DAYS before the next season's start (when that start is known) that would put the
 *     member over the season's limit counts in the next season instead.
 *  2. Start day: one bought on the next season's start day (until the next Eastern midnight; nothing later is ever pulled back)
 *     counts in the season that just ended while that season still has room under its limit (the member's unused purchases);
 *     the rest stay in the new season. A multi-unit line is split pro rata. A unit moved forward by rule 1 is never pulled back.
 * Amnesty (per cycle) and unlimited items are never moved. Season 1's start day has no previous season.
 */
export function placePurchases(starts: string[], purchases: StoredPurchase[]): Placed[] {
  const out: Placed[] = purchases.map((p) => ({ ...p, season: seasonOf(p.boughtAt, starts) })).filter((p) => p.season >= 1)
    .sort((a, b) => Date.parse(a.boughtAt) - Date.parse(b.boughtAt));
  for (let s = 1; s < starts.length; s++) {
    const next = Date.parse(starts[s]), from = next - EARLY_BUY_DAYS * DAY;
    const groups: { keys: string[]; limit: number }[] = [...ONE_PER_SEASON.map((k) => ({ keys: [k], limit: 1 })), { keys: DEV_CAP_ITEMS, limit: s }];
    const users = new Set(out.filter((p) => p.season === s).map((p) => p.discordUserId));
    for (const user of users) for (const g of groups) {
      const mine = out.filter((p) => p.season === s && p.discordUserId === user && g.keys.includes(p.itemKey)).sort((a, b) => Date.parse(a.boughtAt) - Date.parse(b.boughtAt));
      let used = 0;
      for (const p of mine) {
        const room = Math.max(0, g.limit - used);
        const t = Date.parse(p.boughtAt);
        if (p.qty <= room || p.movedFrom != null || t < from || t >= next) { used += p.qty; continue; }
        const over = p.qty - room, amountOver = Math.round(p.amount * over / p.qty);
        used += room;
        if (room > 0) { out.push({ ...p, season: s + 1, movedFrom: s, movedKind: "early", qty: over, amount: amountOver }); p.qty = room; p.amount -= amountOver; }
        else { p.season = s + 1; p.movedFrom = s; p.movedKind = "early"; }
      }
    }
    // rule 2: the next season's start-day purchases fill what season s has left of its limit
    const dayEnd = startDayEnd(starts[s]);
    const day = out.filter((p) => p.season === s + 1 && p.movedFrom == null && Date.parse(p.boughtAt) >= next && Date.parse(p.boughtAt) < dayEnd && groups.some((g) => g.keys.includes(p.itemKey)));
    for (const user of new Set(day.map((p) => p.discordUserId))) for (const g of groups) {
      let room = g.limit - out.filter((p) => p.season === s && p.discordUserId === user && g.keys.includes(p.itemKey)).reduce((a, p) => a + p.qty, 0);
      for (const p of day.filter((x) => x.discordUserId === user && g.keys.includes(x.itemKey)).sort((a, b) => Date.parse(a.boughtAt) - Date.parse(b.boughtAt))) {
        if (room <= 0) break;
        const take = Math.min(p.qty, room), amountTaken = Math.round(p.amount * take / p.qty);
        room -= take;
        if (take < p.qty) { out.push({ ...p, season: s, movedFrom: s + 1, movedKind: "startday", qty: take, amount: amountTaken }); p.qty -= take; p.amount -= amountTaken; }
        else { p.season = s; p.movedFrom = s + 1; p.movedKind = "startday"; }
      }
    }
  }
  return out;
}

/** How the chart reads, like the activity chart: people on a team first (by team abbr), then buyers with no team (most Tickets spent),
 *  then people who left the server. */
export function compareRows(a: ReportRow, b: ReportRow): number {
  const group = (r: ReportRow) => (r.teamAbbr ? 0 : r.former ? 2 : 1);
  const name = (r: ReportRow) => r.name || r.discordId;
  return group(a) - group(b)
    || (group(a) === 0 ? a.teamAbbr!.localeCompare(b.teamAbbr!) : b.tickets - a.tickets)
    || name(a).localeCompare(name(b)) || a.discordId.localeCompare(b.discordId);
}

const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);

/** Counts for season `season` (1-based), with the rule flags. `purchases` must be every purchase of the league (the cycle rule looks at all seasons up to this one). */
export function buildReport(season: number, starts: string[], purchases: StoredPurchase[], members: Member[]): Report {
  const mine = placePurchases(starts, purchases).filter((p) => p.season === season);
  const through = purchases.filter((p) => { const s = seasonOf(p.boughtAt, starts); return s >= 1 && s <= season; });
  const rows = new Map<string, ReportRow>();
  const row = (id: string, name?: string, team?: string, former?: boolean): ReportRow => {
    let r = rows.get(id);
    if (!r) { r = { discordId: id, name: name || "", teamAbbr: team, ...(former ? { former: true } : {}), counts: {}, mismatch: [], over: [], tickets: 0 }; rows.set(id, r); }
    return r;
  };
  for (const m of members) row(m.discordId, m.name, m.teamAbbr, m.former);
  const other = new Map<string, number>();
  const mismatches: Report["mismatches"] = [];
  const movedIn: { p: Placed }[] = [];
  for (const p of mine) {
    if (p.movedFrom != null) movedIn.push({ p });
    const r = row(p.discordUserId);
    r.counts[p.itemKey] = (r.counts[p.itemKey] || 0) + p.qty;
    r.tickets += p.amount;
    if (p.priceMismatch && !r.mismatch.includes(p.itemKey)) r.mismatch.push(p.itemKey);
    if (p.itemKey === OTHER_KEY) other.set(p.rawName, (other.get(p.rawName) || 0) + 1);
    if (p.priceMismatch) mismatches.push({ name: p.rawName, item: ITEM_BY_KEY.get(p.itemKey)?.label || "Other", amount: p.amount });
  }

  const breaches: string[] = [];
  const label = (r: ReportRow) => r.name || `<@${r.discordId}>`;
  for (const r of rows.values()) {
    for (const key of ONE_PER_SEASON) {
      const n = r.counts[key] || 0;
      if (n > 1) { r.over.push(key); breaches.push(`${label(r)}: ${n} x ${ITEM_BY_KEY.get(key)!.label} in season ${season} (max 1 per season)`); }
    }
    const dev = sum(DEV_CAP_ITEMS.map((k) => r.counts[k] || 0));
    if (dev > season) {
      r.over.push(...DEV_CAP_ITEMS.filter((k) => r.counts[k]));
      breaches.push(`${label(r)}: ${dev} SS/XF dev upgrades in season ${season} (max ${season})`);
    }
    for (const key of ONE_PER_CYCLE) {
      const per = new Map<number, number>();
      for (const p of through) if (p.discordUserId === r.discordId && p.itemKey === key) { const s = seasonOf(p.boughtAt, starts); per.set(s, (per.get(s) || 0) + p.qty); }
      const total = sum([...per.values()]);
      if (total > 1 && (r.counts[key] || 0) > 0) {
        r.over.push(key);
        const split = [...per].sort((a, b) => a[0] - b[0]).map(([s, n]) => `S${s}: ${n}`).join(", ");
        breaches.push(`${label(r)}: ${total} x ${ITEM_BY_KEY.get(key)!.label} over the cycle (${split}; max 1 per cycle)`);
      }
    }
  }

  const list = [...rows.values()].sort(compareRows);
  return {
    season, rows: list, breaches,
    other: [...other].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([name, lines]) => ({ name, lines })),
    mismatches, purchaseCount: mine.length,
    moved: movedIn.map(({ p }) => ({
      name: label(rows.get(p.discordUserId)!), item: ITEM_BY_KEY.get(p.itemKey)?.label || "Other", qty: p.qty, fromSeason: p.movedFrom!,
      kind: p.movedKind || "early",
      daysEarly: p.movedKind === "startday" ? 0 : Math.max(1, Math.ceil((Date.parse(starts[season - 1]) - Date.parse(p.boughtAt)) / DAY)),
    })),
  };
}

/** Every column the chart and a site table show, in order: the items, then Other. */
export const COLUMN_KEYS = [...ITEMS.map((i) => i.key), OTHER_KEY];
