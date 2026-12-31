// /draftsync (Nick, 2026-12-31): as soon as the draft is done, an admin pulls the class without waiting out /sync's 15
// minutes. It is the same full pull, with the same checks on what EA sends, and when it finishes the draft step runs and
// the reply says what it found. Open from the end of the playoffs until the new class is posted. It is the only thing
// that posts the classes in #draftrecap (the cron only finishes a recap it started).
import { classArrived, readDraft, type DraftState } from "../draft/state";
import { confirmedLeagueData } from "../league/load";
import { OFFSEASON_STAGE } from "../league/phase";
import type { LeagueData } from "../league/types";
import { isRunning, latestRun, requestSync, waitForRun } from "../sync";
import { isLeagueAdmin, notAdmin, type AdminCheckable } from "./admin";
import type { Message } from "./api";
import { realDraftDeps } from "./draft";
import { runDraft, type DraftDeps, type RunResult } from "./draftRun";
import type { LinkedLeague } from "./links";

/** A second tap can't queue a second pull. Much shorter than /sync's wait: the draft has only just finished. */
export const DRAFT_SYNC_GAP_MS = 2 * 60_000;
/** How long the reply waits for the pull, leaving time for the draft step inside the route's 10 minutes. */
const WAIT_MS = 510_000;
const EPHEMERAL = 64;

export type DraftSyncDeps = {
  draft: DraftDeps;
  isAdmin(i: AdminCheckable): Promise<boolean>;
  siteUser(discordId: string): Promise<string | null>;
  latest: typeof latestRun;
  request: typeof requestSync;
  waitFor(leagueId: string, startedAt: number, deadline: number): ReturnType<typeof waitForRun>;
  /** Reads the league's data as storage has it now (the draft step then sees it). Null: couldn't. */
  fresh(slug: string): Promise<LeagueData | null>;
};

const realDraftSyncDeps = (): DraftSyncDeps => ({
  draft: realDraftDeps(),
  isAdmin: isLeagueAdmin,
  siteUser: async (discordId) => (await import("../tickets")).userForDiscord(discordId),
  latest: latestRun,
  request: requestSync,
  waitFor: waitForRun,
  fresh: confirmedLeagueData,
});

/** Why /draftsync isn't open, or null when it is. */
export function draftSyncClosed(d: LeagueData, st: DraftState | null): string | null {
  // the bot has to have seen the league before the draft to know which rookies are new
  if (!st?.base) return "Run `/draftchannels` or `/draft set` before the draft, so the bot knows which rookies are new.";
  // a class that is in but not all posted can always be tried again
  if (st.recap || st.held || classArrived(d, st.base)) return null;
  const over = d.season.stage === OFFSEASON_STAGE || d.games.some((g) => g.stage === 1 && g.week === 22 && g.final);
  const done = st.lastYear ?? 0;
  if (done >= d.season.year + (over ? 1 : 0)) return `The ${done} draft class is already posted.`;
  if (!over) return `\`/draftsync\` opens when the playoffs are over (the saved data is at ${d.season.title}). If the Super Bowl is done, run \`/sync\` first.`;
  return null;
}

type Caller = AdminCheckable & { member?: { user?: { id: string; username?: string; global_name?: string | null } }; user?: { id: string; username?: string; global_name?: string | null } };

