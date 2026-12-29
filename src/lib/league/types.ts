import type { PropCalibration } from "./propCal";
// The per-league data file the sync worker builds from each EA pull
// (league-data/<slug>/data.json.gz) and the league pages read.
// Money is in whole dollars. Ids are EA's.

export const DATA_VERSION = 1;

import type { PrevSeason } from "./prevSeason";

export type Week = { stage: number; week: number; title: string; games: number; played: number };

export type Team = {
  id: number;
  abbr: string;
  city: string;
  name: string;          // "Packers"
  primary: string;       // "#203731"
  secondary: string;
  division: string;      // "NFC North"
  conference: string;    // "NFC"
  user: string;          // PSN/Xbox name of the person running the team, "" for CPU
  ovr: number;
  /** `fromContracts`: EA sent no standings row, so these are worked out from the roster's contracts (no dead money);
   *  room 0 then means the league's cap isn't known either (format.ts capUnknown). */
  cap: { room: number; spent: number; available: number; fromContracts?: boolean };
  rec: {
    w: number; l: number; t: number; pct: number;
    divW: number; divL: number; divT: number;
    confW: number; confL: number; confT: number;
    homeW: number; homeL: number; homeT: number;
    awayW: number; awayL: number; awayT: number;
    pf: number; pa: number;
    streak: number;      // +3 = won 3, -2 = lost 2
    seed: number;        // EA's own playoff seed (0 = none)
    rank: number;        // EA power rank
  };
  ranks: { offYds: number; defYds: number; offPass: number; offRush: number; defPass: number; defRush: number };
};

export type Contract = {
  length: number;
  yearsLeft: number;
  salary: number;        // total base salary over the deal
  bonus: number;         // total signing bonus
  capHit: number;        // this season
  releasePenalty: number;
  releaseSavings: number;
};

export type Player = {
  id: number;
  team: number;          // 0 = free agent
  first: string;
  last: string;
  pos: string;
  age: number;
  ovr: number;
  dev: 0 | 1 | 2 | 3;    // Normal, Star, Superstar, X-Factor
  jersey: number;
  yearsPro: number;
  college: string;
  height: number;        // inches
  weight: number;
  /** year: the draft class (season − years pro, see draftClassYears in build.ts). ea: EA's own rookieYear,
   *  which runs 0–2 years late but is what the cap formulas were fitted to (cap.ts). */
  draft: { round: number; pick: number; year: number; ea?: number };
  ps: boolean;           // practice squad
  ir: boolean;
  injury: number;        // weeks out, 0 = healthy
  contract: Contract;
  abilities: { title: string; tier: string }[];
  // Added 2026-10-28 (older builds lack them until the next sync / rebuild):
  ratings?: number[];    // in RATING_KEYS order (ratings.ts)
  traits?: number[];     // in LeagueData.traitKeys order; true/false as 1/0 (added 2026-11-17)
  slots?: { ovr: number; locked: boolean; title: string; tier: string }[]; // ability slots; ovr 0 = X-Factor slot
  desired?: { salary: number; bonus: number; length: number }; // Madden's in-game ask (added 2026-10-28)
  gone?: boolean;        // no longer in the league (kept so old stat lines keep a name)
  archived?: boolean;    // only known from a past season's stats (seasonStats.ts): no player page
  born?: string;         // "YYYY-MM-DD" from EA (added 2026-11-12; used to match real-player headshots)
  // EA's portrait for the player (added 2026-11-13). game: which EA ratings-site folder has the
  // picture (27 for real players; generated draft-class faces only exist under 26). Set by the worker.
  portrait?: { id: number; game?: number };
  block?: boolean;       // on Madden's in-game trade block (EA roster flag; see LeagueData.blockKey)
  nick?: string;         // nickname set by the team's manager; not in data.json, applied at read time (nicknameStore.ts)
  /** A restructure seen in the transaction log for his current deal; set at load time (history.ts). */
  restructure?: Restructure;
  /** Year-by-year cap hits read off Madden's own cap screens for this player's deal (screens.ts); set at load time. */
  screen?: ScreenDeal;
  /** What the league's own transaction log saw when his current deal was signed as an extension (history.ts); set at load time. */
  extension?: ExtensionInfo;
};

/** An extension seen in the log: k = seasons of the old deal that were still to run (kept inside the new deal), first = its cap hit in the signing season. */
export type ExtensionInfo = { k: number; first?: number };

/**
 * A recorded cap screen matched to a player. hits are cap hits from `year` on (one per season, zero when
 * not under contract; a positive hit after the deal's end is void-year bonus). deal is the contract as
 * recorded. on: "now" = it describes his current deal, "before" = the deal before his logged restructure.
 */
export type ScreenDeal = {
  year: number;
  hits: number[];
  deal: { length: number; yearsLeft: number; salary: number; bonus: number; penalty?: number };
  on: "now" | "before";
};

/** A restructure: the deal before (as of capYear `fromYear`), and the season it took effect. */
export type Restructure = { before: Contract; fromYear: number; year: number };

export type Game = {
  id: number;            // scheduleId
  stage: number;         // 0 preseason, 1 regular season + playoffs
  week: number;
  home: number;
  away: number;
  hs: number;
  as: number;
  final: boolean;
  simmed: boolean | null; // null = unknown
  eaSimmed?: boolean | null; // what EA said, kept when a /set force overlays simmed (simSeen.ts eaSimmedOf)
  hadUser?: { home: boolean; away: boolean }; // each side had a user when a sync first saw it played (build.ts recordGameUsers)
  gotw: boolean;
  disconnect?: boolean; // /set disconnect: both users get a game played (activity), bets void, result as EA reports it
  disconnectWinner?: number; // /set disconnect winner (Nick, 2026-11-22): team id the admins set to win in game; tracking/channel name only
  forced?: { kind: "win" | "loss" | "sim"; team?: number; activity?: number | number[] }; // activity: team id(s) credited with a game played // an admin's /set (overlaid at load; simmed is true too)
};

