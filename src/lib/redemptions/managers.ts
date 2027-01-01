// Reads who runs each team right now and which Discord account is theirs (status.ts currentManagers). Reads only; throws when anything
// can't be read, so a failure never reads as "nobody" or "not linked".
import type { ActivityState } from "@/lib/discord/activity";
import type { Member } from "@/lib/activityPayouts/rules";
import type { LeagueData, Team } from "@/lib/league/types";
import { currentManagers, type Manager } from "./status";
import { seasonOk, type SeasonNow } from "./wheel";

export type ManagerDeps = {
  settings(slug: string): Promise<Record<string, unknown>>;
  data(slug: string): Promise<LeagueData | null>;
  members(leagueId: string): Promise<Member[]>;
};

const realDeps: ManagerDeps = {
  settings: async (slug) => {
    const lg = await (await import("@/lib/discord/links")).leagueBySlugStrict(slug);
    if (!lg) throw new Error("the league wasn't found");
    return lg.settings || {};
  },
  data: async (slug) => (await import("@/lib/league/load")).getLeagueData(slug),
  // the activity payout's own list: every member's connected EA names and linked Discord account
  members: async (leagueId) => (await import("@/lib/activityPayouts/api")).realDeps.members(leagueId),
};

/** For work that tags people: the league data as storage has it now, never an old copy kept through an outage. */
export const liveManagerDeps: ManagerDeps = { ...realDeps, data: async (slug) => (await import("@/lib/league/load")).confirmedLeagueData(slug) };

/** `teams`: the league data's, for matching the server's team roles. */
export type People = { managers: Manager[]; teams: Team[]; season: SeasonNow | null };

export async function loadManagers(leagueId: string, slug: string, deps: ManagerDeps = realDeps): Promise<People> {
  const why = (what: string) => (e: Error) => { throw new Error(`couldn't read ${what}: ${e.message}`); };
  const [settings, data, members] = await Promise.all([
    deps.settings(slug).catch(why("the league")),
    deps.data(slug).catch(why("the league data")),
    deps.members(leagueId).catch(why("the league's members")),
  ]);
  if (!data?.teams?.length) throw new Error("couldn't read the league data");
  const st = (settings.activity ?? null) as ActivityState | null;
  // the commissioners' marks, as the activity tracker reads them: a team marked CPU has no manager, and who "Left the league" this year
  // (marked by the tracker's own key for them) isn't one
  const { teamUserKey, userRunTeam } = await import("@/lib/discord/activity");
  const left = new Set(st?.leftLeague?.[String(data.season.year)] ?? []);
  const teams = data.teams.filter((t) => userRunTeam(st, data, t) && !(st && left.has(teamUserKey(st, data, t))));
  const managers = currentManagers(teams, members, st ?? {}, data.season.year);
  // no user on any team is a bad read, not a league where everyone has redeemed
  if (!managers.length) throw new Error("the league data shows no user on any team");
  return { managers, teams: data.teams, season: seasonOk(data.season) ? { ...data.season, pulledAt: data.pulledAt } : null };
}

/** `work`, or an error once `ms` has passed. */
export async function within<T>(ms: number, what: string, work: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([work, new Promise<never>((_ok, no) => { timer = setTimeout(() => no(new Error(`${what} took too long`)), ms); })]);
  } finally {
    clearTimeout(timer);
  }
}
