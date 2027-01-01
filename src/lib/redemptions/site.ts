// The site's side of special redemptions: who may do what, what the pages show, and the routes' work. The rules are actions.ts and
// holdings.ts (pure, tested); this connects them to the signed-in user and the database (db.ts). No store is needed: any league can redeem.
import { cache } from "react";
import { currentUser, supabaseAdmin } from "@/lib/supabase/server";
import { leagueBySlug } from "@/lib/discord/links";
import { cachedSettingsWithRev } from "@/lib/leagueRowCache";
import { getLeagueData } from "@/lib/league/load";
import type { Player } from "@/lib/league/types";
import { isCommissioner, isMember, memberNames, viewer } from "@/lib/marketStore";
import { discordOfUser, userForDiscord } from "@/lib/tickets";
import { isRequestId, StoreUnavailable } from "@/lib/store/actions";
import { othersFor } from "@/lib/store/boostText";
import { cleanAdd, type PendingUse, type PlayerInfo, type UseRequest } from "@/lib/store/eligibility";
import { pointsEffect } from "@/lib/store/catalogDoc/lookup";
import { PLAYERS_MAX } from "@/lib/store/catalogDoc/parse";
import type { Catalog } from "@/lib/store/catalogDoc/types";
import { applyUse, queueStatus } from "@/lib/store/queue";
import { loadMemberUses, loadQueueLists } from "@/lib/store/queueDb";
import { memberStatus, type QueueView, type UseStatus } from "@/lib/store/queueText";
import { afterResponse, ownRoster } from "@/lib/store/site";
import { snapshotOf } from "@/lib/store/verify";
import { cancelRedemption, createEvent, deleteEvent, httpStatus, isId, publishAndPost, redeem, RedemptionsUnavailable, unpublishEvent, updateEvent, type Fail, type RedemptionDb } from "./actions";
import { grantQueueDb, grantUseDb, loadEvents, loadEventsUses, loadMemberGrantUses, loadRedemptions, loadStackableUses, loadUnlocks, redemptionDb, redemptionPostDb, type PostDb } from "./db";
import { eventPhase, isExpired, isLocked, isPublished, memberEvents, storeLink, type EventPhase, type MemberEvent } from "./holdings";
import { DEFAULT_REDEMPTION_CATALOG, grantChoices, grantDescription, type GrantChoice } from "./inventory";
import { inventoryOrDefault, inventoryOrNull } from "./inventoryDb";
import type { RedeemedUse } from "./limitUses";
import { afterEventChanged, afterEventDeleted, afterGrantApplied, afterGrantCancelled, afterGrantUse, afterPick, afterPickCancelled } from "./hooks";
import { cancelGrantUse, resolveGrantUse, grantApplyDeps, grantViewOf, type GrantQueueDb, type GrantQueueDeps } from "./queue";
import type { EventPosts, Redemption, RedemptionEvent } from "./types";
import { seasonNow, seasonNowOf } from "./seasonNow";
import { loadManagers, within } from "./managers";
import { redemptionStatus, type UseBy } from "./status";
import { seasonOk, type SeasonNow } from "./wheel";
import { createWheel, postWheel, updateWheel } from "./wheelActions";
import { wheelDb } from "./wheelDb";
import { storeCapsCatalog } from "./storeCaps";
import { GRANT_PREFIX, useGrant, type GrantUseDb, type UseGrantInput } from "./use";

export type ActionReply = { status: number; body: Record<string, unknown> };
const refuse = (status: number, error: string): ActionReply => ({ status, body: { ok: false, error } });
const failReply = (f: Fail): ActionReply => ({ status: httpStatus(f.code), body: { ok: false, code: f.code, error: f.error, ...(f.errors ? { errors: f.errors } : {}) } });

/** Turns "not switched on" and unexpected failures into an answer. */
async function answer(work: () => Promise<ActionReply>): Promise<ActionReply> {
  try { return await work(); } catch (e) {
    if (e instanceof RedemptionsUnavailable) return refuse(503, e.message);
    console.error("redemptions: a request failed", e);
    return refuse(500, "Something went wrong. Reload the page and check before trying again.");
  }
}

// ---------- the league's season calendar ----------

/** When the league's seasons start: what the redemption inventory's season limits and season rating cap go by. The store tracker keeps the
 *  calendar; it counts whether or not the store is on. Empty: the league has none. `eaYear`: the league year its last season belongs to
 *  (null: not recorded yet). Throws when the settings can't be read: a failed read must never look like "no calendar" and drop the caps. */
async function seasonCalendar(leagueId: string): Promise<{ starts: string[]; eaYear: number | null }> {
  const held = await cachedSettingsWithRev(supabaseAdmin(), leagueId).catch((e: Error) => { console.error("redemptions: season calendar", leagueId, e.message); return null; });
  if (!held) throw new RedemptionsUnavailable("Couldn't read the league's season calendar. Try again in a minute.");
  const st = held.settings?.storeTracker as { seasonStarts?: unknown; eaYear?: unknown } | undefined;
  return { starts: Array.isArray(st?.seasonStarts) ? st.seasonStarts.filter((s): s is string => typeof s === "string") : [], eaYear: Number.isInteger(st?.eaYear) ? (st!.eaYear as number) : null };
}

