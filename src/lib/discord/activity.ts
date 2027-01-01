// User activity tracking (Nick, 2026-11-19): /activitychannels makes a bot-only "Activity" category
// with #activity-tracker-week.
//  - Every sync: each newly played user game posts there, and both users get a game played.
//  - After an advance, the week that ended gets a wrap-up: first the games an admin forced with
//    /set (the result, and the team picked with `activity`, whose user gets a game played, not a
//    miss; the other user gets a miss), then every other finished game, which counts as played for both users
//    (Nick, 2026-11-22), even if EA simmed it. Admins give both users a miss with /set force Force Sim.
//  - EA only says whether a game was played or simmed while its week is current, so a game finished
//    after the last sync but before the advance comes through "unknown". Those aren't counted;
//    the wrap-up flags them for an admin to settle with /set force … activity.
//  - A message at the top of the channel keeps each user's season totals (played / missed).
//  - #activity-tracker-season: a chart of all 32 teams' users (played, missed, miss %) for this season,
//    cleared and reposted after each advance. #activity-tracker-cycle: every user's totals over every
//    season, starting from the league's own sheet for the seasons before the bot (activitySeeds.ts).
//  - #activity-payouts: the season's payout table, redrawn after each of these runs, in a league that has Tickets and switched it
//    on (activityPayoutChannel.ts, its own state; its failure never stops the tracker).
//  - Regular season and playoffs only (stage 1); preseason games never count.
//  - A league chooses how playoff games count (Admin -> Activity; PLAYOFF_RULE): games played and misses, misses only, games played
//    only, or not at all. They're always recorded and wrapped up, so another choice later restores what this one leaves out.
// Only user-run teams count; CPU teams have no one to track.
//
// State: leagues.settings.activity (see ActivityState). Runs after every sync (the worker calls
// POST /api/leagues/<slug>/discord/activity), from /activitychannels, and after /set.
import { getLeagueData, forgetLeagueData } from "@/lib/league/load";
import { REG_SEASON_LAST_WEEK, weekTitle } from "@/lib/league/derive";
import { dueAdvance, isEarly, scheduleOf, type AdvanceSchedule } from "@/lib/activityPayouts/schedule";
import { CYCLE_FIRST_YEAR, freeLedger, grantsOf, releaseSpends, spendsOf, type FreeSpend, type FreeEntry, type FreeGrant, type FreeLedger, type FreeLink, type FreePin } from "@/lib/activityPayouts/freeMisses";
import { payoutDb } from "@/lib/activityPayouts/db";
import { freeUsed, seasonState, type Member, type PayoutRecord } from "@/lib/activityPayouts/rules";
import type { Game, LeagueData, Team } from "@/lib/league/types";
import { updateLeagueSettings } from "@/lib/leagueSettings";
import { BRAND, type Embed } from "./api";
import { discordOf, leagueBySlug, type LinkedLeague } from "./links";
import { LOCK_UNREAD, withLeagueLock } from "./lock";
import { dc, isGone, sleep, withMaxWait } from "./rest";
import { botAndAdmins, makeChannel } from "./tradeChannels";
import { postToChannel } from "./api";
import { clearChannel } from "./marketChannels";
import { missPct, netMissed, renderActivity, type ActivityRow } from "./activityImage";
import { seedFor } from "./activitySeeds";

type Status = "P" | "M"; // played, missed
/** How a game counted: played, forced by an admin, missed (not played), or unknown (EA didn't say). */
type How = "played" | "forced" | "missed" | "unknown" | "disconnect";
type Rec = { wk: string; how: How; by: Record<string, { u: string; s: Status }> };
type Chart = "season" | "cycle";
export type ActivityState = {
  categoryId: string;
  channelId: string;
  totalsMessageId?: string | null;
  season: number;
  /** First week tracked ("stage:week"); earlier weeks of the season aren't counted. */
  start: string;
  games: Record<string, Rec>;
  /** Weeks that are wrapped up: their misses are counted ("stage:week"). */
  wrapped: string[];
  /** Wrap-up posts Discord didn't take. The week counts already; only the post is tried again. */
  unsent?: { week: string; title: string; text: string; tries: number }[];
  /** Earlier seasons' totals: year → user → [played, missed]. */
  history?: Record<string, Record<string, [number, number]>>;
  /** How many of an earlier season's misses were in the playoffs: year → user → n. Only seasons closed before free misses covered
   *  playoff misses have it (nothing writes it now): those misses stay uncovered. */
  historyPlayoffMisses?: Record<string, Record<string, number>>;
  /** The teams each user played for in an earlier season: year → user → team abbrs. Seasons finished before 2026-12-22 have none. */
  historyTeams?: Record<string, Record<string, string[]>>;
  /** The EA accounts behind each named user (`name:` key) in an earlier season, as its games showed them: year → key → accounts
   *  (none: it couldn't be told). The payout tracker pays these, never whoever has the team now. */
  historyTags?: Record<string, Record<string, string[]>>;
  /** Commissioners' marks for a season's payout (Admin → Activity). stillHere: a user who renamed in EA "now plays as" this
   *  gamertag (lowercase), year → user key → gamertag. leftLeague: users who are out, whatever EA shows: year → user keys. */
  stillHere?: Record<string, Record<string, string>>;
  leftLeague?: Record<string, string[]>;
  /** When each new week was first seen, for the early advance bonus (noteAdvance). */
  advances?: Advances;
  /** A finished season's regular season weeks, for the weekly bonuses (its games aren't kept): year → week → [user games,
   *  forced or simmed, unknown]. */
  weekGames?: Record<string, Record<string, [number, number, number]>>;
  /** This season's bye weeks from the schedule, team id → bits (bit 0 = Week 1): kept for the rollover, when the new season's
   *  schedule has replaced this one. */
  byes?: { year: number; teams: Record<string, number> };
  /** A finished season week by week, for the No Miss streak (its games aren't kept): year → seasonWeeks. */
  historyWeeks?: Record<string, SeasonWeeks>;
  /** A commissioner's answer on a flagged early advance: "year:week". */
  earlyDecisions?: Record<string, "confirmed" | "rejected">;
  /** The bonus weeks announced in the news channel (bonusNews.ts): "year:week:kind". */
  bonusPosts?: Record<string, { channelId: string; messageId: string; roleId: string | null; title: string; amount: number; shown?: string; done?: boolean }>;
  /** The final season the charts have been redrawn for since it ended. */
  cycleEndDrawn?: number;
  /** While they aren't all up: which charts have, and the syncs that tried. */
  cycleEndPost?: { year: number; done: Chart[]; tries: number };
  /** Channel lock version: 2 = the bot and the "admin" role can post. */
  lock?: number;
  seasonChannelId?: string;
  cycleChannelId?: string;
  /** The seasons before the bot, from the league's sheet: each row's EA user is the team's user when it was loaded. */
  seed?: { version?: number; seasons: string[]; gamesPerSeason: number; rows: { name: string; team: string; ea: string | null; misses: number[]; games?: number[]; left?: boolean }[];
    /** League seasons the sheet covers when its columns aren't one per season (EML: one "Seasons 1–2" total). */
    count?: number;
    /** Team abbr → the name its games count under from now on, whoever's EA account runs it (a new user, e.g. NO → Lee). */
    teamNames?: Record<string, string>;
    /** Team abbr changed users mid-season: its games before `week` (0-based, regular season) in `year` count for `before` (EA user). */
    handoffs?: { team: string; year: number; week: number; before: string }[];
    /** Team abbr was a CPU that week (0-based, regular season): its side counts for no one, forced games included. */
    cpuWeeks?: { team: string; year: number; week: number }[] };
  /** Team id → the last EA user seen running it. A forced game where the user played the other team's CPU
   *  (Nick, 2026-11-21) can sync with that team showing no user; this still gives that user the miss. */
  owners?: Record<string, string>;
  /** The seed version whose backfill (pre-/set results, activitySeeds.ts) has been applied. */
  backfilled?: number;
  /** Fixes commissioners make on the site's Admin → Activity page (activityAdmin.ts). */
  admin?: ActivityAdmin;
  /** The playoff choice was saved and the totals and charts aren't all redrawn since: every run does it until they are. */
  redrawDue?: true;
  /** The league's playoff choice when it isn't "all". Never saved: withPlayoffRule sets it from the league's settings on each read. */
  playoffRule?: Exclude<PlayoffChoice, "all">;
};

export type SheetRow = { name: string; team: string; ea: string | null; misses: number[]; games?: number[]; left?: boolean };
export type Sheet = { seasons: string[]; gamesPerSeason: number; count?: number; rows: SheetRow[] };
/** Weeks are 0-based stage-1 weeks (Madden's), shown 1-based on the site. Each entry says who made it and when. */
export type ActivityAdmin = {
  /** The seasons before the bot, edited on the site: used instead of the code seed's rows once set. */
  sheet?: Sheet;
  /** A team's new user from `week` on (`name`); games before count for `before` (the old user's EA account).
   *  `ea`: the new user's EA account, once seen, so he keeps one identity in later seasons. */
  changes?: { team: string; year: number; week: number; name: string; before?: string | null; ea?: string | null; at: string; by: string }[];
  /** A team that was a CPU from `from` to `to` (none: still a CPU): its side counts for no one. */
  cpu?: { team: string; year: number; from: number; to?: number | null; at: string; by: string }[];
  /** One team's side of one game: played, missed, or counts for no one. */
  fixes?: { game: string; year: number; team: string; s: "P" | "M" | "none"; at: string; by: string }[];
  /** EA account (lowercase) → the name a user goes by, from user changes. */
  names?: Record<string, string>;
  /** Person key (EA account lowercase, or name:<name>) → the name shown for him, set on the site's Users list.
   *  Display only: it doesn't change whose games are whose. */
  display?: Record<string, string>;
  /** Free misses granted to users (activityPayouts/freeMisses.ts). */
  freeMisses?: FreeGrant[];
  /** Held free misses put on old misses (freeMissSpend.ts). Undone ones stay, marked. */
  freeSpends?: FreeSpend[];
  /** The cycle's last season: it has no payout, and once it's over, free misses still held clear earlier misses (numbers only). */
  finalSeason?: { year: number; at: string; by: string } | null;
  /** Games to recount on the next run (an edit touched them). */
  dirty?: string[];
  log?: { at: string; by: string; text: string }[];
};

/** The league's sheet for the seasons before the bot: the site's edited copy, else the code seed. */
export function sheetOf(st: ActivityState | null | undefined): Sheet | null {
  if (st?.admin?.sheet) return st.admin.sheet;
  return st?.seed ? { seasons: st.seed.seasons, gamesPerSeason: st.seed.gamesPerSeason, count: st.seed.count, rows: st.seed.rows } : null;
}
const regWeek = (wk: string) => { const [s, w] = wk.split(":").map(Number); return s === 1 ? w : -1; };
/** How playoff games count for activity. */
export type PlayoffChoice = "all" | "misses" | "played" | "none";
type PlayoffRule = {
  /** Whether a playoff game played, and a playoff miss, count. */
  played: boolean; missed: boolean;
  /** Said where a playoff game's result isn't all counted. */
  note: string;
  /** The season channel's topic, and the season chart's caption. */
  topic: string; counts: string;
  /** Added to a new week channel's first message, and /activitychannels' "preseason never counts". */
  first: string; setup: string;
  /** The log line and channel note once the choice is saved. */
  saved: string;
};
export const PLAYOFF_RULE: Record<PlayoffChoice, PlayoffRule> = {
  all: {
    played: true, missed: true, note: "", topic: "regular season + playoffs", counts: "regular season and playoffs; preseason doesn't count",
    first: "", setup: "preseason never counts",
    saved: "Playoff games **count in full** for activity now: games played and misses. The saved ones are back in the counts.",
  },
  misses: {
    played: false, missed: true, note: " In this league only misses count for activity in the playoffs, not games played.",
    topic: "regular season + playoff misses", counts: "regular season, plus playoff misses; preseason doesn't count",
    first: " In the playoffs only misses count in this league: a playoff game played isn't posted or counted, and each playoff week's wrap-up lists who missed.",
    setup: "preseason never counts, and in the playoffs only misses do (Admin, Activity)",
    saved: "Only playoff **misses** count for activity now: a playoff miss is a miss, a playoff game played isn't counted.",
  },
  played: {
    played: true, missed: false, note: " In this league only games played count for activity in the playoffs, not misses.",
    topic: "regular season + playoff games played", counts: "regular season, plus playoff games played; preseason doesn't count",
    first: " In the playoffs only games played count in this league: nothing in them is a miss.",
    setup: "preseason never counts, and in the playoffs only games played do (Admin, Activity)",
    saved: "Only playoff **games played** count for activity now: a playoff game played counts, a playoff miss doesn't.",
  },
  none: {
    played: false, missed: false, note: " Playoff games don't count for activity in this league.",
    topic: "regular season only", counts: "regular season only; playoffs and preseason don't count",
    first: " Playoff games don't count in this league: they aren't posted, and nothing in them is a game played or a miss.",
    setup: "preseason and playoff games never count (playoffs are switched off in Admin, Activity)",
    saved: "Playoff games **don't count** for activity now: no game played and no miss. Regular season only.",
  },
};
/** leagues.settings.activityPlayoffs: the league's choice. Its own key, outside settings.activity, so /activitychannels Remove
 *  keeps it. Exact false (the old off switch) is "none"; missing, true or anything else is "all". */
export function playoffChoice(settings: Record<string, unknown> | null | undefined): PlayoffChoice {
  const v = settings?.activityPlayoffs;
  return v === false ? "none" : v === "misses" || v === "played" ? v : "all";
}
/** Writes the choice: "all" is the default, so the key goes, and "none" stays the old false. */
function setPlayoffChoice(s: Record<string, unknown>, choice: PlayoffChoice): void {
  if (choice === "all") delete s.activityPlayoffs;
  else s.activityPlayoffs = choice === "none" ? false : choice;
}
/** The state with the league's playoff rule on it, for the counting. */
function withPlayoffRule(st: ActivityState, settings: Record<string, unknown> | null | undefined): ActivityState {
  const choice = playoffChoice(settings);
  if (choice !== "all") return { ...st, playoffRule: choice };
  if (!st.playoffRule) return st;
  const rest = { ...st };
  delete rest.playoffRule;
  return rest;
}
const isPlayoffWeek = (week: number) => week > REG_SEASON_LAST_WEEK;
/** The rule for a game: everything counts outside the playoffs. For /set, which has the league's settings. */
export const gameRule = (settings: Record<string, unknown> | null | undefined, g: Pick<Game, "stage" | "week">) =>
  PLAYOFF_RULE[g.stage === 1 && isPlayoffWeek(g.week) ? playoffChoice(settings) : "all"];
