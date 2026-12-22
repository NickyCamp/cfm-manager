// Season reports from the counted purchases (pure). The Discord chart draws one; a site admin page can use the same function.
import { easternMidnight } from "./time";
import { ITEMS, OTHER_KEY } from "./items";
import { seasonGroups, type LimitGroup } from "./rules";
import { DEFAULT_CATALOG } from "./catalogDoc/defaults";
import { byKey, countsUses, inScope, lastingLimits, limitValue } from "./catalogDoc/lookup";
import type { Catalog, CatalogLimit } from "./catalogDoc/types";

/** A stored purchase (a store_purchases row, camelCased). */
export type StoredPurchase = { discordUserId: string; itemKey: string; rawName: string; qty: number; amount: number; priceMismatch: boolean; boughtAt: string };

/** A stored use (a store_uses row, camelCased): one reply to /item use. */
export type StoredUse = { discordUserId: string; itemKey: string; rawName: string; qty: number; carried: boolean; usedAt: string };

/** A person who gets a row even with no purchases (a team's user with a linked Discord). */
export type Member = { discordId: string; name: string; teamAbbr?: string; /** No longer in the server (Discord said 404). */ former?: boolean };

export type ReportRow = {
  discordId: string;
  name: string;
  teamAbbr?: string;
  /** Left the server: listed last. */
  former?: boolean;
  /** This season's units bought per item key (plus "other"). */
  counts: Record<string, number>;
  /** With uses known: this season's units USED per item key (the number the limits are judged on). */
  used?: Record<string, number>;
  /** With uses known: units bought and still held at the end of the season (bought so far minus used so far, never below 0); keys with none left are left out. */
  held?: Record<string, number>;
  /** Keys whose bought count includes a price-mismatch line. */
  mismatch: string[];
  /** Keys shown in red (over a rule's limit; judged on uses when they are known, else on purchases). */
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
  /** Uses are known (the #self-checkout table was read): limits are judged on uses and the chart shows used and held. */
  usesMode?: boolean;
  /** Uses counted in this season though made on the next season's start day (it had room under the limit). */
  movedUses?: { name: string; item: string; qty: number; fromSeason: number }[];
  /** Lines about the roster for under the current season's chart (a team's role with no single holder). Set by the caller. */
  notes?: string[];
  /** Purchases counted in this season though bought in another. "early": bought just before this season's start, counted here (over
   *  the previous season's limit). "startday": bought on the next season's start day, counted here because this season had room.
   *  `fromSeason` is the season whose calendar it was bought in; `daysEarly` is 0 for "startday". */
  moved: { name: string; item: string; qty: number; daysEarly: number; fromSeason: number; kind: "early" | "startday" }[];
};

/** A purchase with the season it counts in (usually the one it was bought in). */
export type Placed = StoredPurchase & { season: number; movedFrom?: number; movedKind?: "early" | "startday" };
/** A use with the season it counts in (usually the one it was made in). */
export type PlacedUse = StoredUse & { season: number; movedFrom?: number };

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

/** Limits that share items, together (each separate one on its own), in the limits' order. A unit moves only when every limit on its
 *  item allows it, so the ones sharing items are worked through as one, oldest first. */
function linked(groups: LimitGroup[]): LimitGroup[][] {
  const out: LimitGroup[][] = [];
  for (const g of groups) {
    const touching = out.filter((c) => c.some((h) => h.keys.some((k) => g.keys.includes(k))));
    if (!touching.length) { out.push([g]); continue; }
    touching[0].push(...touching.slice(1).flat(), g);
    for (const c of touching.slice(1)) out.splice(out.indexOf(c), 1);
  }
  return out;
}

/** The season limits that decide where a purchase counts: those counting purchases, and for items with none, those on their uses. */
function purchaseGroups(season: number, catalog: Catalog): LimitGroup[] {
  const buying = seasonGroups(season, catalog, "purchases"), covered = new Set(buying.flatMap((g) => g.keys));
  return [...buying, ...seasonGroups(season, catalog).map((g) => ({ ...g, keys: g.keys.some((k) => covered.has(k)) ? g.keys.filter((k) => !covered.has(k)) : g.keys })).filter((g) => g.keys.length)];
}