/** Deletes a draft, then takes down what it had posted (`unpost`). The post ids go with the row, so they are read first (a draft
 *  normally has none), and nothing is deleted when they can't be: the posts would be left with nothing that knows them. */
export async function deleteAndUnpost(db: Parameters<typeof deleteEvent>[0], postDb: Pick<PostDb, "posts">, eventId: unknown, unpost: (posts: EventPosts) => void) {
  const posts = isId(eventId) ? await postDb.posts(eventId) : null;
  const r = await deleteEvent(db, { eventId });
  if (r.ok && posts) unpost(posts);
  return r;
}

// ---------- the routes ----------

/** POST .../redemptions/admin  { action: "create", event } | { action: "update", eventId, event } | { action: "publish" | "unpublish", eventId }
 *  | { action: "delete", eventId } | { action: "cancel", redemptionId }, and for a wheel { action: "wheel_create", wheel }
 *  | { action: "wheel_update", eventId, wheel } | { action: "wheel_publish", eventId } (its draft, delete and cancel are the ones above) */
export function siteRedemptionAdmin(slug: string, input: Record<string, unknown>): Promise<ActionReply> {
  return answer(async () => {
    // the admin panel's check (api/leagues/[slug]/admin)
    const v = await viewer(slug);
    if (!v.userId) return refuse(401, "Sign in first.");
    if (!v.leagueId || !(await isCommissioner(v.leagueId, v.userId))) return refuse(403, "Only the league's commissioner can do that.");
    const db = redemptionDb(v.leagueId);
    const by = (await discordOfUser(v.userId).catch(() => null))?.id ?? v.userId;
    const done = (r: { ok: true; id?: string } | Fail): ActionReply => (r.ok ? { status: 200, body: { ok: true, ...(r.id ? { id: r.id } : {}) } } : failReply(r));
    const leagueId = v.leagueId;
    /** An event's Discord posts, after the answer. */
    const follow = (eventId: string) => afterResponse(() => afterEventChanged({ leagueId, eventId }));
    const changed = (r: { ok: true; id: string } | Fail) => { if (r.ok) follow(r.id); return done(r); };
    switch (input.action) {
      case "create": return done(await createEvent(db, input.event, by, await inventoryOrDefault(leagueId)));
      case "update": return changed(await updateEvent(db, input.eventId, input.event, by, await inventoryOrDefault(leagueId), { season: () => seasonNow(slug) }));
      case "publish": return done(await publishAndPost(db, new Date(), { eventId: input.eventId, by }, follow, () => seasonNow(slug)));
      case "unpublish": return changed(await unpublishEvent(db, { eventId: input.eventId }, () => seasonNow(slug)));
      case "delete":
        return done(await deleteAndUnpost(db, redemptionPostDb(leagueId), input.eventId, (posts) => afterResponse(() => afterEventDeleted({ leagueId, posts }))));
      case "cancel": {
        const r = await cancelRedemption(db, new Date(), { redemptionId: input.redemptionId, by, requestId: crypto.randomUUID() });
        if (r.ok) afterResponse(() => afterPickCancelled({ leagueId, redemptionId: String(input.redemptionId), by }));
        return done(r);
      }
      case "wheel_create": return done(await createWheel(wheelDb(leagueId), input.wheel, by, await inventoryOrDefault(leagueId)));
      case "wheel_update": return changed(await updateWheel(wheelDb(leagueId), input.eventId, input.wheel, by, () => seasonNow(slug), await inventoryOrDefault(leagueId)));
      case "wheel_publish": {
        const r = await postWheel(wheelDb(leagueId), new Date(), await seasonNow(slug), { eventId: input.eventId, by });
        if (!r.ok) return failReply(r);
        follow(r.id);
        return { status: 200, body: { ok: true, id: r.id, season: r.season, nextSeason: r.nextSeason } };
      }
      default: return refuse(400, "That request wasn't understood.");
    }
  });
}

// ---------- who is asking ----------

export type Member =
  | { ok: true; leagueId: string; userId: string; discordId: string }
  | { ok: false; state: "missing" | "signin" | "notMember" | "nolink"; status: number; error: string };

/** What the member check needs from outside (a fake stands in for it in the tests). */
export type MemberDeps = {
  leagueId(slug: string): Promise<string | null>;
  userId(): Promise<string | null>;
  isMember(leagueId: string, userId: string): Promise<boolean>;
  discordId(userId: string): Promise<string | null>;
};
const realMemberDeps: MemberDeps = {
  leagueId: async (slug) => (await leagueBySlug(slug))?.id ?? null,
  userId: async () => (await currentUser().catch(() => null))?.id ?? null,
  isMember,
  discordId: async (userId) => (await discordOfUser(userId).catch(() => null))?.id ?? null,
};