/** The rule for a week ("stage:week"), for the tracker. */
const ruleFor = (st: ActivityState, wk: string) => PLAYOFF_RULE[isPlayoffWeek(regWeek(wk)) ? st.playoffRule ?? "all" : "all"];
/** Whether one side's result counts. */
const countsSide = (st: ActivityState, wk: string, s: Status) => ruleFor(st, wk)[s === "P" ? "played" : "missed"];
/** A week whose games count for nothing. */
const notCounted = (st: ActivityState, wk: string) => !ruleFor(st, wk).played && !ruleFor(st, wk).missed;
/** The saved records that count. A side in one may still not: countsSide. */
const countedRecs = (st: ActivityState) => Object.values(st.games).filter((r) => !notCounted(st, r.wk));
/** Whether nothing is said about a game's result: a playoff one where nothing counts, before or after. */
function unsaid(st: ActivityState, wk: string, ...recs: (Rec | undefined)[]): boolean {
  const rule = ruleFor(st, wk);
  if (rule.played && rule.missed) return false;
  return !recs.some((r) => r && Object.values(r.by).some((x) => countsSide(st, wk, x.s)));
}
/** The admin user change in effect for a team at a week (latest one starting at or before it). */
function changeAt(st: ActivityState | null | undefined, abbr: string, year: number, week: number) {
  return (st?.admin?.changes || []).filter((c) => c.team === abbr && c.year === year && week >= 0 && c.week <= week).sort((a, b) => b.week - a.week)[0];
}
/** The admin user change that ends before a week: the earliest change after it, whose `before` ran the team then. */
function changeAfter(st: ActivityState | null | undefined, abbr: string, year: number, week: number) {
  return (st?.admin?.changes || []).filter((c) => c.team === abbr && c.year === year && week >= 0 && c.week > week).sort((a, b) => a.week - b.week)[0];
}
/** Key for an EA account: the name it goes by when an admin set one (a user change), else the account. */
function keyOfEa(st: ActivityState | null | undefined, ea: string): string {
  const n = st?.admin?.names?.[ea.toLowerCase()];
  return n ? `name:${n.toLowerCase()}` : ea.toLowerCase();
}

const CHANNEL = "activity-tracker-week";
const TOPIC = "User activity: games played and missed each week. Posted by the bot after every sync and advance.";
const SEASON_CH = "activity-tracker-season", CYCLE_CH = "activity-tracker-cycle";
const seasonTopic = (choice: PlayoffChoice) => `Every team's user: games played and missed this season (${PLAYOFF_RULE[choice].topic}). Redrawn after each advance.`;
const CYCLE_TOPIC = "Every user's games played and missed over every season. Redrawn after each advance.";
const wkOf = (stage: number, week: number) => `${stage}:${week}`;
const rankOf = (wk: string) => { const [s, w] = wk.split(":").map(Number); return (s || 0) * 100 + (w || 0); };
const FLAGS_UNREAD = "Couldn't read the league's forced and disconnected games, so nothing was counted. The next update tries again.";
const BUSY = "Activity tracking is already updating (a sync or another command). Try again in a minute.";

export const readActivity = (lg: LinkedLeague) => {
  const st = lg.settings?.activity as ActivityState | undefined;
  return st ? withPlayoffRule(st, lg.settings) : null;
};

/** Throws when it didn't save: nothing may report success then. `also`: another settings change in the same write. */
async function save(lg: LinkedLeague, st: ActivityState | null, also?: (s: Record<string, unknown>) => void) {
  const r = await updateLeagueSettings(lg.id, (s) => {
    if (st) { const kept = { ...st }; delete kept.playoffRule; s.activity = kept; }
    else delete s.activity;
    also?.(s);
    return s;
  });
  if (!r.ok) throw new Error(`couldn't save the activity tracker (${r.error})`);
}

/** Team ids an admin credited with activity on a forced game (a number from before "Both teams", or a list). */
export function activityTeams(f: { activity?: number | number[] } | undefined): number[] {
  if (!f || f.activity == null) return [];
  return Array.isArray(f.activity) ? f.activity : [f.activity];
}

const label = (t: Team | undefined) => (t ? `${t.abbr} (${t.user || "CPU"})` : "?");
const userTeams = (d: LeagueData, g: Game) => [g.away, g.home].map((id) => d.teams.find((t) => t.id === id)).filter((t): t is Team => Boolean(t?.user));
const playedNow = (g: Game) => g.final && g.simmed === false && !g.forced;

/** The user a team belongs to even while EA shows it as CPU: the name set for the team (seed teamNames),
 *  the last EA user seen running it, or the sheet's EA user for it. */
function ownerOf(st: ActivityState | null | undefined, t: Team): string {
  return t.user || st?.seed?.teamNames?.[t.abbr] || st?.owners?.[String(t.id)] || sheetOf(st)?.rows.find((r) => r.team === t.abbr && r.ea && !r.left)?.ea || "";
}
/** The user who ran a team before a mid-season change (seed handoffs, e.g. EML's Bucs: Traw → Duffman at Week 8),
 *  for that team's games before the new user's first week; undefined otherwise. */
function earlierUser(st: ActivityState | null | undefined, d: LeagueData, t: Team, g: Game): string | undefined {
  if (g.stage !== 1) return undefined;
  const now = changeAt(st, t.abbr, d.season.year, g.week), next = changeAfter(st, t.abbr, d.season.year, g.week);
  if (now) return now.ea || undefined;
  if (next?.before) return next.before;
  return st?.seed?.handoffs?.find((h) => h.team === t.abbr && h.year === d.season.year && g.week < h.week)?.before;
}
/** Both users of a forced game. Forces are for user games, so a team EA shows as CPU (its user was
 *  taken off so the other user could play its CPU, a common force-win setup) still counts for its user. */
function forcedTeams(st: ActivityState | null | undefined, d: LeagueData, g: Game): Team[] {
  return [g.away, g.home].map((id) => d.teams.find((t) => t.id === id)).filter((t): t is Team => Boolean(t))
    .map((t) => ({ ...t, user: ownerOf(st, t) })).filter((t) => t.user);
}
/** Teams a game counts for: forced games include a user team EA shows as CPU (see forcedTeams). */
// A team that changed users mid-season counts its earlier games for the user who ran it then.
const countedTeams = (st: ActivityState | null | undefined, d: LeagueData, g: Game) =>
  (g.forced ? forcedTeams(st, d, g) : userTeams(d, g)).map((t) => { const b = earlierUser(st, d, t, g); return b ? { ...t, user: b } : t; });

/** Remembers each team's EA user, so a team that briefly shows as CPU still has one. */
function noteOwners(st: ActivityState, d: LeagueData) {
  for (const t of d.teams) if (t.user) (st.owners ||= {})[String(t.id)] = t.user;
  // a team's new user (Admin → Activity): once EA shows his account on the team, he keeps his name in later seasons
  for (const c of st.admin?.changes || []) {
    if (c.ea || c.year !== d.season.year) continue;
    const latest = (st.admin!.changes || []).filter((x) => x.team === c.team && x.year === c.year).sort((a, b) => b.week - a.week)[0];
    const t = d.teams.find((x) => x.abbr === c.team);
    if (latest !== c || !t?.user || (c.before && t.user.toLowerCase() === c.before.toLowerCase())) continue;
    c.ea = t.user;
    (st.admin!.names ||= {})[t.user.toLowerCase()] = c.name;
  }
}

/** Teams whose users get a game played on a forced game: the `activity` pick, or with none picked
 *  (Nick, 2026-11-22: "clear force win lions" counted both users as missed) the team the force went to:
 *  Force Win → that team, Force Loss → the other team. Force Sim with no pick credits nobody. */
function creditedTeams(g: Pick<Game, "home" | "away" | "forced">): number[] {
  const f = g.forced;
  if (!f) return [];
  const picked = activityTeams(f);
  if (picked.length || f.team == null) return picked;
  if (f.kind === "win") return [f.team];
  if (f.kind === "loss") return [f.team === g.home ? g.away : g.home];
  return [];
}

/** Whether two records count a game the same way. Compared field by field, not as JSON text: Postgres jsonb
 *  stores object keys in its own order, so a saved record never stringifies like a fresh one (that made every
 *  sync "recount" the same forced games, Nick 2026-11-23). */
function sameRec(a: Rec | undefined, b: Rec | undefined): boolean {
  if (!a || !b) return a === b;
  if (a.how !== b.how || a.wk !== b.wk) return false;
  const ka = Object.keys(a.by || {}), kb = Object.keys(b.by || {});
  return ka.length === kb.length && ka.every((k) => b.by[k] && a.by[k].u === b.by[k].u && a.by[k].s === b.by[k].s);
}

/** Whether an admin edit or seed rule touches a game (it's recounted in wrapped weeks). */
const touched = (st: ActivityState | null | undefined, d: LeagueData, g: Game) => cpuSides(st, d, g).length > 0 || fixesOf(st, d, g).length > 0 || Boolean(st?.admin?.dirty?.includes(String(g.id)));
/** Ids of a game's teams that were a CPU that week (seed cpuWeeks, e.g. EML's Bucs in 2028 Week 6). */
function cpuSides(st: ActivityState | null | undefined, d: LeagueData, g: Game): string[] {
  if (g.stage !== 1) return [];
  const abbrs = [
    ...(st?.seed?.cpuWeeks || []).filter((c) => c.year === d.season.year && c.week === g.week).map((c) => c.team),
    ...(st?.admin?.cpu || []).filter((c) => c.year === d.season.year && g.week >= c.from && (c.to == null || g.week <= c.to)).map((c) => c.team),
  ];
  return abbrs.map((a) => d.teams.find((t) => t.abbr === a && (t.id === g.home || t.id === g.away))).filter((t): t is Team => Boolean(t)).map((t) => String(t.id));
}
/** The admin's per-side fixes for a game. */
const fixesOf = (st: ActivityState | null | undefined, d: LeagueData, g: Game) =>
  (st?.admin?.fixes || []).filter((f) => f.game === String(g.id) && f.year === d.season.year);

/** How a game counts once its week is over (or now, for a game already played); a CPU-week side counts for no one. */
function judge(d: LeagueData, g: Game, st?: ActivityState | null): Rec {
  const r = judgeRaw(d, g, st);
  for (const k of cpuSides(st, d, g)) delete r.by[k];
  // a commissioner's fix for one side (Admin → Activity)
  for (const f of fixesOf(st, d, g)) {
    const t = d.teams.find((x) => x.abbr === f.team && (x.id === g.home || x.id === g.away));
    if (!t) continue;
    const k = String(t.id);
    if (f.s === "none") { delete r.by[k]; continue; }
    const u = r.by[k]?.u || earlierUser(st, d, t, g) || ownerOf(st, t);
    if (u) r.by[k] = { u, s: f.s };
  }
  return r;
}
function judgeRaw(d: LeagueData, g: Game, st?: ActivityState | null): Rec {
  const wk = wkOf(g.stage, g.week);
  const users = countedTeams(st, d, g);
  if (g.forced) {
    const act = new Set(creditedTeams(g));
    return { wk, how: "forced", by: Object.fromEntries(users.map((t) => [String(t.id), { u: t.user, s: act.has(t.id) ? "P" : "M" }])) };
  }
  // /set disconnect: both users played, even if EA simmed it
  if (g.disconnect) return { wk, how: "disconnect", by: Object.fromEntries(users.map((t) => [String(t.id), { u: t.user, s: "P" as Status }])) };
  // Every finished game counts as played for both users unless an admin forces it (Nick, 2026-11-22: "assume every
  // game is played unless it is marked with /set sim and in that case both users are marked with a miss"), even
  // when EA says it was simmed. A Force Sim (no activity pick) is the way to give both users a miss.
  if (g.final) return { wk, how: "played", by: Object.fromEntries(users.map((t) => [String(t.id), { u: t.user, s: "P" as Status }])) };
  return { wk, how: "missed", by: Object.fromEntries(users.map((t) => [String(t.id), { u: t.user, s: "M" as Status }])) };
}

function forceText(d: LeagueData, g: Game): string {
  const f = g.forced!;
  const t = d.teams.find((x) => x.id === f.team);
  return f.kind === "sim" ? "Force Sim" : `Force ${f.kind === "win" ? "Win" : "Loss"}: ${t?.abbr ?? "?"}`;
}

/** One line for a game's activity. `only`: name just the users with that result. */
function line(d: LeagueData, g: Game, r: Rec, only?: Status): string {
  const a = d.teams.find((t) => t.id === g.away), h = d.teams.find((t) => t.id === g.home);
  const who = (t: Team | undefined) => {
    const x = t ? r.by[String(t.id)] : undefined;
    return x && (!only || x.s === only) ? `${x.s === "P" ? "✅" : "❌"} ${x.u} (${t!.abbr}) ${x.s === "P" ? "played" : "missed"}` : null;
  };
  const people = [who(a), who(h)].filter(Boolean).join(" · ");
  const match = `${a?.abbr ?? "?"} @ ${h?.abbr ?? "?"}`;
  // one side of a played game, named: an admin's fix gave it that result
  if (r.how === "played" && only) return `⚖️ ${a?.abbr ?? "?"} ${g.as} @ ${h?.abbr ?? "?"} ${g.hs} · ${people}`;
  if (r.how === "played") return `✅ ${label(a)} ${g.as} @ ${label(h)} ${g.hs} · ${Object.keys(r.by).length === 2 ? "both played" : `${people.replace(/^✅ /, "")}`}`;
  if (r.how === "disconnect") return `🔌 ${match} · disconnect, not replayed · ${people}`;
  if (r.how === "forced") return `⚖️ ${g.final && g.simmed === false ? `${a?.abbr ?? "?"} ${g.as} @ ${h?.abbr ?? "?"} ${g.hs}` : match} · ${forceText(d, g)} · ${people || "no user teams"}`;
  if (r.how === "unknown") return `❓ ${label(a)} @ ${label(h)} · EA didn't say if this was played or simmed before the advance; not counted. If both users played it, an admin can run \`/set played\` on it.`;
  return `❌ ${match} · not played (sim) · ${people}`;
}

/** Who a counted game belongs to: the name set for that team (a new user like NO → Lee, whatever EA account
 *  runs it), otherwise the EA user, shown with their sheet name when they have one. */
function personOf(st: ActivityState, d: LeagueData, teamId: string | number, u: string, wk?: string): { key: string; name: string } {
  const p = personRaw(st, d, teamId, u, wk);
  return { key: p.key, name: shown(st, p.key, p.name) };
}
/** The name shown for a person: an admin's rename (Users list), else the one found. */
const shown = (st: ActivityState | null | undefined, key: string, name: string) => st?.admin?.display?.[key] || name;
/** A person's EA gamertag (as EA spells it), for the charts: his account, or for a person who goes by a name
 *  (a team's new user, a returning user), the account linked to that name. Null when none is known. */
