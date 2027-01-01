// The server side of refunds (Nick, 2026-12-25): who may ask and who may handle one, the work behind the inventory tab's Refund button, the
// admin pages and the Discord buttons, and what is posted and redrawn afterwards. The rules are rules.ts and actions.ts (pure, tested);
// this connects them to the signed-in user, the database, UnbelievaBoat and Discord.
import { currentUser, supabaseAdmin } from "@/lib/supabase/server";
import { getLeagueData } from "@/lib/league/load";
import { isCommissioner, isMember, teamsOfUser } from "@/lib/marketStore";
import { discordLinkOf } from "@/lib/tickets";
import { leagueForGuildStrict } from "@/lib/discord/links";
import { postRefund, postRefundFlag } from "@/lib/discord/refundQueue";
import { isRequestId } from "@/lib/store/actions";
import { catalogOrDefault, loadCatalog } from "@/lib/store/catalogDoc/db";
import type { Catalog } from "@/lib/store/catalogDoc/types";
import { viewOf, type QueueRow } from "@/lib/store/queueText";
import { managersByTeam } from "@/lib/discord/gameChannels";
import { grantViewOf } from "@/lib/redemptions/queue";
import { afterResponse, storeSetupStrict, type ActionReply } from "@/lib/store/site";
import { siteDb } from "@/lib/store/siteDb";
import { makeUbPort } from "@/lib/store/ub";
import { loadStackableUses, redemptionDb, redemptionPostDb } from "@/lib/redemptions/db";
import { inventoryOrDefault } from "@/lib/redemptions/inventoryDb";
import { unlockItem } from "@/lib/redemptions/unlock";
import { hasAdvance } from "@/lib/redemptions/holdings";
import { asOfUseBy, weekHeld, type Held, type SeasonNow } from "@/lib/redemptions/wheel";
import { applyRefund, cancelRefund, refundStatusCode, requestRefund, settleRefund, type Applied, type RefundDeps, type RefundFail } from "./actions";
import { NOT_READY, loadAppliedUses, loadRefunds, loadUsesByIds, refundDb, tableOf } from "./db";
import type { Refund, RefundKind, UndoLine } from "./rules";
import { refundViewOf, type RefundView } from "./text";
import { undoLines, type UndoData } from "./undo";

type League = { id: string; slug: string };

const LOOKUP_FAILED = "Couldn't check your Discord link just now. Try again in a minute.";
const reply = (status: number, error: string): ActionReply => ({ status, body: { ok: false, error } });

async function slugOf(leagueId: string): Promise<string> {
  const { data, error } = await supabaseAdmin().from("leagues").select("slug").eq("id", leagueId).maybeSingle();
  if (error || !data) throw new Error(error?.message || "no such league");
  return data.slug as string;
}

const catalogFor = (leagueId: string, kind: RefundKind): Promise<Catalog> => (kind === "store" ? catalogOrDefault(leagueId) : inventoryOrDefault(leagueId));

async function undoData(slug: string): Promise<UndoData> {
  const d = await getLeagueData(slug).catch(() => null);
  return d ? { players: d.players, pulledAt: d.pulledAt ?? null } : null;
}

/** The refund's view, its undo worked out against the league as it stands. */
async function usesOf(leagueId: string, refunds: readonly Refund[]): Promise<Map<string, QueueRow>> {
  const out = new Map<string, QueueRow>();
  for (const kind of ["store", "grant"] as const) {
    const ids = refunds.filter((r) => r.kind === kind).map((r) => r.useMessageId);
    if (ids.length) for (const [id, row] of await loadUsesByIds(leagueId, tableOf(kind), ids)) out.set(id, row);
  }
  return out;
}