/** A signed-in member of the league with their own linked Discord account, store or no store. The Discord id never comes from the request. */
export async function whoMayRedeem(slug: string, deps: MemberDeps = realMemberDeps): Promise<Member> {
  const no = (state: "missing" | "signin" | "notMember" | "nolink", status: number, error: string) => ({ ok: false as const, state, status, error });
  const leagueId = await deps.leagueId(slug);
  if (!leagueId) return no("missing", 404, "That league doesn't exist.");
  const userId = await deps.userId();
  if (!userId) return no("signin", 401, "Sign in first.");
  if (!(await deps.isMember(leagueId, userId).catch(() => false))) return no("notMember", 403, "Only members of this league can redeem.");
  const discordId = await deps.discordId(userId);
  if (!discordId) return no("nolink", 403, "Link your Discord account first (/connect in the league's server).");
  return { ok: true, leagueId, userId, discordId };
}

/** The member behind a Discord interaction: whoMayRedeem with the interaction's user in place of the session. The /connect link gives the
 *  site account, which has to be a member of the league. */
export function whoMayRedeemInDiscord(
  slug: string,
  discordId: string,
  deps: Pick<MemberDeps, "leagueId" | "isMember"> & { userFor(discordId: string): Promise<string | null> } = { leagueId: realMemberDeps.leagueId, isMember, userFor: userForDiscord },
): Promise<Member> {
  return whoMayRedeem(slug, {
    leagueId: deps.leagueId,
    isMember: deps.isMember,
    // throws when the link can't be checked (/redeem then says something went wrong, not "run /connect")
    userId: async () => (discordId ? deps.userFor(discordId) : null),
    discordId: async () => discordId,
  });
}

// ---------- the work of a pick and a use, for the site and for /redeem ----------

/** What a pick or a use needs from outside (the tests run them against fakes). */
export type ActionDeps = {
  db(leagueId: string): RedemptionDb;
  useDb(leagueId: string): GrantUseDb;
  seasonStarts(leagueId: string): Promise<string[]>;
  /** The league year the calendar's last season belongs to; null or left out: not recorded (the synced league's year stands in). */
  eaYear?(leagueId: string): Promise<number | null>;
  /** The league's redemption inventory; null when it can't be read (never throws): redeeming then goes by the built-in one. Left out
   *  (tests): the built-in one. */
  catalog?(leagueId: string): Promise<Catalog | null>;
  /** The league's store catalog, for a wheel that follows the store's OTA caps (storeCaps.ts); null when it can't be read (never
   *  throws). Left out (tests): as unread. */
  storeCatalog?(leagueId: string): Promise<Catalog | null>;
  leagueData(slug: string): Promise<{ players: Player[]; pulledAt: string; season?: { year: number; stage: number; week: number } } | null>;
  /** Where the league stands, read from storage now: whether an advance deadline has come before the cron stamps it. null or left out:
   *  it couldn't be read, and no pick is taken for such an event. */
  season?(leagueId: string): Promise<SeasonNow | null>;
  now(): Date;
  /** After the answer: the Discord posts (hooks.ts). */
  picked(e: { leagueId: string; eventId: string; discordId: string }): void;
  used(e: { leagueId: string; messageId: string }): void;
};
export const realActionDeps: ActionDeps = {
  db: (leagueId) => redemptionDb(leagueId),
  useDb: (leagueId) => grantUseDb(leagueId),
  seasonStarts: async (leagueId) => (await seasonCalendar(leagueId)).starts,
  eaYear: async (leagueId) => (await seasonCalendar(leagueId)).eaYear,
  catalog: (leagueId) => inventoryOrNull(leagueId),
  storeCatalog: (leagueId) => storeCapsCatalog(leagueId),
  leagueData: (slug) => getLeagueData(slug).catch(() => null),
  season: seasonNowOf,
  now: () => new Date(),
  picked: (e) => afterResponse(() => afterPick(e)),
  used: (e) => afterResponse(() => afterGrantUse(e)),
};

/** Picks one option for a member the caller has checked. */
export function pickFor(who: { leagueId: string; discordId: string }, input: { eventId?: unknown; optionId?: unknown }, deps: ActionDeps = realActionDeps): Promise<ActionReply> {
  return answer(async () => {
    const r = await redeem(deps.db(who.leagueId), deps.now(), { discordId: who.discordId, eventId: input.eventId, optionId: input.optionId },
      async () => (await deps.season?.(who.leagueId)) ?? null);
    if (r.ok) deps.picked({ leagueId: who.leagueId, eventId: String(input.eventId), discordId: who.discordId });
    return r.ok ? { status: 200, body: { ok: true, title: r.title, option: r.option } } : failReply(r);
  });
}