function tagOf(st: ActivityState, d: LeagueData, key: string): string | null {
  const seen = [...d.teams.map((t) => t.user), ...Object.values(st.owners || {}), ...(sheetOf(st)?.rows || []).map((r) => r.ea),
    ...(st.admin?.changes || []).map((c) => c.ea), ...Object.values(st.games).flatMap((r) => Object.values(r.by).map((x) => x.u))].filter((x): x is string => Boolean(x));
  const spelled = (ea: string) => seen.find((u) => u.toLowerCase() === ea.toLowerCase()) || ea;
  if (!key.startsWith("name:")) return spelled(key);
  const is = (n: string) => `name:${n.toLowerCase()}` === key;
  const ea = [...(st.admin?.changes || [])].filter((c) => is(c.name) && c.ea).sort((a, b) => a.year - b.year || a.week - b.week).pop()?.ea
    || Object.entries(st.admin?.names || {}).find(([, n]) => is(n))?.[0]
    || (() => { const abbr = Object.entries(st.seed?.teamNames || {}).find(([, n]) => is(n))?.[0]; return abbr ? d.teams.find((t) => t.abbr === abbr)?.user : undefined; })()
    || sheetOf(st)?.rows.find((r) => is(r.name) && r.ea)?.ea;
  return ea ? spelled(ea) : null;
}
function personRaw(st: ActivityState, d: LeagueData, teamId: string | number, u: string, wk?: string): { key: string; name: string } {
  const abbr = d.teams.find((t) => String(t.id) === String(teamId))?.abbr;
  // a commissioner's user change (Admin → Activity): that week on counts for the new user, earlier for the old
  const w = wk ? regWeek(wk) : -1;
  const now = abbr ? changeAt(st, abbr, st.season, w) : undefined;
  if (now) return { key: `name:${now.name.toLowerCase()}`, name: now.name };
  const next = abbr ? changeAfter(st, abbr, st.season, w) : undefined;
  if (next?.before) u = next.before;
  const set = abbr && !next ? st.seed?.teamNames?.[abbr] : undefined;
  if (set) return { key: `name:${set.toLowerCase()}`, name: set };
  const key = keyOfEa(st, u);
  return { key, name: key.startsWith("name:") ? nameOfKey(st, key) : displayName(st, u) };
}
/** The name for a key from personOf (history is saved by key). */
function nameOfKey(st: ActivityState, key: string): string {
  if (key.startsWith("name:")) {
    const names = [...(st.admin?.changes || []).map((c) => c.name), ...Object.values(st.admin?.names || {}), ...Object.values(st.seed?.teamNames || {}), ...(sheetOf(st)?.rows || []).map((r) => r.name)];
    return names.find((n) => `name:${n.toLowerCase()}` === key) || key.slice(5);
  }
  return displayName(st, key);
}

type Totals = Map<string, { name: string; p: number; m: number; teams: Set<string> }>;
function totals(d: LeagueData, st: ActivityState): Totals {
  const out: Totals = new Map();
  for (const r of countedRecs(st)) {
    for (const [tid, x] of Object.entries(r.by)) {
      const counts = countsSide(st, r.wk, x.s);
      // where only playoff misses count, a playoff game played adds nothing but still lists them: they're paid as with "all"
      if (!counts && !ruleFor(st, r.wk).missed) continue;
      const who = personOf(st, d, tid, x.u, r.wk);
      const e = out.get(who.key) || { name: who.name, p: 0, m: 0, teams: new Set<string>() };
      if (counts) { if (x.s === "P") e.p++; else e.m++; }
      const t = d.teams.find((tt) => String(tt.id) === tid);
      if (t) e.teams.add(t.abbr);
      out.set(who.key, e);
    }
  }
  return out;
}

function totalsEmbed(d: LeagueData, st: ActivityState): Embed {
  const rows = [...totals(d, st)].sort((a, b) => b[1].m - a[1].m || a[1].name.localeCompare(b[1].name));
  // the gamertag beside the name when they differ (Nick, 2026-12-02)
  const lines = rows.map(([k, e]) => { const tag = tagOf(st, d, k); return `**${e.name}** (${[tag && tag.toLowerCase() !== e.name.toLowerCase() ? tag : "", ...e.teams].filter(Boolean).join(" · ")}): ${e.p} played · ${e.m} missed${e.m ? " ⚠️" : ""}`; });
  return {
    title: `${st.season} activity: games played and missed`,
    color: BRAND,
    description: (lines.length ? lines.join("\n") : "Nothing counted yet. Games show up here as they're played, and misses after each advance.").slice(0, 4000),
    footer: { text: `Counting from ${weekTitle(d, ...(st.start.split(":").map(Number) as [number, number]))} · updated each sync` },
  };
}

async function post(channelId: string, body: Record<string, unknown>) {
  return dc("POST", `/channels/${channelId}/messages`, { allowed_mentions: { parse: [] }, ...body });
}
/** post() that logs instead of throwing. False: Discord didn't take it. */
async function say(channelId: string, body: Record<string, unknown>, what: string): Promise<boolean> {
  try {
    const r = await post(channelId, body);
    if (!r.ok) console.error(`activity: ${what} wasn't posted (Discord ${r.status})`);
    return r.ok;
  } catch (e) {
    console.error(`activity: ${what} wasn't posted`, (e as Error).message);
    return false;
  }
}

/** Finds or makes the Activity category and #activity-tracker-week (bot-only). Keeps the counts if they exist.
 *  unrepaired: gets the channels whose permissions couldn't be set. */
async function ensureChannel(lg: LinkedLeague, d: LeagueData, repair: boolean, unrepaired: string[] = []): Promise<ActivityState | string> {
  const guildId = discordOf(lg)?.guildId;
  if (!guildId) return "This league isn't linked to a Discord server yet (an admin runs /link there).";
  const old = readActivity(lg);
  const list = await dc("GET", `/guilds/${guildId}/channels`);
  if (!list.ok) return `Discord said ${list.status} listing the server's channels.`;
  const chans = (Array.isArray(list.data) ? list.data : []) as unknown as { id: string; name: string; type: number; parent_id?: string }[];
  const have = (id?: string) => Boolean(id && chans.some((c) => c.id === id));
  // lock v2 (2026-11-19): bot + the "admin" role can post; channels made before get the new lock once
  if (old && (old.lock || 0) < 2) repair = true;
  const seedNow = seedFor(lg.slug, lg.name);
  const seedStale = Boolean(seedNow && (!old?.seed || (old.seed.version || 1) < seedNow.version));
  if (!repair && !seedStale && old && have(old.channelId) && have(old.seasonChannelId) && have(old.cycleChannelId)) return old;

  let cat = (old?.categoryId && chans.find((c) => c.id === old.categoryId && c.type === 4)?.id)
    || chans.find((c) => c.type === 4 && c.name.toLowerCase() === "activity")?.id;
  if (!cat) {
    const r = await dc("POST", `/guilds/${guildId}/channels`, { name: "Activity", type: 4 });
    if (!r.ok) return r.status === 403 ? "The bot needs the Manage Channels permission to make the Activity category." : `Discord said ${r.status}: ${String(r.data.message || "")}`;
    cat = String(r.data.id);
  }
  const { lock: locked } = await botAndAdmins(guildId);
  const made: Record<string, boolean> = {};
  const one = async (known: string | undefined, name: string, topic: string): Promise<string> => {
    let id = (known && chans.find((c) => c.id === known)?.id) || chans.find((c) => c.type === 0 && c.parent_id === cat && c.name === name)?.id;
    if (id && repair) {
      const set = (body: Record<string, unknown>) => dc("PATCH", `/channels/${id}`, body, undefined, { maxWaitMs: 2_000 });
      // a topic change can be rate limited for minutes: not waited for, and the permissions don't wait on it
      const r = await set({ permission_overwrites: locked, topic, parent_id: cat });
      if (!r.ok) {
        console.error(`activity: #${name}'s topic wasn't set (Discord ${r.status}), repairing without it`);
        const bare = await set({ permission_overwrites: locked, parent_id: cat });
        if (!bare.ok) {
          console.error(`activity: #${name} wasn't repaired (Discord ${bare.status})`);
          unrepaired.push(id);
        }
      }
    }
    if (!id) {
      const r = await makeChannel(guildId, { name, type: 0, parent_id: cat, topic }, locked);
      if (!r.ok) throw new Error(r.status === 403 ? `The bot couldn't make #${name}: it needs Manage Channels.` : `Discord said ${r.status} making #${name}.`);
      id = String(r.data.id);
      made[name] = true;
    }
    return id;
  };
  let ch: string, seasonCh: string, cycleCh: string;
  try {
    ch = await one(old?.channelId, CHANNEL, TOPIC);
    seasonCh = await one(old?.seasonChannelId, SEASON_CH, seasonTopic(playoffChoice(lg.settings)));
    cycleCh = await one(old?.cycleChannelId, CYCLE_CH, CYCLE_TOPIC);
  } catch (e) { return (e as Error).message; }
  const fresh = Boolean(made[CHANNEL]);
  // not marked as having the new lock while a channel still lacks it: the next run tries again
  const lock = unrepaired.length ? old?.lock : 2;
  const st: ActivityState = old
    ? { ...old, lock, categoryId: cat, channelId: ch, seasonChannelId: seasonCh, cycleChannelId: cycleCh, totalsMessageId: fresh ? null : old.totalsMessageId }
    : withPlayoffRule({ lock, categoryId: cat, channelId: ch, seasonChannelId: seasonCh, cycleChannelId: cycleCh, totalsMessageId: null, season: d.season.year, start: wkOf(d.season.stage, d.season.week), games: {}, wrapped: [] }, lg.settings);
  // the league's sheet for the seasons before the bot (once)
  // (again when the sheet in activitySeeds.ts changes version, e.g. a user leaving: Melo → Lee on the Saints)
  const seed = seedFor(lg.slug, lg.name);
  if (seed && (!st.seed || (st.seed.version || 1) < seed.version)) {
    const teamOf = (nick: string) => d.teams.find((x) => x.name.toLowerCase() === nick.toLowerCase());
    st.seed = {
      version: seed.version, seasons: seed.seasons, gamesPerSeason: seed.gamesPerSeason, count: seed.count,
      rows: seed.rows.map((r) => {
        const t = teamOf(r.team);
        // a user who has left keeps his sheet numbers under his name, tied to no EA account
        // (unless the row names his own EA account: EML's Traw, whose 2028 games before he left stay his)
        return { name: r.name, team: t?.abbr || r.team, ea: r.ea ?? (r.left ? null : (t?.user || null)), misses: r.misses, ...(r.games ? { games: r.games } : {}), ...(r.left ? { left: true } : {}) };
      }),
      teamNames: Object.fromEntries(Object.entries(seed.teamNames || {}).map(([nick, name]) => [teamOf(nick)?.abbr || nick, name])),
      ...(seed.handoffs?.length ? { handoffs: seed.handoffs.map((h) => ({ team: teamOf(h.team)?.abbr || h.team, year: h.year, week: h.week - 1, before: h.before })) } : {}),
      ...(seed.cpuWeeks?.length ? { cpuWeeks: seed.cpuWeeks.map((c) => ({ team: teamOf(c.team)?.abbr || c.team, year: c.year, week: c.week - 1 })) } : {}),
    };
  }
  if (fresh) {
    await post(ch, { content: `**User activity.** Every user game played posts here after each sync. After each advance, the week that ended gets a wrap-up: games an admin set with \`/set\` first (the team picked for \`activity\` gets a game played, not a miss), then every other game, which counts as played for both users unless an admin sets Force Sim on it with \`/set force\` (a miss for both). Season totals are in the next message and stay up to date.${PLAYOFF_RULE[playoffChoice(lg.settings)].first}` });
  }
  await save(lg, st);
  return st;
}

/** Keeps the season-totals message current (made on first use, or again if it was deleted). False: Discord didn't take it. */
async function refreshTotals(st: ActivityState, d: LeagueData): Promise<boolean> {
  const embed = totalsEmbed(d, st);
  if (st.totalsMessageId) {
    const r = await dc("PATCH", `/channels/${st.channelId}/messages/${st.totalsMessageId}`, { embeds: [embed], allowed_mentions: { parse: [] } });
    if (r.ok) return true;
    if (!isGone(r)) { console.error(`activity: the totals message wasn't updated (Discord ${r.status})`); return false; }
  }
  const m = await post(st.channelId, { embeds: [embed] });
  if (!m.ok) { console.error(`activity: the totals message wasn't posted (Discord ${m.status})`); return false; }
  st.totalsMessageId = String(m.data.id);
  await dc("PUT", `/channels/${st.channelId}/pins/${st.totalsMessageId}`).catch(() => null);
  return true;
}

/** How a user shows on the charts: their name from the league's sheet when there is one. */
function displayName(st: ActivityState, ea: string): string {
  return st.admin?.names?.[ea.toLowerCase()] || sheetOf(st)?.rows.find((r) => r.ea && r.ea.toLowerCase() === ea.toLowerCase())?.name || ea;
}

/** A CPU right now by an admin's say-so (Admin → Activity). */
const cpuNowOf = (st: ActivityState, d: LeagueData, t: Team, w: number) =>
  (st.admin?.cpu || []).some((c) => c.team === t.abbr && c.year === d.season.year && w >= c.from && (c.to == null || w <= c.to));

/** Whether the activity chart shows a team's row as a user (not "CPU"): not a CPU by an admin's say-so, and EA shows a user or
 *  someone is named for it (a user change, or the seed's name for the team). Exactly seasonRows' rule. With no activity state,
 *  only EA's user counts. */
export function userRunTeam(st: ActivityState | null | undefined, d: LeagueData, t: Team): boolean {
  if (!st) return Boolean(t.user);
  const w = regWeek(wkOf(d.season.stage, d.season.week));
  const named = changeAt(st, t.abbr, st.season, w)?.name || st.seed?.teamNames?.[t.abbr];
  return !(cpuNowOf(st, d, t, w) || (!t.user && !named));
}

/** The key the tracker knows a team's current user by (the account, or `name:` for a renamed or changed one): what the Activity tab's
 *  "Left the league" marks are saved under. */
export const teamUserKey = (st: ActivityState, d: LeagueData, t: Team): string => personOf(st, d, t.id, t.user || "", wkOf(d.season.stage, d.season.week)).key;

/** The name the activity season chart shows for a team's current user (its Users-list rename included), or null when that chart
 *  shows the team as a CPU or there is no activity state. Used by the store tracker so both charts call a person the same thing. Never throws. */
export function teamUserName(st: ActivityState | null | undefined, d: LeagueData, t: Team): string | null {
  try {
    if (!st || !userRunTeam(st, d, t)) return null;
    return personOf(st, d, t.id, t.user || "", wkOf(d.season.stage, d.season.week)).name || null;
  } catch { return null; }
}