async function viewsOf(league: League, refunds: Refund[]): Promise<RefundView[]> {
  if (!refunds.length) return [];
  // one read per table; a failed one throws, so a waiting refund never silently drops out of the list
  const uses = await usesOf(league.id, refunds);
  const found = refunds.flatMap((r) => {
    const use = uses.get(r.useMessageId);
    if (!use) console.error(`refunds: the use of ${r.requestId} (${r.useMessageId}) isn't there any more`);
    return use ? [{ r, use }] : [];
  });
  const catalogs = new Map<RefundKind, Catalog>();
  for (const kind of new Set(found.map((x) => x.r.kind))) catalogs.set(kind, await catalogFor(league.id, kind));
  const [data, others] = await Promise.all([
    undoData(league.slug),
    loadStackableUses(league.id).catch((e) => { console.error(`refunds: couldn't read the other uses, so the plain change is shown: ${(e as Error).message}`); return undefined; }),
  ]);
  return found.map(({ r, use }) => refundViewOf(r, use, { catalog: catalogs.get(r.kind)!, others, data }));
}

export async function loadRefundView(leagueId: string, requestId: string): Promise<RefundView | null> {
  const refund = await refundDb(leagueId).get(requestId);
  if (!refund) return null;
  return (await viewsOf({ id: leagueId, slug: await slugOf(leagueId) }, [refund]))[0] ?? null;
}

/** The waiting refunds and their players: which posts a change to a player's uses redraws. */
export async function openRefundPlayers(leagueId: string): Promise<{ requestId: string; queueMessageId: string | null; players: string[] }[]> {
  const open = await loadRefunds(leagueId, { open: true });
  const uses = await usesOf(leagueId, open);
  return open.map((r) => ({ requestId: r.requestId, queueMessageId: r.queueMessageId, players: uses.get(r.useMessageId)?.details.players.map((p) => p.id) ?? [] }));
}

/** The admin pages' list of refunds waiting. null: refunds aren't switched on (migration 0036 not run), and the page shows nothing of them.
 *  "error": they couldn't be read just now, which the page says. */
export async function loadAdminRefunds(leagueId: string, slug: string, kind: RefundKind): Promise<RefundView[] | null | "error"> {
  try {
    return await viewsOf({ id: leagueId, slug }, (await loadRefunds(leagueId, { open: true })).filter((r) => r.kind === kind));
  } catch (e) {
    console.error(`refunds: couldn't read the waiting refunds: ${(e as Error).message}`);
    return (e as Error).message === NOT_READY ? null : "error";
  }
}

/** One applied use of a member who manages no team now (Nick, 2026-12-25): no team's inventory tab lists it, so the admin pages do. */
export type FormerUse = { useId: string; discordId: string; item: string; players: string[]; usedAt: string; appliedAt: string | null };

/** The applied uses of members who no longer manage a team, with no refund going on. null: refunds aren't switched on. "error": couldn't
 *  be read just now. */
export async function loadFormerUses(leagueId: string, slug: string, kind: RefundKind): Promise<FormerUse[] | null | "error"> {
  try {
    const [refunds, d] = await Promise.all([loadRefunds(leagueId), getLeagueData(slug)]);
    if (!d) throw new Error("the league data couldn't be read");
    const managers = new Set((await managersByTeam(leagueId, d.teams, { strict: true })).values());
    const live = new Set(refunds.filter((r) => r.status !== "cancelled").map((r) => r.useMessageId));
    const rows = (await loadAppliedUses(leagueId, tableOf(kind))).filter((r) => !managers.has(r.discordUserId) && !live.has(r.messageId));
    if (!rows.length) return [];
    const catalog = await catalogFor(leagueId, kind);
    return rows.map((r) => {
      const v = kind === "store" ? viewOf(r, { catalog }) : grantViewOf(r, { catalog });
      return { useId: v.requestId, discordId: r.discordUserId, item: v.item, players: v.players.map((p) => `${p.name} (${p.position})${p.todo ? `: ${p.todo}` : ""}`), usedAt: r.usedAt, appliedAt: r.appliedAt };
    });
  } catch (e) {
    console.error(`refunds: couldn't read the former managers' uses: ${(e as Error).message}`);
    return (e as Error).message === NOT_READY ? null : "error";
  }
}

