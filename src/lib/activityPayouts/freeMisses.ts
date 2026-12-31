// Free misses (Nick, 2026-12-30): prizes (a wheel spin, a holiday event) that each cancel one miss for the season payout and the
// No Miss streak bonus. The charts and tables show the misses left, marked where one was used.
// Nothing is ever marked "used": what each grant covers is worked out again from the grants and the real misses every time, so a fixed
// count, a removed grant or a finished season corrects itself. A playoff miss can use one like any other where the league counts it
// (from the season being counted when they started to: a season closed before then keeps its playoff misses; freeEntries).
// End of the cycle (Nick, 2026-12-30): once the season marked as the cycle's last is over, whatever is still held clears open misses
// of earlier seasons, most recent first. Those are for the numbers only ("end"): no payout amount ever changes with them.
// Spends (Nick, 2026-12-30): a held free miss can be put on an old miss instead of waiting for the next one, by the member (/freemiss)
// or an admin for them; only an admin undoes it. It counts for that season's base pay (Nick, later the same day), the No Miss streak
// and the charts: a season already paid is owed the difference.
// One with nothing left to cover (its miss was fixed to played) is released for good: its free miss is held again, and it never takes
// it back, even if the miss returns.
// Pure: no database, no network, safe in the browser. The misses come from the activity tracker (freeEntries in discord/activity.ts).

/** Madden 27's first season: the past-seasons sheet's first column, and where "this cycle" starts. */
export const CYCLE_FIRST_YEAR = 2026;

export const MAX_FREE = 20;

/** `person`: the key the activity charts know them by (EA account, or name:<name>). `tags`: the EA accounts known to be theirs when
 *  it was granted, so a name that's later linked, renamed or passed on still finds them. `season`: a year. onward: that season's
 *  misses and any later one's, until used up; else that season's only. */
export type FreeGrant = { person: string; tags?: string[]; name: string; count: number; label: string; season: number; onward: boolean; at: string; by: string };
/** A held free miss put on a missed game of `season`. It comes out of one grant: `grant` is that grant's `at`, `person` its person.
 *  `id`: the request's own, so a confirmation tapped twice spends once. released: it had nothing to cover, and is over for good. */
export type FreeSpend = { id: string; person: string; grant: string; name: string; season: number; at: string; by: string; undone?: { at: string; by: string }; released?: { at: string } };
/** One person's misses in a season that a free miss can cover. */
export type SeasonMisses = { year: number; misses: number };
/** used: year → misses covered as the seasons went (these count for pay). end: year → covered at the end of the cycle (numbers only). */
type GrantUse = { grant: FreeGrant; used: Record<number, number>; spent: Record<number, number>; end: Record<number, number>; left: number };
/** The same over all the grants. left: still held. spent: put on old misses. covering: the spends that
 *  cover a miss. idle: the ones with nothing left to cover, to be released. */
export type FreeApplied = { used: Record<number, number>; spent: Record<number, number>; end: Record<number, number>; left: number; grants: GrantUse[]; covering: FreeSpend[]; idle: FreeSpend[] };

/** A saved entry that can be counted. */
export function isGrant(x: unknown): x is FreeGrant {
  const g = x as Partial<FreeGrant> | null;
  return Boolean(g) && typeof g!.person === "string" && g!.person !== "" && Number.isInteger(g!.count) && g!.count! >= 1
    && Number.isInteger(g!.season) && typeof g!.onward === "boolean" && typeof g!.at === "string" && Number.isFinite(Date.parse(g!.at))
    && (g!.tags === undefined || (Array.isArray(g!.tags) && g!.tags.every((t) => typeof t === "string")));
}

/** The saved grants. Throws when any of them can't be read: then none are applied, and whoever shows the figures says so. */
export function grantsOf(raw: unknown): FreeGrant[] {
  if (raw == null) return [];
  const bad = () => new Error("the free miss grants couldn't be read");
  if (!Array.isArray(raw)) throw bad();
  return raw.map((x) => {
    if (!isGrant(x)) throw bad();
    return x;
  });
}