/** POST .../redemptions/redeem  { eventId, optionId }: the member and their Discord account come from the session, never from the body. */
export function siteRedeem(slug: string, input: Record<string, unknown>): Promise<ActionReply> {
  return answer(async () => {
    const who = await whoMayRedeem(slug);
    return who.ok ? pickFor(who, input) : refuse(who.status, who.error);
  });
}

// ---------- using an item ----------

const NO_TEAM_TEXT = "You don't run a team in this league, so there's no one to use an item on.";

export type UseForm = Pick<UseGrantInput, "eventId" | "optionItemId" | "requestId" | "players" | "choice" | "note" | "units" | "as" | "expectItemKey" | "fromSite">;
/** The member's own team and its players, never anyone else's. */
export type MemberTeam = { team: { id: number; abbr: string; name: string } | null; players: PlayerInfo[]; /** When the data the players come from was pulled. */ syncedAt?: string | null };

/** Uses a redeemed item for a member the caller has checked, on players of `team` (their own), under their store lock. */
export function grantUseFor(who: { leagueId: string; discordId: string }, slug: string, form: UseForm, team: MemberTeam, deps: ActionDeps = realActionDeps): Promise<ActionReply> {
  return answer(async () => {
    if (!team.team) return refuse(403, NO_TEAM_TEXT);
    const [league, starts, own, eaYear] = await Promise.all([deps.leagueData(slug), deps.seasonStarts(who.leagueId), deps.catalog?.(who.leagueId), deps.eaYear?.(who.leagueId)]);
    const r = await useGrant(deps.useDb(who.leagueId), () => deps.now(), {
      ...form, discordId: who.discordId, roster: new Map(team.players.map((p) => [p.id, p] as const)), team: team.team.abbr, starts, catalog: own ?? undefined, catalogUnread: own === null,
      syncedAt: team.syncedAt ?? league?.pulledAt ?? null,
      season: seasonOk(league?.season) ? { ...league.season, pulledAt: league.pulledAt } : null,
      freshSeason: async () => (await deps.season?.(who.leagueId)) ?? null,
      storeCatalog: async () => (await deps.storeCatalog?.(who.leagueId)) ?? null,
      eaYear,
      // the players' ratings as the last sync has them, for the check against Madden
      before: league ? snapshotOf(league.players, form.players.map((p) => String(p.id)), "use", league.pulledAt) : null,
    });
    if (!r.ok) return failReply(r);
    deps.used({ leagueId: who.leagueId, messageId: r.messageId });
    return { status: 200, body: { ok: true, item: r.item, details: r.details } };
  });
}

/** The use form's fields, checked and bounded, or null. */
export function parseGrantUse(input: Record<string, unknown>): UseForm | null {
  const list = Array.isArray(input.players) ? input.players : null;
  if (!list || list.length > PLAYERS_MAX || !isRequestId(input.requestId)) return null;
  const players: UseRequest["players"] = [];
  for (const p of list as Record<string, unknown>[]) {
    const id = Number(p?.id);
    if (!Number.isInteger(id) || id <= 0) return null;
    let add: Record<string, number> | undefined;
    if (p.add && typeof p.add === "object") {
      const entries = Object.entries(p.add as Record<string, unknown>);
      if (entries.length > 60) return null;
      add = cleanAdd(Object.fromEntries(entries.map(([k, v]) => [String(k).trim().slice(0, 8), typeof v === "number" ? v : Number(v)])));
    }
    players.push({ id, ...(add ? { add } : {}) });
  }
  const units = input.units && typeof input.units === "object" ? (input.units as Record<string, unknown>) : null;
  return {
    eventId: input.eventId, optionItemId: input.optionItemId, requestId: input.requestId, players,
    choice: typeof input.choice === "string" ? input.choice.slice(0, 20) : undefined,
    note: typeof input.note === "string" ? input.note.slice(0, 1000) : undefined,
    ...(typeof input.as === "string" ? { as: input.as.slice(0, 40) } : {}),
    ...(typeof input.expectItemKey === "string" ? { expectItemKey: input.expectItemKey.slice(0, 40) } : {}),
    ...(units ? { units: { mini: Number(units.mini ?? 0), bulk: Number(units.bulk ?? 0) } } : {}),
  };
}

/** POST .../redemptions/use  { eventId, optionItemId, requestId, players: [{id, add?}], choice?, note?, units?, as?, expectItemKey? }: the member and their
 *  team come from the session; only their own team's players can be picked. */
export function siteGrantUse(slug: string, input: Record<string, unknown>): Promise<ActionReply> {
  return answer(async () => {
    const who = await whoMayRedeem(slug);
    if (!who.ok) return refuse(who.status, who.error);
    const form = parseGrantUse(input);
    if (!form) return refuse(400, "That request wasn't understood.");
    return grantUseFor(who, slug, { ...form, fromSite: true }, await ownRoster(slug, true));
  });
}

// ---------- the admins' queue ----------