/** This season, one row per team (CPU teams included, with no counts). */
function seasonRows(d: LeagueData, st: ActivityState, ledger: FreeLedger | null = null): ActivityRow[] {
  const curWk = wkOf(d.season.stage, d.season.week);
  const rows: ActivityRow[] = d.teams.map((t) => {
    let played = 0, missed = 0;
    // a CPU right now by an admin's say-so, or a team with no user and no one named for it
    if (!userRunTeam(st, d, t)) return { user: "CPU", team: t, teamAbbr: t.abbr, played, missed };
    // the team's current person (a name set for it, or its EA user); only that person's games of this team count here
    const me = personOf(st, d, t.id, t.user || "", curWk);
    for (const r of countedRecs(st)) {
      const x = r.by[String(t.id)];
      if (x && countsSide(st, r.wk, x.s) && personOf(st, d, t.id, x.u, r.wk).key === me.key) { if (x.s === "P") played++; else missed++; }
    }
    return { user: me.name, tag: t.user || tagOf(st, d, me.key), key: me.key, team: t, teamAbbr: t.abbr, played, missed, free: 0 };
  });
  if (ledger) {
    // A person's misses on no row here (another team they ran) take their free misses first: a row only comes down when what's
    // left of all their misses is less than what it shows.
    const all = totals(d, st);
    const shownOn = new Map<string, number>();
    for (const r of rows) if (r.key) shownOn.set(r.key, (shownOn.get(r.key) ?? 0) + r.missed);
    const spare = new Map<string, number>();
    for (const r of rows) {
      if (!r.key) continue;
      const k = r.key;
      const have = spare.get(k) ?? Math.max(0, ledger.freeFor(st.season, [k]) + ledger.spentFor(st.season, [k]) + ledger.endFor(st.season, [k]) - Math.max(0, (all.get(k)?.m ?? 0) - shownOn.get(k)!));
      r.free = Math.min(have, r.missed);
      spare.set(k, have - r.free);
    }
  }
  return rows.sort((a, b) => Number(a.user === "CPU") - Number(b.user === "CPU") || missPct(a) - missPct(b) || netMissed(a) - netMissed(b) || b.played - a.played || a.user.localeCompare(b.user));
}

/** Every season: the sheet's seasons, then each season the bot counted (this one included). */
function cycleRows(d: LeagueData, st: ActivityState, ledger: FreeLedger | null = null): { rows: ActivityRow[]; labels: string[] } {
  const sheet = sheetOf(st);
  const seedN = sheet?.count || sheet?.seasons.length || 0;
  const seedCols = sheet?.seasons.length || 0;
  // this season gets a column once anything counts (or the season is under way), not while it's an empty offseason
  const live = countedRecs(st).length > 0 || d.season.stage <= 1;
  const years = [...Object.keys(st.history || {}).map(Number), ...(live ? [st.season] : [])].filter((y, i, a) => a.indexOf(y) === i).sort((a, b) => a - b);
  const labels = [...(sheet?.seasons || []), ...years.map((y, i) => `Season ${seedN + i + 1}`)];
  type P = { key: string; name: string; teamAbbr: string; team?: Team; per: ({ p: number; m: number } | null)[] };
  const people = new Map<string, P>();
  const getKey = (key: string, name: string, abbr: string) => {
    if (!people.has(key)) people.set(key, { key, name: shown(st, key, name), teamAbbr: abbr, per: labels.map(() => null) });
    return people.get(key)!;
  };
  // a sheet row with no EA account goes by its name, so a user an admin names on a team (Admin → Activity) joins it
  const get = (ea: string | null, name: string, abbr: string) =>
    ea ? getKey(keyOfEa(st, ea), displayName(st, ea), abbr) : getKey(`name:${name.toLowerCase()}`, name, abbr);
  for (const r of sheet?.rows || []) {
    const p = get(r.ea, r.name, r.team);
    // games: that column's games when it isn't a full season each (EML's sheet: both seasons in one total)
    // a season with 0 games (a user who wasn't in the league then, e.g. EML's Duffman in Season 2) stays blank
    r.misses.forEach((m, k) => { const n = r.games?.[k] ?? sheet!.gamesPerSeason; if (n > 0) p.per[k] = { p: n - m, m }; });
  }
  // the team a named person runs: the latest admin user change, or the seed's teamNames
  const abbrOf = (key: string) => [...(st.admin?.changes || [])].sort((a, b) => a.year - b.year || a.week - b.week).reverse().find((c) => `name:${c.name.toLowerCase()}` === key)?.team
    || Object.entries(st.seed?.teamNames || {}).find(([, n]) => `name:${n.toLowerCase()}` === key)?.[0] || "";
  const cur = totals(d, st);
  years.forEach((y, i) => {
    const src: [string, [number, number]][] = y === st.season && !st.history?.[String(y)] ? [...cur].map(([k, e]) => [k, [e.p, e.m]]) : Object.entries(st.history?.[String(y)] || {});
    for (const [k, [pl, mi]] of src) {
      const key = k.toLowerCase();
      const p = getKey(key, nameOfKey(st, key), key.startsWith("name:") ? abbrOf(key) : "");
      if (key.startsWith("name:") && abbrOf(key)) p.teamAbbr = abbrOf(key);
      p.per[seedCols + i] = { p: pl, m: mi };
    }
  });
  // the season each of a person's counts is from: the sheet's columns only when it has one a season, and not one the bot counted
  const yearOf = (k: number) => (k >= seedCols ? years[k - seedCols] : seedN === seedCols && !st.history?.[String(CYCLE_FIRST_YEAR + k)] && st.season !== CYCLE_FIRST_YEAR + k ? CYCLE_FIRST_YEAR + k : null);
  const rows: ActivityRow[] = [...people.values()].map((p) => {
    const t = p.key.startsWith("name:") ? d.teams.find((x) => x.abbr === p.teamAbbr) : d.teams.find((x) => x.user && x.user.toLowerCase() === p.key);
    const played = p.per.reduce((s, x) => s + (x?.p || 0), 0), missed = p.per.reduce((s, x) => s + (x?.m || 0), 0);
    // the sheet's columns count as games / a season's games (EML's sheet: 12 games = 0.7), the bot's seasons as 1 each
    const seasons = p.per.reduce((s, x, k) => s + (!x || x.p + x.m <= 0 ? 0 : k < seedCols ? (x.p + x.m) / (sheet!.gamesPerSeason || 17) : 1), 0);
    // newest season first, like the sheet
    const freePer = p.per.map((x, k) => {
      const year = yearOf(k);
      return ledger && x && year != null ? Math.min(x.m, ledger.freeFor(year, [p.key]) + ledger.spentFor(year, [p.key]) + ledger.endFor(year, [p.key])) : 0;
    });
    const free = freePer.reduce((s, n) => s + n, 0);
    return { user: p.name, tag: tagOf(st, d, p.key), key: p.key, team: t, teamAbbr: t?.abbr || p.teamAbbr || "—", played, missed, free, seasons, perSeason: [...p.per].reverse().map((x) => (x ? x.m : null)), freePer: freePer.reverse() };
  }).filter((r) => r.played + r.missed > 0 || r.team);
  rows.sort((a, b) => missPct(a) - missPct(b) || netMissed(a) - netMissed(b) || a.user.localeCompare(b.user));
  return { rows, labels: [...labels].reverse() };
}

/** The most the charts get, drawing and posting. */
const CHARTS_MS = 45_000;

/** Draws first, so a chart that can't be drawn leaves the old one up; then clears the channel and posts it, all within `ms`.
 *  Logs, never throws. Returns why it isn't up, or null once it is. */
async function redrawChart(token: string, channelId: string, filename: string, content: () => string, draw: () => ReturnType<typeof renderActivity>, ms: number): Promise<string | null> {
  if (ms <= 0) return "there was no time left";
  const stop = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  // from the start of the clearing until it says nothing was deleted, the old chart may be gone
  let emptied = false;
  const left = (why: string) => (emptied ? `${why.replace(/\.$/, "")} (the channel may be left empty)` : why);
  const late = new Promise<string>((done) => { timer = setTimeout(() => { stop.abort(); done("it ran out of time"); }, ms); });
  const post = async () => {
    // drawn first: a note about the free misses may only be known once the rows have been worked out
    const png = await draw();
    stop.signal.throwIfAborted();
    emptied = true;
    const cleared = await withMaxWait(ms, () => clearChannel(channelId));
    emptied = cleared > 0;
    if (cleared < 0) console.error("activity chart: couldn't clear the old one", channelId);
    stop.signal.throwIfAborted();
    return postToChannel(token, channelId, { content: content(), allowed_mentions: { parse: [] } }, { data: png, filename, contentType: "image/png" }, stop.signal);
  };
  try {
    const problem = await Promise.race([post(), late]);
    if (problem) console.error("activity chart not posted", channelId, problem);
    return problem && left(problem);
  } catch (e) {
    console.error("activity chart failed", filename, (e as Error).message);
    return left((e as Error).message);
  } finally {
    clearTimeout(timer);
  }
}

/** charts: each one tried, null once it's up, else why it isn't. unread: the note on charts that went up without their free misses
 *  because the members or payments couldn't be read (another try may get them). */
type Posted = { charts: Partial<Record<Chart, string | null>>; unread: string };

/** Clears #activity-tracker-season and #activity-tracker-cycle and posts fresh charts (`only`: just these), within `ms`. A chart
 *  without its free misses worked out says so. */