// ---------- the work ----------

async function depsFor(league: League, kind: RefundKind): Promise<RefundDeps> {
  // a redeemed use moves no Tickets or items: no store is needed, only the member's lock
  const setup = kind === "store" ? await storeSetupStrict(league.slug) : null;
  let catalog: Catalog;
  if (kind === "store") {
    const loaded = await loadCatalog(league.id);
    if (!loaded.ok) throw new Error(loaded.error);
    catalog = loaded.catalog;
  } else catalog = await inventoryOrDefault(league.id);
  return {
    db: refundDb(league.id), store: siteDb(league.id), ub: setup ? makeUbPort(setup.cfg) : null, catalog, now: () => new Date(), log: (m) => console.error(m),
    flagged: (n) => afterResponse(() => postRefundFlag(league.id, kind, n)),
  };
}

/** What the admin is asked to undo, saved with the refund when it is applied. */
async function undoFor(league: League, use: QueueRow, catalog: Catalog) {
  const [data, others] = await Promise.all([undoData(league.slug), loadStackableUses(league.id).catch(() => undefined)]);
  return undoLines(use, others, data, catalog);
}

const failed = (f: RefundFail, view?: RefundView | null): ActionReply => ({ status: refundStatusCode(f.code), body: { ok: false, code: f.code, error: f.error, ...(f.needsAdmin ? { needsAdmin: true } : {}), ...(view ? { view } : {}) } });

/** After a refund was applied: its posts, the use's own post, the other posts on the player, and the trackers. Each on its own. */
async function afterApplied(league: League, r: Applied): Promise<void> {
  const step = async (work: () => Promise<unknown>) => { try { await work(); } catch (e) { console.error(`refunds: after ${r.refund.requestId}: ${(e as Error).message}`); } };
  const messageId = r.use.messageId;
  await step(() => postRefund(league.id, r.refund.requestId, "applied"));
  if (r.refund.kind === "store") {
    await step(async () => {
      const { markStoreDirty } = await import("@/lib/discord/storeTracker");
      await markStoreDirty(league.id, r.use.usedAt);
      if (r.boughtAt) await markStoreDirty(league.id, r.boughtAt);
    });
    await step(async () => { const { refreshQueueMessage } = await import("@/lib/discord/storeQueue"); await refreshQueueMessage(league.id, messageId); });
    await step(async () => { const { redrawStoreOthers } = await import("@/lib/store/queueSite"); await redrawStoreOthers(league.id, r.use); });
    return;
  }
  await step(async () => {
    const tracker = await import("@/lib/discord/redemptionTracker");
    await tracker.refreshGrantPost(league.id, messageId);
    const use = await redemptionPostDb(league.id).use(messageId);
    if (use) await tracker.refreshEventTracker(league.id, use.eventId);
    await tracker.redrawOthersOf(league.id, messageId, tracker.realPostDeps());
  });
}

export type RefundAction = "apply" | "cancel" | "settle";