/** What the queue's route needs from outside (a fake stands in for it in the tests). */
export type GrantQueueSiteDeps = {
  leagueId(slug: string): Promise<string | null>;
  userId(): Promise<string | null>;
  isAdmin(leagueId: string, userId: string): Promise<boolean>;
  discordId(userId: string): Promise<string | null>;
  db(leagueId: string): GrantQueueDb;
  /** After the answer: the hook for what was done. */
  done(what: "applied" | "cancelled" | "resolved", e: { leagueId: string; messageId: string }): void;
};
const realQueueDeps: GrantQueueSiteDeps = {
  leagueId: realMemberDeps.leagueId,
  userId: realMemberDeps.userId,
  isAdmin: isCommissioner,
  discordId: realMemberDeps.discordId,
  db: (leagueId) => grantQueueDb(leagueId),
  // a resolved use's posts are redrawn as an applied one's are
  done: (what, e) => afterResponse(() => (what === "cancelled" ? afterGrantCancelled(e) : afterGrantApplied(e))),
};

/** POST .../redemptions/queue  { action: "apply" | "cancel" | "resolve", requestId, reason?, note? }: the commissioner handles a waiting use,
 *  or marks a flagged one resolved. The league is
 *  the URL's, never the body's, and the use is looked for in that league only. */
export function siteGrantQueue(slug: string, input: Record<string, unknown>, deps: GrantQueueSiteDeps = realQueueDeps): Promise<ActionReply> {
  return answer(async () => {
    const userId = await deps.userId();
    if (!userId) return refuse(401, "Sign in first.");
    const leagueId = await deps.leagueId(slug);
    if (!leagueId || !(await deps.isAdmin(leagueId, userId).catch(() => false))) return refuse(403, "Only the league's commissioner can do that.");
    const action = input.action, requestId = input.requestId;
    if ((action !== "apply" && action !== "cancel" && action !== "resolve") || !isRequestId(requestId)) return refuse(400, "That request wasn't understood.");
    const by = (await deps.discordId(userId)) ?? userId;
    const work: GrantQueueDeps = { db: deps.db(leagueId), now: () => new Date(), log: (m) => console.error(m) };
    if (action === "resolve") {
      const done = await resolveGrantUse(work, { requestId, by, note: input.note });
      if (!done.ok) return { status: queueStatus(done.code), body: { ok: false, code: done.code, error: done.error } };
      deps.done("resolved", { leagueId, messageId: `${GRANT_PREFIX}${requestId}` });
      return { status: 200, body: { ok: true, outcome: "resolved" } };
    }
    const r = action === "apply" ? await applyUse(grantApplyDeps(work), { requestId, by }) : await cancelGrantUse(work, { requestId, by, reason: input.reason });
    if (!r.ok) return { status: queueStatus(r.code), body: { ok: false, code: r.code, error: r.error } };
    deps.done(r.outcome, { leagueId, messageId: `${GRANT_PREFIX}${requestId}` });
    return { status: 200, body: { ok: true, outcome: r.outcome } };
  });
}

// ---------- the member's page ----------

/** What using an item needs in the browser: the member's own team and uses. */
export type UseData = {
  team: { abbr: string; name: string } | null;
  /** The member's own team's players, as the league data has them. */
  roster: PlayerInfo[];
  /** Waiting uses, store and redeemed. */
  pending: PendingUse[];
  /** Uses applied since the league's last sync, store and redeemed (grantCheck.ts). */
  applied: PendingUse[];
  /** The member's redeemed uses: what the redemption limits count. */
  uses: RedeemedUse[];
  starts: string[];
  /** The league year the last of `starts` belongs to: a capped wheel's cap season (wheel.ts wheelCapSeason). */
  eaYear?: number | null;
  now: string;
  /** The league's redemption inventory: what the page's own checks go by. */
  catalog: Catalog;
  /** The league's store catalog, read only when the member can use something of a wheel that follows the store's OTA caps. null: it
   *  couldn't be read. */
  storeCatalog?: Catalog | null;
};
/** One of the member's own uses of redeemed items. */
type MyGrantUse = { requestId: string; item: string; /** "Alex Example (QB): what was asked for". */ players: string[]; note: string | null; usedAt: string; status: UseStatus; text: string };

export type RedeemPage =
  | { state: "missing" | "signin" | "notMember" | "nolink" }
  | { state: "unavailable"; error: string }
  | { state: "ready"; /** The signed-in user's id (their own), for keying what the page keeps per person. */ viewer: string; events: MemberEvent[]; /** The league's redemption inventory, for what each item does. */ catalog: Catalog; /** null: nothing left to use, or it couldn't be read (`useError`). */ use: UseData | null; useError?: string; myUses: MyGrantUse[] };