/** A saved spend that can be counted. */
export function isSpend(x: unknown): x is FreeSpend {
  const s = x as Partial<FreeSpend> | null;
  return Boolean(s) && typeof s!.id === "string" && s!.id !== "" && typeof s!.person === "string" && typeof s!.grant === "string"
    && Number.isInteger(s!.season) && typeof s!.at === "string" && (s!.undone === undefined || typeof s!.undone === "object")
    && (s!.released === undefined || typeof s!.released === "object");
}

/** The saved spends. Throws when any of them can't be read: then none are counted, and grants apply as if nothing had been spent. */
export function spendsOf(raw: unknown): FreeSpend[] {
  if (raw == null) return [];
  const bad = () => new Error("the free misses used on old misses couldn't be read");
  if (!Array.isArray(raw)) throw bad();
  return raw.map((x) => {
    if (!isSpend(x)) throw bad();
    return x;
  });
}

/** Grants no later miss could want as much: one season's alone, then the latest to start. */
const leastUseFirst = (a: FreeGrant, b: FreeGrant) => Number(a.onward) - Number(b.onward) || b.season - a.season || b.at.localeCompare(a.at);

/**
 * One person's grants against their misses, oldest season first. In each season the grants for that season alone go
 * first (they're good nowhere else), then the "from season X on" ones, the oldest first. Never more than the season's misses.
 * `last`: the cycle's final season, given only once it's over. Anything still held then, whatever season it was for, clears the
 * misses still open up to that season, the most recent first (`end`).
 * `paid`: year → how many a payment already sent has used. Those stay with that season and are placed first, whatever has been
 * linked since.
 * `spends`: held ones put on old misses. Each takes its free miss out of the pool before the seasons get theirs (so a later miss
 * can't use it again), and covers its season only where nothing else does.
 */
export function applyFreeMisses(grants: readonly FreeGrant[], seasons: readonly SeasonMisses[], last: number | null = null, paid: Readonly<Record<number, number>> = {}, spends: readonly FreeSpend[] = []): FreeApplied {
  let live = spends.filter((s) => !s.undone && !s.released && grants.some((g) => g.at === s.grant && g.person === s.person))
    .sort((a, b) => a.at.localeCompare(b.at) || a.id.localeCompare(b.id));
  const idle: FreeSpend[] = [];
  // One with nothing left to cover is left out and everything is worked out again: what it held back is there for the others. One
  // still waiting for a free miss stays in, as that may be the one it gets.
  for (;;) {
    const out = allot(grants, seasons, last, paid, live);
    if (!out.idle.length) return { ...out, idle };
    idle.push(...out.idle);
    live = live.filter((s) => !out.idle.includes(s));
  }
}

