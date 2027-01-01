// /redemptionupdate (and its event box), and the Applied / Cancel buttons on a redeemed item's post in #admin-redemptions.
// Drafts are surprises: only a tapper or typer with the server's admin role (admin.ts) gets anything here.
import { isLeagueAdmin, type AdminCheckable } from "./admin";
import { GRANT_QUEUE_IDS, redrawUsePosts, refreshLiveEvents, type LiveResult, type RedrawResult } from "./redemptionTracker";
import type { QueueEnv } from "./storeQueue";
import { isId, publishAndPost, RedemptionsUnavailable, type RedemptionDb } from "@/lib/redemptions/actions";
import { isPublished } from "@/lib/redemptions/holdings";
import type { SeasonNow } from "@/lib/redemptions/wheel";
import { cancelGrantUse, grantApplyDeps, grantViewOf, type GrantQueueDb, type GrantQueueDeps } from "@/lib/redemptions/queue";
import { GRANT_PREFIX } from "@/lib/redemptions/use";
import type { RedemptionEvent } from "@/lib/redemptions/types";
import { othersFor } from "@/lib/store/boostText";
import { applyUse, queueStatus } from "@/lib/store/queue";
import type { QueueRow } from "@/lib/store/queueText";
import { DEFAULT_REDEMPTION_CATALOG } from "@/lib/redemptions/inventory";
import type { Catalog } from "@/lib/store/catalogDoc/types";

export type UpdateDeps = {
  db(leagueId: string): Promise<RedemptionDb>;
  /** Posts or edits every live event's info and tracker posts. */
  live(leagueId: string): Promise<LiveResult>;
  /** Edits the posts of the uses already made (redemptionTracker.ts redrawUsePosts). */
  redraw?(leagueId: string, o: { eventId?: string; deadline: number }): Promise<RedrawResult | null>;
  /** Where the league stands, for publishing a draft with a week deadline. Left out: it counts as unread. */
  season?(leagueId: string): Promise<SeasonNow | null>;
  now(): Date;
};
const realUpdateDeps: UpdateDeps = {
  db: async (leagueId) => (await import("@/lib/redemptions/db")).redemptionDb(leagueId),
  live: (leagueId) => refreshLiveEvents(leagueId),
  redraw: (leagueId, o) => redrawUsePosts(leagueId, o),
  season: async (leagueId) => (await import("@/lib/redemptions/seasonNow")).seasonNowOf(leagueId),
  now: () => new Date(),
};

/** A redraw starts nothing later than this after the command began: the route is stopped at 10 minutes. */
const REDRAW_MS = 8 * 60_000;

/** The redraw's counts and what to do next; its warnings go after everything else, where the cut falls. */
function redrawLines(r: RedrawResult): string[] {
  const again = r.left + r.failed;
  return [
    `Use posts: redrew ${r.edited}, ${r.same} already up to date${r.gone ? `, ${r.gone} deleted by hand` : ""}. Left to run again: ${again}${r.failed ? ` (${r.failed} failed)` : ""}.`,
    ...(r.limited ? ["Discord is limiting edits of older messages just now: wait a while before running it again."] : []),
    ...r.stops,
    ...(r.incomplete ? ["The redraw was incomplete: run /redemptionupdate redraw:True again."] : again ? ["Run /redemptionupdate redraw:True again for the rest."] : []),
  ];
}

/** /redemptionupdate event:? redraw:? — publishes the picked draft (only then), then refreshes the posts of every live event; with `redraw`,
 *  also the admins' and completed posts of the uses already made (of the picked event only, when one is). The reply is private.
 *  `by`: the admin's Discord id. */
export async function redemptionUpdateCmd(leagueId: string, input: { eventId?: string; by: string; redraw?: boolean }, deps: UpdateDeps = realUpdateDeps): Promise<string> {
  const started = deps.now().getTime();
  const lines: string[] = [], warnings: string[] = [];
  let live: LiveResult | null = null;
  const post = async () => { live = await deps.live(leagueId); };
  try {
    if (input.eventId) {
      if (!isId(input.eventId)) return "Pick an event from the list as you type.";
      const db = await deps.db(leagueId);
      const event = await db.event(input.eventId);
      if (!event) return "That event doesn't exist any more.";
      if (isPublished(event)) lines.push(`**${event.title}** was already live.`);
      else {
        const done = await publishAndPost(db, deps.now(), { eventId: event.id, by: input.by }, post, async () => (await deps.season?.(leagueId)) ?? null);
        if (!done.ok) return done.error;
        lines.push(`Published **${done.title}**: members can see it on the site now.`);
      }
    }
    if (!live) await post();
  } catch (e) {
    if (e instanceof RedemptionsUnavailable) return [...lines, e.message].join("\n");
    throw e;
  }
  const r = live as LiveResult | null;
  if (!r) lines.push("The Discord posts couldn't be refreshed. Run /redemptionupdate again.");
  else if (!r.channels) lines.push("There are no Redemption channels in this server yet, so nothing was posted. Run /redemptionchannels, then /redemptionupdate.");
  else {
    if (r.posted.length) lines.push(`#redemption-info and #redemption-tracker are up to date for ${r.posted.map((t) => `**${t}**`).join(", ")}.`);
    else if (!r.problems.length) lines.push("No events are live, so there was nothing to post. A draft is only published when you pick it with `event:`.");
    if (r.queued != null) lines.push(r.queued ? `Admins' queue: posted ${r.queued} missing ${r.queued === 1 ? "post" : "posts"}.` : "Admins' queue: posted 0, no missing posts.");
    warnings.push(...r.problems.slice(0, 10));
    if (input.redraw) {
      const done = await deps.redraw?.(leagueId, { eventId: input.eventId, deadline: started + REDRAW_MS });
      if (done) {
        lines.push(...redrawLines(done));
        warnings.push(...done.problems.slice(0, 5));
      }
    }
  }
  return [...lines, ...warnings.map((p) => `⚠️ ${p}`)].join("\n").slice(0, 1990);
}

