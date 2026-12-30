// Wheel redemptions (Nick, 2026-12-29): the words, the season arithmetic and the no-caps rule. The wheel is spun outside the bot; an admin
// gives the member the reward their roll landed on. A wheel reward is held and used like any redeemed item, with no limits and no rating
// caps, until the advance out of the wheel's use-by week. Pure; the browser loads it.
import { OFFSEASON_STAGE } from "@/lib/league/phase";
import type { Catalog } from "@/lib/store/catalogDoc/types";
import type { RedemptionOption, Roll } from "./types";

/** The regular season's weeks. In the league data they are stage 1, weeks 0-17; week 18 on is the playoffs. */
export const WHEEL_WEEKS = 18;
export const WHEEL_OPTIONS_MAX = 25; // what a Discord list shows
export const ROLL_MAX = 10_000;

export const rollText = (r: Roll): string => (r.min === r.max ? String(r.min) : `${r.min}-${r.max}`);
export const wheelUseByText = (week: number): string => `Use by the advance out of Week ${week}`;

export const optionForRoll = (options: readonly RedemptionOption[], roll: number): RedemptionOption | undefined =>
  options.find((o) => o.roll && roll >= o.roll.min && roll <= o.roll.max);

/** The league data's season (types.ts LeagueData.season). `week` counts from 0. */
export type SeasonNow = { year: number; stage: number; week: number };

export function seasonOk(s: { year?: unknown; stage?: unknown; week?: unknown } | null | undefined): s is SeasonNow {
  return Boolean(s) && Number.isInteger(s!.year) && (s!.year as number) > 0 && Number.isInteger(s!.stage) && Number.isInteger(s!.week);
}

/** Has the league advanced out of Week `week` of season `season`? */
export function weekPassed(now: SeasonNow, season: number, week: number): boolean {
  if (now.year !== season) return now.year > season;
  return now.stage >= OFFSEASON_STAGE || (now.stage === 1 && now.week >= week);
}

/** May a wheel's week still be changed? A wheel whose week has passed stays closed (Nick, 2026-12-29): stamped, or posted and the synced
 *  league is past it. "unknown": posted, not stamped, and the league data can't be read, so it can't be told (refused too). */
export function weekHeld(wheel: { useBy: string | null; publishedAt: string | null; useBySeason?: number; useByWeek?: number }, season: SeasonNow | null): "passed" | "unknown" | null {
  if (wheel.useBy != null) return "passed";
  if (wheel.publishedAt == null) return null;
  if (!season) return "unknown";
  return wheel.useBySeason != null && weekPassed(season, wheel.useBySeason, wheel.useByWeek!) ? "passed" : null;
}

/** The season a wheel posted now runs to. In the playoffs and the offseason the regular season is over, so it is next season's week.
 *  `passed`: this regular season is already past that week, so the wheel can't be posted. */
export function seasonAtPost(now: SeasonNow, week: number): { season: number } | { passed: true } {
  if (now.stage >= OFFSEASON_STAGE || (now.stage === 1 && now.week >= WHEEL_WEEKS)) return { season: now.year + 1 };
  return weekPassed(now, now.year, week) ? { passed: true } : { season: now.year };
}

/** The inventory as a wheel reward goes by it: no limits, no season rating cap, no limit per rating (ratings still stop at 99). */
export function uncapped(catalog: Catalog): Catalog {
  return {
    ...catalog,
    limits: [],
    items: catalog.items.map((i) => (i.effect.kind === "points" ? { ...i, effect: { ...i.effect, perAttribute: null, seasonCap: false } } : i)),
  };
}
