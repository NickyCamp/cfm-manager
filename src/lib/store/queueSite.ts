// The admin queue's server side (Nick, 2026-12-16, store rebuild phase 5): who may use it, what the admin page shows, and the work behind
// the page's Applied / Cancel buttons and the Discord ones in the admins' channel. The rules and the order of things are queue.ts (pure,
// tested); this connects them to the signed-in admin, UnbelievaBoat, the database and the Discord posts.
import { currentUser } from "@/lib/supabase/server";
import { getLeagueData } from "@/lib/league/load";
import { isCommissioner } from "@/lib/marketStore";
import { leagueForGuildStrict } from "@/lib/discord/links";
import { discordOfUser } from "@/lib/tickets";
import { afterResponse, loadReview, storeSetupStrict, type ActionReply, type ReviewRow, type Setup } from "./site";
import { loadStackableUses } from "@/lib/redemptions/db";
import { othersFor } from "./boostText";
import type { redrawOtherPosts as RedrawOthers } from "@/lib/discord/storeQueue";
import { applyUse, cancelUse, CANCEL_OFF, queueStatus, type QueueDeps } from "./queue";
import { loadQueueLists, loadUse, queueCancelReady, queueDb } from "./queueDb";
import { viewOf, type QueueRow, type QueueView } from "./queueText";
import { isRequestId, StoreUnavailable } from "./actions";
import { catalogOrDefault } from "./catalogDoc/db";
import { makeUbPort } from "./ub";

const namesOf = (setup: Setup) => (setup.lg.settings?.storeTracker as { names?: Record<string, string> } | undefined)?.names;

/**
 * Applied or Cancel for one use of this league, by an admin (`by`: their Discord id, else their site user id). The caller has already
 * checked the admin. After the answer has gone out, the use's post in the admins' channel is posted or edited, and a cancelled use
 * marks its season's chart to be drawn again (its use no longer counts).
 */
export async function runQueueAction(setup: Setup, by: string, action: "apply" | "cancel", requestId: string, reason?: unknown): Promise<ActionReply> {
  const leagueId = setup.lg.id, messageId = `site:${requestId}`;
  // the queue goes on with the built-in catalog when the league's can't be read
  const catalog = await catalogOrDefault(leagueId);
  const deps: QueueDeps = {
    catalog,
    ub: makeUbPort(setup.cfg), db: queueDb(leagueId), now: () => new Date(), log: (m) => console.error(m),
    flagged: (n) => afterResponse(async () => { const { postFlagNotice } = await import("@/lib/discord/storeQueue"); await postFlagNotice(leagueId, n); }),
  };
  // before migration 0021 nothing is claimed, given or changed by a cancel
  if (action === "cancel" && !(await queueCancelReady().catch(() => false))) {
    return { status: queueStatus("not_ready"), body: { ok: false, code: "not_ready", error: CANCEL_OFF } };
  }
  const r = action === "apply" ? await applyUse(deps, { requestId, by }) : await cancelUse(deps, { requestId, by, reason });
  let row: QueueRow | undefined = r.row;
  if (!r.ok && r.code === "unconfirmed" && !row) row = (await loadUse(leagueId, messageId)) ?? undefined;
  const others = row ? await othersFor([row], catalog, () => loadStackableUses(leagueId)) : undefined;
  const view: QueueView | undefined = row ? viewOf(row, { names: namesOf(setup), catalog, others }) : undefined;
  if (r.ok || r.code === "handled" || r.code === "unconfirmed") {
    afterResponse(async () => { const { refreshQueueMessage } = await import("@/lib/discord/storeQueue"); await refreshQueueMessage(leagueId, messageId); });
  }
  if (r.ok && r.outcome === "applied") {
    // tell #store-completed (tagging the member); the check against Madden edits that post later. After the answer: it can't change or delay Applied.
    afterResponse(async () => {
      const { refreshCompletedMessage } = await import("@/lib/discord/storeQueue");
      await refreshCompletedMessage(leagueId, messageId);
      await redrawStoreOthers(leagueId, r.row);
    });
  }
  if (r.ok && r.outcome === "cancelled") {
    // the tracker first: the other posts take what's left of the route's time
    afterResponse(async () => {
      try { const { markStoreDirty } = await import("@/lib/discord/storeTracker"); await markStoreDirty(leagueId, r.row.usedAt); } finally { await redrawStoreOthers(leagueId, r.row); }
    });
  }
  // a cancel that wasn't confirmed leaves the use 'cancelling': nothing certain can be said on top of it
  if (action === "cancel" && !r.ok && (r.code === "unconfirmed" || r.code === "unavailable")) {
    afterResponse(async () => { const now = await loadUse(leagueId, messageId); if (now?.status === "cancelling") await redrawStoreOthers(leagueId, now); });
  }
  if (r.ok) return { status: 200, body: { ok: true, outcome: r.outcome, ...(view ? { view } : {}) } };
  return { status: queueStatus(r.code), body: { ok: false, code: r.code, error: r.error, ...(r.needsAdmin ? { needsAdmin: true } : {}), ...(view ? { view } : {}) } };
}

