// "Use by the advance after the Super Bowl" (Nick, 2026-12-25): an event with that setting has no date until the league moves into the first
// offseason after it opened; its use_by is then stamped with that moment (cron.ts), and everything else reads use_by as always. Pure.
import { OFFSEASON_STAGE } from "@/lib/league/phase";

/** An event with the setting on and no use-by stamped yet. */
export type SuperBowlEvent = { opensAt: string; publishedAt: string | null; /** The season whose offseason closes it; null: not worked out yet. */ useBySeason: number | null };

/** What to save for it, going by the synced data's season. "season": record which season's offseason closes it (worked out the first time
 *  it is seen open: an event opened in an offseason runs to the next one). "stamp": that offseason has come. null: nothing to do. */
export function superBowlStep(e: SuperBowlEvent, season: { year: number; stage: number }, now: Date): { season: number } | "stamp" | null {
  if (!e.publishedAt || now.getTime() < Date.parse(e.opensAt)) return null;
  const { year, stage } = season;
  if (!Number.isInteger(year) || year <= 0 || !Number.isInteger(stage)) return null;
  if (e.useBySeason == null) return { season: stage === OFFSEASON_STAGE ? year + 1 : year };
  // a later year: the whole offseason passed between two syncs
  return year > e.useBySeason || (year === e.useBySeason && stage === OFFSEASON_STAGE) ? "stamp" : null;
}

/** What members are told while there is no date yet. */
export const SUPER_BOWL_USE_BY = "Use by the advance after the Super Bowl";