/** Applied, Cancel or settle of one refund of this league, by an admin the caller has checked (`by`: their Discord id, else user id). */
export async function runRefundAction(league: League, by: string, action: RefundAction, requestId: string, extra: { reason?: unknown; outcome?: unknown } = {}, env: RefundEnv = realEnv): Promise<ActionReply> {
  let deps: RefundDeps, row: Refund | null;
  try {
    row = await env.refund(league.id, requestId);
    if (!row) return reply(404, "That refund isn't in the queue (or it belongs to another league). Reload the page.");
    deps = await env.depsFor(league, row.kind);
  } catch (e) {
    console.error(`refunds: couldn't start ${action} of ${requestId}: ${(e as Error).message}`);
    return reply(503, (e as Error).message || "Couldn't read the refund. Try again in a minute.");
  }
  const view = () => env.view(league.id, requestId).catch((e) => { console.error(`refunds: couldn't read ${requestId} for the reply: ${(e as Error).message}`); return null; });
  if (action === "apply") {
    const catalog = deps.catalog;
    const r = await applyRefund(deps, { requestId, by, undo: (use) => env.undo(league, use, catalog) });
    if (!r.ok) {
      env.after(() => postRefund(league.id, requestId, "redraw"));
      return failed(r, await view());
    }
    env.after(() => afterApplied(league, r));
    return { status: 200, body: { ok: true, outcome: "applied", view: await view() } };
  }
  const r = action === "cancel" ? await cancelRefund(deps, { requestId, by, reason: extra.reason }) : await settleRefund(deps, { requestId, by, outcome: extra.outcome });
  if (!r.ok) return failed(r, await view());
  env.after(() => postRefund(league.id, requestId, action === "cancel" ? "cancelled" : "redraw"));
  return { status: 200, body: { ok: true, outcome: action, view: await view() } };
}

/** Applied / Cancel from the Discord buttons: the tapper's admin role was checked by the caller. */
export async function discordRefundAction(guildId: string, by: string, action: "apply" | "cancel", requestId: string, reason?: unknown, env: RefundEnv = realEnv): Promise<ActionReply> {
  if (!isRequestId(requestId)) return reply(400, "That request wasn't understood.");
  const league = await env.leagueForGuild(guildId).catch((e) => { console.error(`refunds: couldn't find the league of server ${guildId}: ${(e as Error).message}`); return null; });
  if (!league) return reply(404, "Couldn't find this server's league. Try again in a minute.");
  // the request is read in this server's own league: another league's request is "not in the queue"
  return runRefundAction(league, by, action, requestId, { reason }, env);
}

const realEnv: RefundEnv = {
  depsFor, teamPlayers, eventUseBy,
  refund: (leagueId, requestId) => refundDb(leagueId).get(requestId),
  leagueForGuild: async (guildId) => { const lg = await leagueForGuildStrict(guildId); return lg ? { id: lg.id, slug: lg.slug } : null; },
  undo: undoFor,
  view: loadRefundView,
  after: afterResponse,
};

/** For the tests: the request with its reads and posts passed in. */
export const askForRefundWith = askForRefund;

// ---------- the site's route ----------

/** What the route needs to know about who is asking (fakes in the tests). */
export type RefundSiteDeps = {
  league(slug: string): Promise<League | null>;
  userId(): Promise<string | null>;
  isAdmin(leagueId: string, userId: string): Promise<boolean>;
  isMember(leagueId: string, userId: string): Promise<boolean>;
  /** The user's linked Discord id, null when they have none. Throws when it can't be looked up. */
  discordId(userId: string): Promise<string | null>;
  run: typeof runRefundAction;
  ask(league: League, who: Requester, input: { kind: RefundKind; useId: string }): Promise<ActionReply>;
  unlock(league: League, by: string, input: { redemptionId: unknown; optionItemId: unknown }): Promise<ActionReply>;
};
type Requester = { userId: string; discordId: string | null; admin: boolean };

async function teamPlayers(league: League, userId: string): Promise<Set<string> | null> {
  try {
    const [abbrs, d] = await Promise.all([teamsOfUser(league.id, userId), getLeagueData(league.slug)]);
    if (!d) return null;
    const mine = new Set(abbrs.map((a) => a.toLowerCase()));
    const teams = new Set(d.teams.filter((t) => mine.has(t.abbr.toLowerCase())).map((t) => t.id));
    return new Set(d.players.filter((p) => teams.has(p.team) && !p.gone).map((p) => String(p.id)));
  } catch (e) {
    console.error(`refunds: couldn't read the member's team: ${(e as Error).message}`);
    return null;
  }
}

