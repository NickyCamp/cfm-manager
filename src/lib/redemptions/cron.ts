// Special redemptions' part of the 15-minute cron (discord/storeTracker.ts storeTrackerCron). It runs for every league, with or without the
// store tracker, since any league can redeem. Six jobs:
//  - an event whose deadline is the advance after the Super Bowl gets it stamped (picking closed and use-by) once the league moves into
//    that offseason (superBowl.ts). This is here and not in the sync worker, which knows nothing of redemptions;
//  - a posted wheel gets its use-by stamped once the league advances out of its use-by week (wheel.ts), and a special event with a week
//    deadline its close and use-by the same way;
//  - applied uses still waiting to be seen in Madden are compared with the synced ratings, the store's way (store/verify.ts, verifyRun.ts
//    verifyApplied) over redemption_uses; a use that never shows up is flagged and both of its posts are edited;
//  - an event whose picking has closed, or whose use-by date has passed, gets its info and tracker posts redrawn, once for each date. Nothing
//    about the event or its items changes: both are read from the dates wherever they are shown or used (holdings.ts);
//  - a deleted event's posts that couldn't be removed at the time are tried again.
// With nothing to do it costs one small read for each job. Each league has its own try/catch, so one can't stop the next.
import type { SupabaseClient } from "@supabase/supabase-js";
import { supabaseAdmin } from "@/lib/supabase/server";
import { postDatePassed, postVerifyFlag, realPostDeps, redrawOthersOf, refreshAppliedPosts, removeLeftoverPosts, type PostDeps } from "@/lib/discord/redemptionTracker";
import type { Player } from "@/lib/league/types";
import type { Catalog } from "@/lib/store/catalogDoc/types";
import { saveVerify } from "@/lib/store/queueDb";
import { seasonOf } from "@/lib/store/report";
import type { QueueRow } from "@/lib/store/queueText";
import { freshLeagueData, stackedUses, verifyApplied, type VerifyDeps } from "@/lib/store/verifyRun";
import { inventoryOrDefault } from "./inventoryDb";
import { loadPassedDates, loadSuperBowlEvents, loadWaitingGrantVerify, loadWaitingWeekEvents, redemptionPostDb, saveSuperBowlStep, stampWeekEvent } from "./db";
import { superBowlPlan } from "./superBowl";
import { within } from "./managers";
import { seasonNow, SEASON_READ_MS } from "./seasonNow";
import { weekPassed, type SeasonNow } from "./wheel";
import { loadWaitingWheels, stampWheel } from "./wheelDb";

/** How long after a date passed a post that won't go up is still tried again. */
const RETRY_MS = 86_400_000;

/** What the run needs from outside (the tests stand fakes in for it). */
export type CronDeps = {
  client(): SupabaseClient;
  /** The league's synced data, read afresh. */
  data(slug: string): Promise<{ players: Player[]; pulledAt?: string | null; season?: { year: number; stage: number; week?: number } } | null>;
  /** Where the league stands, for a wheel's use-by week: read without dropping the copy the pages use. Left out: seasonNow. */
  season?(slug: string): Promise<SeasonNow | null>;
  /** The longest a Super Bowl stamp waits for a league's data. Left out: SEASON_READ_MS. */
  readMs?: number;
  posts: PostDeps;
  now(): Date;
  log(message: string): void;
};
const realCronDeps = (): CronDeps => ({
  client: supabaseAdmin, data: freshLeagueData, posts: realPostDeps(), now: () => new Date(), log: (m) => console.error(m),
});

export type League = { id: string; slug: string; lastSyncedAt: string | null; seasonStarts: string[] };

/** The leagues with waiting uses. The season starts are the store tracker's, read even when it is off (site.ts seasonStarts). */
export async function leaguesById(deps: Pick<CronDeps, "client">, ids: string[]): Promise<League[]> {
  const out: League[] = [];
  for (let from = 0; from < ids.length; from += 200) {
    const { data, error } = await deps.client().from("leagues").select("id, slug, last_synced_at, starts:settings->storeTracker->seasonStarts").in("id", ids.slice(from, from + 200));
    if (error) throw new Error(`couldn't read the leagues: ${error.message}`);
    for (const l of (data || []) as unknown as { id: string; slug: string; last_synced_at: string | null; starts: unknown }[]) {
      out.push({ id: l.id, slug: l.slug, lastSyncedAt: l.last_synced_at ?? null, seasonStarts: Array.isArray(l.starts) ? l.starts.map(String) : [] });
    }
  }
  return out;
}

