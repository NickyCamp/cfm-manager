// "Use by the advance after the Super Bowl" (Nick, 2026-12-25): an event with that setting has no date until the league moves into the first
// offseason after it opened; its use_by is then stamped with that moment (cron.ts), and everything else reads use_by as always. Pure.
import { OFFSEASON_STAGE } from "@/lib/league/phase";

/** The last pull of the league data the cron saw before the event opened, while the league wasn't in an offseason. */
export type SeenPull = { year: number; pulledAt: string };

/** An event with the setting on and no use-by stamped yet. */
export type SuperBowlEvent = {
  opensAt: string; publishedAt: string | null;
  /** The season whose offseason closes it; null: not worked out yet. */
  useBySeason: number | null;
  /** SeenPull, recorded before it opened (null: none). */
  seen?: SeenPull | null;
};

/** How long before the open a regular-season pull still says which season the event opened in. */
export const SEEN_MS = 7 * 86_400_000;

/** What to save, going by the synced data. "season": record which season's offseason closes it (`guessed`: it opened in an offseason with no
 *  regular-season pull seen just before, so it runs to the next one: the cron logs that for an admin to check). "seen": a regular-season pull
 *  before it opened. "stamp": that offseason has come. "none": nothing to do, with `why` (the cron logs it). */
export type SuperBowlPlan =
  | { step: "season"; season: number; guessed?: true }
  | { step: "seen"; seen: SeenPull | null }
  | { step: "stamp"; season: number }
  | { step: "none"; why: string };

export function superBowlPlan(e: SuperBowlEvent, season: { year: number; stage: number } | null | undefined, now: Date, pulledAt: string | null = null): SuperBowlPlan {
  if (!e.publishedAt) return { step: "none", why: "not published" };
  if (!season || !Number.isInteger(season.year) || season.year <= 0 || !Number.isInteger(season.stage)) return { step: "none", why: "the league data has no valid season" };
  const { year, stage } = season;
  const pulled = pulledAt ? Date.parse(pulledAt) : NaN, opens = Date.parse(e.opensAt);
  if (now.getTime() < opens) {
    // before it opens: remember the latest regular-season pull, in case the advance comes around the open. An offseason pull newer than
    // it clears it: the league has moved into the offseason before the open, so the event runs to the next one
    if (Number.isNaN(pulled)) return { step: "none", why: "not open yet" };
    if (stage === OFFSEASON_STAGE) return e.seen && Date.parse(e.seen.pulledAt) < pulled ? { step: "seen", seen: null } : { step: "none", why: "not open yet" };
    if (e.seen && Date.parse(e.seen.pulledAt) >= pulled) return { step: "none", why: "not open yet" };
    return { step: "seen", seen: { year, pulledAt: pulledAt! } };
  }
  if (e.useBySeason == null) {
    // only data pulled from EA after the event opened (and was published) says where the league stood then: a late sync's older copy could
    // record a season whose offseason has already begun, and the event would close at the next sync
    if (Number.isNaN(pulled)) return { step: "none", why: "the league data has no pull time" };
    if (pulled < opens || pulled < Date.parse(e.publishedAt)) return { step: "none", why: `the league data was pulled ${pulledAt}, before the event opened or was published` };
    if (stage !== OFFSEASON_STAGE) return { step: "season", season: year };
    // already in an offseason: it opened around the advance. A regular-season pull just before the open says it was that season's
    if (e.seen && Number.isInteger(e.seen.year) && opens - Date.parse(e.seen.pulledAt) <= SEEN_MS && Date.parse(e.seen.pulledAt) <= opens) return { step: "season", season: e.seen.year };
    return { step: "season", season: year + 1, guessed: true };
  }
  // a later year: the whole offseason passed between two syncs
  return year > e.useBySeason || (year === e.useBySeason && stage === OFFSEASON_STAGE) ? { step: "stamp", season: e.useBySeason } : { step: "none", why: "its offseason hasn't come yet" };
}

/** The older shape (tests and callers that only need the step). */
export function superBowlStep(e: SuperBowlEvent, season: { year: number; stage: number }, now: Date, pulledAt: string | null = null): { season: number } | "stamp" | null {
  const plan = superBowlPlan(e, season, now, pulledAt);
  return plan.step === "stamp" ? "stamp" : plan.step === "season" ? { season: plan.season } : null;
}

/** What members are told while there is no date yet. */
export const SUPER_BOWL_USE_BY = "Use by the advance after the Super Bowl";

/** Has the synced data already shown the advance that closes an unstamped event? The cron stamps it up to 15 minutes later, and later
 *  still when it is late, so picks and uses ask this themselves. It goes by the cron's own rule (superBowlPlan), worked out here too
 *  when the cron hasn't recorded the season yet. "unknown": the league data couldn't be read. null: no, or nothing says so. */
export function superBowlHeld(
  e: { publishedAt?: string | null; opensAt?: string; useBySeason?: number; useBySeen?: SeenPull | null },
  season: { year: number; stage: number; pulledAt?: string | null } | null, now: Date,
): "passed" | "unknown" | null {
  if (!e.publishedAt || !e.opensAt) return null;
  if (!season) return "unknown";
  let closing = e.useBySeason ?? null;
  if (closing == null) {
    const plan = superBowlPlan({ opensAt: e.opensAt, publishedAt: e.publishedAt, useBySeason: null, seen: e.useBySeen }, season, now, season.pulledAt ?? null);
    if (plan.step !== "season") return null;
    closing = plan.season;
  }
  return season.year > closing || (season.year === closing && season.stage === OFFSEASON_STAGE) ? "passed" : null;
}
