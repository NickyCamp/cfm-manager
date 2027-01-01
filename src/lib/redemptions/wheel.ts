// Wheel redemptions (Nick, 2026-12-29): the words, the season arithmetic and the caps rule. The wheel is spun outside the bot; an admin
// gives the member the reward their roll landed on. A wheel reward is held and used like any redeemed item, with no limits, until the
// advance out of the wheel's use-by week. It has no rating caps either, unless the wheel follows the store's OTA caps (Nick, 2026-12-31).
// Pure; the browser loads it.
import { OFFSEASON_STAGE } from "@/lib/league/phase";
import { superBowlHeld, type SeenPull } from "./superBowl";
import { pointsEffect } from "@/lib/store/catalogDoc/lookup";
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

/** The league data's season (types.ts LeagueData.season). `week` counts from 0. `pulledAt`: when that data was pulled from EA, which a
 *  Super Bowl deadline with no season recorded yet needs. */
export type SeasonNow = { year: number; stage: number; week: number; pulledAt?: string | null };

export function seasonOk(s: { year?: unknown; stage?: unknown; week?: unknown } | null | undefined): s is SeasonNow {
  return Boolean(s) && Number.isInteger(s!.year) && (s!.year as number) > 0 && Number.isInteger(s!.stage) && Number.isInteger(s!.week);
}

/** Has the league advanced out of Week `week` of season `season`? */
export function weekPassed(now: SeasonNow, season: number, week: number): boolean {
  if (now.year !== season) return now.year > season;
  return now.stage >= OFFSEASON_STAGE || (now.stage === 1 && now.week >= week);
}

/** An event's deadline fields, as much of them as the caller has. */
export type Held = {
  useBy: string | null; useBySeason?: number; useByWeek?: number;
  useBySuperBowl?: boolean; useBySeen?: SeenPull | null; opensAt?: string; publishedAt?: string | null; kind?: "wheel";
};

/** Has an event's advance (a wheel's week, or a special event's deadline) come, or may it have? A passed wheel stays closed (Nick,
 *  2026-12-29): its week can't change and it can't go back to draft or be posted; a special event's picks and uses stop the same way.
 *  Stamped, or posted at some time (`useBySeason` is set then, and kept in a draft) and the synced league is past the week.
 *  "unknown": posted, not stamped, and the league data can't be read, so it can't be told (refused too). */
export function weekHeld(event: Held, season: SeasonNow | null, now: Date = new Date()): "passed" | "unknown" | null {
  if (event.useBy != null) return "passed";
  if (event.useBySuperBowl) return superBowlHeld(event, season, now);
  // a posted special event's week with no season recorded can't be told, and must not read as "not yet"
  if (event.useBySeason == null) return event.kind !== "wheel" && event.useByWeek != null && event.publishedAt ? "unknown" : null;
  if (!season) return "unknown";
  return weekPassed(season, event.useBySeason, event.useByWeek!) ? "passed" : null;
}

/** The use-by a use, an unlock and the inventory go by: the stamped date, or now for an event whose advance the synced league is past
 *  before the cron has stamped it. An admin's unlock lifts either. */
export function asOfUseBy(event: Held, season: SeasonNow | null, now: Date): string | null {
  return !event.useBy && weekHeld(event, season, now) === "passed" ? now.toISOString() : event.useBy;
}

/** The season a wheel posted now runs to. In the playoffs and the offseason the regular season is over, so it is next season's week.
 *  `passed`: this regular season is already past that week, so the wheel can't be posted. */
export function seasonAtPost(now: SeasonNow, week: number): { season: number } | { passed: true } {
  if (now.stage >= OFFSEASON_STAGE || (now.stage === 1 && now.week >= WHEEL_WEEKS)) return { season: now.year + 1 };
  return weekPassed(now, now.year, week) ? { passed: true } : { season: now.year };
}

/** What an OTA of a wheel that follows the store's caps is refused with when the store's catalog can't be read. */
export const STORE_CAPS_UNREAD = "Couldn't read the store's OTA caps, which this wheel follows. Try again in a minute.";

/** The store season (1-based) whose rating cap a wheel that follows the store's caps takes (Nick, 2026-12-31): the season it is posted
 *  for (`useBySeason`, a league year), not the one it was drafted or is used in. `eaYear`: the league year the last season of the
 *  store's calendar (`starts`) belongs to, so a wheel posted in the playoffs has the next season's cap before the calendar does.
 *  Undefined: no calendar (no season cap at all), or it can't be told, and then the season of the use decides. */
export function wheelCapSeason(useBySeason: number | undefined, starts: readonly string[], eaYear: number | null | undefined): number | undefined {
  if (!starts.length) return undefined;
  if (useBySeason == null || eaYear == null) {
    console.error(`redemptions: can't tell the season of a wheel's rating cap (use-by season ${useBySeason ?? "missing"}, league year ${eaYear ?? "unknown"}), so the season of the use decides`);
    return undefined;
  }
  return Math.max(1, starts.length + useBySeason - eaYear);
}

/** The inventory as a wheel that follows the store's OTA caps goes by it: still no limits; every points item takes the store's season
 *  rating caps (those of season `capSeason`, wheelCapSeason; left out: of the season it is used in), and the limit per rating of the store's item with the same key (none there: the season cap only). The inventory's own
 *  caps don't count. */
export function storeCapped(catalog: Catalog, store: Catalog, capSeason?: number): Catalog {
  return {
    ...catalog,
    limits: [],
    seasonCaps: store.seasonCaps,
    items: catalog.items.map((i) => (i.effect.kind === "points" ? { ...i, effect: { ...i.effect, perAttribute: pointsEffect(store, i.key)?.perAttribute ?? null, seasonCap: true, ...(capSeason == null ? {} : { capSeason }) } } : i)),
  };
}

/** The inventory as a wheel reward goes by it: no limits, no season rating cap, no limit per rating (ratings still stop at 99). */
export function uncapped(catalog: Catalog): Catalog {
  return {
    ...catalog,
    limits: [],
    items: catalog.items.map((i) => (i.effect.kind === "points" ? { ...i, effect: { ...i.effect, perAttribute: null, seasonCap: false } } : i)),
  };
}