/** One league's waiting uses against its latest sync. Returns how many changed. */
function verifyGrantUses(league: League, rows: QueueRow[], deadline: number | undefined, deps: CronDeps, catalog: Catalog): Promise<number> {
  let data: ReturnType<CronDeps["data"]> | undefined;
  const fresh = () => (data ??= deps.data(league.slug));
  // the league's uses, read once and only when one is compared
  let uses: Promise<QueueRow[]> | undefined;
  // a use made with no season calendar had no season cap (grantCheck.ts)
  const capped = (list: QueueRow[]) => list.map((r) => ({ ...r, ratingCapped: seasonOf(r.usedAt, league.seasonStarts) >= 1 }));
  const verify: VerifyDeps = {
    what: `redemption verify ${league.slug}`,
    waiting: async () => capped(rows),
    others: () => (uses ??= stackedUses(league.id, league.seasonStarts, deps.client)),
    players: async () => (await fresh())?.players ?? null,
    pulledAt: async () => (await fresh())?.pulledAt ?? null,
    deadline,
    starts: league.seasonStarts,
    catalog,
    save: (messageId, expect, patch) => saveVerify(league.id, messageId, expect, patch, deps.client, "redemption_uses"),
    refresh: (messageId) => refreshAppliedPosts(league.id, messageId, deps.posts),
    redrawOthers: (row) => redrawOthersOf(league.id, row.messageId, deps.posts),
    flag: (n) => postVerifyFlag(league.id, n, deps.posts),
    now: deps.now,
    log: deps.log,
  };
  return verifyApplied(league.lastSyncedAt, verify);
}

async function checkUses(deadline: number | undefined, deps: CronDeps, out: Record<string, string>): Promise<void> {
  const waiting = await loadWaitingGrantVerify(deps.client);
  if (!waiting.length) return;
  const byLeague = new Map<string, QueueRow[]>();
  for (const w of waiting) byLeague.set(w.leagueId, [...(byLeague.get(w.leagueId) ?? []), w.row]);
  for (const league of await leaguesById(deps, [...byLeague.keys()])) {
    if (deps.now().getTime() >= (deadline ?? Infinity)) { deps.log("redemption verify: out of time; the other leagues are checked next run"); return; }
    try {
      const catalog = await inventoryOrDefault(league.id, deps.client);
      const n = await verifyGrantUses(league, byLeague.get(league.id)!, deadline, deps, catalog);
      if (n) out[`${league.slug} redemptions`] = `Checked ${n} applied redeemed use${n === 1 ? "" : "s"} against Madden.`;
    } catch (e) { deps.log(`redemption verify ${league.slug} failed: ${(e as Error).message}`); }
  }
}

async function superBowlDates(deadline: number | undefined, deps: CronDeps, out: Record<string, string>): Promise<void> {
  const events = await loadSuperBowlEvents(deps.client);
  if (!events.length) return;
  let done = 0;
  const byLeague = new Map<string, typeof events>();
  for (const e of events) byLeague.set(e.leagueId, [...(byLeague.get(e.leagueId) ?? []), e]);
  for (const league of await leaguesById(deps, [...byLeague.keys()])) {
    if (deps.now().getTime() >= (deadline ?? Infinity)) { deps.log("redemption Super Bowl dates: out of time; the rest is done next run"); break; }
    try {
      // a read that never answers must not hold up the other leagues' stamps
      const data = await within(deps.readMs ?? SEASON_READ_MS, "reading the league data", deps.data(league.slug));
      // logged every run: an event that is never stamped never expires
      if (!data) { deps.log(`redemption Super Bowl dates: ${league.slug}'s league data couldn't be read; its events are checked next run`); continue; }
      for (const e of byLeague.get(league.id)!) {
        const plan = superBowlPlan(e, data.season, deps.now(), data.pulledAt ?? null);
        if (plan.step === "none") {
          // the usual waits aren't worth a line every 15 minutes; a stale or broken data file is
          if (plan.why !== "not open yet" && plan.why !== "its offseason hasn't come yet") deps.log(`redemption Super Bowl dates: event ${e.eventId} of ${league.slug} not worked out: ${plan.why}`);
          continue;
        }
        if (plan.step === "season" && plan.guessed) deps.log(`redemption Super Bowl dates: event ${e.eventId} of ${league.slug} opened in an offseason with no regular-season pull seen just before; it runs to the ${plan.season} season's offseason. An admin should check that.`);
        await saveSuperBowlStep(e.leagueId, e.eventId, plan.step === "stamp" ? { stamp: plan.season } : plan.step === "seen" ? { seen: plan.seen } : { season: plan.season }, deps.now(), deps.client);
        if (plan.step === "stamp") done++;
      }
    } catch (e) { deps.log(`redemption Super Bowl dates of ${league.slug} failed: ${(e as Error).message}`); }
  }
  if (done) out["redemption Super Bowl"] = `${done} event${done === 1 ? "" : "s"} reached the use-by (the advance after the Super Bowl).`;
}

