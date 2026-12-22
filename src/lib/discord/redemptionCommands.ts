// /redemptionupdate (and its event box), and the Applied / Cancel buttons on a redeemed item's post in #admin-redemptions.
// Drafts are surprises: only a tapper or typer with the server's admin role (admin.ts) gets anything here.
import { isLeagueAdmin, type AdminCheckable } from "./admin";
import { GRANT_QUEUE_IDS, refreshLiveEvents, type LiveResult } from "./redemptionTracker";
import type { QueueEnv } from "./storeQueue";
import { isId, publishAndPost, RedemptionsUnavailable, type RedemptionDb } from "@/lib/redemptions/actions";
import { isPublished } from "@/lib/redemptions/holdings";
import { cancelGrantUse, grantApplyDeps, grantViewOf, type GrantQueueDb, type GrantQueueDeps } from "@/lib/redemptions/queue";
import { GRANT_PREFIX } from "@/lib/redemptions/use";
import type { RedemptionEvent } from "@/lib/redemptions/types";
import { applyUse, queueStatus } from "@/lib/store/queue";
import type { Catalog } from "@/lib/store/catalogDoc/types";

export type UpdateDeps = {
  db(leagueId: string): Promise<RedemptionDb>;
  /** Posts or edits every live event's info and tracker posts. */
  live(leagueId: string): Promise<LiveResult>;
  now(): Date;
};
const realUpdateDeps: UpdateDeps = {
  db: async (leagueId) => (await import("@/lib/redemptions/db")).redemptionDb(leagueId),
  live: (leagueId) => refreshLiveEvents(leagueId),
  now: () => new Date(),
};

/** /redemptionupdate event:? — publishes the picked draft (only then), then refreshes the posts of every live event. The reply is private.
 *  `by`: the admin's Discord id. */
export async function redemptionUpdateCmd(leagueId: string, input: { eventId?: string; by: string }, deps: UpdateDeps = realUpdateDeps): Promise<string> {
  const lines: string[] = [];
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
        const done = await publishAndPost(db, deps.now(), { eventId: event.id, by: input.by }, post);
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
    if (r.problems.length) lines.push(...r.problems.slice(0, 10).map((p) => `⚠️ ${p}`));
  }
  return lines.join("\n");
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
  /** After the answer: the posts that follow what was done. */
  done(what: "applied" | "cancelled", e: { leagueId: string; messageId: string }): Promise<void> | void;
  now(): Date;
};
const realTapDeps: TapDeps = {
  leagueId: async (guildId) => (await (await import("./links")).leagueForGuild(guildId).catch(() => null))?.id ?? null,
  db: async (leagueId) => (await import("@/lib/redemptions/db")).grantQueueDb(leagueId),
  catalog: async (leagueId) => (await import("@/lib/redemptions/inventoryDb")).inventoryOrDefault(leagueId),
  done: async (what, e) => {
    const { afterResponse } = await import("@/lib/store/site");
    const hooks = await import("@/lib/redemptions/hooks");
    afterResponse(() => (what === "applied" ? hooks.afterGrantApplied(e) : hooks.afterGrantCancelled(e)));
  },
  now: () => new Date(),
};

/** Applied or Cancel from a button: the rules are the site's queue (redemptions/queue.ts). The caller has checked the tapper's admin role;
 *  the use is looked for in the server's own league only. */
export async function grantQueueAction(guildId: string, by: string, action: "apply" | "cancel", requestId: string, reason: string | undefined, deps: TapDeps = realTapDeps) {
  const leagueId = await deps.leagueId(guildId);
  if (!leagueId) return { status: 404, body: { ok: false, error: "This server isn't linked to a league." } as Record<string, unknown> };
  const work: GrantQueueDeps = { db: await deps.db(leagueId), now: () => deps.now(), log: (m) => console.error(m) };
  const r = action === "apply" ? await applyUse(grantApplyDeps(work), { requestId, by }) : await cancelGrantUse(work, { requestId, by, reason });
  const view = r.row ? grantViewOf(r.row, { catalog: await deps.catalog?.(leagueId) }) : undefined;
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