async function postCharts(lg: LinkedLeague, st: ActivityState, d: LeagueData, o: { ms?: number; only?: readonly Chart[] } = {}): Promise<Posted> {
  const token = process.env.DISCORD_BOT_TOKEN;
  const wanted = chartsOf(st).filter((c) => !o.only || o.only.includes(c));
  if (!token) return { charts: Object.fromEntries(wanted.map((c) => [c, "the bot's token isn't set"])), unread: "" };
  const deadline = Date.now() + (o.ms ?? CHARTS_MS);
  const read = await chartFree(lg.id, st, d, undefined, Math.min(MEMBERS_MS, deadline - Date.now()));
  let free: { ledger: FreeLedger | null; note: string } = read;
  const note = () => (free.note ? ` ${free.note}` : "");
  const rowsOf = <T,>(read: (ledger: FreeLedger | null) => T) => {
    const out = readFree(free, read);
    free = out;
    return out.value;
  };
  const out: Posted["charts"] = {};
  if (wanted.includes("season")) {
    const { counts } = PLAYOFF_RULE[st.playoffRule ?? "all"];
    out.season = await redrawChart(token, st.seasonChannelId!, "activity-season.png", () => `**${d.season.year} season activity** (${counts}). Redrawn after each advance.${note()}`,
      () => renderActivity({ title: `${d.season.year} season activity`, subtitle: `${lg.name} · games played and missed · through ${d.season.title}`, rows: rowsOf((l) => seasonRows(d, st, l)) }), deadline - Date.now());
  }
  if (wanted.includes("cycle")) {
    out.cycle = await redrawChart(token, st.cycleChannelId!, "activity-cycle.png", () => `**Activity over every season**${sheetOf(st)?.seasons.length ? ` (${sheetOf(st)!.seasons.join(" and ")} from the league's sheet)` : ""}. Redrawn after each advance.${note()}`,
      () => {
        const { rows, labels } = rowsOf((l) => cycleRows(d, st, l));
        return renderActivity({ title: "Activity: all seasons", subtitle: `${lg.name} · total games played and missed · misses per season`, rows, seasonLabels: labels });
      }, deadline - Date.now());
  }
  return { charts: out, unread: read.unread ? read.note : "" };
}

const chartsOf = (st: ActivityState): Chart[] => [...(st.seasonChannelId ? ["season" as const] : []), ...(st.cycleChannelId ? ["cycle" as const] : [])];

/** postCharts, never throwing. */
const tryCharts = (lg: LinkedLeague, st: ActivityState, d: LeagueData, o: { ms?: number; only?: readonly Chart[] } = {}): Promise<Posted> =>
  postCharts(lg, st, d, o).catch((e) => {
    console.error("activity charts", (e as Error).message);
    return { charts: Object.fromEntries(chartsOf(st).map((c) => [c, (e as Error).message])), unread: "" };
  });

/** After the charts were drawn: what to tell the admins and, once the cycle has `ended`, what's left to try. Changes `st`.
 *  sofar: the earlier tries this one adds to. sync: only syncs use up the tries, like the wrap-ups. Returns the notes (no names). */
function chartsDrawn(st: ActivityState, ended: number | null, posted: Posted, sofar: ActivityState["cycleEndPost"] | null, sync: boolean): string[] {
  const bare = (x: string) => x.replace(/\.$/, "");
  const why = chartsOf(st).map((c) => posted.charts[c]).find(Boolean);
  const failed = why ? `couldn't be posted: ${bare(why)}` : "";
  const up = chartsOf(st).some((c) => posted.charts[c] === null);
  const unread = posted.unread && up ? `went up without the free misses: ${bare(posted.unread)}` : "";
  if (ended == null) {
    const again = st.redrawDue ? "the next update tries again" : "the next advance or an admin edit draws them again";
    return [failed ? `Activity charts ${failed}; ${again}` : "", unread ? `Activity charts ${unread}` : ""].filter(Boolean);
  }
  // each chart is tried until it's up with its free misses, without posting a good one again, then left alone
  const done = [...new Set([...(sofar?.done ?? []), ...chartsOf(st).filter((c) => posted.charts[c] === null && !posted.unread)])];
  if (chartsOf(st).every((c) => done.includes(c))) {
    st.cycleEndDrawn = ended;
    delete st.cycleEndPost;
    return [];
  }
  const tries = (sofar?.tries ?? 0) + (sync ? 1 : 0);
  const problem = `End-of-cycle activity charts ${failed || unread || "couldn't be posted"}`;
  if (tries < WRAP_RETRIES) {
    delete st.cycleEndDrawn;
    st.cycleEndPost = { year: ended, done, tries };
    return [`${problem}; a /sync or an admin edit tries again`];
  }
  st.cycleEndDrawn = ended;
  delete st.cycleEndPost;
  return [`${problem}; it stopped after ${WRAP_RETRIES} syncs (an admin edit draws them again)`];
}

/** The year the cycle ended, when that changes anything (something was granted). */
const endedFor = (st: ActivityState, d: LeagueData) => (st.admin?.freeMisses?.length ? cycleEnd(st, d) : null);

// ---------- free misses (src/lib/activityPayouts/freeMisses.ts) ----------

export const FREE_UNREAD = "Free misses couldn't be worked out just now, so none are counted.";
export const SPENDS_UNREAD = "Free misses used on old misses couldn't be read, so they aren't counted; grants still are.";
export const SHEET_FREE_UNREAD = "The past-seasons sheet couldn't be read, so free misses granted for its seasons are held back until it can be.";

/** Releases the spends with nothing left to cover (changes `st`), so one never takes its free miss back. Nothing is released
 *  without a ledger. */
export function releaseIdle(st: ActivityState, ledger: FreeLedger | null): void {
  if (ledger?.idle.size) st.admin!.freeSpends = releaseSpends(st.admin!.freeSpends!, ledger.idle, new Date().toISOString());
}

/** releaseIdle on every run, reading the members and payments only when a spend is live: one that couldn't be checked (no time,
 *  an unread) is tried again at the next. Never throws. */
async function releaseLive(leagueId: string, st: ActivityState, d: LeagueData, ms = MEMBERS_MS): Promise<void> {
  const raw: unknown = st.admin?.freeSpends;
  if (!Array.isArray(raw) || !raw.some((s) => !s?.undone && !s?.released)) return;
  const read = await chartFree(leagueId, st, d, undefined, ms);
  if (read.note) console.error("activity: the used free misses weren't checked for release, it's tried again at the next update", leagueId, ms <= 0 ? "(no time left)" : read.note);
  releaseIdle(st, read.ledger);
}

/** The seasons the all-seasons chart has, oldest first, under its names: the sheet's (only when it has a column a season), then each
 *  season the tracker counted. */
export function seasonList(st: ActivityState): { year: number; label: string }[] {
  const sheet = sheetOf(st);
  const seedN = sheet?.count || sheet?.seasons.length || 0;
  const bot = [...new Set([...Object.keys(st.history || {}).map(Number), st.season])].sort((a, b) => a - b);
  const past = sheet && seedN === sheet.seasons.length ? sheet.seasons.map((label, k) => ({ year: CYCLE_FIRST_YEAR + k, label })) : [];
  return [...past.filter((x) => !bot.includes(x.year)), ...bot.map((year, i) => ({ year, label: `Season ${seedN + i + 1}` }))];
}

/** The year of the cycle's final season once it's marked, over and counted (its last weeks wrapped up, or the league past it),
 *  else null. The same rule as when a season can be paid. */
export function cycleEnd(st: ActivityState, d: LeagueData): number | null {
  const year = st.admin?.finalSeason?.year;
  if (typeof year !== "number" || st.season < year) return null;
  return seasonState({ season: year, now: d.season, activitySeason: st.season, unwrapped: unwrappedWeeks(st, d).length }).payable ? year : null;
}

/** The seasons that can be marked as the cycle's last: the ones the tracker has, and the next ones, named the same way. */
export function finalSeasonChoices(st: ActivityState): { year: number; label: string }[] {
  const have = seasonList(st).filter((x) => x.year >= st.season || st.history?.[String(x.year)]);
  const latest = have[have.length - 1];
  const n = Number(/\d+$/.exec(latest?.label ?? "")?.[0]);
  return latest && n ? [...have, ...Array.from({ length: 8 }, (_, i) => ({ year: latest.year + i + 1, label: `Season ${n + i + 1}` }))] : have;
}

/** The seasons the tracker counted. */
const countedByTracker = (st: ActivityState) => new Set([...Object.keys(st.history || {}).map(Number), st.season]);

/** Every person's misses a free miss can cover, per season. A season the tracker counted is read from it, not from the sheet.
 *  badSheet: given when the sheet's seasons can be left out if they can't be read (it's called then); else that throws. */
export function freeEntries(st: ActivityState, d: LeagueData, badSheet?: () => void): FreeEntry[] {
  const out: FreeEntry[] = [];
  const bot = countedByTracker(st);
  for (const year of bot) {
    // the playoff misses of a season closed before free misses covered them; the season being counted, and any kept since, has none
    const left = st.historyPlayoffMisses?.[String(year)] ?? {};
    for (const u of seasonUsers(st, d, year)) out.push({ year, key: u.key, tags: u.tags, misses: Math.max(0, u.missed - (left[u.key] ?? 0)) });
  }
  try {
    const sheet = sheetOf(st), past: FreeEntry[] = [];
    // a column that adds seasons together can't be split between them
    if (!sheet || (sheet.count || sheet.seasons.length) !== sheet.seasons.length) return out;
    for (const { key, tags, row } of sheetPeople(st)) {
      row.misses.slice(0, sheet.seasons.length).forEach((misses, k) => {
        if (!bot.has(CYCLE_FIRST_YEAR + k)) past.push({ year: CYCLE_FIRST_YEAR + k, key, tags, misses, aka: `name:${row.name.toLowerCase()}` });
      });
    }
    return [...out, ...past];
  } catch (e) {
    if (!badSheet) throw e;
    console.error("activity: the past-seasons sheet couldn't be read for the free misses", (e as Error).message);
    badSheet();
    return out;
  }
}

/** The most the charts wait for the members' accounts and the payment records. */
export const MEMBERS_MS = 8_000;
// loaded when used: the payouts' code reads this file
export const siteMembers = async (leagueId: string) => (await import("@/lib/activityPayouts/api")).realDeps.members(leagueId);

/** What the payments already made used (nothing is used by a row that was never sent). `members`: the accounts under the Discord
 *  account a payment went to. */
function freePins(records: readonly PayoutRecord[], members: readonly Member[]): FreePin[] {
  return records.flatMap((r) => {
    const used = Math.max(r.amount > 0 ? freeUsed(r, r.misses) : 0, r.status === "paying" ? freeUsed(r, r.pending_misses ?? r.misses) : 0);
    if (!used) return [];
    const linked = r.discord_user_id ? members.filter((m) => m.discordId === r.discord_user_id).flatMap((m) => m.tags) : [];
    return [{ year: r.season, used, ids: [...r.aliases.filter((x) => !/^(bonus|free|unsent|spent|owed):/.test(x)), r.user_key, ...linked] }];
  });
}

/** What can still be counted without the past-seasons sheet. A grant for one of its seasons (from before the tracker's) may have
 *  gone on a miss there, so it's left out rather than moved to a later season's and paid again. A free miss put on one of the sheet's
 *  misses is still gone from its grant. */
function withoutSheet(st: ActivityState, grants: FreeGrant[], spends: FreeSpend[]): FreeGrant[] {
  const first = Math.min(...countedByTracker(st));
  const gone = spends.filter((s) => !s.undone && !s.released && s.season < first);
  return grants.filter((g) => g.season >= first).map((g) => {
    const used = gone.filter((s) => s.grant === g.at && s.person === g.person).length;
    return used ? { ...g, count: Math.max(0, g.count - used) } : g;
  });
}

/** The free misses ledger. Never throws: when it can't be worked out, none are free and `note` says so. `members`: for the
 *  accounts under one Discord account. `records`: every season's payments; null when they couldn't be read. sheetUnread: the
 *  past-seasons sheet couldn't be read, so only what doesn't depend on it is counted (`note` says so too). */
export function safeFreeLedger(st: ActivityState, d: LeagueData, members: readonly Member[], records: readonly PayoutRecord[] | null): { ledger: FreeLedger | null; note: string; sheetUnread?: true } {
  try {
    const grants = grantsOf(st.admin?.freeMisses);
    if (!grants.length) return { ledger: null, note: "" };
    // a spend that can't be read leaves the spends out, never the grants
    let spends: FreeSpend[] = [], note = "";
    try { spends = spendsOf(st.admin?.freeSpends); }
    catch (e) {
      console.error("activity: the free misses used on old misses weren't read", (e as Error).message);
      note = SPENDS_UNREAD;
    }
    if (!records) return { ledger: null, note: FREE_UNREAD };
    const marks: FreeLink[] = Object.entries(st.stillHere || {}).flatMap(([year, m]) => Object.entries(m).map(([old, now]) => [old, now, Number(year)] as const));
    const accounts = new Map<string, string[]>();
    for (const m of members) if (m.discordId) accounts.set(m.discordId, [...(accounts.get(m.discordId) || []), ...m.tags]);
    const linked = [...accounts.values()].flatMap((tags) => tags.slice(1).map((t) => [tags[0], t] as const));
    let sheetUnread = false;
    const entries = freeEntries(st, d, () => { sheetUnread = true; });
    const ledger = freeLedger(sheetUnread ? withoutSheet(st, grants, spends) : grants, entries, [...marks, ...linked], cycleEnd(st, d), freePins(records, members), spends);
    // nothing is released for good on part of the picture
    return sheetUnread ? { ledger: { ...ledger, idle: new Set<string>() }, note: [note, SHEET_FREE_UNREAD].filter(Boolean).join(" "), sheetUnread } : { ledger, note };
  } catch (e) {
    console.error("activity: the free misses couldn't be worked out", e instanceof Error ? e.stack : e);
    return { ledger: null, note: FREE_UNREAD };
  }
}

/** `read` over the ledger. Should reading it fail, it's read again with no ledger and `note` says so: free misses never stop a
 *  chart or a payout. */
export function readFree<T>(free: { ledger: FreeLedger | null; note: string }, read: (ledger: FreeLedger | null) => T): { value: T; ledger: FreeLedger | null; note: string } {
  try { return { ...free, value: read(free.ledger) }; }
  catch (e) {
    console.error("activity: the free misses couldn't be worked out", e instanceof Error ? e.stack : e);
    return { ledger: null, note: FREE_UNREAD, value: read(null) };
  }
}

/** Every season's payment records; none while the table isn't there. */
export async function siteRecords(leagueId: string): Promise<PayoutRecord[]> {
  const r = await payoutDb().list(leagueId, null);
  if (r.ok) return r.rows;
  if (r.missing) return [];
  throw new Error("the payout records couldn't be read");
}

/** safeFreeLedger for somewhere without the members and payment records to hand: read only when something has been granted.
 *  Never throws. */
export async function chartFree(leagueId: string, st: ActivityState, d: LeagueData, load: (leagueId: string) => Promise<Member[]> = siteMembers, ms = MEMBERS_MS,
  records: (leagueId: string) => Promise<PayoutRecord[]> = siteRecords): Promise<{ ledger: FreeLedger | null; note: string; unread?: true }> {
  const raw: unknown = st.admin?.freeMisses;
  if (raw == null || (Array.isArray(raw) && !raw.length)) return { ledger: null, note: "" };
  if (ms <= 0) return { ledger: null, note: FREE_UNREAD, unread: true };
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const late = new Promise<never>((_, no) => { timer = setTimeout(() => no(new Error("out of time")), ms); });
    const [members, paid] = await Promise.race([Promise.all([load(leagueId), records(leagueId)]), late]);
    return safeFreeLedger(st, d, members, paid);
  } catch (e) {
    console.error("activity: the free misses couldn't be worked out, the members or payments weren't read", (e as Error).message);
    return { ledger: null, note: FREE_UNREAD, unread: true };
  } finally {
    clearTimeout(timer);
  }
}

// ---------- weekly bonuses: what each week was (Admin -> Activity; src/lib/activityPayouts/bonusRules.ts) ----------

/** week: the week the last run's data showed ("year:stage:week"), and pulledAt: when that data was pulled. seen: every week entered
 *  since recording began, this season and last. at: the first sync that showed it. after: the last sync that still showed the week
 *  before. schedule: the advance schedule at the time, kept when the week before is a regular season week seen from its start (so it
 *  can be measured; which slot it was due on is worked out when read, so a later Reject counts). */
type Advances = { week: string; pulledAt: string; seen: Record<string, { at: string; after: string; schedule?: AdvanceSchedule }> };

const isRegular = (stage: number, week: number) => stage === 1 && week >= 0 && week <= REG_SEASON_LAST_WEEK;

/** Notes the first sync to show each new week, going by when its data was pulled. Changes `st.advances` only. */
export function noteAdvance(st: ActivityState, d: LeagueData, schedule: AdvanceSchedule | null): void {
  const at = d.pulledAt, key = `${d.season.year}:${d.season.stage}:${d.season.week}`;
  if (!Date.parse(at)) return;
  const a = st.advances;
  // the first look says which week it is, not when it started
  if (!a) { st.advances = { week: key, pulledAt: at, seen: {} }; return; }
  if (Date.parse(at) <= Date.parse(a.pulledAt)) return; // the same pull, or an old copy
  if (key !== a.week && !a.seen[key]) {
    const [year, stage, week] = a.week.split(":").map(Number);
    // measured only when the week that ended is one regular season week, seen from its start to its end
    const measured = schedule && a.seen[a.week] && isRegular(stage, week) && key === `${year}:1:${week + 1}`;
    a.seen[key] = { at, after: a.pulledAt, ...(measured ? { schedule } : {}) };
    for (const k of Object.keys(a.seen)) if (Number(k.split(":")[0]) < d.season.year - 1) delete a.seen[k];
  }
  a.week = key;
  a.pulledAt = at;
}

/** A regular season week that ended on an earlier day than scheduled. week: 0-based. at: the first sync that showed the next one. */
export type EarlyWeek = { week: number; at: string; due: string; decision: "confirmed" | "rejected" | null };
export function earlyWeeks(st: ActivityState, year: number): EarlyWeek[] {
  const out: EarlyWeek[] = [];
  // the slot the advance that started this week was early for: used up, unless the flag was rejected
  let taken: string | undefined;
  for (let week = 0; week <= REG_SEASON_LAST_WEEK; week++) {
    const started = st.advances?.seen[`${year}:1:${week}`], next = st.advances?.seen[`${year}:1:${week + 1}`];
    const due = started && next?.schedule ? dueAdvance(next.schedule, started, taken) : undefined;
    const decision = st.earlyDecisions?.[`${year}:${week}`] ?? null;
    const early = Boolean(due) && isEarly(next!.at, due!);
    // a commissioner's confirmation stands, even if rejecting the week before now measures this one differently
    if (due && (early || decision === "confirmed")) out.push({ week, at: next!.at, due, decision });
    taken = early && decision !== "rejected" ? due : undefined;
  }
  return out;
}

export function decideEarly(st: ActivityState, year: number, week: number, decision: "confirmed" | "rejected"): void {
  (st.earlyDecisions ||= {})[`${year}:${week}`] = decision;
}

/** One wrapped-up regular season week's user games. spoiled: forced or simmed by an admin (Force Sim, Force Win, a side fixed to
 *  missed) or never final, which the wrap-up counts as a sim. A disconnect doesn't spoil (Nick, 2026-12-22). unknown: the tracker
 *  couldn't tell. */
export type WeekResult = { week: number; games: number; spoiled: number; unknown: number };

export function weekResults(st: ActivityState, year: number): WeekResult[] {
  const sorted = (rows: WeekResult[]) => rows.sort((a, b) => a.week - b.week);
  if (year !== st.season || st.history?.[String(year)]) {
    return sorted(Object.entries(st.weekGames?.[String(year)] || {}).map(([w, [games, spoiled, unknown]]) => ({ week: Number(w), games, spoiled, unknown })));
  }
  const out: WeekResult[] = [];
  for (const wk of st.wrapped) {
    const [stage, week] = wk.split(":").map(Number);
    if (!isRegular(stage, week)) continue;
    // a game with no user side left (both CPU) isn't a user game
    const games = Object.values(st.games).filter((r) => r.wk === wk && Object.keys(r.by).length);
    if (!games.length) continue;
    out.push({
      week, games: games.length, unknown: games.filter((r) => r.how === "unknown").length,
      spoiled: games.filter((r) => r.how === "forced" || r.how === "missed" || (r.how !== "unknown" && Object.values(r.by).some((x) => x.s === "M"))).length,
    });
  }
  return sorted(out);
}

/** The EA user on each team right now, with the name the tracker knows them by. */
export function teamUsersNow(st: ActivityState, d: LeagueData): { ea: string; team: string; name: string }[] {
  const wk = wkOf(d.season.stage, d.season.week);
  return d.teams.flatMap((t) => {
    const ea = (t.user || "").trim();
    return ea ? [{ ea, team: t.abbr, name: personOf(st, d, t.id, ea, wk).name }] : [];
  });
}

