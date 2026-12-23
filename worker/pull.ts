// Full league pull from EA, ported from ncl-sync/ea/sync.mjs.
// Returns every export as { "<name>.json": data } so the caller can bundle it.

import {
  type BlazeSession, type EaToken, exportCall, leagueHub, refreshToken,
} from "../src/lib/ea/client";
import { eaPhase } from "../src/lib/league/phase";
import { LEAGUE_BUDGET_MS } from "./run";

const STATS: [string, string][] = [
  ["passing", "CareerMode_GetWeeklyPassingStatsExport"],
  ["rushing", "CareerMode_GetWeeklyRushingStatsExport"],
  ["receiving", "CareerMode_GetWeeklyReceivingStatsExport"],
  ["defense", "CareerMode_GetWeeklyDefensiveStatsExport"],
  ["teamstats", "CareerMode_GetWeeklyTeamStatsExport"],
  ["kicking", "CareerMode_GetWeeklyKickingStatsExport"],
  ["punting", "CareerMode_GetWeeklyPuntingStatsExport"],
];

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Hub = any;

/** The league's position: changes on an advance and as games of the current week get played. */
export function leagueKey(hub: Hub) {
  const si = hub.careerHubInfo.seasonInfo;
  const weeks = hub.availableWeekInfoList || [];
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const played = weeks.reduce((a: number, w: any) => a + (w.gamesPlayedCount || 0), 0);
  const ph = eaPhase(si, weeks);
  return {
    key: `${si.calendarYear}|${si.seasonWeekType}|${si.seasonWeek}|${played}`,
    // EA's raw type/week are in the label so new offseason steps can be named later.
    label: `${si.calendarYear}, ${ph.title} (${played} games played; EA type ${si.seasonWeekType}, week ${si.seasonWeek})`,
  };
}

export async function getHub(tok: EaToken, s: BlazeSession, leagueId: number): Promise<Hub> {
  return leagueHub(tok, s, leagueId);
}

/** Stops at the first call that fails for good (or when the league's time is up): the pull would be thrown away anyway.
 *  `renewal`: the sign-in's renewal failed partway (EA's answer or ours, after refreshToken's own retries), so the caller
 *  can treat it like a failed sign-in rather than a crash. */
export async function fullPull(
  tokIn: EaToken, s: BlazeSession, leagueId: number, hub: Hub, log: (s: string) => void, budgetMs = LEAGUE_BUDGET_MS,
  renew: (t: EaToken) => Promise<EaToken> = refreshToken,
): Promise<{ files: Record<string, unknown>; fails: string[]; token: EaToken; renewal?: unknown }> {
  let tok = tokIn;
  const files: Record<string, unknown> = { "league-hub.json": hub };
  const fails: string[] = [];
  const deadline = Date.now() + budgetMs;
  let renewal: unknown;
  const failed = () => ({ files, fails, token: tok, ...(renewal !== undefined ? { renewal } : {}) });
  /** The sign-in kept fresh between calls. False: its renewal failed (in `renewal` and `fails`). */
  const fresh = async () => {
    try { tok = await renew(tok); return true; } catch (e) {
      renewal = e;
      fails.push("the EA sign-in couldn't be renewed");
      return false;
    }
  };
  /** One export into files[file]. False: it failed, and why is in `fails`. */
  const get = async (what: string, file: string, type: string, body: Record<string, unknown>, tries?: number) => {
    if (Date.now() >= deadline) { fails.push(`${what}: this league's time was up`); return false; }
    const r = await exportCall(tok, s, type, body, tries, { deadline });
    if (r.ok) files[file] = r.data; else fails.push(`${what}: ${r.error}`);
    return r.ok;
  };

  for (const [name, type] of [["teams", "CareerMode_GetLeagueTeamsExport"], ["standings", "CareerMode_GetStandingsExport"]]) {
    if (!await get(name, `${name}.json`, type, { leagueId })) return failed();
  }

  const teams = hub.teamIdInfoList || [];
  for (let idx = 0; idx < teams.length; idx++) {
    if (!await fresh()) return failed();
    if (!await get(`roster ${teams[idx].teamId}`, `rosters/${teams[idx].teamId}.json`, "CareerMode_GetTeamRostersExport",
      { leagueId, listIndex: idx, returnFreeAgents: false, teamId: teams[idx].teamId }, 8)) return failed();
    await sleep(400);
  }
  if (!await get("free agents", "rosters/freeagents.json", "CareerMode_GetTeamRostersExport", { leagueId, listIndex: -1, returnFreeAgents: true, teamId: 0 }, 8)) return failed();

  let weekCalls = 0;
  for (const w of hub.availableWeekInfoList || []) {
    if (w.stageIndex > 1 || !w.gameTotalCount) continue;
    const body = { leagueId, stageIndex: w.stageIndex, weekIndex: w.weekIndex };
    const tag = `s${w.stageIndex}w${w.weekIndex}`;
    if (!await fresh()) return failed();
    if (!await get(`${w.weekTitle} schedule`, `weeks/${tag}/schedule.json`, "CareerMode_GetWeeklySchedulesExport", body)) return failed();
    weekCalls++;
    if (!w.gamesPlayedCount) continue;
    for (const [name, type] of STATS) {
      if (!await get(`${w.weekTitle} ${name}`, `weeks/${tag}/${name}.json`, type, body)) return failed();
      weekCalls++;
      await sleep(200);
    }
  }

  const si = hub.careerHubInfo.seasonInfo;
  const ph = eaPhase(si, hub.availableWeekInfoList || []);
  files["meta.json"] = {
    leagueId, key: leagueKey(hub).key, seasonInfo: si, currentWeekTitle: ph.title,
    currentStage: ph.stage, weeks: hub.availableWeekInfoList || [], pulledAt: new Date().toISOString(),
  };
  log(`- Pulled teams, standings, ${teams.length} rosters + free agents, and ${weekCalls} schedule/stat pages.`);
  return { files, fails, token: tok };
}