async function loadUseData(slug: string, leagueId: string, discordId: string, calendar: { starts: string[]; eaYear: number | null }, events: MemberEvent[], catalog: Catalog): Promise<UseData> {
  const db = grantUseDb(leagueId);
  const wantsRatings = events.some((e) => e.mine?.held.some((h) => h.left > 0 && !h.expired && pointsEffect(catalog, h.grantKey) != null));
  const league = await getLeagueData(slug).catch(() => null);
  const [mine, pending, uses] = await Promise.all([ownRoster(slug, wantsRatings), db.pending(discordId), db.limitUses(discordId)]);
  const applied = await db.applied(discordId, league?.pulledAt ?? null);
  const wantsStore = events.some((e) => e.event.storeCaps && e.mine?.held.some((h) => h.left > 0 && !h.expired));
  const store = wantsStore ? { storeCatalog: await storeCapsCatalog(leagueId) } : {};
  return { ...store, team: mine.team ? { abbr: mine.team.abbr, name: mine.team.name } : null, roster: mine.players, pending, applied, uses, starts: calendar.starts, eaYear: calendar.eaYear ?? (seasonOk(league?.season) ? league.season.year : null), now: new Date().toISOString(), catalog };
}

/** The inventory the member's page goes by, read only when there is an event or a past use of theirs to describe. */
export const redeemPageCatalog = (events: readonly unknown[], uses: readonly unknown[], load: () => Promise<Catalog>): Promise<Catalog> =>
  events.length || uses.length ? load() : Promise.resolve(DEFAULT_REDEMPTION_CATALOG);

/** Published events the member can pick from (now or soon), the ones they picked from, and what using their items needs. */
export async function loadRedeemPage(slug: string): Promise<RedeemPage> {
  const who = await whoMayRedeem(slug);
  if (!who.ok) return { state: who.state };
  const { leagueId, discordId, userId } = who;
  try {
    const all = await loadEvents(leagueId, { publishedOnly: true });
    const [picks, uses] = all.length
      ? await Promise.all([loadRedemptions(leagueId, discordId), loadMemberGrantUses(leagueId, discordId)])
      : [[], []];
    const events = memberEvents(all, picks, uses, new Date());
    // what using needs can fail on its own: picking still works then, and nothing is offered to use
    let use: UseData | null = null, useError: string | undefined;
    const catalog = await redeemPageCatalog(events, uses, () => inventoryOrDefault(leagueId));
    try {
      if (events.some((e) => e.mine?.held.some((h) => h.left > 0 && !h.expired))) use = await loadUseData(slug, leagueId, discordId, await seasonCalendar(leagueId), events, catalog);
    } catch (e) {
      if (!(e instanceof RedemptionsUnavailable || e instanceof StoreUnavailable)) throw e;
      useError = e.message;
    }
    const myUses = uses.length ? (await loadMemberUses(leagueId, discordId, 20, supabaseAdmin, "redemption_uses")).map((r): MyGrantUse => {
      const v = grantViewOf(r, { catalog });
      return { requestId: v.requestId, item: v.item, players: v.players.map((p) => `${p.name} (${p.position})${p.todo ? `: ${p.todo}` : ""}`), note: v.note, usedAt: v.usedAt, status: v.status, text: memberStatus(v) };
    }) : [];
    return { state: "ready", viewer: userId, events, catalog, use, ...(useError ? { useError } : {}), myUses };
  } catch (e) {
    if (e instanceof RedemptionsUnavailable) return { state: "unavailable", error: e.message };
    throw e;
  }
}

/** Was anything of the league's reopened past a use-by: an admin's unlock, or a redeemed use refunded (which can come back after it)? A read
 *  that fails says no (the nav link is only a pointer). */
async function anyReopened(leagueId: string): Promise<boolean> {
  if ((await loadUnlocks(leagueId).catch((e) => { console.error(`redemptions: the nav link couldn't read the unlocks: ${(e as Error).message}`); return new Map(); })).size) return true;
  const { count, error } = await supabaseAdmin().from("redemption_uses").select("message_id", { head: true, count: "exact" }).eq("league_id", leagueId).eq("status", "refunded");
  if (error) console.error(`redemptions: the nav link couldn't count the refunded uses: ${error.message}`);
  return !error && (count ?? 0) > 0;
}

/** For the league nav and the store page: should they point this member at /redeem (holdings.ts storeLink)? Drafts never count. null too
 *  when redemptions aren't switched on. Once per request. Never throws. */
export const redeemLink = cache(async (slug: string): Promise<"open" | "held" | null> => {
  try {
    const lg = await leagueBySlug(slug);
    if (!lg) return null;
    const now = new Date();
    // only events whose items haven't expired can matter (an upcoming one too: its window may have been moved after members picked), and
    // expired ones only when something was reopened in the league (an admin's unlock, a refund after the use-by); usually none, and then
    // nothing is asked about the member
    const published = await loadEvents(lg.id, { publishedOnly: true });
    let events = published.filter((e) => !isExpired(e.useBy, now));
    if (events.length < published.length && (await anyReopened(lg.id))) events = published;
    if (!events.length) return null;
    const who = await whoMayRedeem(slug);
    if (!who.ok) return null;
    const picks = await loadRedemptions(lg.id, who.discordId);
    const uses = picks.length ? await loadMemberGrantUses(lg.id, who.discordId) : [];
    return storeLink(events, picks, uses, now);
  } catch { return null; }
});

