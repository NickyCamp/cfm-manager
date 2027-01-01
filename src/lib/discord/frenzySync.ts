// /frenzysync (Nick, 2026-12-31): an admin starts Free Agency Frenzy. Like /draftsync it pulls now, without waiting out
// /sync's 15 minutes; when that finishes the Frenzy channels are filled: new ones, or the empty ones /frenzychannels
// (Nick, 2027-01-01) made ahead of time. `action:Remove` on either command deletes them.
import { readDraft } from "../draft/state";
import { isRunning, latestRun, requestSync, waitForRun } from "../sync";
import { isLeagueAdmin, notAdmin, type AdminCheckable } from "./admin";
import type { Message } from "./api";
import { DRAFT_SYNC_GAP_MS } from "./draftSync";
import { frenzyClosed } from "./frenzy";
import { holdFrenzy, realFrenzyDeps, releaseFrenzy, removeFrenzy, runFrenzy, setUpFrenzy, startFrenzy, type FrenzyDeps } from "./frenzyRun";
import type { LinkedLeague } from "./links";

/** How long the reply waits for the pull (as /draftsync), inside the route's 10 minutes. */
const WAIT_MS = 510_000;
/** The channels stop here, counted from the command: what isn't posted by then goes up with the next sync. */
const STOP_MS = 520_000;
const EPHEMERAL = 64;

export type FrenzySyncDeps = {
  frenzy: FrenzyDeps;
  isAdmin(i: AdminCheckable): Promise<boolean>;
  siteUser(discordId: string): Promise<string | null>;
  latest: typeof latestRun;
  request: typeof requestSync;
  waitFor(leagueId: string, startedAt: number, deadline: number): ReturnType<typeof waitForRun>;
};

const realFrenzySyncDeps = (): FrenzySyncDeps => ({
  frenzy: realFrenzyDeps(),
  isAdmin: isLeagueAdmin,
  siteUser: async (discordId) => (await import("../tickets")).userForDiscord(discordId),
  latest: latestRun,
  request: requestSync,
  waitFor: waitForRun,
});

type Caller = AdminCheckable & { member?: { user?: { id: string; username?: string; global_name?: string | null } }; user?: { id: string; username?: string; global_name?: string | null } };

export async function frenzyChannelsCmd(i: Caller, lg: LinkedLeague, remove: boolean, deps: Pick<FrenzySyncDeps, "frenzy" | "isAdmin"> = realFrenzySyncDeps()): Promise<Message> {
  const no = (content: string): Message => ({ content, flags: EPHEMERAL });
  if (!(await deps.isAdmin(i))) return no(notAdmin(i));
  return no(await (remove ? removeFrenzy : setUpFrenzy)(lg.slug, deps.frenzy));
}

export async function frenzySyncCmd(i: Caller, lg: LinkedLeague, base: string, remove: boolean, deps: FrenzySyncDeps = realFrenzySyncDeps()): Promise<Message> {
  const no = (content: string): Message => ({ content, flags: EPHEMERAL });
  if (!(await deps.isAdmin(i))) return no(notAdmin(i));
  if (remove) return no(await removeFrenzy(lg.slug, deps.frenzy));
  const [row, data] = await Promise.all([deps.frenzy.league(lg.slug).catch(() => null), deps.frenzy.data(lg.slug).catch(() => null)]);
  if (!row || !data) return no("Couldn't read the league just now; try again in a minute.");
  const closed = frenzyClosed(data, readDraft(row.settings));
  if (closed) return no(closed);
  let running: boolean;
  try { running = isRunning(await deps.latest(lg.id), deps.frenzy.now()); }
  catch (e) {
    console.error("frenzysync: couldn't read the sync runs", lg.slug, (e as Error).message);
    return no("Couldn't check whether a sync is running; try again in a minute.");
  }
  if (running) return no(`A sync of **${lg.name}** is already running. Run \`/frenzysync\` again when it finishes.`);
  const who = i.member?.user || i.user;
  const siteUser = who?.id ? await deps.siteUser(who.id).catch(() => null) : null;
  const askedAt = deps.frenzy.now();
  const r = await deps.request(lg.slug, { minGapMs: DRAFT_SYNC_GAP_MS, mode: "full", by: `discord:${who?.id || ""}`, userId: siteUser });
  if (!r.started) {
    if (r.reason === "recent") return no("A sync was requested less than 2 minutes ago. If it doesn't show up, run `/frenzysync` again in 2 minutes.");
    if (r.reason === "not-configured") return no("On-demand syncing isn't set up on the site yet (GITHUB_DISPATCH_TOKEN), so the league syncs on its schedule.");
    return no("Couldn't start the sync. Try again in a few minutes.");
  }
  await holdFrenzy(lg.id, deps.frenzy);
  const started = `🔄 **${lg.name}** Free Agency Frenzy sync started by ${who?.global_name || who?.username || "an admin"}. Pulling from EA, usually 2–6 minutes…`;
  return {
    content: started,
    followUp: async () => {
      const run = await deps.waitFor(lg.id, askedAt, askedAt + WAIT_MS);
      if (!run || run.result === "failed") await releaseFrenzy(lg.id, deps.frenzy);
      if (!run) return { content: `${started}\nStill running. Run \`/frenzysync\` again when it's done, to set up the Frenzy channels.` };
      if (run.result === "failed") return { content: `⚠️ **${lg.name}** sync failed (EA may be down or the login expired). The Frenzy channels weren't changed. Try again later: ${base}/l/${lg.slug}` };
      const done = await startFrenzy(lg.slug, { since: askedAt, endsAt: askedAt + STOP_MS }, deps.frenzy);
      if (!done.ok) {
        await releaseFrenzy(lg.id, deps.frenzy);
        // this pull saw free agency end, and the worker left the old channels to us: their last signings go out now,
        // so that a later pull's can't be taken for them
        if (done.over) await runFrenzy(lg.slug, { endsAt: askedAt + STOP_MS }, deps.frenzy);
      }
      return { content: `${done.ok ? "✅" : "⚠️"} **${lg.name}** synced. ${done.message}` };
    },
  };
}