export async function draftSyncCmd(i: Caller, lg: LinkedLeague, base: string, deps: DraftSyncDeps = realDraftSyncDeps()): Promise<Message> {
  const no = (content: string): Message => ({ content, flags: EPHEMERAL });
  if (!(await deps.isAdmin(i))) return no(notAdmin(i));
  const [row, data] = await Promise.all([deps.draft.league(lg.slug).catch(() => null), deps.draft.data(lg.slug).catch(() => null)]);
  if (!row || !data) return no("Couldn't read the league just now; try again in a minute.");
  const closed = draftSyncClosed(data, readDraft(row.settings));
  if (closed) return no(closed);
  let running: boolean;
  try { running = isRunning(await deps.latest(lg.id), deps.draft.now()); }
  catch (e) {
    console.error("draftsync: couldn't read the sync runs", lg.slug, (e as Error).message);
    return no("Couldn't check whether a sync is running; try again in a minute.");
  }
  if (running) return no(`A sync of **${lg.name}** is already running. Run \`/draftsync\` again when it finishes.`);
  const who = i.member?.user || i.user;
  const siteUser = who?.id ? await deps.siteUser(who.id).catch(() => null) : null;
  const r = await deps.request(lg.slug, { minGapMs: DRAFT_SYNC_GAP_MS, mode: "full", by: `discord:${who?.id || ""}`, userId: siteUser });
  if (!r.started) {
    // "recent" covers a request whose dispatch failed too, so nothing is promised
    if (r.reason === "recent") return no("A sync was requested less than 2 minutes ago. If it doesn't show up, run `/draftsync` again in 2 minutes.");
    if (r.reason === "not-configured") return no("On-demand syncing isn't set up on the site yet (GITHUB_DISPATCH_TOKEN), so the league syncs on its schedule.");
    return no("Couldn't start the sync. Try again in a few minutes.");
  }
  const startedAt = deps.draft.now();
  const started = `🔄 **${lg.name}** draft sync started by ${who?.global_name || who?.username || "an admin"}. Pulling from EA, usually 2–6 minutes…`;
  return {
    content: started,
    followUp: async () => {
      const run = await deps.waitFor(lg.id, startedAt, startedAt + WAIT_MS);
      if (!run) return { content: `${started}\nStill running. Run \`/draftsync\` again when it's done, to post the draft class.` };
      if (run.result === "failed") return { content: `⚠️ **${lg.name}** sync failed (EA may be down or the login expired). Nothing was changed. Try again later: ${base}/l/${lg.slug}` };
      try { return { content: await draftStep(lg, startedAt, deps) }; }
      catch (e) {
        console.error("draftsync: the draft step failed", lg.slug, (e as Error).message);
        return { content: `✅ **${lg.name}** synced, but the draft channels couldn't be updated just now. Run \`/draftsync\` again in a few minutes.` };
      }
    },
  };
}

/** Brings the draft channels up to date from the new data and says what that came to. */
async function draftStep(lg: LinkedLeague, startedAt: number, deps: DraftSyncDeps): Promise<string> {
  const synced = `✅ **${lg.name}** synced.`;
  const data = await deps.fresh(lg.slug);
  const go = () => runDraft(lg.slug, { from: "draftsync", endsAt: deps.draft.now() + 60_000 }, deps.draft);
  let run: RunResult = await go();
  // the sync's own update of the channels may still be going
  for (let n = 0; run.busy && n < 6; n++) {
    await deps.draft.wait(5_000);
    run = await go();
  }
  const row = await deps.draft.league(lg.slug);
  const st = row && readDraft(row.settings);
  if (!st) throw new Error("the league's settings couldn't be read");
  // a busy run's note promises it is picked up by itself, which a recap that isn't started is not
  const notes = !run.busy && run.notes.length ? `\n${run.notes.join("\n")}` : "";
  if (st.recap) {
    const posted = Object.values(st.recap.posts).filter((p) => p.id).length;
    // an earlier draft's recap still going: its counts, and whether this export has a newer class
    if (st.recap.apart) {
      const waiting = data && !classArrived(data, st.base) ? " There's no new draft class in this export yet (EA doesn't export players while the draft is running): run `/draftsync` again once the draft is finished." : "";
      return `${synced} The ${st.recap.apart} draft class is still being posted: ${posted} of ${st.recap.todo.length} teams so far, and the rest are tried again.${waiting}${notes}`;
    }
    return `${synced} The draft class is in; ${posted} of ${st.recap.todo.length} teams are posted so far and the rest are tried again.${notes}`;
  }
  if (st.held) return `${synced} The ${st.held.year} draft class is in, but it isn't posted yet. Run \`/draftsync\` again in a minute.${notes}`;
  if (st.last && Date.parse(st.last.at) >= startedAt) {
    if (st.last.off) return `${synced} The ${st.last.year} draft class is in. Draft class recaps are turned off, so nothing was posted.`;
    if (!st.recapId) return `${synced} The ${st.last.year} draft class is in. There's no #draftrecap channel, so nothing was posted (\`/draftchannels\` makes one).`;
    return `${synced} The ${st.last.year} draft class is in: ${st.last.teams} team${st.last.teams === 1 ? "" : "s"} posted in <#${st.recapId}>.`;
  }
  if (run.failed || run.busy) return `${synced} The draft channels aren't updated yet. Run \`/draftsync\` again in a few minutes.${notes}`;
  if (!data) return `${synced} The new data couldn't be read yet. Run \`/draftsync\` again in a few minutes.`;
  return `${synced} No new draft class in this export yet (EA doesn't export players while the draft is running). Run \`/draftsync\` again once the draft is finished.`;
}