/** What redrawing the other posts after a store use changed needs from outside (the tests stand fakes in for it). */
export type RedrawDeps = Parameters<typeof RedrawOthers>[1];
const realRedraw = (leagueId: string): RedrawDeps => ({
  uses: () => loadStackableUses(leagueId),
  store: async (messageId) => (await import("@/lib/discord/storeQueue")).redrawQueuePost(leagueId, messageId),
  grant: async (messageId) => (await import("@/lib/discord/redemptionTracker")).refreshGrantPost(leagueId, messageId),
  log: (m) => console.error(m),
  refunds: async (players) => (await import("@/lib/discord/refundQueue")).redrawRefundPosts(leagueId, players),
});

/** After a store use was applied, cancelled, left 'cancelling' or settled by hand (or its check against Madden moved): the other waiting posts
 *  on its players, store and redeemed. Never throws. */
export async function redrawStoreOthers(leagueId: string, changed: QueueRow, deps: RedrawDeps = realRedraw(leagueId)): Promise<void> {
  const { redrawOtherPosts } = await import("@/lib/discord/storeQueue");
  await redrawOtherPosts(changed, deps);
}

/** What the site's route needs from outside (a fake stands in for it in the tests). */
export type SiteQueueDeps = {
  setup(slug: string): Promise<Setup | null>;
  userId(): Promise<string | null>;
  isAdmin(leagueId: string, userId: string): Promise<boolean>;
  discordId(userId: string): Promise<string | null>;
  run(setup: Setup, by: string, action: "apply" | "cancel", requestId: string, reason?: unknown): Promise<ActionReply>;
};
const realSiteDeps: SiteQueueDeps = {
  setup: (slug) => storeSetupStrict(slug),
  userId: async () => (await currentUser().catch(() => null))?.id ?? null,
  isAdmin: (leagueId, userId) => isCommissioner(leagueId, userId),
  discordId: async (userId) => (await discordOfUser(userId).catch(() => null))?.id ?? null,
  run: runQueueAction,
};

/** A setup read that failed is not "no store": it's logged and answered as such. */
const SETUP_UNREAD = "Couldn't load this league's store just now. Try again in a minute.";
const unread = (e: unknown): "unread" => { console.error("store queue: couldn't read the league's store setup", (e as Error).message); return "unread"; };

/** POST .../store/queue  { action: "apply" | "cancel", requestId, reason? }: a league admin handles a waiting use. */
export async function siteQueueAction(slug: string, input: Record<string, unknown>, deps: SiteQueueDeps = realSiteDeps): Promise<ActionReply> {
  const setup = await deps.setup(slug).catch(unread);
  if (setup === "unread") return { status: 503, body: { ok: false, error: SETUP_UNREAD } };
  if (!setup) return { status: 404, body: { ok: false, error: "This league doesn't have a store yet." } };
  const userId = await deps.userId();
  if (!userId) return { status: 401, body: { ok: false, error: "Sign in first." } };
  if (!(await deps.isAdmin(setup.lg.id, userId).catch(() => false))) return { status: 403, body: { ok: false, error: "Only league admins can handle store uses." } };
  const action = input.action;
  if ((action !== "apply" && action !== "cancel") || !isRequestId(input.requestId)) return { status: 400, body: { ok: false, error: "That request wasn't understood." } };
  const by = (await deps.discordId(userId)) ?? userId;
  return deps.run(setup, by, action, input.requestId, input.reason);
}