function allot(grants: readonly FreeGrant[], seasons: readonly SeasonMisses[], last: number | null, paid: Readonly<Record<number, number>>, spends: readonly FreeSpend[]): FreeApplied {
  const byYear = new Map<number, number>();
  for (const s of seasons) byYear.set(s.year, (byYear.get(s.year) ?? 0) + Math.max(0, s.misses));
  const out: GrantUse[] = grants.map((grant) => ({ grant, used: {}, spent: {}, end: {}, left: grant.count }));
  const order = [...out].sort((a, b) => Number(a.grant.onward) - Number(b.grant.onward) || a.grant.season - b.grant.season || a.grant.at.localeCompare(b.grant.at));
  // a paid season's own come from the grants least use to earlier seasons: the latest to start, its own season's first among those
  // (the sort is stable, and `order` has single-season grants ahead)
  const paidOrder = [...order].sort((a, b) => b.grant.season - a.grant.season);
  const used: Record<number, number> = {}, spent: Record<number, number> = {}, end: Record<number, number> = {};
  /** Covers up to `need` of a season's misses with the grants `fits` allows, noting it under `into`. */
  const cover = (year: number, need: number, fits: (g: FreeGrant) => boolean, into: "used" | "end", from = order) => {
    const total = into === "used" ? used : end;
    for (const g of from) {
      const take = fits(g.grant) ? Math.min(need, g.left) : 0;
      if (!take) continue;
      g.left -= take;
      need -= take;
      g[into][year] = (g[into][year] ?? 0) + take;
      total[year] = (total[year] ?? 0) + take;
    }
  };
  const years = [...byYear].sort((a, b) => a[0] - b[0]);
  const fits = (year: number) => (g: FreeGrant) => (g.onward ? g.season <= year : g.season === year);
  // a paid season they're no longer listed in keeps its own too: nobody can tell that its misses went away
  for (const [year, n] of Object.entries(paid).map(([y, n]) => [Number(y), n]).sort((a, b) => a[0] - b[0])) {
    cover(year, Math.min(n, byYear.get(year) ?? n), fits(year), "used", paidOrder);
  }
  // taken out of the pool: from its own grant, or another of theirs where a payment has that one's
  const taken = spends.map((s) => {
    const g = out.find((x) => x.grant.at === s.grant && x.left > 0) ?? [...out].sort((a, b) => leastUseFirst(a.grant, b.grant)).find((x) => x.left > 0);
    if (g) g.left--;
    return { spend: s, from: g };
  });
  for (const [year, misses] of years) cover(year, misses - (used[year] ?? 0), fits(year), "used");
  const covering: FreeSpend[] = [];
  for (const { spend, from } of taken) {
    const year = spend.season;
    if (!from || (byYear.get(year) ?? 0) - (used[year] ?? 0) - (spent[year] ?? 0) < 1) continue;
    from.spent[year] = (from.spent[year] ?? 0) + 1;
    spent[year] = (spent[year] ?? 0) + 1;
    covering.push(spend);
  }
  const idle = spends.filter((s) => !covering.includes(s) && (byYear.get(s.season) ?? 0) - (used[s.season] ?? 0) - (spent[s.season] ?? 0) < 1);
  if (last != null) {
    for (const [year, misses] of years.reverse()) if (year <= last) cover(year, misses - (used[year] ?? 0) - (spent[year] ?? 0), () => true, "end");
  }
  return { used, spent, end, left: out.reduce((s, g) => s + g.left, 0), grants: out, covering, idle };
}

/** The saved spends with the idle ones released. */
export const releaseSpends = (spends: readonly FreeSpend[], idle: ReadonlySet<string>, at: string): FreeSpend[] =>
  spends.map((s) => (idle.has(s.id) ? { ...s, released: { at } } : s));

/** A season's coverable misses under one activity name; `tags`: the EA accounts behind it that season. `aka`: another name
 *  it has been listed under (a sheet row's own name). */
export type FreeEntry = { year: number; key: string; tags: string[]; misses: number; aka?: string };

/** "Now plays as": `old` is `now`. A mark against a name speaks for that season alone. */
export type FreeLink = readonly [old: string, now: string, year?: number];

/** The free misses a payment used: its season, and every name and account on the record. */
export type FreePin = { year: number; ids: string[]; used: number };

/** What someone holds, their seasons with a missed game nothing covers yet, and the grant a spend would come out of. */
export type Holding = { held: number; /** lowered: a free miss already came off that season's. */ open: { year: number; misses: number; lowered?: true }[]; from: FreeGrant | null };

export type FreeLedger = {
  /** How many of the season's misses under these names are free: what the payout and streak bonus take off. */
  freeFor(year: number, keys: readonly string[]): number;
  /** How many more a spend covers: taken off the pay, the streak and the charts too. `without`: spend ids to leave out. */
  spentFor(year: number, keys: readonly string[], without?: ReadonlySet<string>): number;
  /** The ids of the spends covering a miss of these people's, in this season or an earlier one. */
  spendsUpTo(year: number, keys: readonly string[]): string[];
  /** The ids of the spends covering these names' misses of this season alone: what a payment of its pay takes in. */
  spendsIn(year: number, keys: readonly string[]): string[];
  /** How many more were cleared at the end of the cycle: shown, never paid for. */
  endFor(year: number, keys: readonly string[]): number;
  /** The cycle is over and leftovers have been applied (the final season's year), else null. */
  last: number | null;
  /** Every grant with what it has covered. */
  grants: GrantUse[];
  /** The ids of the spends that cover a miss. */
  covering: ReadonlySet<string>;
  /** The ids of the spends with nothing left to cover. */
  idle: ReadonlySet<string>;
  /** What the person with these EA accounts, or with this grant, holds. */
  holding(who: { accounts: readonly string[] } | { grant: string; person: string }): Holding;
  /** Everyone holding one, under the name on their grant. */
  holders(): (Holding & { name: string; from: FreeGrant })[];
};

