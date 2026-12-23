// Full league pull from EA, ported from ncl-sync/ea/sync.mjs.
// Returns every export as { "<name>.json": data } so the caller can bundle it.

import {
  type BlazeSession, type EaToken, exportCall, leagueHub, refreshToken,
} from "../src/lib/ea/client";
import { eaPhase } from "../src/lib/league/phase";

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
/** The longest one league's pull may take. The job has 120 minutes for every league, so a league EA keeps failing
 *  must give up and let the others run. */
export const LEAGUE_BUDGET_MS = 20 * 60_000;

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

/** Stops at the first call that fails for good (or when the league's time is up): the pull would be thrown away anyway. */
export async function fullPull(
  tokIn: EaToken, s: BlazeSession, leagueId: number, hub: Hub, log: (s: string) => void, budgetMs = LEAGUE_BUDGET_MS,
): Promise<{ files: Record<string, unknown>; fails: string[]; token: EaToken }> {
  let tok = tokIn;
  const files: Record<string, unknown> = { "league-hub.json": hub };
  const fails: string[] = [];
  const deadline = Date.now() + budgetMs;
  const failed = () => ({ files, fails, token: tok });
  /** One export into files[file]. False: it failed, and why is in `fails`. */
  const get = async (what: string, file: string, type: string, body: Record<string, unknown>, tries?: number) => {
    if (Date.now() >= deadline) { fails.push(`${what}: this league's ${budgetMs / 60_000} minutes were up`); return false; }
    const r = await exportCall(tok, s, type, body, tries, { deadline });
    if (r.ok) files[file] = r.data; else fails.push(`${what}: ${r.error}`);
    return r.ok;
  };

  for (const [name, type] of [["teams", "CareerMode_GetLeagueTeamsExport"], ["standings", "CareerMode_GetStandingsExport"]]) {
    if (!await get(name, `${name}.json`, type, { leagueId })) return failed();
  }

  const teams = hub.teamIdInfoList || [];
  for (let idx = 0; idx < teams.length; idx++) {
    tok = await refreshToken(tok);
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
    tok = await refreshToken(tok);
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