/** What a run returns about a recounted game. Team abbreviations only: the sync worker puts the run's result in the
 *  league's sync report and the workflow log, both public (the Discord posts, league-internal, name the users). */
function recountNote(d: LeagueData, g: Game): string {
  const abbr = (id: number) => d.teams.find((t) => t.id === id)?.abbr ?? "?";
  return `recounted ${abbr(g.away)} @ ${abbr(g.home)}`;
}

/** Whether a kept wrap-up, known by its week's title, is for a playoff week: a named round (Wild Card...) or a week after the
 *  regular season's last. */
function playoffWrapUp(d: LeagueData, title: string): boolean {
  const week = d.weeks.find((w) => w.stage === 1 && w.title === title)?.week ?? Number(/^Week (\d+)$/.exec(title)?.[1]) - 1;
  return !(week <= REG_SEASON_LAST_WEEK);
}

/** How many later syncs try a wrap-up again before it's dropped. */
const WRAP_RETRIES = 5;
const wrapUpBody = (title: string, text: string) => ({ embeds: [{ title, color: BRAND, description: text }] });

/** The work for one run: new played games, wrap-ups for finished weeks, the totals. */
async function runActivity(lg: LinkedLeague, st: ActivityState, d: LeagueData, redraw = false, sync = false, endsAt?: number): Promise<string> {
  // a forced or disconnected game would count as a miss or a real game, and weeks are wrapped up once
  if (d.overlaysUnread) throw new Error(FLAGS_UNREAD);
  const notes: string[] = [];
  const result = () => (notes.length ? `Activity: ${notes.join("; ")}.` : "Activity: nothing new.");
  // the playoff choice's redraw didn't all go up
  if (st.redrawDue) redraw = true;
  noteOwners(st, d);
  // for the No Miss streak only (no-op in a new season's first run: the rollover below needs the old season's byes)
  try { noteByes(st, d); }
  catch (e) { console.error("activity: the bye weeks weren't noted", lg.slug, (e as Error).message); }
  // for the early advance bonus only: never in the way of the tracker
  try { noteAdvance(st, d, scheduleOf(lg.settings)); }
  catch (e) { console.error("activity: the advance time wasn't noted", lg.slug, (e as Error).message); }
  // a new season: keep last season's totals, start over
  if (st.season !== d.season.year) {
    if (keepSeason(st, d)) {
      await say(st.channelId, { content: `**${st.season} season done.** Final activity totals are kept; counting starts over for ${d.season.year}.` }, "the season-done note");
    }
    Object.assign(st, { season: d.season.year, start: wkOf(d.season.stage, d.season.week), games: {}, wrapped: [], totalsMessageId: null });
    redraw = true;
  }
  const cur = rankOf(wkOf(d.season.stage, d.season.week)), start = rankOf(st.start);
  const tracked = d.games.filter((g) => g.stage === 1 && g.home && g.away && rankOf(wkOf(g.stage, g.week)) >= start && rankOf(wkOf(g.stage, g.week)) <= cur && countedTeams(st, d, g).length);
  let changed = false;

  // games played since the last run (any tracked week), one post each
  const played: string[] = [];
  for (const g of tracked.sort((a, b) => a.week - b.week || a.id - b.id)) {
    if (st.games[String(g.id)] || !(playedNow(g) || (g.disconnect && g.final))) continue;
    const r = judge(d, g, st);
    st.games[String(g.id)] = r;
    // where a playoff game played doesn't count, it isn't posted on its own; a side an admin set to missed still counts
    if (ruleFor(st, r.wk).played) played.push(`**${weekTitle(d, g.stage, g.week)}** · ${line(d, g, r)}`);
    else if (!unsaid(st, r.wk, r)) changed = true;
  }
  for (let k = 0; k < played.length; k += 15) { await say(st.channelId, { content: played.slice(k, k + 15).join("\n") }, "the played games"); await sleep(250); }
  if (played.length) { changed = true; notes.push(`${played.length} game${played.length === 1 ? "" : "s"} played`); }

  // forced games in weeks already wrapped up: recount if how they count changed (e.g. the default credit
  // for a Force Win/Loss with no activity pick, added 2026-11-22, or a /set made while this was busy)
  for (const g of tracked) {
    const w = wkOf(g.stage, g.week), prev = st.games[String(g.id)];
    // also a game a wrap-up left "unknown" (EA never said played or simmed) from before every finished game
    // counted as played (2026-11-22): it counts as played now (EML 2028 Week 1 MIA @ BUF had no games for either user)
    // (or one with no record at all in a wrapped week)
    // (and a game with a CPU-week side: it may have been counted for a user before)
    // (an admin edit recounts a counted game in any week, wrapped or not)
    const done = st.wrapped.includes(w);
    if (!(prev ? (done && (g.forced || (prev.how === "unknown" && g.final))) || touched(st, d, g) : done && g.final)) continue;
    const next = judge(d, g, st);
    if (prev && sameRec(prev, next)) continue;
    st.games[String(g.id)] = next;
    if (unsaid(st, w, prev, next)) continue;
    const { note } = ruleFor(st, w);
    await say(st.channelId, { content: `✏️ **Recounted** · ${weekTitle(d, g.stage, g.week)} · ${line(d, g, next)}${note ? `\n-#${note}` : ""}` }, "a recount");
    changed = true; redraw = true;
    notes.push(recountNote(d, g));
  }

  if (st.admin?.dirty) delete st.admin.dirty;

  // weeks that are over (the league advanced past them): wrap-up of forces and misses
  const weeks = [...new Set(tracked.map((g) => wkOf(g.stage, g.week)))].filter((w) => rankOf(w) < cur && !st.wrapped.includes(w)).sort((a, b) => rankOf(a) - rankOf(b));
  // wrap-up posts Discord didn't take earlier, oldest first
  const unsent: NonNullable<ActivityState["unsent"]> = [];
  for (const u of st.unsent || []) {
    // a playoff week's wrap-up waits, without using a try, while playoffs don't count: another choice posts it
    if (st.playoffRule === "none" && playoffWrapUp(d, u.week)) {
      console.log(`activity: the ${u.week} wrap-up isn't posted while playoffs don't count`, lg.slug);
      unsent.push(u);
      continue;
    }
    // the text is as first written: a /set or an admin edit since then isn't in it
    if (await say(st.channelId, wrapUpBody(u.title, `${u.text}\n\nResults may have changed since; see the totals.`), `the ${u.week} wrap-up`)) continue;
    // only syncs use up the retries: a few site edits in a row mustn't drop it
    const tries = u.tries + (sync ? 1 : 0);
    if (tries < WRAP_RETRIES) unsent.push({ ...u, tries });
    else {
      console.error(`activity: the ${u.week} wrap-up was dropped after ${WRAP_RETRIES} retries`, lg.slug);
      notes.push(`${u.week} wrap-up couldn't be posted after ${WRAP_RETRIES} retries, so it was dropped (its games still count)`);
    }
  }

  let wrappedNow = 0;
  for (const w of weeks) {
    const games = tracked.filter((g) => wkOf(g.stage, g.week) === w);
    const forced: string[] = [], missed: string[] = [], unknown: string[] = [], assumed: string[] = [];
    let nPlayed = 0;
    // a playoff week where only one result counts lists only the users with that one
    const rule = ruleFor(st, w);
    const only: Status | undefined = rule.played === rule.missed ? undefined : rule.missed ? "M" : "P";
    const setByAdmins = (g: Game, r: Rec) => { if (!only || Object.values(r.by).some((x) => x.s === only)) forced.push(line(d, g, r, only)); };
    // where only misses count, a played game with a miss on it (an admin's fix) is listed with what admins set
    const fixedMiss = (r: Rec) => only === "M" && Object.values(r.by).some((x) => x.s === "M");
    for (const g of games) {
      const prev = st.games[String(g.id)];
      if ((prev?.how === "played" && !g.forced && !g.disconnect) || (prev?.how === "disconnect" && g.disconnect)) {
        if (prev.how === "played") nPlayed++;
        if (prev.how !== "played" || fixedMiss(prev)) setByAdmins(g, prev);
        continue;
      }
      const r = judge(d, g, st);
      st.games[String(g.id)] = r;
      if (r.how === "played" && fixedMiss(r)) { nPlayed++; setByAdmins(g, r); }
      else if (r.how === "played") { nPlayed++; assumed.push(`${label(d.teams.find((t) => t.id === g.away))} ${g.as} @ ${label(d.teams.find((t) => t.id === g.home))} ${g.hs}${g.simmed === true ? " · EA says simmed" : g.simmed == null ? " · EA didn't say" : ""}`); }
      else if (r.how === "forced" || r.how === "disconnect") setByAdmins(g, r);
      else if (r.how === "unknown") unknown.push(line(d, g, r));
      else if (rule.missed) missed.push(line(d, g, r));
    }
    const [s, wk] = w.split(":").map(Number);
    const anyMiss = forced.some((x) => x.includes("missed")) || missed.length > 0;
    const playedText = `${nPlayed} user game${nPlayed === 1 ? "" : "s"} played this week`;
    // the no-/set list is how an admin catches a sim, so it stays where only misses count
    const check = only === "M" ? "**No miss recorded (no /set)**" : "**Counted as played (no /set)**";
    const then = only === "P" ? "it isn't counted for either user" : "both users get a miss";
    const parts = [
      only ? `-#${rule.note}` : "",
      forced.length ? `**Set by admins**\n${forced.join("\n")}` : "",
      missed.length ? `**Not played: counted as a sim, a miss for each user**\n${missed.join("\n")}` : "",
      unknown.length ? `**Not counted**\n${unknown.join("\n")}` : "",
      assumed.length ? `${check}: if any of these weren't played, an admin runs \`/set force\` Force Sim on it and ${then}\n${assumed.join("\n")}` : "",
      only === "M" ? (anyMiss ? "" : "No misses this week.") : only === "P" ? `${playedText}.` : `${playedText}${anyMiss ? "" : ", no misses"}.`,
    ].filter(Boolean);
    // the week counts whether or not Discord takes the post: bonuses, payouts and the season totals all read it
    st.wrapped.push(w);
    wrappedNow++;
    changed = true;
    // a playoff week that doesn't count: wrapped like any other (another choice restores it), and said nowhere
    if (notCounted(st, w)) continue;
    const title = `📋 ${d.season.year} ${weekTitle(d, s, wk)}: activity wrap-up`, text = parts.join("\n\n").slice(0, 4000);
    if (!(await say(st.channelId, wrapUpBody(title, text), `the ${weekTitle(d, s, wk)} wrap-up`))) {
      unsent.push({ week: weekTitle(d, s, wk), title, text, tries: 0 });
      notes.push(`${weekTitle(d, s, wk)} wrap-up couldn't be posted (it's tried again at the next update)`);
    }
    notes.push(`${weekTitle(d, s, wk)} wrapped up (${forced.length} forced, ${missed.length} missed${unknown.length ? `, ${unknown.length} unknown` : ""})`);
  }

  if (unsent.length) st.unsent = unsent; else delete st.unsent;

  // a totals message that can't be updated mustn't lose the save below
  let totalsUp = true;
  if (changed || !st.totalsMessageId || st.redrawDue) totalsUp = await refreshTotals(st, d).catch((e) => { console.error("activity totals", (e as Error).message); return false; });
  // the cycle just ended: held free misses now clear earlier ones, so the charts are redrawn even with nothing to wrap up
  const ended = endedFor(st, d);
  if (ended == null) { delete st.cycleEndDrawn; delete st.cycleEndPost; }
  const due = ended != null && st.cycleEndDrawn !== ended;
  // a free miss used on a miss that's been counted away is held again, for good
  await releaseLive(lg.id, st, d, endsAt == null ? MEMBERS_MS : Math.min(MEMBERS_MS, endsAt - Date.now() - ROUTE_SPARE_MS));
  // the games and wrap-ups are saved before any chart is drawn: a slow or failing chart never loses them
  await save(lg, st);
  // the season and cycle charts: after each advance (a wrap-up), and when asked
  const all = Boolean(wrappedNow) || redraw;
  if (!all && !due) return result();
  const sofar = !all && st.cycleEndPost?.year === ended ? st.cycleEndPost : null;
  const ms = endsAt == null ? CHARTS_MS : Math.min(CHARTS_MS, endsAt - Date.now() - ROUTE_SPARE_MS);
  const posted = await tryCharts(lg, st, d, { ms, only: all ? undefined : chartsOf(st).filter((c) => !sofar?.done.includes(c)) });
  for (const note of chartsDrawn(st, ended, posted, sofar, sync)) notes.push(note);
  const shown = Boolean(st.redrawDue) && totalsUp && chartsOf(st).every((c) => posted.charts[c] === null);
  if (shown) delete st.redrawDue;
  if (ended != null || shown) {
    try { await save(lg, st); }
    catch (e) { console.error("activity: what became of the charts wasn't noted", lg.slug, (e as Error).message); }
  }
  return result();
}

/** The league's results from before it used /set (seed backfill, e.g. EML 2028 Week 1): saved as /set forces
 *  (so the game overlays, channels and audits agree) and counting moved back to the earliest of those weeks.
 *  Once per seed version. True when something changed. */
async function applyBackfill(lg: LinkedLeague, st: ActivityState, d: LeagueData): Promise<boolean> {
  const seed = seedFor(lg.slug, lg.name);
  if (!seed?.backfill?.length || (st.backfilled || 0) >= seed.version || st.season !== d.season.year) return false;
  const byNick = (n: string) => d.teams.find((t) => t.name.toLowerCase() === n.toLowerCase());
  const forces: Record<string, { kind: "win" | "sim"; team?: number; activity?: number; by: string; at: string }> = {};
  let earliest = rankOf(st.start);
  for (const b of seed.backfill) {
    const [a, h] = b.teams.map(byNick);
    const g = a && h ? d.games.find((x) => x.stage === 1 && x.week === b.week - 1 && ((x.home === a.id && x.away === h.id) || (x.home === h.id && x.away === a.id))) : undefined;
    if (!g) { console.error("activity backfill: no game", lg.slug, JSON.stringify(b)); continue; }
    const win = b.winner ? byNick(b.winner) : undefined;
    forces[String(g.id)] = { kind: b.kind, ...(win ? { team: win.id, activity: win.id } : {}), by: "league sheet (backfill)", at: new Date().toISOString() };
    earliest = Math.min(earliest, rankOf(wkOf(1, b.week - 1)));
  }
  const forced = await updateLeagueSettings(lg.id, (s) => {
    const all = { ...((s.forcedGames as Record<string, Record<string, unknown>> | undefined) || {}) };
    all[String(d.season.year)] = { ...(all[String(d.season.year)] || {}), ...forces };
    s.forcedGames = all;
    return s;
  });
  // counting on without them would wrap those weeks up as played
  if (!forced.ok) throw new Error(`couldn't save the backfilled results (${forced.error})`);
  // count from that week again: it isn't wrapped yet, so the next run posts its wrap-up (everyone else played)
  const startWas = st.start;
  if (earliest < rankOf(st.start)) st.start = wkOf(Math.floor(earliest / 100), earliest % 100);
  st.backfilled = seed.version;
  await save(lg, st);
  return Object.keys(forces).length > 0 || st.start !== startWas;
}

type PayoutRedraw = (slug: string, o: { repair?: boolean; ms?: number }) => Promise<{ channelId?: string; problem?: string }>;
/** The most the redraw gets, and what a route keeps back of its own time to answer in. */
const PAYOUT_MS = 20_000, ROUTE_SPARE_MS = 10_000;
// loaded when used: the channel's code reads this file, and nothing in it may stop activity tracking
const redrawPayouts: PayoutRedraw = async (slug, o) => (await import("./activityPayoutChannel")).redrawPayoutPost(slug, o);

/** Redraws #activity-payouts after an activity update, within 20 s or what's left of the caller's route (`endsAt`, when it's killed).
 *  Never throws: a problem there stays there. */
export async function payoutPostStep(slug: string, o: { repair?: boolean; endsAt?: number } = {}, redraw: PayoutRedraw = redrawPayouts): Promise<{ channelId?: string; problem?: string }> {
  const ms = o.endsAt == null ? PAYOUT_MS : Math.min(PAYOUT_MS, o.endsAt - Date.now() - ROUTE_SPARE_MS);
  if (ms <= 0) return { problem: "No time left; it's redrawn at the next update." };
  try { return await redraw(slug, { repair: o.repair, ms }); }
  catch (e) {
    console.error("activity payouts post", slug, (e as Error).message);
    return { problem: (e as Error).message };
  }
}

type NewsStep = (slug: string, o: { ms?: number; only?: { season: number; week: number } }) => Promise<{ problem?: string }>;
const NEWS_MS = 15_000;
// loaded when used, for the same reason as redrawPayouts
const announce: NewsStep = async (slug, o) => (await import("./bonusNews")).announceBonuses(slug, o);

/** The bonus weeks' congratulations posts, after an activity update or a change on the site, within 15 s or what's left of the
 *  caller's route. `only`: after a payment, that week's post. Never throws: a problem there stays there. */
export async function bonusNewsStep(slug: string, o: { endsAt?: number; only?: { season: number; week: number } } = {}, step: NewsStep = announce): Promise<{ problem?: string }> {
  const ms = o.endsAt == null ? NEWS_MS : Math.min(NEWS_MS, o.endsAt - Date.now() - ROUTE_SPARE_MS);
  if (ms <= 0) return { problem: "No time left; it's done at the next update." };
  try { return await step(slug, { ms, ...(o.only ? { only: o.only } : {}) }); }
  catch (e) {
    console.error("activity bonus post", slug, (e as Error).message);
    return { problem: (e as Error).message };
  }
}

/** After every sync (and from /activitychannels): only if /activitychannels has been run. */
export async function syncActivity(slug: string, o: { endsAt?: number } = {}): Promise<string> {
  const lg = await leagueBySlug(slug);
  if (!lg || !readActivity(lg)) return "Activity tracking isn't set up (/activitychannels).";
  const out = await withLeagueLock(lg.id, "activity", BUSY, async () => {
    const fresh = await leagueBySlug(slug);
    forgetLeagueData(slug);
    const d = await getLeagueData(slug);
    if (!fresh || !d) return "No league data yet.";
    const seedWas = readActivity(fresh)?.seed?.version;
    const st = await ensureChannel(fresh, d, false);
    if (typeof st === "string") return st;
    const back = await applyBackfill(fresh, st, d);
    const d2 = back ? (forgetLeagueData(slug, { changed: true }), await getLeagueData(slug)) || d : d;
    // a league's sheet just loaded (or changed): redraw the all-seasons chart now, not at the next advance
    return runActivity(fresh, st, d2, back || st.seed?.version !== seedWas, true, o.endsAt);
  }, { unread: LOCK_UNREAD }).catch((e) => `Activity failed: ${(e as Error).message}`);
  const { problem } = await payoutPostStep(slug, o);
  const news = await bonusNewsStep(slug, o);
  return [out, problem ? `#activity-payouts: ${problem}` : "", news.problem ? `Bonus post: ${news.problem}` : ""].filter(Boolean).join(" ");
}

/** /activitychannels Remove, in Discord: the boards, #activity-payouts, then the category. The category stays while #activity-payouts may
 *  still be there: deleting it would leave that channel loose. Returns what the admin still has to do. */
export async function removeActivityChannels(st: Pick<ActivityState, "channelId" | "seasonChannelId" | "cycleChannelId" | "categoryId">,
  deps: { dc: typeof dc; payouts: () => Promise<{ problem?: string }> }): Promise<string | undefined> {
  const problems: string[] = [];
  // 404: already gone. Anything else that isn't ok means it's still there.
  const remove = async (id: string) => {
    const r = await deps.dc("DELETE", `/channels/${id}`);
    if (r.ok || r.status === 404) return true;
    console.error("activity channel remove", id, r.status);
    return false;
  };
  for (const id of [st.channelId, st.seasonChannelId, st.cycleChannelId]) {
    if (id && !(await remove(id))) problems.push(`The bot couldn't delete <#${id}>: delete it by hand.`);
  }
  const payouts = await deps.payouts().catch((e) => {
    console.error("activity payouts channel remove", (e as Error).message);
    return { problem: "#activity-payouts couldn't be deleted: delete it by hand." };
  });
  if (payouts.problem) problems.push(payouts.problem);
  if (problems.length) return `${problems.join(" ")} The category is left in place too: delete it once ${problems.length > 1 ? "those channels are" : "that channel is"} gone.`;
  if (!(await remove(st.categoryId))) return "The bot couldn't delete the activity category: delete it by hand.";
}

/** What /activitychannels Remove answers. `problem`: something wasn't removed (a channel, and so the category
 *  kept for it, or the category), so it never says the channels were deleted. `saved`: the counts were cleared. */
export function removeReply(problem: string | undefined, saved: boolean): string {
  if (!saved) return problem
    ? `Activity tracking couldn't be fully removed: ${problem} That also couldn't be saved. Run Remove again.`
    : "The activity channels were deleted, but that couldn't be saved. Run Remove again.";
  return [`Activity tracking removed (${problem ? "its counts" : "the channel and its counts"}). Run /activitychannels again to start over from the current week.`, problem].filter(Boolean).join(" ");
}

/** /activitychannels: make or repair the channel and catch up; Remove deletes the channel and the counts. */
export async function activityChannelsCmd(slug: string, remove: boolean): Promise<string> {
  const lg = await leagueBySlug(slug);
  if (!lg) return "This league isn't linked to a Discord server (/link).";
  if (remove) {
    const st = readActivity(lg);
    if (!st) return "Activity tracking isn't set up.";
    const problem = await removeActivityChannels(st, { dc, payouts: async () => (await import("./activityPayoutChannel")).removePayoutChannel(slug) });
    let saved = true;
    try { await save(lg, null); }
    catch (e) { saved = false; console.error("activity remove", slug, (e as Error).message); }
    return removeReply(problem, saved);
  }
  let ran = false;
  const out = await withLeagueLock(lg.id, "activity", BUSY, async () => {
    // read again with the lock held: a free miss used in between would be written over
    const fresh = await leagueBySlug(slug);
    if (!fresh) return "Couldn't read the league just now. Try again in a minute.";
    const d = await getLeagueData(slug);
    if (!d) return "No league data yet.";
    const isNew = !readActivity(fresh);
    const unrepaired: string[] = [];
    const st = await ensureChannel(fresh, d, true, unrepaired);
    if (typeof st === "string") return st;
    const res = await runActivity(fresh, st, d, true);
    ran = true;
    return [
      isNew ? `Activity tracking is on: <#${st.channelId}>, <#${st.seasonChannelId}> and <#${st.cycleChannelId}> (bot-only). Counting starts with ${d.season.year} ${weekTitle(d, ...(st.start.split(":").map(Number) as [number, number]))}; ${PLAYOFF_RULE[st.playoffRule ?? "all"].setup}.` : `<#${st.channelId}>, <#${st.seasonChannelId}> and <#${st.cycleChannelId}> ${unrepaired.length ? "updated" : "repaired and up to date"}.`,
      unrepaired.length ? `The bot couldn't set the permissions on ${unrepaired.map((id) => `<#${id}>`).join(", ")}: check it has Manage Channels and Manage Permissions there, then run /activitychannels again.` : "",
      st.seed ? `The all-seasons chart starts from the league's sheet (${st.seed.seasons.join(", ")}): ${st.seed.rows.filter((r) => !r.ea).length ? `couldn't match ${st.seed.rows.filter((r) => !r.ea).map((r) => r.name).join(", ")} to a team with a user` : "every row matched to its team's user"}.` : "",
      "It updates after every sync: played games right away, and after each advance a wrap-up with admin forces (/set, with the `activity` team getting a game played) and every other game counted as played unless an admin sets Force Sim (a miss for both users).",
      res,
    ].filter(Boolean).join("\n");
  }, { unread: LOCK_UNREAD }).catch((e) => `Activity failed: ${(e as Error).message}`);
  if (!ran) return out;
  const pay = await payoutPostStep(slug, { repair: true });
  await bonusNewsStep(slug);
  return [out, pay.channelId ? `<#${pay.channelId}> shows the season's payouts: projected until the season is over, then admins can pay from it.` : "",
    pay.problem ? `#activity-payouts: ${pay.problem}` : ""].filter(Boolean).join("\n");
}

/** After /set changes a force: if that game was already counted (played, or its week wrapped up), recount it and post the change. */
export async function activityAfterForce(slug: string, gameId: number): Promise<string> {
  const lg = await leagueBySlug(slug);
  const st0 = lg ? readActivity(lg) : null;
  if (!lg || !st0) return "";
  let updated = false;
  const out = await withLeagueLock(lg.id, "activity", " Activity tracking was busy; the change counts at the next sync's wrap-up if that week isn't wrapped up yet.", async () => {
    const fresh = await leagueBySlug(slug);
    const st = fresh ? readActivity(fresh) : null;
    forgetLeagueData(slug);
    const d = await getLeagueData(slug);
    const g = d?.games.find((x) => x.id === gameId);
    if (!fresh || !st || !d || !g || st.season !== d.season.year) return "";
    // the flags couldn't be read: the game is marked, so the next run that can read them recounts it (touched), wrapped week or not
    if (d.overlaysUnread) {
      (st.admin ||= {}).dirty = [...new Set([...(st.admin.dirty || []), String(g.id)])];
      await save(fresh, st);
      return " Activity tracking couldn't be checked just now; this game is recounted at the next sync.";
    }
    const w = wkOf(g.stage, g.week);
    const prev = st.games[String(g.id)];
    const { note } = ruleFor(st, w);
    if (!prev && !st.wrapped.includes(w)) {
      // a result already decided (forced, disconnected or played) that doesn't count here won't be at the wrap-up either
      const never = notCounted(st, w) || (Boolean(g.forced || g.disconnect || g.final) && unsaid(st, w, judge(d, g, st)));
      return never ? note : " Activity counts it in that week's wrap-up after the advance.";
    }
    if (rankOf(w) < rankOf(st.start)) return "";
    const next = judge(d, g, st);
    // the week isn't over and the force was taken off: it isn't decided yet
    if (!st.wrapped.includes(w) && next.how !== "played" && !(next.how === "disconnect" && g.final)) { delete st.games[String(g.id)]; }
    else st.games[String(g.id)] = next;
    const quiet = unsaid(st, w, prev, st.games[String(g.id)]);
    if (sameRec(prev, st.games[String(g.id)])) return quiet ? note : "";
    // kept up to date for another choice later; no count changed, so nothing is posted or redrawn
    if (quiet) { await save(fresh, st); return note; }
    // neither post may lose the save below
    await say(st.channelId, { content: `✏️ **Updated after /set** · ${weekTitle(d, g.stage, g.week)} · ${st.games[String(g.id)] ? line(d, g, next) : `${label(d.teams.find((t) => t.id === g.away))} @ ${label(d.teams.find((t) => t.id === g.home))}: counted again in this week's wrap-up after the advance`}${note ? `\n-#${note}` : ""}` }, "the /set update");
    await refreshTotals(st, d).catch((e) => console.error("activity totals", (e as Error).message));
    await releaseLive(fresh.id, st, d);
    await save(fresh, st);
    updated = true;
    if (!st.wrapped.includes(w)) return " Activity tracker updated.";
    // after the cycle's end a chart that doesn't go up is left for the syncs to try, like the end's own
    const ended = endedFor(st, d);
    const notes = chartsDrawn(st, ended, await tryCharts(fresh, st, d), null, false);
    if (ended != null) await save(fresh, st).catch((e) => console.error("activity: the end of the cycle's charts weren't noted", slug, (e as Error).message));
    return [" Activity tracker updated.", ...notes.map((n) => `${n}.`)].join(" ");
  }, { unread: " Activity tracking couldn't be checked just now; the change counts at the next sync's wrap-up if that week isn't wrapped up yet." }).catch((e) => {
    console.error("activity after /set", slug, (e as Error).message);
    return " The activity tracker couldn't be updated just now.";
  });
  if (updated) { await payoutPostStep(slug); await bonusNewsStep(slug); }
  return out;
}

/** Saves the season being counted, before the next one starts. False when nothing was counted (tracking began in its offseason):
 *  that isn't a season of its own. */
export function keepSeason(st: ActivityState, d: LeagueData): boolean {
  const last = [...totals(d, st)];
  if (!last.length) return false;
  const year = String(st.season);
  // worked out first: it reads the season's games, which only count while the season isn't in history
  const weeks = weekResults(st, st.season);
  if (weeks.length) st.weekGames = { ...(st.weekGames || {}), [year]: Object.fromEntries(weeks.map((w) => [String(w.week), [w.games, w.spoiled, w.unknown] as [number, number, number]])) };
  // for the No Miss streak only: without it that season's streaks show as unknown
  try {
    const byWeek = seasonWeeks(st, d, st.season);
    if (byWeek) st.historyWeeks = { ...(st.historyWeeks || {}), [year]: byWeek };
  } catch (e) { console.error("activity: the season's weeks weren't kept", year, (e as Error).message); }
  const tags = Object.fromEntries(last.filter(([u]) => u.startsWith("name:")).map(([u]) => [u, seasonAccounts(st, d, st.season, u)]));
  st.historyTags = { ...(st.historyTags || {}), [year]: tags };
  st.historyTeams = { ...(st.historyTeams || {}), [year]: Object.fromEntries(last.map(([u, e]) => [u, [...e.teams]])) };
  st.history = { ...(st.history || {}), [year]: Object.fromEntries(last.map(([u, e]) => [u, [e.p, e.m] as [number, number]])) };
  return true;
}

/** The EA accounts (lowercase) that were the user `key` in season `year`. A plain key is its own account. For a named user, only what
 *  that season itself shows, never who runs a team today (tagOf's fallback for the charts): the accounts saved at the rollover, else
 *  the ones a user change linked to the name, else the one account its games were played on. Empty: it can't be told. */
function seasonAccounts(st: ActivityState, d: LeagueData, year: number, key: string): string[] {
  if (!key.startsWith("name:")) return [key];
  const saved = st.historyTags?.[String(year)]?.[key];
  if (saved) return saved;
  const changes = (st.admin?.changes || []).filter((c) => `name:${c.name.toLowerCase()}` === key && c.year <= year);
  const linked = [...new Set(changes.flatMap((c) => (c.ea ? [c.ea.toLowerCase()] : [])))];
  if (linked.length) return linked;
  if (year !== st.season || st.history?.[String(year)]) return []; // that season's games aren't kept
  const seen = new Set(countedRecs(st).flatMap((r) => Object.entries(r.by)
    .filter(([tid, x]) => personOf(st, d, tid, x.u, r.wk).key === key).map(([, x]) => x.u.toLowerCase())));
  // not the user he replaced, and not the name itself (the stand-in for a team EA showed as a CPU)
  const replaced = new Set(changes.map((c) => (c.before || "").toLowerCase()));
  const accounts = [...seen].filter((u) => u && u !== key.slice(5) && !replaced.has(u));
  return accounts.length === 1 ? accounts : [];
}

// ---------- one season per user, for the payout tracker (Admin -> Activity; src/lib/activityPayouts) ----------

/** tags: the EA accounts (lowercase) this user played that season on (seasonAccounts); empty when it can't be told. */
export type SeasonUser = { key: string; name: string; teams: string[]; tags: string[]; played: number; missed: number };

/** The seasons the bot counted, plus the league's current one, newest first. The sheet's seasons before the bot aren't here. */
export function seasonYears(st: ActivityState, d: LeagueData): number[] {
  return [...new Set([...Object.keys(st.history || {}).map(Number), st.season, d.season.year])].sort((a, b) => b - a);
}

/** The past-seasons sheet's years the tracker didn't count, when the sheet has a column a season. They were paid by hand before the
 *  site tracked payouts, so only a free miss used on one of their old misses is owed there (owedRows). */
export function sheetYears(st: ActivityState, d: LeagueData): number[] {
  const sheet = sheetOf(st);
  if (!sheet || (sheet.count || sheet.seasons.length) !== sheet.seasons.length) return [];
  const counted = new Set(seasonYears(st, d));
  return sheet.seasons.map((_, k) => CYCLE_FIRST_YEAR + k).filter((year) => !counted.has(year));
}

/** A sheet year's users, as seasonUsers gives a counted season's: one per person, their rows added up. */
export function sheetUsers(st: ActivityState, d: LeagueData, year: number): SeasonUser[] {
  if (!sheetYears(st, d).includes(year)) return [];
  const sheet = sheetOf(st)!, k = year - CYCLE_FIRST_YEAR;
  const out = new Map<string, SeasonUser>();
  for (const { key, tags, row } of sheetPeople(st)) {
    const u = out.get(key) ?? { key, name: shown(st, key, row.name), teams: [], tags: [], played: 0, missed: 0 };
    const games = row.games?.[k] ?? sheet.gamesPerSeason, missed = row.misses[k] ?? 0;
    out.set(key, { ...u, teams: [...new Set([...u.teams, row.team].filter(Boolean))], tags: [...new Set([...u.tags, ...tags])], played: u.played + Math.max(0, games - missed), missed: u.missed + missed });
  }
  return [...out.values()];
}

/** Every user with a game counted in `year`, with the same totals as the tracker's messages and charts. Teams are summed per user. */
export function seasonUsers(st: ActivityState, d: LeagueData, year: number): SeasonUser[] {
  const tagsOf = (key: string) => seasonAccounts(st, d, year, key);
  const past = st.history?.[String(year)];
  if (!past) {
    if (year !== st.season) return [];
    return [...totals(d, st)].filter(([key]) => key).map(([key, e]) => ({ key, name: e.name, teams: [...e.teams], tags: tagsOf(key), played: e.p, missed: e.m }));
  }
  // an earlier season: the saved totals. Without saved teams, the ones the user runs now.
  const curWk = wkOf(d.season.stage, d.season.week);
  const teamsNow = (key: string) => d.teams.filter((t) => userRunTeam(st, d, t) && personOf(st, d, t.id, t.user || "", curWk).key === key).map((t) => t.abbr);
  return Object.entries(past).filter(([key]) => key).map(([key, [played, missed]]) => ({
    key, name: shown(st, key, nameOfKey(st, key)), teams: st.historyTeams?.[String(year)]?.[key] || teamsNow(key), tags: tagsOf(key), played, missed,
  }));
}

/** Sets or (tag null) takes off a user's "now plays as" mark for a season. `keys`: every name and account of theirs, the row's own
 *  first. A mark already on one of the others moves with it. Changes `st` in place. */
export function markPlaysAs(st: ActivityState, year: number, keys: string[], tag: string | null): void {
  const all = { ...(st.stillHere || {}) };
  const marks = { ...all[String(year)] };
  const marked = keys.filter((k) => Object.prototype.hasOwnProperty.call(marks, k));
  for (const k of marked) delete marks[k];
  if (tag) for (const k of new Set([keys[0], ...marked])) marks[k] = tag;
  if (Object.keys(marks).length) all[String(year)] = marks;
  else delete all[String(year)];
  if (Object.keys(all).length) st.stillHere = all;
  else delete st.stillHere;
}

/** Sets or takes off the "Left the league" mark for a season. Changes `st` in place. */
export function markLeftLeague(st: ActivityState, year: number, keys: string[], on: boolean): void {
  const all = { ...(st.leftLeague || {}) };
  const rest = (all[String(year)] || []).filter((k) => !keys.includes(k));
  const next = on ? [...rest, keys[0]] : rest;
  if (next.length) all[String(year)] = next;
  else delete all[String(year)];
  if (Object.keys(all).length) st.leftLeague = all;
  else delete st.leftLeague;
}

/** This season's weeks with user games whose wrap-up (where misses are counted) hasn't run yet. */
export function unwrappedWeeks(st: ActivityState, d: LeagueData): string[] {
  if (st.season !== d.season.year) return [];
  const cur = rankOf(wkOf(d.season.stage, d.season.week)), start = rankOf(st.start);
  const due = d.games.filter((g) => g.stage === 1 && g.home && g.away && rankOf(wkOf(g.stage, g.week)) >= start && rankOf(wkOf(g.stage, g.week)) <= cur && countedTeams(st, d, g).length)
    .map((g) => wkOf(g.stage, g.week));
  return [...new Set([...due, ...Object.values(st.games).map((r) => r.wk)])].filter((w) => !st.wrapped.includes(w));
}

// ---------- week by week, for the No Miss streak bonus (src/lib/activityPayouts/streak.ts) ----------

const weekBit = (week: number) => 1 << week;
const weekCount = (bits: number) => bits.toString(2).split("1").length - 1;

/** Each team's bye weeks in this season's schedule (bits). A team without a whole schedule (a game in all but one week) is left out. */
function byesOf(d: LeagueData): Record<string, number> {
  const out: Record<string, number> = {};
  for (const t of d.teams) {
    let plays = 0;
    for (const g of d.games) if (g.stage === 1 && g.week >= 0 && g.week <= REG_SEASON_LAST_WEEK && (g.home === t.id || g.away === t.id)) plays |= weekBit(g.week);
    if (weekCount(plays) === REG_SEASON_LAST_WEEK) out[String(t.id)] = (weekBit(REG_SEASON_LAST_WEEK + 1) - 1) & ~plays;
  }
  return out;
}

/** Keeps the season's byes while its schedule is still the league's. Changes `st.byes` only. */
export function noteByes(st: ActivityState, d: LeagueData): void {
  if (d.season.year !== st.season) return;
  const known = byesOf(d);
  if (Object.keys(known).length) st.byes = { year: st.season, teams: { ...(st.byes?.year === st.season ? st.byes.teams : {}), ...known } };
}

/** A season's regular season weeks as bits (bit 0 = Week 1). counted: the weeks wrapped up. users: per person (the same keys as
 *  seasonUsers) → [the weeks covered: a game counted for them, or nothing to count for a team they ran (its bye, a side an admin
 *  set to "doesn't count"); 1 when one of their teams' byes couldn't be told]. */
export type SeasonWeeks = { counted: number; users: Record<string, [number, 0 | 1]> };

/** null: that season's weeks weren't kept (it closed before they were). */
export function seasonWeeks(st: ActivityState, d: LeagueData, year: number): SeasonWeeks | null {
  if (st.history?.[String(year)] || year !== st.season) return st.historyWeeks?.[String(year)] ?? null;
  const byes = { ...(st.byes?.year === year ? st.byes.teams : {}), ...(d.season.year === year ? byesOf(d) : {}) };
  let counted = 0;
  for (const wk of st.wrapped) {
    const [stage, week] = wk.split(":").map(Number);
    if (isRegular(stage, week)) counted |= weekBit(week);
  }
  const people = new Map<string, { covered: number; teams: Set<string> }>();
  for (const r of countedRecs(st)) {
    const week = regWeek(r.wk);
    for (const [tid, x] of Object.entries(r.by)) {
      const { key } = personOf(st, d, tid, x.u, r.wk);
      const p = people.get(key) || { covered: 0, teams: new Set<string>() };
      if (isRegular(1, week)) p.covered |= weekBit(week);
      p.teams.add(tid);
      people.set(key, p);
    }
  }
  const excused: Record<string, number> = {};
  for (const f of st.admin?.fixes || []) {
    const week = f.year === year && f.s === "none" ? regWeek(st.games[f.game]?.wk ?? "") : -1;
    const t = d.teams.find((x) => x.abbr === f.team);
    if (t && isRegular(1, week)) excused[String(t.id)] = (excused[String(t.id)] || 0) | weekBit(week);
  }
  return {
    counted,
    users: Object.fromEntries([...people].map(([key, p]) => {
      let covered = p.covered, unsure: 0 | 1 = 0;
      for (const tid of p.teams) {
        covered |= (byes[tid] ?? 0) | (excused[tid] ?? 0);
        if (byes[tid] === undefined) unsure = 1;
      }
      return [key, [covered, unsure] as [number, 0 | 1]];
    })),
  };
}

/** The past-seasons sheet's rows under the same person keys as the charts (cycleRows). */
export function sheetPeople(st: ActivityState): { key: string; tags: string[]; row: SheetRow }[] {
  return (sheetOf(st)?.rows || []).map((row) => ({ key: row.ea ? keyOfEa(st, row.ea) : `name:${row.name.toLowerCase()}`, tags: row.ea ? [row.ea.toLowerCase()] : [], row }));
}

/** For tests. */
export const _test = { judge, line, countedTeams, totalsEmbed, seasonRows, cycleRows, totals, personOf, noteOwners, recountNote, applyBackfill, runActivity };

/** An admin edit's write: what it says once saved, or why nothing changed. */
export type Written = { res: string } | { error: string };

/** A commissioner's edit from the site (Admin → Activity, activityAdmin.ts): under the activity lock, applies
 *  `edit` to the saved state, logs it, posts a note in #activity-tracker-week, then recounts and redraws. */
export async function activityAdminRun(slug: string, by: string, edit: (st: ActivityState, d: LeagueData) => string | { error: string },
  note: (res: string) => string = (res) => `🛠️ **${by}** (site admin): ${res}`,
  /** Wraps the edit and its save, for one that needs a lock or a read first: `write` makes them. */
  around: (lg: LinkedLeague, write: () => Promise<Written>) => Promise<Written> = (_lg, write) => write(),
  /** playoffs: the edit changes how playoff games count, saved with it. */
  o: { playoffs?: PlayoffChoice } = {}): Promise<{ ok: boolean; text: string; saved?: true }> {
  const lg0 = await leagueBySlug(slug);
  if (!lg0 || !readActivity(lg0)) return { ok: false, text: "Activity tracking isn't set up for this league yet: an admin runs /activitychannels in its Discord first." };
  const result = await withLeagueLock<{ ok: boolean; text: string; saved?: true }>(lg0.id, "activity", { ok: false, text: BUSY }, async () => {
    const lg = await leagueBySlug(slug);
    const st = lg ? readActivity(lg) : null;
    forgetLeagueData(slug);
    const d = await getLeagueData(slug);
    if (!lg || !st || !d) return { ok: false, text: "No league data yet." };
    st.admin ||= {};
    const admin = st.admin;
    const written = await around(lg, async () => {
      const res = edit(st, d);
      if (typeof res !== "string") return res;
      admin.log = [{ at: new Date().toISOString(), by, text: res }, ...(admin.log || [])].slice(0, 100);
      // saved before anything is posted: the note and the recount only follow an edit that's really in
      const choice = o.playoffs;
      const also = choice && ((s: Record<string, unknown>) => setPlayoffChoice(s, choice));
      // in the same write: a redraw that fails now is done by a later run
      if (choice) st.redrawDue = true;
      try { await save(lg, st, also); }
      catch (e) {
        console.error("activity admin edit", slug, (e as Error).message);
        return { error: "Couldn't save that. Nothing was changed. Try again." };
      }
      return { res };
    });
    if ("error" in written) return { ok: false, text: written.error };
    const { res } = written;
    if (st.channelId) await say(st.channelId, { content: note(res) }, "the site admin note");
    if (o.playoffs) await showPlayoffTopic(st);
    try { return { ok: true, saved: true as const, text: `${res} ${await runActivity(lg, st, d, true)}` }; }
    catch (e) {
      console.error("activity: the recount after an admin edit failed", slug, (e as Error).message);
      return { ok: false, saved: true as const, text: `${res} That edit is saved, but the tracker couldn't be updated: ${(e as Error).message}` };
    }
  }, { unread: { ok: false, text: LOCK_UNREAD } }).catch((e) => ({ ok: false, text: `Activity failed: ${(e as Error).message}` }));
  if (result.ok) { await payoutPostStep(slug); await bonusNewsStep(slug); }
  return result;
}

/** After the playoff choice changes: the season channel's topic. Never throws. */
async function showPlayoffTopic(st: ActivityState): Promise<void> {
  if (!st.seasonChannelId) return;
  // Discord allows two topic changes in 10 minutes and asks for minutes after that: not waited for (/activitychannels sets it too)
  try {
    const r = await dc("PATCH", `/channels/${st.seasonChannelId}`, { topic: seasonTopic(st.playoffRule ?? "all") }, undefined, { maxWaitMs: 2_000 });
    if (!r.ok) console.error(`activity: the season channel's topic wasn't changed (Discord ${r.status})`);
  } catch (e) { console.error("activity: the season channel's topic wasn't changed", (e as Error).message); }
}

/** Read-only helpers for the admin page. */
export const activityView = { judge, personOf, wkOf, regWeek, sheetOf, countedTeams, earlierUser, ownerOf, cycleRows, tagOf, ruleFor, countsSide };