/** A final with both teams. A slot still waiting for a team (a 1 seed's bye) was never played, though data saved
 *  before 2026-12-28 can call it final. */
export const realFinal = (g: Pick<Game, "final" | "home" | "away">): boolean => Boolean(g.final && g.home && g.away);

// One player's line in one game. Only the fields a line actually has are present.
export type StatLine = {
  g: number; p: number; t: number;
  pa?: number; pc?: number; py?: number; ptd?: number; pint?: number; plng?: number; psk?: number;
  ra?: number; ry?: number; rtd?: number; rlng?: number; rfum?: number; rbt?: number;
  rc?: number; rcy?: number; rctd?: number; rclng?: number; rcdrop?: number; rcyac?: number;
  tk?: number; sk?: number; int?: number; ff?: number; fr?: number; dtd?: number; pd?: number; sfty?: number;
  fga?: number; fgm?: number; fglng?: number; xpa?: number; xpm?: number;
  pnt?: number; pnty?: number; pntnet?: number; pnt20?: number; pntlng?: number;
  pnttb?: number; pntblk?: number; // touchbacks, blocked punts (absent in lines saved before these were kept)
};

export type TeamGame = {
  g: number; t: number;
  yds: number; passYds: number; rushYds: number; firstDowns: number;
  third: [number, number]; fourth: [number, number]; redZone: [number, number];
  turnovers: number; takeaways: number; sacks: number; penalties: number; penaltyYds: number;
};

export type LeagueData = {
  version: number;
  builtAt: string;
  pulledAt: string;
  /** stage: 0 preseason, 1 regular season + playoffs, 2 offseason (see league/phase.ts) */
  season: {
    year: number; stage: number; week: number; title: string; secsSinceAdvance: number | null;
    /** The season EA's contracts and team caps describe. Madden rolls contracts over to next
     *  season early in the offseason (years left drop, cap hits become next season's) while
     *  the calendar year stays put; then this is year + 1. Missing = year. (2026-11-16) */
    capYear?: number;
  };
  weeks: Week[];
  teams: Team[];
  players: Player[];
  games: Game[];
  lines: StatLine[];
  teamGames: TeamGame[];
  /** Madden's own commissioners (EA league hub: owner and admins), refreshed on every sync. */
  admins?: { user: string; team: string; level: "owner" | "admin" }[];
  /** Coming seasons' league caps Madden has already set (added on load, see KNOWN_LEAGUE_CAPS). */
  knownCaps?: Record<number, number>;
  /** The league's logged extensions and how far they sit from the contract-ask model (recommend.ts); added on load. */
  askCal?: AskCalibration;
  /** Player-prop price calibration from settled lines (propCal.ts, leagues.settings.propCalibration). */
  propCal?: PropCalibration | null;
  /** Madden's award winners for this season, entered by a commissioner (Admin page): market key →
   *  player id (team id for award-coy). Added on load from leagues.settings.awards[year]. */
  awardResults?: Record<string, string>;
  /** Set on load when the settings couldn't be read: which games are forced or disconnected right now isn't known. Pages
   *  still show the data (with the last flags read, if any were kept); nothing may bet, settle, pay or count activity on it
   *  (load.ts leagueOverlays). */
  overlaysUnread?: boolean;
  /** EA's player trait fields (clutchTrait, qBStyleTrait, …) in the order Player.traits stores them. */
  traitKeys?: string[];
  /** The EA roster field that says a player is on the trade block, when EA sends one (added 2026-11-18). */
  blockKey?: string;
  /** Stat lines whose team didn't play in that game, put back on load (lineTeams.ts). */
  lineTeamFix?: { fixed: number; unresolved: number };
  /** Last season's per-game numbers per player (prevSeason.ts): kept by the worker when the year changes,
   *  or attached at load time from prev-seasons/ for leagues that rolled over before that. Early-season props use it. */
  prevSeason?: PrevSeason;
  /** Season win-total lines (markets.ts): season year → team id → line. Set once by the sync and carried over. */
  winLines?: Record<string, Record<string, number>>;
  /** /suspendbet (Nick, 2026-12-08): stage-1 week index → player ids suspended that week (overlaid at load
   *  from leagues.settings.suspensions[year]). They're left out of that week's player props. */
  suspended?: Record<string, number[]>;
  /** A past season (load.ts getPastSeason) whose player stats only cover part of it: why. */
  partialStats?: string;
};

export const DEV_LABEL = ["Normal", "Star", "Superstar", "X-Factor"] as const;

/** One in-game extension/re-signing from the transaction log, new money only (recommend.ts loggedExtensions). */
export type LoggedExtension = {
  id: number; n: string; pos: string; t: number; age: number; ovr: number; dev: number;
  len: number; apy: number; bs: number; year: number; when: string;
};
/** A league's adjustment to the contract-ask model from its own extensions (recommend.ts askCalibration). */
export type AskCalibration = {
  n: number;                       // extensions behind it
  overall: number;                 // log multiplier, shrunk toward 0 while n is small
  groups: Record<string, number>;  // extra log multiplier per position group, shrunk the same way
  bonusShare: number;              // median bonus share of the league's extensions (0.47 with fewer than 6)
  exts: LoggedExtension[];         // newest first (for "recent extensions" comps)
};