/** Applied / Cancel from the Discord buttons: the tapper's admin role was checked by the caller (storeQueue.ts queueTap). The use must belong to the league linked to this server. */
export async function discordQueueAction(guildId: string, by: string, action: "apply" | "cancel", requestId: string, reason?: unknown,
  read: { league: typeof leagueForGuildStrict; setup: typeof storeSetupStrict } = { league: leagueForGuildStrict, setup: storeSetupStrict }): Promise<ActionReply> {
  const setup = await read.league(guildId).then((lg) => (lg ? read.setup(lg.slug) : null)).catch(unread);
  if (setup === "unread") return { status: 503, body: { ok: false, error: SETUP_UNREAD } };
  if (!setup) return { status: 404, body: { ok: false, error: "This server's league doesn't have a store yet." } };
  if (!isRequestId(requestId)) return { status: 400, body: { ok: false, error: "That request wasn't understood." } };
  return runQueueAction(setup, by, action, requestId, reason);
}

// ---------- the admin page ----------

export type QueuePage =
  | { state: "off" }
  | { state: "unread" }
  | { state: "signin" }
  | { state: "forbidden" }
  | {
    state: "ready";
    pending: QueueView[];
    history: QueueView[];
    /** Applied in the last 30 days but never seen in Madden. null: couldn't be read. */
    notMatched: QueueView[] | null;
    review: ReviewRow[] | null;
    /** Cancel is switched on (migration 0021). */
    cancelReady: boolean;
    /** Things that went wrong loading, in plain words. */
    problems: string[];
    /** The admins' Discord channel is set up (the tracker found it). */
    channel: boolean;
  };

export async function loadQueuePage(slug: string, read: typeof storeSetupStrict = storeSetupStrict): Promise<QueuePage> {
  const setup = await read(slug).catch(unread);
  if (setup === "unread") return { state: "unread" };
  if (!setup) return { state: "off" };
  const user = await currentUser().catch(() => null);
  if (!user) return { state: "signin" };
  if (!(await isCommissioner(setup.lg.id, user.id).catch(() => false))) return { state: "forbidden" };
  const problems: string[] = [];
  const viewer = (await discordOfUser(user.id).catch(() => null))?.id ?? null;
  const [catalog, lists, review, cancelReady, d] = await Promise.all([
    catalogOrDefault(setup.lg.id),
    loadQueueLists(setup.lg.id).catch((e) => { problems.push(e instanceof StoreUnavailable ? e.message : "Couldn't read the queue. Try again in a minute."); return null; }),
    loadReview(setup, viewer).catch(() => null),
    queueCancelReady().catch(() => false),
    getLeagueData(slug).catch(() => null),
  ]);
  // a use saved before the team was kept in its details: the team its first player is on now
  const teams = new Map(d?.teams.map((t) => [t.id, t.abbr] as const));
  const owner = new Map(d?.players.map((p) => [String(p.id), p.team] as const));
  const teamOfPlayer = (id: string) => { const t = owner.get(id); return t == null ? undefined : teams.get(t); };
  const names = namesOf(setup);
  const others = await othersFor([...(lists?.pending ?? []), ...(lists?.history ?? []), ...(lists?.notMatched ?? [])], catalog, () => loadStackableUses(setup.lg.id));
  const st = setup.lg.settings?.storeTracker as { queueChannelId?: string } | undefined;
  return {
    state: "ready", problems, review, cancelReady, channel: Boolean(st?.queueChannelId),
    pending: (lists?.pending ?? []).map((r) => viewOf(r, { names, teamOfPlayer, catalog, others })),
    history: (lists?.history ?? []).map((r) => viewOf(r, { names, teamOfPlayer, catalog, others })),
    notMatched: lists?.notMatched?.map((r) => viewOf(r, { names, teamOfPlayer, catalog, others })) ?? null,
  };
}