/**
 * The season each purchase counts in. A limited item (Bulking Diet, Steroid, SS/XF dev upgrades) is limited per season, and two
 * rules move units across a season boundary (Nick, 2026-12-16). Only the units that break or use up a limit move; seasons are done
 * in order, so a moved purchase counts toward its new season's limit like any other.
 *  1. Early buy: one bought within the catalog's earlyBuyDays before the next season's start (when that start is known) that would put the
 *     member over the season's limit counts in the next season instead.
 *  2. Start day: one bought on the next season's start day (until the next Eastern midnight; nothing later is ever pulled back)
 *     counts in the season that just ended while that season still has room under its limit (the member's unused purchases);
 *     the rest stay in the new season. A multi-unit line is split pro rata. A unit moved forward by rule 1 is never pulled back.
 * Amnesty (per cycle) and unlimited items are never moved. Season 1's start day has no previous season.
 */
export function placePurchases(starts: string[], purchases: StoredPurchase[], catalog: Catalog = DEFAULT_CATALOG): Placed[] {
  const out: Placed[] = purchases.map((p) => ({ ...p, season: seasonOf(p.boughtAt, starts) })).filter((p) => p.season >= 1)
    .sort((a, b) => Date.parse(a.boughtAt) - Date.parse(b.boughtAt));
  for (let s = 1; s < starts.length; s++) {
    const next = Date.parse(starts[s]), from = next - catalog.earlyBuyDays * DAY;
    const groups = purchaseGroups(s, catalog), sets = linked(groups);
    const users = new Set(out.filter((p) => p.season === s).map((p) => p.discordUserId));
    for (const user of users) for (const set of sets) {
      const mine = out.filter((p) => p.season === s && p.discordUserId === user && set.some((g) => g.keys.includes(p.itemKey))).sort((a, b) => Date.parse(a.boughtAt) - Date.parse(b.boughtAt));
      const used = new Map<LimitGroup, number>();
      for (const p of mine) {
        const on = set.filter((g) => g.keys.includes(p.itemKey));
        const take = (n: number) => { for (const g of on) used.set(g, (used.get(g) || 0) + n); };
        const room = Math.max(0, Math.min(...on.map((g) => g.limit - (used.get(g) || 0))));
        const t = Date.parse(p.boughtAt);
        if (p.qty <= room || p.movedFrom != null || t < from || t >= next) { take(p.qty); continue; }
        const over = p.qty - room, amountOver = Math.round(p.amount * over / p.qty);
        take(room);
        if (room > 0) { out.push({ ...p, season: s + 1, movedFrom: s, movedKind: "early", qty: over, amount: amountOver }); p.qty = room; p.amount -= amountOver; }
        else { p.season = s + 1; p.movedFrom = s; p.movedKind = "early"; }
      }
    }
    // rule 2: the next season's start-day purchases fill what season s has left of its limit
    if (!catalog.startDayCarryback) continue;
    const dayEnd = startDayEnd(starts[s]);
    const day = out.filter((p) => p.season === s + 1 && p.movedFrom == null && Date.parse(p.boughtAt) >= next && Date.parse(p.boughtAt) < dayEnd && groups.some((g) => g.keys.includes(p.itemKey)));
    for (const user of new Set(day.map((p) => p.discordUserId))) for (const set of sets) {
      for (const p of day.filter((x) => x.discordUserId === user && x.movedFrom == null && set.some((g) => g.keys.includes(x.itemKey))).sort((a, b) => Date.parse(a.boughtAt) - Date.parse(b.boughtAt))) {
        // room under every limit on the item
        const room = Math.min(...set.filter((g) => g.keys.includes(p.itemKey)).map((g) => g.limit - out.filter((x) => x.season === s && x.discordUserId === user && g.keys.includes(x.itemKey)).reduce((a, x) => a + x.qty, 0)));
        const take = Math.min(p.qty, room), amountTaken = Math.round(p.amount * take / p.qty);
        if (take <= 0) continue;
        if (take < p.qty) { out.push({ ...p, season: s, movedFrom: s + 1, movedKind: "startday", qty: take, amount: amountTaken }); p.qty -= take; p.amount -= amountTaken; }
        else { p.season = s; p.movedFrom = s + 1; p.movedKind = "startday"; }
      }
    }
  }
  return out;
}

/**
 * The season each use counts in: the season of its date, except that a limited item (Bulking Diet, Steroid, SS/XF dev upgrades) used
 * on the next season's start day (until the next Eastern midnight; nothing later) counts in the season that just ended while that
 * season still has room under its limit (Nick, 2026-12-16); the rest stay in the new season. A multi-unit use is split. Items with
 * no per-season limit (OTAs, amnesty, ...) never move. There is no early-buy rule: only uses are judged.
 */
