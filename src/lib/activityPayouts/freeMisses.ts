// Free misses (Nick, 2026-12-30): prizes (a wheel spin, a holiday event) that each cancel one miss for the season payout and the
// No Miss streak bonus. The charts and tables still show the games actually missed, with the free misses used beside them.
// Nothing is ever marked "used": what each grant covers is worked out again from the grants and the real misses every time, so a fixed
// count, a removed grant or a finished season corrects itself. Only regular season misses can use one.
// End of the cycle (Nick, 2026-12-30): once the season marked as the cycle's last is over, whatever is still held clears open misses
// of earlier seasons, most recent first. Those are for the numbers only ("end"): no payout amount ever changes with them.
// Pure: no database, no network, safe in the browser. The misses come from the activity tracker (freeEntries in discord/activity.ts).

/** Madden 27's first season: the past-seasons sheet's first column, and where "this cycle" starts. */
export const CYCLE_FIRST_YEAR = 2026;

export const MAX_FREE = 20;

/** `person`: the key the activity charts know them by (EA account, or name:<name>). `tags`: the EA accounts known to be theirs when
 *  it was granted, so a name that's later linked, renamed or passed on still finds them. `season`: a year. onward: that season's
 *  misses and any later one's, until used up; else that season's only. */
export type FreeGrant = { person: string; tags?: string[]; name: string; count: number; label: string; season: number; onward: boolean; at: string; by: string };
/** One person's regular season misses in a season. */
export type SeasonMisses = { year: number; misses: number };
/** used: year → misses covered as the seasons went (these count for pay). end: year → covered at the end of the cycle (numbers only). */
export type GrantUse = { grant: FreeGrant; used: Record<number, number>; end: Record<number, number>; left: number };
/** The same over all the grants. left: still held. */
export type FreeApplied = { used: Record<number, number>; end: Record<number, number>; left: number; grants: GrantUse[] };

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

/**
 * One person's grants against their regular season misses, oldest season first. In each season the grants for that season alone go
 * first (they're good nowhere else), then the "from season X on" ones, the oldest first. Never more than the season's misses.
 * `last`: the cycle's final season, given only once it's over. Anything still held then, whatever season it was for, clears the
 * misses still open up to that season, the most recent first (`end`).
 * `paid`: year → how many a payment already sent has used. Those stay with that season and are placed first, whatever has been
 * linked since.
 */
export function applyFreeMisses(grants: readonly FreeGrant[], seasons: readonly SeasonMisses[], last: number | null = null, paid: Readonly<Record<number, number>> = {}): FreeApplied {
  const byYear = new Map<number, number>();
  for (const s of seasons) byYear.set(s.year, (byYear.get(s.year) ?? 0) + Math.max(0, s.misses));
  const out: GrantUse[] = grants.map((grant) => ({ grant, used: {}, end: {}, left: grant.count }));
  const order = [...out].sort((a, b) => Number(a.grant.onward) - Number(b.grant.onward) || a.grant.season - b.grant.season || a.grant.at.localeCompare(b.grant.at));
  // a paid season's own come from the grants least use to earlier seasons: the latest to start, its own season's first among those
  // (the sort is stable, and `order` has single-season grants ahead)
  const paidOrder = [...order].sort((a, b) => b.grant.season - a.grant.season);
  const used: Record<number, number> = {}, end: Record<number, number> = {};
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
  for (const [year, misses] of years) cover(year, misses - (used[year] ?? 0), fits(year), "used");
  if (last != null) {
    for (const [year, misses] of years.reverse()) if (year <= last) cover(year, misses - (used[year] ?? 0), () => true, "end");
  }
  return { used, end, left: out.reduce((s, g) => s + g.left, 0), grants: out };
}

/** A season's regular season misses under one activity name; `tags`: the EA accounts behind it that season. `aka`: another name
 *  it has been listed under (a sheet row's own name). */
export type FreeEntry = { year: number; key: string; tags: string[]; misses: number; aka?: string };

/** "Now plays as": `old` is `now`. A mark against a name speaks for that season alone. */
export type FreeLink = readonly [old: string, now: string, year?: number];

/** The free misses a payment used: its season, and every name and account on the record. */
export type FreePin = { year: number; ids: string[]; used: number };

export type FreeLedger = {
  /** How many of the season's misses under these names are free: what the payout and streak bonus take off. */
  freeFor(year: number, keys: readonly string[]): number;
  /** How many more were cleared at the end of the cycle: shown, never paid for. */
  endFor(year: number, keys: readonly string[]): number;
  /** The cycle is over and leftovers have been applied (the final season's year), else null. */
  last: number | null;
  /** Every grant with what it has covered. */
  grants: GrantUse[];
};

const isName = (x: string) => x.startsWith("name:");

/**
 * Everyone's grants against everyone's misses. A person is their EA accounts: the ones a season shows under one name together, and
 * the ones `links` pairs ("Now plays as" marks, and the accounts under one Discord account). A name by itself never joins them: a
 * season under a name whose account can't be told is nobody else's, as the streaks count it (seasons like that under one name
 * are taken together).
 */
export function freeLedger(grants: readonly FreeGrant[], entries: readonly FreeEntry[], links: readonly FreeLink[] = [], last: number | null = null, pins: readonly FreePin[] = []): FreeLedger {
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
    return { entries: mine, applied: applyFreeMisses(held.filter((g) => roots.has(g.root)).map((g) => g.grant), mine.map((e) => ({ year: e.year, misses: e.misses })), last, used) };
  };
  // Keys of two people not yet known as one (an old gamertag that may be them) are worked out together, as if they were
  const share = (year: number, keys: readonly string[]) => {
    const asked = new Set(keys);
    // a name means whoever was under it that season
    const roots = new Set([...list.filter((e) => e.year === year && asked.has(e.key)).map(rootOf), ...[...asked].filter((k) => !isName(k)).map(find)]);
    const mine = { used: 0, end: 0 };
    if (!held.some((g) => roots.has(g.root))) return mine;
    const p = personOf(roots);
    let used = p.applied.used[year] ?? 0, end = p.applied.end[year] ?? 0;
    const perKey = new Map<string, number>();
    for (const e of p.entries) if (e.year === year) perKey.set(e.key, (perKey.get(e.key) ?? 0) + e.misses);
    // shared out by name, so every name's row adds up to the person's total
    for (const [key, misses] of [...perKey].sort((a, b) => a[0].localeCompare(b[0]))) {
      const u = Math.min(used, misses), c = Math.min(end, misses - u);
      used -= u;
      end -= c;
      if (asked.has(key)) { mine.used += u; mine.end += c; }
    }
    return mine;
  };
  return {
    freeFor: (year, keys) => share(year, keys).used,
    endFor: (year, keys) => share(year, keys).end,
    last,
    grants: [...new Set(held.map((g) => g.root))].flatMap((root) => personOf(new Set([root])).applied.grants),
  };
}
