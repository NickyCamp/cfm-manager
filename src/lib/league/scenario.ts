// The playoff calculator's scenario (Nick, 2026-12-26): the little bit of a league it needs, the picks on top of it, and
// the picks' URL code. Runs in the browser and on the server (the scenario picture), so it imports only the standings
// logic. Nothing is stored: a scenario is its link.

import { playoffPicture, REG_WEEKS, type PickedGame, type Picture, type PictureInput } from "./playoffs";
import { BRACKET_SLOTS, type BracketPicks } from "./scenarioBracket";
import type { StatLine, Team } from "./types";

export type ScTeam = Pick<Team, "id" | "abbr" | "city" | "name" | "conference" | "division" | "primary" | "secondary">;
/** A game: w week (0-based), h/a team ids, f final, hs/as score, ht/at touchdowns (tiebreakers), p the home side's chance. */
export type ScGame = { id: number; w: number; h: number; a: number; f?: 1; hs?: number; as?: number; ht?: number; at?: number; p?: number };
export type ScData = {
  year: number;
  teams: ScTeam[];
  games: ScGame[];     // regular season, by week then id
  playoff: ScGame[];   // weeks 18 on, only games whose teams are set
};

/** A picked game: the away side wins, the home side wins, or a tie. */
export type Pick3 = "a" | "h" | "t";
export type Picks = Record<number, Pick3>;

const HOME_RESULT: Record<Pick3, number> = { h: 1, t: 0.5, a: 0 };

/** The league as the standings code reads it, with the picks as results. Played games keep their real result. */
export function toLeague(data: ScData, picks: Picks = {}): PictureInput {
  const lines: StatLine[] = [];
  for (const g of data.games) {
    if (g.ht) lines.push({ g: g.id, p: 0, t: g.h, rtd: g.ht });
    if (g.at) lines.push({ g: g.id, p: 0, t: g.a, rtd: g.at });
  }
  const games: PickedGame[] = data.games.map((g) => {
    const base = { id: g.id, stage: 1, week: g.w, home: g.h, away: g.a, hs: g.hs ?? 0, as: g.as ?? 0, final: Boolean(g.f), simmed: null, gotw: false };
    const pick = g.f ? undefined : picks[g.id];
    return pick ? { ...base, final: true, picked: HOME_RESULT[pick] } : base;
  });
  // the standings code reads only the teams' ids, names, conference and division
  return { teams: data.teams as Team[], games, lines };
}

export function scenarioPicture(data: ScData, picks: Picks = {}): Picture {
  return playoffPicture(toLeague(data, picks));
}

/** Games still to be played in the regular season, in order. */
export const openGames = (data: ScData) => data.games.filter((g) => !g.f);

/** Regular season over: every game played. */
export const regularDone = (data: ScData) => data.games.length > 0 && data.games.every((g) => g.f);

/** The Super Bowl has been played: there is nothing left to pick. */
export const seasonOver = (data: ScData) => data.playoff.some((g) => g.w === 22 && g.f);

/** The scenario's picture: the page's link preview and its download. `version` changes with the data (and the drawing),
 *  so a cached copy is never shown for a newer sync. */
export const scenarioImagePath = (slug: string, code: string, version: string) =>
  `/api/discord/scenario?l=${encodeURIComponent(slug)}&s=${encodeURIComponent(code)}&v=${version}`;

const SCENARIO_RENDER = "1"; // bump when the picture's drawing changes
export const scenarioVersion = (d: { builtAt: string; pulledAt: string }) => hashText(`${SCENARIO_RENDER}|${d.pulledAt}|${d.builtAt}`).toString(36);

// ---------------------------------------------------------------- the link
//
// s=1.<year>.<from>.<check>.<picks>[.<bracket>]
// from: the first week that still had a game to play when the link was made (18: none). picks: one character for every
// regular-season game from that week on ("a", "h", "t" or "-"), so games played since then keep their places.
// check: a short hash of those games' matchups, so a changed schedule or another league's link is ignored.
// bracket: one character per bracket slot (scenarioBracket.ts), the winner's place among the league's team ids.

export function hashText(text: string) {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193);
  return h >>> 0;
}

const gamesFrom = (data: ScData, from: number) => data.games.filter((g) => g.w >= from);
export const scheduleCheck = (data: ScData, from: number) =>
  hashText(`${data.year}|${gamesFrom(data, from).map((g) => `${g.id},${g.h},${g.a}`).join(";")}`).toString(36);

const firstOpenWeek = (data: ScData) => Math.min(REG_WEEKS, ...openGames(data).map((g) => g.w));
const trimmed = (s: string) => s.replace(/-+$/, "");
const TEAM_CHARS = "0123456789abcdefghijklmnopqrstuv";
const teamOrder = (data: ScData) => data.teams.map((t) => t.id).sort((a, b) => a - b).slice(0, TEAM_CHARS.length);

/** The scenario's code for the URL; "" when nothing is picked. */
export function encodeScenario(data: ScData, picks: Picks, bracketPicks: BracketPicks = {}): string {
  const from = firstOpenWeek(data);
  const games = trimmed(gamesFrom(data, from).map((g) => (!g.f && picks[g.id]) || "-").join(""));
  const ids = teamOrder(data);
  const rounds = trimmed(Array.from({ length: BRACKET_SLOTS }, (_, i) => TEAM_CHARS[ids.indexOf(bracketPicks[i])] ?? "-").join(""));
  if (!games && !rounds) return "";
  return `1.${data.year}.${from}.${scheduleCheck(data, from)}.${games || "-"}${rounds ? `.${rounds}` : ""}`;
}

export type Decoded =
  | { ok: false }
  // played: picked games that have been played since (their real result counts)
  | { ok: true; picks: Picks; bracket: BracketPicks; played: number };

export function decodeScenario(data: ScData, code: string): Decoded {
  if (code.length > 400) return { ok: false };
  const [ver, year, fromText, check, games, rounds, ...extra] = code.split(".");
  const from = Number(fromText);
  if (ver !== "1" || extra.length || Number(year) !== data.year || !/^\d{1,2}$/.test(fromText ?? "") || from > REG_WEEKS) return { ok: false };
  if (check !== scheduleCheck(data, from)) return { ok: false };
  const list = gamesFrom(data, from);
  if (!games || !/^[aht-]+$/.test(games) || games.length > Math.max(1, list.length)) return { ok: false };
  if (rounds !== undefined && (!/^[0-9a-v-]+$/.test(rounds) || rounds.length > BRACKET_SLOTS)) return { ok: false };
  const ids = teamOrder(data), bracketPicks: BracketPicks = {};
  for (let i = 0; i < (rounds ?? "").length; i++) {
    if (rounds[i] === "-") continue;
    const id = ids[TEAM_CHARS.indexOf(rounds[i])];
    if (!id) return { ok: false };
    bracketPicks[i] = id;
  }
  const picks: Picks = {};
  let played = 0;
  for (let i = 0; i < games.length && i < list.length; i++) {
    if (games[i] === "-") continue;
    if (list[i].f) played++;
    else picks[list[i].id] = games[i] as Pick3;
  }
  return { ok: true, picks, bracket: bracketPicks, played };
}