export function placeUses(starts: string[], uses: StoredUse[], catalog: Catalog = DEFAULT_CATALOG): PlacedUse[] {
  const out: PlacedUse[] = uses.map((u) => ({ ...u, season: seasonOf(u.usedAt, starts) })).filter((u) => u.season >= 1)
    .sort((a, b) => Date.parse(a.usedAt) - Date.parse(b.usedAt));
  for (let s = 1; s < starts.length && catalog.startDayCarryback; s++) {
    const next = Date.parse(starts[s]), dayEnd = startDayEnd(starts[s]), groups = seasonGroups(s, catalog, "uses");
    const day = out.filter((u) => u.season === s + 1 && u.movedFrom == null && Date.parse(u.usedAt) >= next && Date.parse(u.usedAt) < dayEnd && groups.some((g) => g.keys.includes(u.itemKey)));
    for (const user of new Set(day.map((u) => u.discordUserId))) for (const set of linked(groups)) {
      for (const u of day.filter((x) => x.discordUserId === user && x.movedFrom == null && set.some((g) => g.keys.includes(x.itemKey))).sort((a, b) => Date.parse(a.usedAt) - Date.parse(b.usedAt))) {
        // room under every limit on the item
        const room = Math.min(...set.filter((g) => g.keys.includes(u.itemKey)).map((g) => g.limit - out.filter((x) => x.season === s && x.discordUserId === user && g.keys.includes(x.itemKey)).reduce((a, x) => a + x.qty, 0)));
        const take = Math.min(u.qty, room);
        if (take <= 0) continue;
        if (take < u.qty) { out.push({ ...u, season: s, movedFrom: s + 1, qty: take }); u.qty -= take; }
        else { u.season = s; u.movedFrom = s + 1; }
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

/**
 * Counts for season `season` (1-based), with the rule flags. `purchases` must be every purchase of the league (the cycle rule looks at
 * all seasons up to this one). `uses`: every use of the league, or null/undefined when uses aren't known (then the limits are judged on
 * purchases, as before). With uses, the limits (1 Steroid or Bulking Diet per season, as many SS/XF dev upgrades as the season's number,
 * 1 amnesty per cycle) are judged on what was USED, so buying early and holding is fine; each row also gets `used` for the season
 * and `held` at its end (bought so far, by purchase date, minus used so far, never below 0; every use reduces it, the old-named "Extra OTA" ones too).
 */
export function buildReport(season: number, starts: string[], purchases: StoredPurchase[], members: Member[], uses?: StoredUse[] | null, catalog: Catalog = DEFAULT_CATALOG): Report {
  const usesMode = Array.isArray(uses);
  // an item no longer in the catalog keeps the name it was bought or used under
  const labelOf = (key: string, raw: string) => (key === OTHER_KEY ? "Other" : byKey(catalog, key)?.label || raw || key);
  const placed = placePurchases(starts, purchases, catalog);
  const mine = placed.filter((p) => p.season === season);
  const placedUses = usesMode ? placeUses(starts, uses!, catalog) : [];
  const usesMine = placedUses.filter((u) => u.season === season);
  const rows = new Map<string, ReportRow>();
  const row = (id: string, name?: string, team?: string, former?: boolean): ReportRow => {
    let r = rows.get(id);
    if (!r) { r = { discordId: id, name: name || "", teamAbbr: team, ...(former ? { former: true } : {}), counts: {}, ...(usesMode ? { used: {}, held: {} } : {}), mismatch: [], over: [], tickets: 0 }; rows.set(id, r); }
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
    if (p.priceMismatch) mismatches.push({ name: p.rawName, item: labelOf(p.itemKey, p.rawName), amount: p.amount });
  }
  const movedUsesIn: PlacedUse[] = [];
  for (const u of usesMine) {
    if (u.movedFrom != null) movedUsesIn.push(u);
    const r = row(u.discordUserId);
    r.used![u.itemKey] = (r.used![u.itemKey] || 0) + u.qty;
  }
  if (usesMode) {
    // held at the end of this season: bought so far minus used so far. "Extra OTA" uses count too: those items were bought this
    // cycle under the store's old OTA names (renamed to OTA / OTA-XL around 2026-10-25; Nick, 2026-12-16)
    const bought = new Map<string, number>(), spent = new Map<string, number>();
    const add = (m: Map<string, number>, user: string, key: string, n: number) => m.set(`${user}|${key}`, (m.get(`${user}|${key}`) || 0) + n);
    // what was bought is counted by the day it was bought, not the season an early buy or a start-day buy was placed in
    for (const p of purchases) { const ps = seasonOf(p.boughtAt, starts); if (ps >= 1 && ps <= season) add(bought, p.discordUserId, p.itemKey, p.qty); }
    for (const u of placedUses) if (u.season <= season) add(spent, u.discordUserId, u.itemKey, u.qty);
    const keys = new Set([...catalog.items.map((i) => i.key), ...purchases.map((p) => p.itemKey)]);
    keys.delete(OTHER_KEY);
    for (const r of rows.values()) for (const key of keys) {
      const n = (bought.get(`${r.discordId}|${key}`) || 0) - (spent.get(`${r.discordId}|${key}`) || 0);
      if (n > 0) r.held![key] = n;
    }
  }

  // limits are judged on uses when they're known, else on purchases; one counting only purchases is always judged on those
  const breaches: string[] = [];
  const label = (r: ReportRow) => r.name || `<@${r.discordId}>`;
  const judged = (l: CatalogLimit) => usesMode && countsUses(l);
  const verb = (l: CatalogLimit) => (judged(l) ? " used" : usesMode ? " bought" : "");
  const boughtLines = purchases.map((p) => ({ user: p.discordUserId, key: p.itemKey, qty: p.qty, season: seasonOf(p.boughtAt, starts), at: p.boughtAt }));
  const usedLines = placedUses.map((u) => ({ user: u.discordUserId, key: u.itemKey, qty: u.qty, season: u.season, at: u.usedAt }));
  for (const r of rows.values()) {
    for (const l of catalog.limits) {
      if (l.scope !== "season") continue;
      const basis = (judged(l) ? r.used : r.counts)!;
      const max = limitValue(l.limit, season);
      const n = sum(l.keys.map((k) => basis[k] || 0));
      if (n <= max) continue;
      r.over.push(...l.keys.filter((k) => basis[k]));
      breaches.push(l.keys.length === 1
        ? `${label(r)}: ${n} x ${l.label}${verb(l)} in season ${season} (max ${max} per season)`
        : `${label(r)}: ${n} ${l.label}${verb(l)} in season ${season} (max ${max})`);
    }
    for (const l of lastingLimits(catalog)) {
      const basis = (judged(l) ? r.used : r.counts)!;
      const max = limitValue(l.limit, season);
      const per = new Map<number, number>();
      for (const c of judged(l) ? usedLines : boughtLines) if (c.user === r.discordId && l.keys.includes(c.key) && c.season >= 1 && c.season <= season && inScope(l, c.at, catalog)) per.set(c.season, (per.get(c.season) || 0) + c.qty);
      const total = sum([...per.values()]);
      const mineNow = l.keys.filter((k) => (basis[k] || 0) > 0);
      if (total <= max || !mineNow.length) continue;
      r.over.push(...mineNow);
      const split = [...per].sort((a, b) => a[0] - b[0]).map(([s, n]) => `S${s}: ${n}`).join(", ");
      breaches.push(l.scope === "cycle"
        ? `${label(r)}: ${total} x ${l.label}${verb(l)} over the cycle (${split}; max ${max} per cycle)`
        : `${label(r)}: ${total} x ${l.label}${verb(l)} in all (${split}; max ${max} ever)`);
    }
  }

  const list = [...rows.values()].sort(compareRows);
  return {
    season, rows: list, breaches,
    other: [...other].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([name, lines]) => ({ name, lines })),
    mismatches, purchaseCount: mine.length,
    ...(usesMode ? { usesMode: true, movedUses: movedUsesIn.map((u) => ({ name: label(rows.get(u.discordUserId)!), item: labelOf(u.itemKey, u.rawName), qty: u.qty, fromSeason: u.movedFrom! })) } : {}),
    moved: movedIn.map(({ p }) => ({
      name: label(rows.get(p.discordUserId)!), item: labelOf(p.itemKey, p.rawName), qty: p.qty, fromSeason: p.movedFrom!,
      kind: p.movedKind || "early",
      daysEarly: p.movedKind === "startday" ? 0 : Math.max(1, Math.ceil((Date.parse(starts[season - 1]) - Date.parse(p.boughtAt)) / DAY)),
    })),
  };
}

/** Every column the chart and a site table show, in order: the items, then Other. */
export const COLUMN_KEYS = [...ITEMS.map((i) => i.key), OTHER_KEY];