/** What eventUseBy reads, so the tests can run a refund request over fakes. */
export type UseByReads = { client: typeof supabaseAdmin; season(leagueId: string): Promise<SeasonNow | null>; now(): Date };
const useByReads: UseByReads = {
  client: supabaseAdmin,
  season: async (leagueId) => (await import("@/lib/redemptions/seasonNow")).seasonNowOf(leagueId),
  now: () => new Date(),
};

/** The use-by of the event a redeemed use is from. Throws when it can't be read. */
export async function eventUseBy(leagueId: string, messageId: string, reads: UseByReads = useByReads): Promise<string | null> {
  const { data, error } = await reads.client().from("redemption_uses").select("event_id").eq("league_id", leagueId).eq("message_id", messageId).maybeSingle();
  if (error || !data) throw new Error(error?.message || "That use doesn't exist. Reload the page.");
  const event = await redemptionDb(leagueId, reads.client).event(String(data.event_id));
  if (!event) throw new Error("That event doesn't exist any more. Reload the page.");
  return refundUseBy(event, () => reads.season(leagueId), reads.now());
}

/** The use-by a refund of a redeemed use goes by. An advance deadline that has come but isn't stamped yet has closed refunds too.
 *  Throws when the league data can't say whether it has. */
export async function refundUseBy(event: Held, season: () => Promise<SeasonNow | null>, now: Date): Promise<string | null> {
  if (!hasAdvance(event) || event.useBy != null) return event.useBy;
  const stands = await season();
  if (weekHeld(event, stands, now) === "unknown") throw new Error("the league data, which says whether the deadline has come, couldn't be read");
  return asOfUseBy(event, stands, now);
}

/** What the request, Applied and the Discord buttons read and start, so the tests can run them over fakes (realEnv in production). */
export type RefundEnv = {
  depsFor(league: League, kind: RefundKind): Promise<RefundDeps>;
  /** The players on the member's teams; null when that can't be read. */
  teamPlayers(league: League, userId: string): Promise<Set<string> | null>;
  eventUseBy(leagueId: string, messageId: string): Promise<string | null>;
  refund(leagueId: string, requestId: string): Promise<Refund | null>;
  leagueForGuild(guildId: string): Promise<League | null>;
  undo(league: League, use: QueueRow, catalog: Catalog): Promise<UndoLine[] | null>;
  view(leagueId: string, requestId: string): Promise<RefundView | null>;
  /** Work after the reply (posts): never changes the reply. */
  after(work: () => Promise<unknown> | unknown): void;
};

async function askForRefund(league: League, who: Requester, input: { kind: RefundKind; useId: string }, env: RefundEnv = realEnv): Promise<ActionReply> {
  const messageId = `${input.kind === "store" ? "site" : "grant"}:${input.useId}`;
  let deps: RefundDeps, useBy: string | null = null, team: Set<string> | null = null;
  try {
    deps = await env.depsFor(league, input.kind);
    if (input.kind === "grant") useBy = await env.eventUseBy(league.id, messageId);
    if (!who.admin) team = await env.teamPlayers(league, who.userId);
  } catch (e) {
    console.error(`refunds: couldn't start a request: ${(e as Error).message}`);
    return reply(503, "Couldn't check that just now. Try again in a minute.");
  }
  const r = await requestRefund(deps, {
    kind: input.kind, useMessageId: messageId, requestId: crypto.randomUUID(), by: who.discordId ?? who.userId,
    asker: { discordId: who.discordId, admin: who.admin, team }, useBy,
  });
  if (!r.ok) return failed(r);
  env.after(() => postRefund(league.id, r.refund.requestId, "asked"));
  return { status: 200, body: { ok: true, requestId: r.refund.requestId } };
}