// ---------- the admin pages ----------

export type AdminPick = { id: string; member: string; option: string; redeemedAt: string; status: "active" | "cancelled" };
/** A live event's managers by whether they have redeemed, and the items members can still use (status.ts). `redeemed` + `notRedeemed` +
 *  `unmatched` is every manager; `others`: picks of people who aren't one. */
export type AdminStatus =
  | { redeemed: number; others: number; notRedeemed: { teams: string; user: string; linked: boolean }[]; unmatched: { teams: string; user: string }[]; unused: { member: string; item: string; left: number; useBy: UseBy }[] }
  | { error: string };
export type AdminEvent = { event: RedemptionEvent; phase: EventPhase; locked: boolean; picks: AdminPick[]; /** Published events only. */ status?: AdminStatus };
/** What an option can grant, from the redemption inventory. */
export type AdminItem = GrantChoice & { description?: string };
/** Why an admin page shows nothing. */
export type AdminRefusal = { state: "signin" } | { state: "forbidden" } | { state: "unavailable"; error: string };

export type AdminRedemptions = AdminRefusal | { state: "ready"; queue: AdminQueue };
export type AdminEventPage = AdminRefusal | { state: "missing" } | { state: "ready"; row: AdminEvent; items: AdminItem[] };
export type AdminEventForm = AdminRefusal | { state: "ready"; items: AdminItem[] };

/** Redeemed items' uses: waiting (oldest first) and the latest handled; `error`: couldn't be read. */
export type AdminQueue = { pending: QueueView[]; history: QueueView[]; /** Applied in the last 30 days but never seen in Madden (null: couldn't be read). */ notMatched: QueueView[] | null } | { error: string };

/** The names the store tracker knows, else the linked site account's. */
export async function namesFor(ids: string[], cached: Record<string, string>): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const users = new Map<string, string>(); // Discord id -> site user, for those the tracker has no name for
  for (const id of ids) {
    if (cached[id]) { out.set(id, cached[id]); continue; }
    const user = await userForDiscord(id).catch(() => null);
    if (user) users.set(id, user);
  }
  const names = await memberNames([...users.values()]).catch(() => new Map<string, string>());
  for (const [id, user] of users) { const n = names.get(user); if (n) out.set(id, n); }
  return out;
}

const storedNames = async (slug: string): Promise<Record<string, string>> =>
  ((await leagueBySlug(slug))?.settings?.storeTracker as { names?: Record<string, string> } | undefined)?.names || {};
const editorItems = (catalog: Catalog): AdminItem[] => grantChoices(catalog).map((c) => ({ ...c, description: grantDescription(c.key, catalog) }));

/** Every admin page's check: `load` runs only for a signed-in commissioner of this league. */
async function adminPage<T>(slug: string, load: (leagueId: string) => Promise<T>): Promise<T | AdminRefusal> {
  const v = await viewer(slug);
  const user = v.userId ?? (await currentUser().catch(() => null))?.id ?? null;
  if (!user) return { state: "signin" };
  if (!v.leagueId || !(await isCommissioner(v.leagueId, user).catch(() => false))) return { state: "forbidden" };
  try {
    return await load(v.leagueId);
  } catch (e) {
    if (e instanceof RedemptionsUnavailable) return { state: "unavailable", error: e.message };
    throw e;
  }
}

/** The redemption queue page: redeemed items' uses. */
export function loadAdminRedemptions(slug: string): Promise<AdminRedemptions> {
  return adminPage(slug, async (leagueId) => {
    const lists = await loadQueueLists(leagueId, supabaseAdmin, "redemption_uses").then(
      (l) => ({ ok: true as const, ...l }),
      (e) => ({ ok: false as const, error: e instanceof StoreUnavailable ? e.message : "Couldn't read the queue. Try again in a minute." }));
    if (!lists.ok) return { state: "ready" as const, queue: { error: lists.error } };
    const used = [...lists.pending, ...lists.history, ...(lists.notMatched ?? [])];
    const names = await namesFor([...new Set(used.map((p) => p.discordUserId))], await storedNames(slug));
    const catalog = await inventoryOrDefault(leagueId);
    const views = { names: Object.fromEntries(names), catalog, others: await othersFor(used, catalog, () => loadStackableUses(leagueId)) };
    return {
      state: "ready" as const,
      queue: { pending: lists.pending.map((r) => grantViewOf(r, views)), history: lists.history.map((r) => grantViewOf(r, views)), notMatched: lists.notMatched?.map((r) => grantViewOf(r, views)) ?? null },
    };
  });
}