const isName = (x: string) => x.startsWith("name:");

/**
 * Everyone's grants against everyone's misses. A person is their EA accounts: the ones a season shows under one name together, and
 * the ones `links` pairs ("Now plays as" marks, and the accounts under one Discord account). A name by itself never joins them: a
 * season under a name whose account can't be told is nobody else's, as the streaks count it (seasons like that under one name
 * are taken together).
 */
export function freeLedger(grants: readonly FreeGrant[], entries: readonly FreeEntry[], links: readonly FreeLink[] = [], last: number | null = null, pins: readonly FreePin[] = [], spends: readonly FreeSpend[] = []): FreeLedger {
  const up = new Map<string, string>();
  const find = (x: string): string => {
    let at = x;
    while (up.has(at)) at = up.get(at)!;
    if (at !== x) up.set(x, at);
    return at;
  };
  const union = (a: string, b: string) => { const x = find(a), y = find(b); if (x !== y) up.set(x, y); };

  const list = entries.map((e) => ({ ...e, tags: [...e.tags.filter(Boolean), ...links.filter(([old, , year]) => isName(old) && old === e.key && year === e.year).map(([, now]) => now)] }));
  for (const e of list) for (const t of e.tags) union(e.tags[0], t);
  for (const [a, b] of links) if (a && b && !isName(a)) union(a, b);
  const rootOf = (e: { key: string; tags: string[] }) => find(e.tags[0] ?? e.key);
  const known = new Set(list.map(rootOf));
  /** Who `key` means in `year`: a name goes by whoever was under it then, or in the nearest season it has. */
  const meant = (key: string, year: number) => {
    const near = isName(key) ? list.filter((e) => e.key === key).sort((a, b) => Number(a.year > year) - Number(b.year > year) || Math.abs(a.year - year) - Math.abs(b.year - year)) : [];
    return near.length ? rootOf(near[0]) : find(key);
  };
  /** The person behind a grant or a payment: an account of theirs, else the name, else the one person whose sheet row has it.
   *  `recorded`: the accounts a grant was saved with. A name never hands those to a season of another account: the grant waits
   *  for its own account to have a game. */
  const owner = (accounts: readonly string[], names: readonly string[], year: number, recorded: readonly string[] = []) => {
    const account = accounts.map(find).find((r) => known.has(r));
    if (account) return account;
    const others = new Set(recorded.length ? list.filter((e) => e.tags.length).map(rootOf) : []);
    for (const name of names) if (known.has(meant(name, year)) && !others.has(meant(name, year))) return meant(name, year);
    const renamed = new Set(list.filter((e) => e.aka && names.includes(e.aka)).map(rootOf).filter((r) => !others.has(r)));
    return renamed.size === 1 ? [...renamed][0] : find(recorded[0] ?? names[0] ?? accounts[0] ?? "");
  };
  const held = grants.map((grant) => ({ grant, root: owner([...(grant.tags ?? []), ...(isName(grant.person) ? [] : [grant.person])], isName(grant.person) ? [grant.person] : [], grant.season, grant.tags) }));
  const paid = pins.filter((p) => p.used > 0 && p.ids.length).map((p) => ({ ...p, root: owner(p.ids.filter((x) => !isName(x)), p.ids.filter(isName), p.year) }));

  /** The grants and seasons of everyone under `roots`. */
  const personOf = (roots: Set<string>) => {
    const mine = list.filter((e) => roots.has(rootOf(e)));
    const used: Record<number, number> = {};
    for (const p of paid) if (roots.has(p.root)) used[p.year] = (used[p.year] ?? 0) + p.used;
    return { entries: mine, applied: applyFreeMisses(held.filter((g) => roots.has(g.root)).map((g) => g.grant), mine.map((e) => ({ year: e.year, misses: e.misses })), last, used, spends) };
  };
  const holdingOf = (roots: Set<string>): Holding => {
    const p = personOf(roots);
    const { used, spent, end, left, grants: uses } = p.applied;
    const missedBy = new Map<number, number>();
    for (const e of p.entries) missedBy.set(e.year, (missedBy.get(e.year) ?? 0) + e.misses);
    const open = [...missedBy].map(([year, n]) => {
      const taken = (used[year] ?? 0) + (spent[year] ?? 0) + (end[year] ?? 0);
      return { year, misses: n - taken, ...(taken > 0 ? { lowered: true as const } : {}) };
    }).filter((x) => x.misses > 0).sort((a, b) => a.year - b.year);
    return { held: left, open, from: uses.filter((g) => g.left > 0).map((g) => g.grant).sort(leastUseFirst)[0] ?? null };
  };
  const everyone = () => [...new Set(held.map((g) => g.root))];
  // Keys of two people not yet known as one (an old gamertag that may be them) are worked out together, as if they were
  const rootsOf = (year: number, asked: ReadonlySet<string>) =>
    // a name means whoever was under it that season
    new Set([...list.filter((e) => e.year === year && asked.has(e.key)).map(rootOf), ...[...asked].filter((k) => !isName(k)).map(find)]);
  const share = (year: number, keys: readonly string[], without?: ReadonlySet<string>) => {
    const asked = new Set(keys), roots = rootsOf(year, asked);
    const mine = { used: 0, spent: 0, end: 0 };
    if (!held.some((g) => roots.has(g.root))) return mine;
    const p = personOf(roots);
    let used = p.applied.used[year] ?? 0, spent = p.applied.spent[year] ?? 0, end = p.applied.end[year] ?? 0;
    if (without) spent -= p.applied.covering.filter((s) => s.season === year && without.has(s.id)).length;
    const perKey = new Map<string, number>();
    for (const e of p.entries) if (e.year === year) perKey.set(e.key, (perKey.get(e.key) ?? 0) + e.misses);
    // shared out by name, so every name's row adds up to the person's total
    for (const [key, misses] of [...perKey].sort((a, b) => a[0].localeCompare(b[0]))) {
      const u = Math.min(used, misses), s = Math.min(spent, misses - u), c = Math.min(end, misses - u - s);
      used -= u;
      spent -= s;
      end -= c;
      if (asked.has(key)) { mine.used += u; mine.spent += s; mine.end += c; }
    }
    return mine;
  };
  const spendsUpTo = (year: number, keys: readonly string[]) => {
    const roots = rootsOf(year, new Set(keys));
    return held.some((g) => roots.has(g.root)) ? personOf(roots).applied.covering.filter((s) => s.season <= year) : [];
  };
  return {
    freeFor: (year, keys) => share(year, keys).used,
    spentFor: (year, keys, without) => share(year, keys, without).spent,
    spendsUpTo: (year, keys) => spendsUpTo(year, keys).map((s) => s.id),
    spendsIn: (year, keys) => (share(year, keys).spent ? spendsUpTo(year, keys).filter((s) => s.season === year).map((s) => s.id) : []),
    endFor: (year, keys) => share(year, keys).end,
    last,
    grants: everyone().flatMap((root) => personOf(new Set([root])).applied.grants),
    covering: new Set(everyone().flatMap((root) => personOf(new Set([root])).applied.covering.map((s) => s.id))),
    idle: new Set(everyone().flatMap((root) => personOf(new Set([root])).applied.idle.map((s) => s.id))),
    holding: (who) => holdingOf(new Set("accounts" in who ? who.accounts.map(find)
      : held.filter((g) => g.grant.at === who.grant && g.grant.person === who.person).map((g) => g.root))),
    holders: () => everyone().flatMap((root) => {
      const h = holdingOf(new Set([root]));
      return h.from ? [{ ...h, from: h.from, name: h.from.name }] : [];
    }),
  };
}