export type BoxDeps = { isAdmin(i: AdminCheckable): Promise<boolean>; events(leagueId: string): Promise<RedemptionEvent[]> };
const realBoxDeps: BoxDeps = {
  isAdmin: isLeagueAdmin,
  events: async (leagueId) => (await import("@/lib/redemptions/db")).loadEvents(leagueId),
};

/** The event box: this league's drafts and live events, for admins only (a draft's name must not show to anyone else). Never throws. */
export async function redemptionEventChoices(i: AdminCheckable, leagueId: string, typed: string, deps: BoxDeps = realBoxDeps): Promise<{ name: string; value: string }[]> {
  try {
    if (!(await deps.isAdmin(i))) return [];
    const q = typed.trim().toLowerCase();
    return (await deps.events(leagueId))
      // a wheel is posted on its own page: its draft can't be published here
      .filter((e) => e.kind !== "wheel" || isPublished(e))
      .filter((e) => !q || e.title.toLowerCase().includes(q))
      .sort((a, b) => Number(isPublished(a)) - Number(isPublished(b))) // drafts first
      .slice(0, 25)
      .map((e) => ({ name: `${e.title} (${isPublished(e) ? "live" : "draft"})`.slice(0, 100), value: e.id }));
  } catch (e) {
    console.error("discord /redemptionupdate autocomplete failed", e);
    return [];
  }
}

// ---------- the buttons ----------

export type TapDeps = {
  /** The league linked to the server the button was tapped in. */
  leagueId(guildId: string): Promise<string | null>;
  db(leagueId: string): Promise<GrantQueueDb>;
  /** The league's redemption inventory, for item names. Left out (tests): the built-in one. */
  catalog?(leagueId: string): Promise<Catalog>;
  /** The league's other uses, for a fixed boost's exact numbers on the redrawn post. Left out (tests): its plain effect. */
  others?(leagueId: string): Promise<QueueRow[]>;
  /** After the answer: the posts that follow what was done. */
  done(what: "applied" | "cancelled", e: { leagueId: string; messageId: string }): Promise<void> | void;
  now(): Date;
};
const realTapDeps: TapDeps = {
  leagueId: async (guildId) => (await (await import("./links")).leagueForGuild(guildId).catch(() => null))?.id ?? null,
  db: async (leagueId) => (await import("@/lib/redemptions/db")).grantQueueDb(leagueId),
  catalog: async (leagueId) => (await import("@/lib/redemptions/inventoryDb")).inventoryOrDefault(leagueId),
  others: async (leagueId) => (await import("@/lib/redemptions/db")).loadStackableUses(leagueId),
  done: async (what, e) => {
    const { afterResponse } = await import("@/lib/store/site");
    const hooks = await import("@/lib/redemptions/hooks");
    afterResponse(() => (what === "applied" ? hooks.afterGrantApplied(e) : hooks.afterGrantCancelled(e)));
  },
  now: () => new Date(),
};

/** Applied or Cancel from a button: the rules are the site's queue (redemptions/queue.ts). The caller has checked the tapper's admin role;
 *  the use is looked for in the server's own league only. */
async function grantQueueAction(guildId: string, by: string, action: "apply" | "cancel", requestId: string, reason: string | undefined, deps: TapDeps = realTapDeps) {
  const leagueId = await deps.leagueId(guildId);
  if (!leagueId) return { status: 404, body: { ok: false, error: "This server isn't linked to a league." } as Record<string, unknown> };
  const work: GrantQueueDeps = { db: await deps.db(leagueId), now: () => deps.now(), log: (m) => console.error(m) };
  const r = action === "apply" ? await applyUse(grantApplyDeps(work), { requestId, by }) : await cancelGrantUse(work, { requestId, by, reason });
  let view: ReturnType<typeof grantViewOf> | undefined;
  if (r.row) {
    const catalog = await deps.catalog?.(leagueId), load = deps.others;
    const others = load ? await othersFor([r.row], catalog ?? DEFAULT_REDEMPTION_CATALOG, () => load(leagueId)) : undefined;
    view = grantViewOf(r.row, { catalog, others });
  }
  if (!r.ok) return { status: queueStatus(r.code), body: { ok: false, code: r.code, error: r.error, ...(view ? { view } : {}) } as Record<string, unknown> };
  // never part of the answer: what was done is done
  try { await deps.done(r.outcome, { leagueId, messageId: `${GRANT_PREFIX}${requestId}` }); } catch (e) { console.error("redemptions: couldn't start the posts after a button", e); }
  return { status: 200, body: { ok: true, outcome: r.outcome, view } as Record<string, unknown> };
}

export const grantQueueEnv = (deps: TapDeps = realTapDeps, isAdmin: (i: AdminCheckable) => Promise<boolean> = isLeagueAdmin): QueueEnv => ({
  isAdmin,
  port: { act: (guildId, action, rid, by, reason) => grantQueueAction(guildId, by, action, rid, reason, deps) },
  cancelReady: async () => true,
  ids: GRANT_QUEUE_IDS,
});