async function unlockFor(league: League, by: string, input: { redemptionId: unknown; optionItemId: unknown }): Promise<ActionReply> {
  try {
    const db = redemptionDb(league.id);
    const season = async () => (await import("@/lib/redemptions/seasonNow")).seasonNow(league.slug);
    const r = await unlockItem({ redemption: db.redemption, event: db.event, usesOf: db.usesOf, addUnlock: db.addUnlock! }, new Date(), { ...input, by }, season);
    if (!r.ok) { console.error(`redemptions: ${by} couldn't unlock ${String(input.optionItemId)} of pick ${String(input.redemptionId)}: ${r.error}`); return reply(r.code === "bad" ? 400 : r.code === "not_found" ? 404 : 409, r.error); }
    console.error(`redemptions: ${by} unlocked ${String(input.optionItemId)} of pick ${String(input.redemptionId)}`);
    afterResponse(async () => { const { postUnlock } = await import("@/lib/discord/redemptionTracker"); await postUnlock(league.id, { eventId: r.eventId, event: r.event, discordId: r.discordId, by, item: r.item, left: r.left }); });
    return { status: 200, body: { ok: true } };
  } catch (e) {
    console.error(`redemptions: unlocking ${String(input.optionItemId)} of pick ${String(input.redemptionId)} failed: ${(e as Error).message}`);
    return reply(503, (e as Error).message || "Couldn't unlock that. Try again in a minute.");
  }
}

const realSiteDeps: RefundSiteDeps = {
  league: async (slug) => {
    const { leagueBySlug } = await import("@/lib/discord/links");
    const lg = await leagueBySlug(slug);
    return lg ? { id: lg.id, slug } : null;
  },
  userId: async () => (await currentUser().catch(() => null))?.id ?? null,
  isAdmin: isCommissioner,
  isMember,
  discordId: async (userId) => (await discordLinkOf(userId))?.id ?? null,
  run: runRefundAction,
  ask: askForRefund,
  unlock: unlockFor,
};

/** POST .../refunds  { action: "request", kind, useId } (the member, or an admin) | { action: "apply" | "cancel", requestId, reason? } |
 *  { action: "settle", requestId, outcome } | { action: "unlock", redemptionId, optionItemId } (admins). The league is the URL's. */
export async function siteRefunds(slug: string, input: Record<string, unknown>, deps: RefundSiteDeps = realSiteDeps): Promise<ActionReply> {
  const league = await deps.league(slug);
  if (!league) return reply(404, "That league doesn't exist.");
  const userId = await deps.userId();
  if (!userId) return reply(401, "Sign in first.");
  const admin = await deps.isAdmin(league.id, userId).catch(() => false);
  const lookUp = () => deps.discordId(userId).catch((e) => { console.error(`refunds: couldn't look up ${userId}'s Discord: ${(e as Error).message}`); return undefined; });
  const action = input.action;
  if (action === "request") {
    const kind = input.kind, useId = input.useId;
    if ((kind !== "store" && kind !== "grant") || !isRequestId(useId)) return reply(400, "That request wasn't understood.");
    if (!admin && !(await deps.isMember(league.id, userId).catch(() => false))) return reply(403, "Only members of this league can ask for a refund.");
    const discordId = await lookUp();
    if (discordId === undefined) return reply(503, LOOKUP_FAILED);
    if (!admin && !discordId) return reply(403, "Link your Discord account first (/connect in the league's server).");
    return deps.ask(league, { userId, discordId, admin }, { kind, useId });
  }
  if (action !== "apply" && action !== "cancel" && action !== "settle" && action !== "unlock") return reply(400, "That request wasn't understood.");
  if (!admin) return reply(403, "Only league admins can do that.");
  // a lookup that fails is never read as "not linked": the own-refund checks go by this id
  const linked = await lookUp();
  if (linked === undefined) return reply(503, LOOKUP_FAILED);
  const by = linked ?? userId;
  if (action === "unlock") return deps.unlock(league, by, { redemptionId: input.redemptionId, optionItemId: input.optionItemId });
  if (!isRequestId(input.requestId)) return reply(400, "That request wasn't understood.");
  return deps.run(league, by, action, input.requestId, { reason: input.reason, outcome: input.outcome });
}