async function eventWeeks(deadline: number | undefined, deps: CronDeps, out: Record<string, string>): Promise<void> {
  const events = await loadWaitingWeekEvents(deps.client);
  if (!events.length) return;
  let done = 0;
  const byLeague = new Map<string, typeof events>();
  for (const e of events) byLeague.set(e.leagueId, [...(byLeague.get(e.leagueId) ?? []), e]);
  for (const league of await leaguesById(deps, [...byLeague.keys()])) {
    if (deps.now().getTime() >= (deadline ?? Infinity)) { deps.log("redemption event weeks: out of time; the rest is done next run"); break; }
    try {
      const season = await (deps.season ?? seasonNow)(league.slug);
      if (!season) { deps.log(`redemption event weeks: ${league.slug}'s league data couldn't be read; its events are checked next run`); continue; }
      for (const e of byLeague.get(league.id)!) if (weekPassed(season, e.season, e.week) && (await stampWeekEvent(e, deps.now(), deps.client))) done++;
    } catch (e) { deps.log(`redemption event weeks of ${league.slug} failed: ${(e as Error).message}`); }
  }
  if (done) out["redemption event weeks"] = `${done} event${done === 1 ? "" : "s"} reached the use-by week.`;
}

async function wheelWeeks(deadline: number | undefined, deps: CronDeps, out: Record<string, string>): Promise<void> {
  const wheels = await loadWaitingWheels(deps.client);
  if (!wheels.length) return;
  let done = 0;
  const byLeague = new Map<string, typeof wheels>();
  for (const w of wheels) byLeague.set(w.leagueId, [...(byLeague.get(w.leagueId) ?? []), w]);
  for (const league of await leaguesById(deps, [...byLeague.keys()])) {
    if (deps.now().getTime() >= (deadline ?? Infinity)) { deps.log("redemption wheel weeks: out of time; the rest is done next run"); break; }
    try {
      const season = await (deps.season ?? seasonNow)(league.slug);
      // logged every run: a wheel that is never stamped never expires
      if (!season) { deps.log(`redemption wheel weeks: ${league.slug}'s league data couldn't be read; its wheels are checked next run`); continue; }
      for (const w of byLeague.get(league.id)!) {
        if (w.season == null) { deps.log(`redemption wheel weeks: wheel ${w.eventId} of ${league.slug} has no season recorded; an admin should put it back to draft and post it again`); continue; }
        if (!weekPassed(season, w.season, w.week)) continue;
        if (await stampWheel({ ...w, season: w.season }, deps.now(), deps.client)) done++;
      }
    } catch (e) { deps.log(`redemption wheel weeks of ${league.slug} failed: ${(e as Error).message}`); }
  }
  if (done) out["redemption wheels"] = `${done} wheel${done === 1 ? "" : "s"} reached the use-by week.`;
}

async function redrawPassed(deadline: number | undefined, deps: CronDeps, out: Record<string, string>): Promise<void> {
  let done = 0;
  for (const e of await loadPassedDates(deps.now(), deps.client)) {
    if (deps.now().getTime() >= (deadline ?? Infinity)) { deps.log("redemption dates: out of time; the rest is done next run"); break; }
    try {
      const posted = await postDatePassed(e.leagueId, e.eventId, deps.posts);
      // not recorded while it can't be posted, so the next run tries again; a day after the latest of the dates it is left to /redemptionupdate
      const passed = Date.parse(e.due.expiredFor ?? e.due.closedFor!);
      if (!posted && deps.now().getTime() - passed < RETRY_MS) continue;
      await redemptionPostDb(e.leagueId, deps.client).markPassed(e.eventId, e.due);
      done++;
    } catch (err) { deps.log(`redemption dates of event ${e.eventId} (league ${e.leagueId}) failed: ${(err as Error).message}`); }
  }
  if (done) out["redemption dates"] = `${done} event${done === 1 ? "" : "s"} past the close of picking or the use-by date.`;
}

async function removeDeleted(deadline: number | undefined, deps: CronDeps): Promise<void> {
  const { data, error } = await deps.client().from("leagues").select("id").not("settings->redemptionLeftovers", "is", null);
  if (error) throw new Error(`couldn't read the leagues: ${error.message}`);
  for (const { id } of (data || []) as { id: string }[]) {
    if (deps.now().getTime() >= (deadline ?? Infinity)) { deps.log("redemption posts: out of time; the rest is done next run"); return; }
    await removeLeftoverPosts(id, deps.posts); // logs its own failures
  }
}

/** One run. `deadline` (ms since epoch): nothing further is started after it. Never throws; says what it did, by league. */
export async function redemptionCron(o: { deadline?: number } = {}, deps: CronDeps = realCronDeps()): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  // the Super Bowl and week stamps come before "dates", which redraws the posts of an event whose use-by has passed
  for (const [name, job] of [["verify", checkUses], ["Super Bowl", superBowlDates], ["wheel weeks", wheelWeeks], ["event weeks", eventWeeks], ["dates", redrawPassed], ["deleted posts", removeDeleted]] as const) {
    try { await job(o.deadline, deps, out); } catch (e) { deps.log(`redemption ${name} failed: ${(e as Error).message}`); }
  }
  return out;
}