/** Never throws: the rest of the event's page doesn't depend on it. */
async function adminStatus(leagueId: string, slug: string, event: RedemptionEvent, picks: readonly Redemption[], names: ReadonlyMap<string, string>): Promise<AdminStatus> {
  try {
    // the unlocks again, strictly: the page's own read of the picks counts an unreadable table as none, which would leave unlocked items out
    const [uses, people, unlocks] = await within(15_000, "reading the league", Promise.all([loadEventsUses(leagueId, [event.id]), loadManagers(leagueId, slug), loadUnlocks(leagueId, undefined, true)]));
    const status = redemptionStatus(event, picks.map((p) => ({ ...p, unlocked: unlocks.get(p.id) })), uses.get(event.id) ?? [], people.managers, new Date(), people.season);
    const row = (m: (typeof people.managers)[number]) => ({ teams: m.teams.map((t) => t.name).join(", "), user: m.user });
    return {
      redeemed: status.done.length, others: status.others.length,
      notRedeemed: status.notRedeemed.map((m) => ({ ...row(m), linked: m.discordId != null })),
      unmatched: status.unmatched.map(row),
      unused: status.unused.flatMap((h) => h.items.map((i) => ({ member: names.get(h.discordUserId) ?? h.discordUserId, item: i.label, left: i.left, useBy: i.useBy }))),
    };
  } catch (e) {
    console.error(`redemptions: the event page couldn't list who hasn't redeemed: ${(e as Error).message}`);
    return { error: "Couldn't check who hasn't redeemed or what's unused just now. Reload in a minute." };
  }
}

/** One event's status page: the event (draft or live), who redeemed and who hasn't, and what its editor offers. */
export function loadAdminEvent(slug: string, eventId: string): Promise<AdminEventPage> {
  return adminPage(slug, async (leagueId) => {
    // a wheel is not a Special event: this page would offer it an event's editor and buttons
    const event = (await loadEvents(leagueId)).find((e) => e.id === eventId && e.kind !== "wheel");
    if (!event) return { state: "missing" as const };
    const own = (await loadRedemptions(leagueId)).filter((p) => p.eventId === event.id);
    const names = await namesFor([...new Set(own.map((p) => p.discordUserId))], own.length ? await storedNames(slug) : {});
    const status = isPublished(event) ? await adminStatus(leagueId, slug, event, own, names) : undefined;
    return {
      state: "ready" as const,
      items: editorItems(await inventoryOrDefault(leagueId)),
      row: {
        event, phase: eventPhase(event, new Date()), locked: isLocked(own), ...(status ? { status } : {}),
        picks: own.map((p) => ({ id: p.id, member: names.get(p.discordUserId) ?? p.discordUserId, option: event.options.find((o) => o.id === p.optionId)?.label ?? "?", redeemedAt: p.redeemedAt, status: p.status })),
      },
    };
  });
}

/** The new event page: what its options can grant. */
export function loadAdminEventForm(slug: string): Promise<AdminEventForm> {
  return adminPage(slug, async (leagueId) => ({ state: "ready" as const, items: editorItems(await inventoryOrDefault(leagueId)) }));
}

/** One event's line on the admin panel's Redemptions tab. `deletable`: nobody has ever picked from it (a cancelled pick counts). */
export type SummaryEvent = { id: string; title: string; live: boolean; phase: EventPhase; picked: number; deletable: boolean };
/** The admin panel's Redemptions tab. `waiting`: uses to apply (null: couldn't be counted). `error`: the events couldn't be read (says why). */
export type RedemptionSummary = { events: SummaryEvent[]; waiting: number | null } | { error: string };

/** How many redeemed uses wait under To apply (the queue page's own filter), without reading them. null: unknown. */
async function waitingGrantUses(leagueId: string, client = supabaseAdmin): Promise<number | null> {
  try {
    const { count, error } = await client().from("redemption_uses").select("message_id", { head: true, count: "exact" })
      .eq("league_id", leagueId).eq("source", "site").eq("status", "pending").eq("needs_review", false);
    if (error) console.error(`redemptions: the admin panel couldn't count the waiting uses: ${error.message}`);
    return error ? null : (count ?? null);
  } catch (e) {
    console.error(`redemptions: the admin panel couldn't count the waiting uses: ${(e as Error).message}`);
    return null;
  }
}

/** The caller has checked the admin (drafts are included). Never throws. */
export async function redemptionSummary(leagueId: string, client = supabaseAdmin): Promise<RedemptionSummary> {
  try {
    const counted = waitingGrantUses(leagueId, client);
    // wheels have their own section and page (wheelSite.ts)
    const events = (await loadEvents(leagueId, {}, client)).filter((e) => e.kind !== "wheel");
    const picks = events.length ? await loadRedemptions(leagueId, undefined, client) : [];
    const now = new Date();
    return {
      waiting: await counted,
      events: events.map((e) => {
        const own = picks.filter((p) => p.eventId === e.id);
        return { id: e.id, title: e.title, live: isPublished(e), phase: eventPhase(e, now), picked: own.filter((p) => p.status === "active").length, deletable: !isLocked(own) };
      }),
    };
  } catch (e) {
    return { error: e instanceof RedemptionsUnavailable ? e.message : "Couldn't read the redemption events just now." };
  }
}
