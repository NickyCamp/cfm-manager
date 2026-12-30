// The No Miss streak bonus (Nick, 2026-12-28): each user's consecutive No Miss seasons, ending with the one being paid. A No Miss
// season is a full one (a team all season, from Week 1) with 0 misses; a season out of the league breaks the streak; only this
// cycle's seasons count. Earlier seasons come from the past-seasons sheet (Season 1 on), later ones from what the tracker kept.
// Pure: no database, no network.
//
// A person is matched across seasons by what the payouts already go by (payUsers): their season names and EA accounts, the accounts
// under their linked Discord, and the "Now plays as" marks. Where the data can't say whether a season was a No Miss one, and that
// changes the bonus, the bonus is pending: the rest of the payout isn't held, and the bonus is topped up once it can be told.
import { seasonUsers, seasonWeeks, sheetOf, sheetPeople, type ActivityState, type SeasonUser, type SeasonWeeks } from "@/lib/discord/activity";
import { REG_SEASON_LAST_WEEK } from "@/lib/league/derive";
import type { LeagueData } from "@/lib/league/types";
import { CYCLE_FIRST_YEAR, type FreeLedger } from "./freeMisses";
import { currentAccounts, STREAK_MAX, streakBonus, type Member, type PayUser, type Streak, type StreakCfg } from "./rules";

const ALL_WEEKS = (1 << (REG_SEASON_LAST_WEEK + 1)) - 1;
/** 1-based number of the first week in `bits`. */
const firstWeek = (bits: number) => Math.log2(bits & -bits) + 1;
/** Every week up to the latest one in `bits`. */
const upToLatest = (bits: number) => (bits ? 2 ** (Math.floor(Math.log2(bits)) + 1) - 1 : 0);

/** "before": earlier than anything the league has. */
type Result = { state: "clean" | "broken" | "unknown" | "before"; why: string };
const CLEAN: Result = { state: "clean", why: "" };
const broken = (why: string): Result => ({ state: "broken", why });
const unknown = (why: string): Result => ({ state: "unknown", why });
const missed = (n: number, year: number) => broken(`${n} miss${n === 1 ? "" : "es"} in ${year}`);

/** The misses of the season being paid that no free miss covers, spent ones included. */
const counting = (u: PayUser) => u.misses - (u.free ?? 0) - (u.spent ?? 0);
/** No streak: they missed a game in the season being paid. */
const none = (u: PayUser, season: number): Streak => ({ seasons: 0, known: true, bonus: 0, why: missed(counting(u), season).why });

/** A season's entry for one name or account: who it was tied to, and the teams it was on. */
type Entry = { key: string; tags: string[]; teams: string[] };
const byName = (e: Entry) => e.key.startsWith("name:");

export type StreakInput = { slug: string; st: ActivityState; d: LeagueData; season: number; users: PayUser[]; members: Member[]; cfg: StreakCfg;
  /** Free misses: a season they bring to 0 misses counts as a No Miss one. */
  free?: FreeLedger | null };

