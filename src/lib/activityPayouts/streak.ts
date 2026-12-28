// The No Miss streak bonus (Nick, 2026-12-28): each user's consecutive No Miss seasons, ending with the one being paid. A No Miss
// season is a full one (a team all season, from Week 1) with 0 misses; a season out of the league breaks the streak; only this
// cycle's seasons count. Earlier seasons come from the past-seasons sheet (Season 1 on), later ones from what the tracker kept.
// Pure: no database, no network.
//
// A person is matched across seasons by what the payouts already go by (payUsers): their season names and EA accounts, the accounts
// under their linked Discord, and the "Now plays as" marks. Where the data can't say whether a season was a No Miss one, and that
// changes the bonus, the streak is unknown: the line is held, never paid a guess.
import { seasonUsers, seasonWeeks, sheetOf, sheetPeople, type ActivityState, type SeasonUser, type SeasonWeeks } from "@/lib/discord/activity";
import { REG_SEASON_LAST_WEEK } from "@/lib/league/derive";
import type { LeagueData } from "@/lib/league/types";
import { STREAK_MAX, streakBonus, type Member, type PayUser, type Streak, type StreakCfg } from "./rules";

/** Madden 27's first season: the sheet's first column, and where "this cycle" starts. */
export const CYCLE_FIRST_YEAR = 2026;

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

export type StreakInput = { st: ActivityState; d: LeagueData; season: number; users: PayUser[]; members: Member[]; cfg: StreakCfg };

/** The user's key → their streak going into `season`'s payout. */
export function streaksFor({ st, d, season, users, members, cfg }: StreakInput): Map<string, Streak> {
  const sheet = sheetOf(st);
  const rows = sheetPeople(st);
  const botYears = new Set([...Object.keys(st.history || {}).map(Number), st.season]);
  const sheetSeasons = sheet ? sheet.count || sheet.seasons.length : 0;
  const firstData = Math.min(...botYears, ...(sheetSeasons ? [CYCLE_FIRST_YEAR] : []));
  const seasons = new Map<number, { users: SeasonUser[]; weeks: SeasonWeeks | null }>();
  const botSeason = (year: number) => {
    if (!seasons.has(year)) seasons.set(year, { users: seasonUsers(st, d, year), weeks: seasonWeeks(st, d, year) });
    return seasons.get(year)!;
  };
  // sheet rows nobody can be matched to (no gamertag, not marked as gone): a team's newer user could be the one they're about
  const current = new Set(users.flatMap((u) => u.keys));
  const unlinked = rows.filter((r) => !r.tags.length && !r.row.left && !current.has(r.key));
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

  /** A season the tracker counted, for the names `keys` with `misses` between them. */
  const counted = (year: number, keys: string[], misses: number): Result => {
    if (misses > 0) return missed(misses, year);
    const { weeks } = botSeason(year);
    if (!weeks) return unknown(`there's no week-by-week record of ${year}`);
    const over = year < d.season.year || (year === d.season.year && d.season.stage >= 2);
    const required = over ? ALL_WEEKS : upToLatest(weeks.counted);
    const gap = required & ~weeks.counted;
    if (gap) return unknown(`Week ${firstWeek(gap)} of ${year} wasn't counted`);
    const mine = keys.flatMap((k) => (Object.prototype.hasOwnProperty.call(weeks.users, k) ? [weeks.users[k]] : []));
    const left = required & ~mine.reduce((bits, [covered]) => bits | covered, 0);
    if (!left) return CLEAN;
    if (!mine.length || mine.some(([, unsure]) => unsure)) return unknown(`Week ${firstWeek(left)} of ${year} has no game for them, and their bye week can't be told`);
    return broken(`not a full season in ${year} (no game counted in Week ${firstWeek(left)})`);
  };

  const earlier = (u: PayUser, ids: Set<string>, year: number): Result => {
    if (botYears.has(year)) {
      const mine = botSeason(year).users.filter((x) => ids.has(x.key) || x.tags.some((t) => ids.has(t)));
      if (!mine.length) return broken(`not in the league in ${year}`);
      // a team's name can pass to someone else: the same name on two different accounts isn't taken for one person
      if (u.tags.length && mine.some((x) => x.key.startsWith("name:") && x.tags.length && !x.tags.some((t) => ids.has(t)))) return unknown(`another account played under their name in ${year}`);
      return counted(year, mine.map((x) => x.key), mine.reduce((s, x) => s + x.missed, 0));
    }
    const k = year - CYCLE_FIRST_YEAR;
    if (year < firstData) return { state: "before", why: "" };
    if (!sheet || k >= sheetSeasons) return unknown(`there's no activity on record for ${year}`);
    if (sheetSeasons !== sheet.seasons.length) return unknown(`the past-seasons sheet adds ${year} together with other seasons`);
    const games = (r: (typeof rows)[number]["row"]) => (k < r.misses.length ? r.games?.[k] ?? sheet.gamesPerSeason : 0);
    const mine = rows.filter((r) => (ids.has(r.key) || r.tags.some((t) => ids.has(t))) && games(r.row) > 0);
    if (!mine.length) {
      const loose = unlinked.find((r) => u.teams.includes(r.row.team) && games(r.row) > 0);
      return loose ? unknown(`the ${loose.row.team} row for ${year} on the past-seasons sheet has no gamertag`) : broken(`not in the league in ${year}`);
    }
    const misses = mine.reduce((s, r) => s + r.row.misses[k], 0);
    if (misses > 0) return missed(misses, year);
    return mine.reduce((s, r) => s + games(r.row), 0) >= sheet.gamesPerSeason ? CLEAN : broken(`not a full season in ${year}`);
  };

  const streak = (u: PayUser): Streak => {
    const ids = idsOf(u);
    // low: unknown seasons taken as broken; high: taken as No Miss. Equal bonuses: it doesn't matter which they were
    let low = 0, high = 0, certain = true, why = "", doubt = "";
    for (let year = season; year >= CYCLE_FIRST_YEAR && high < STREAK_MAX; year--) {
      const r = year === season ? counted(year, u.keys, u.misses) : earlier(u, ids, year);
      if (r.state === "clean") { high++; if (certain) low++; }
      else if (r.state === "unknown") { high++; certain = false; doubt ||= r.why; }
      else { why = r.why; break; }
    }
    const known = streakBonus(low, cfg) === streakBonus(high, cfg);
    return { seasons: low, known, bonus: known ? streakBonus(low, cfg) : 0, why: known ? why : doubt };
  };
  return new Map(users.map((u) => [u.key, streak(u)]));
}

/** streaksFor, never throwing: when the history can't be read, a user with misses this season still has a streak of 0, and
 *  everyone else's is unknown. A problem here costs the bonus, never the season payout's own figures. */
export function safeStreaks(input: StreakInput): Map<string, Streak> {
  try { return streaksFor(input); }
  catch (e) {
    console.error("activity payouts: the streaks couldn't be worked out", (e as Error).message);
    return new Map(input.users.map((u) => [u.key, u.misses > 0
      ? { seasons: 0, known: true, bonus: 0, why: "" }
      : { seasons: 0, known: false, bonus: 0, why: "the streak history couldn't be read" }]));
  }
}