/** The user's key → their streak going into `season`'s payout. */
export function streaksFor({ st, d, season, users, members, cfg, free }: StreakInput): Map<string, Streak> {
  const sheet = sheetOf(st);
  const rows = sheetPeople(st).map((r) => ({ ...r, teams: [r.row.team] }));
  const botYears = new Set([...Object.keys(st.history || {}).map(Number), st.season]);
  const sheetSeasons = sheet ? sheet.count || sheet.seasons.length : 0;
  const firstData = Math.min(...botYears, ...(sheetSeasons ? [CYCLE_FIRST_YEAR] : []));
  const seasons = new Map<number, { users: SeasonUser[]; weeks: SeasonWeeks | null }>();
  const botSeason = (year: number) => {
    if (!seasons.has(year)) seasons.set(year, { users: seasonUsers(st, d, year), weeks: seasonWeeks(st, d, year) });
    return seasons.get(year)!;
  };
  const marks = Object.values(st.stillHere || {}).flatMap((m) => Object.entries(m));

  /** Every name and account the user goes by. */
  const idsOf = (u: PayUser) => {
    const linked = u.account ? members.filter((m) => m.discordId === u.account!.discordId).flatMap((m) => m.tags) : [];
    const ids = new Set([...u.keys, ...u.tags, ...u.playsAs, ...linked]);
    for (let size = -1; size !== ids.size;) {
      size = ids.size;
      for (const [old, now] of marks) if (ids.has(old) || ids.has(now)) ids.add(old).add(now);
    }
    return ids;
  };
  const matches = (e: Entry, ids: Set<string>) => ids.has(e.key) || e.tags.some((t) => ids.has(t));

  // An entry nobody here can be matched to, and that isn't recorded as someone who is gone, may be one of them under an old
  // gamertag. "Gone": marked left (on the sheet or for a season), or recorded as a team's earlier user (a user change, a handoff).
  const live = currentAccounts(d.teams);
  const gone = new Set([
    ...Object.values(st.leftLeague || {}).flat(),
    ...(st.admin?.changes || []).map((c) => (c.before || "").toLowerCase()),
    ...(st.seed?.handoffs || []).map((h) => h.before.toLowerCase()),
  ].filter(Boolean));
  const here = users.filter((u) => !u.markedLeft && [...u.tags, ...u.playsAs].some((t) => live.has(t)));
  const claimed = new Set(here.flatMap((u) => [...idsOf(u)]));
  const orphan = (e: Entry) => !matches(e, gone) && !matches(e, claimed) && !e.tags.some((t) => live.has(t));

  /** `misses` under `keys` in a season, less the free ones, spent ones included. */
  const net = (year: number, keys: string[], misses: number) => Math.max(0, misses - (free?.freeFor(year, keys) ?? 0) - (free?.spentFor(year, keys) ?? 0));

  /** A season the tracker counted, for the names `keys` with `misses` between them. */
  const counted = (year: number, keys: string[], misses: number): Result => {
    const left = net(year, keys, misses);
    if (left > 0) return missed(left, year);
    const { weeks } = botSeason(year);
    if (!weeks) return unknown(`there's no week-by-week record of ${year}`);
    const over = year < d.season.year || (year === d.season.year && d.season.stage >= 2);
    const required = over ? ALL_WEEKS : upToLatest(weeks.counted);
    const gap = required & ~weeks.counted;
    if (gap) return unknown(`Week ${firstWeek(gap)} of ${year} wasn't counted`);
    const mine = keys.flatMap((k) => (Object.prototype.hasOwnProperty.call(weeks.users, k) ? [weeks.users[k]] : []));
    const open = required & ~mine.reduce((bits, [covered]) => bits | covered, 0);
    if (!open) return CLEAN;
    if (!mine.length || mine.some(([, unsure]) => unsure)) return unknown(`Week ${firstWeek(open)} of ${year} has no game for them, and their bye week can't be told`);
    return broken(`not a full season in ${year} (no game counted in Week ${firstWeek(open)})`);
  };

  /** `own`, unless an orphan on one of the user's teams would turn a broken season into a No Miss one: then it can't be told. */
  const orOrphan = <E extends Entry>(u: PayUser, own: E[], others: E[], judge: (list: E[]) => Result, fix: string): Result => {
    const result = judge(own);
    if (result.state !== "broken") return result;
    const loose = others.filter((e) => !own.includes(e) && orphan(e) && e.teams.some((t) => u.teams.includes(t)));
    return loose.length && judge([...own, ...loose]).state !== "broken" ? unknown(fix) : result;
  };

  /** The season being paid. */
  const paidSeason = (u: PayUser, ids: Set<string>): Result => {
    // two accounts played under one name, or none can be told: it may not all be theirs
    if (!u.tags.length && u.keys.some((k) => k.startsWith("name:"))) return unknown(`which account played under their name in ${season} can't be told`);
    const entries = users.filter((v) => v !== u).map((v) => ({ key: v.key, tags: v.tags, teams: v.teams, keys: v.keys, misses: v.misses }));
    const self = { key: u.key, tags: [...ids], teams: u.teams, keys: u.keys, misses: u.misses };
    return orOrphan(u, [self], entries, (list) => counted(season, list.flatMap((e) => e.keys), list.reduce((s, e) => s + e.misses, 0)),
      `an old gamertag on their team may be them in ${season}: mark that row "Now plays as", or "Left the league" if it was someone else`);
  };

  const earlier = (u: PayUser, ids: Set<string>, year: number): Result => {
    // a team's name can pass to someone else: a record under it counts only when an account of theirs is on it
    const unproven = (list: Entry[]) => list.some((e) => byName(e) && !e.tags.some((t) => ids.has(t)));
    if (botYears.has(year)) {
      const all = botSeason(year).users.map((x) => ({ key: x.key, tags: x.tags, teams: x.teams, misses: x.missed }));
      const mine = all.filter((e) => matches(e, ids));
      // a season the tracker kept can't be relinked on the Past seasons sheet: an old row in it is marked on that year's payouts
      if (unproven(mine)) return unknown(`which account played under their name in ${year} can't be told from the site's records: if the bonus is due, send it outside the site`);
      return orOrphan(u, mine, all, (list) => (list.length ? counted(year, list.map((e) => e.key), list.reduce((s, e) => s + e.misses, 0)) : broken(`not in the league in ${year}`)),
        `an old gamertag may be them in ${year}: on the ${year} payouts, mark that row "Now plays as" (or "Left the league" if it was someone else)`);
    }
    const k = year - CYCLE_FIRST_YEAR;
    if (year < firstData) return { state: "before", why: "" };
    if (!sheet || k >= sheetSeasons) return unknown(`there's no activity on record for ${year}`);
    if (sheetSeasons !== sheet.seasons.length) return unknown(`the past-seasons sheet adds ${year} together with other seasons`);
    const games = (e: (typeof rows)[number]) => (k < e.row.misses.length ? e.row.games?.[k] ?? sheet.gamesPerSeason : 0);
    const all = rows.filter((e) => games(e) > 0);
    const mine = all.filter((e) => matches(e, ids));
    if (unproven(mine)) return unknown(`the sheet's row under their name for ${year} isn't linked to their gamertag: relink the gamertag under Admin → Activity → Past seasons`);
    // a row marked left is someone who is gone, whatever it's linked to
    return orOrphan(u, mine, all.filter((e) => !e.row.left), (list) => {
      if (!list.length) return broken(`not in the league in ${year}`);
      const misses = net(year, list.map((e) => e.key), list.reduce((s, e) => s + e.row.misses[k], 0));
      if (misses > 0) return missed(misses, year);
      return list.reduce((s, e) => s + games(e), 0) >= sheet.gamesPerSeason ? CLEAN : broken(`not a full season in ${year}`);
    }, `an old gamertag may be them in ${year}: relink the gamertag under Admin → Activity → Past seasons (tick Left if it was someone else)`);
  };

  const streak = (u: PayUser): Streak => {
    // a miss in the season being paid: certainly no streak, whatever else can't be told
    if (counting(u) > 0) return none(u, season);
    const ids = idsOf(u);
    // low: unknown seasons taken as broken; high: taken as No Miss
    let low = 0, high = 0, certain = true, why = "", doubt = "";
    for (let year = season; year >= CYCLE_FIRST_YEAR && high < STREAK_MAX; year--) {
      const r = year === season ? paidSeason(u, ids) : earlier(u, ids, year);
      if (r.state === "clean") { high++; if (certain) low++; }
      else if (r.state === "unknown") { high++; certain = false; doubt ||= r.why; }
      else { why = r.why; break; }
    }
    // every length it could be must pay the same: the amounts needn't rise with the length
    const bonus = streakBonus(low, cfg);
    let known = true;
    for (let n = low + 1; n <= high; n++) known &&= streakBonus(n, cfg) === bonus;
    return { seasons: low, known, bonus: known ? bonus : 0, why: known ? why : doubt };
  };
  return new Map(users.map((u) => [u.key, streak(u)]));
}

/** streaksFor, never throwing: when the history can't be read every bonus is pending. A problem here costs the bonus for now,
 *  never the rest of the payout. */
export function safeStreaks(input: StreakInput): Map<string, Streak> {
  try { return streaksFor(input); }
  catch (e) {
    console.error(`activity payouts: the streaks couldn't be worked out (${input.slug}, ${input.season} season)`, e instanceof Error ? e.stack : e);
    return new Map(input.users.map((u) => [u.key, counting(u) > 0 ? none(u, input.season) : { seasons: 0, known: false, bonus: 0, why: "the streak history couldn't be read" }]));
  }
}
