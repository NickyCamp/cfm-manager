// The site's side of holiday redemptions: who may do what, what the pages show, and the routes' work. The rules are actions.ts and
// holdings.ts (pure, tested); this connects them to the signed-in user and the database (db.ts). No store is needed: any league can redeem.
import { cache } from "react";
import { currentUser } from "@/lib/supabase/server";
import { leagueBySlug } from "@/lib/discord/links";
import { isCommissioner, isMember, memberNames, viewer } from "@/lib/marketStore";
import { discordOfUser, userForDiscord } from "@/lib/tickets";
import { cancelRedemption, createEvent, deleteEvent, httpStatus, publishEvent, redeem, RedemptionsUnavailable, unpublishEvent, updateEvent, type Fail } from "./actions";
import { loadEvents, loadMemberGrantUses, loadRedemptions, redemptionDb } from "./db";
import { eventPhase, isExpired, isLocked, isPublished, memberEvents, storeLink, type EventPhase, type MemberEvent } from "./holdings";
import type { RedemptionEvent } from "./types";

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

// ---------- the routes ----------

/** POST .../redemptions/admin  { action: "create", event } | { action: "update", eventId, event } | { action: "publish" | "unpublish", eventId }
 *  | { action: "delete", eventId } | { action: "cancel", redemptionId } */
export function siteRedemptionAdmin(slug: string, input: Record<string, unknown>): Promise<ActionReply> {
  return answer(async () => {
    // the admin panel's check (api/leagues/[slug]/admin)
    const v = await viewer(slug);
    if (!v.userId) return refuse(401, "Sign in first.");
    if (!v.leagueId || !(await isCommissioner(v.leagueId, v.userId))) return refuse(403, "Only the league's commissioner can do that.");
    const db = redemptionDb(v.leagueId);
    const by = (await discordOfUser(v.userId).catch(() => null))?.id ?? v.userId;
    const done = (r: { ok: true; id?: string } | Fail): ActionReply => (r.ok ? { status: 200, body: { ok: true, ...(r.id ? { id: r.id } : {}) } } : failReply(r));
    switch (input.action) {
      case "create": return done(await createEvent(db, input.event, by));
      case "update": return done(await updateEvent(db, input.eventId, input.event, by));
      case "publish": return done(await publishEvent(db, new Date(), { eventId: input.eventId, by }));
      case "unpublish": return done(await unpublishEvent(db, { eventId: input.eventId }));
      case "delete": return done(await deleteEvent(db, { eventId: input.eventId }));
      case "cancel": return done(await cancelRedemption(db, new Date(), { redemptionId: input.redemptionId, by, requestId: crypto.randomUUID() }));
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

/** POST .../redemptions/redeem  { eventId, optionId }: the member and their Discord account come from the session, never from the body. */
export function siteRedeem(slug: string, input: Record<string, unknown>): Promise<ActionReply> {
  return answer(async () => {
    const who = await whoMayRedeem(slug);
    if (!who.ok) return refuse(who.status, who.error);
    const r = await redeem(redemptionDb(who.leagueId), new Date(), { discordId: who.discordId, eventId: input.eventId, optionId: input.optionId });
    return r.ok ? { status: 200, body: { ok: true, title: r.title, option: r.option } } : failReply(r);
  });
}

// ---------- the member's page ----------

export type RedeemPage =
  | { state: "missing" | "signin" | "notMember" | "nolink" }
  | { state: "unavailable"; error: string }
  | { state: "ready"; events: MemberEvent[] };

/** Published events the member can pick from (now or soon), and the ones they picked from. */
export async function loadRedeemPage(slug: string): Promise<RedeemPage> {
  const who = await whoMayRedeem(slug);
  if (!who.ok) return { state: who.state };
  const { leagueId } = who;
  try {
    const events = await loadEvents(leagueId, { publishedOnly: true });
    const [picks, uses] = events.length
      ? await Promise.all([loadRedemptions(leagueId, who.discordId), loadMemberGrantUses(leagueId, who.discordId)])
      : [[], []];
    return { state: "ready", events: memberEvents(events, picks, uses, new Date()) };
  } catch (e) {
    if (e instanceof RedemptionsUnavailable) return { state: "unavailable", error: e.message };
    throw e;
  }
}

/** For the league nav and the store page: should they point this member at /redeem (holdings.ts storeLink)? Drafts never count. null too
 *  when redemptions aren't switched on. Once per request. Never throws. */
export const redeemLink = cache(async (slug: string): Promise<"open" | "held" | null> => {
  try {
    const lg = await leagueBySlug(slug);
    if (!lg) return null;
    const now = new Date();
    // only events whose items haven't expired can matter (an upcoming one too: its window may have been moved after members picked);
    // usually none, and then nothing is asked about the member
    const events = (await loadEvents(lg.id, { publishedOnly: true })).filter((e) => !isExpired(e.useBy, now));
    if (!events.length) return null;
    const who = await whoMayRedeem(slug);
    if (!who.ok) return null;
    const picks = await loadRedemptions(lg.id, who.discordId);
    const uses = picks.length ? await loadMemberGrantUses(lg.id, who.discordId) : [];
    return storeLink(events, picks, uses, now);
  } catch { return null; }
});

// ---------- the admin page ----------

export type AdminPick = { id: string; member: string; option: string; redeemedAt: string; status: "active" | "cancelled" };
export type AdminEvent = { event: RedemptionEvent; phase: EventPhase; locked: boolean; picks: AdminPick[] };
export type AdminRedemptions =
  | { state: "signin" }
  | { state: "forbidden" }
  | { state: "unavailable"; error: string }
  | { state: "ready"; events: AdminEvent[] };

/** The names the store tracker knows, else the linked site account's. */
async function namesFor(ids: string[], cached: Record<string, string>): Promise<Map<string, string>> {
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

export async function loadAdminRedemptions(slug: string): Promise<AdminRedemptions> {
  const v = await viewer(slug);
  const user = v.userId ?? (await currentUser().catch(() => null))?.id ?? null;
  if (!user) return { state: "signin" };
  if (!v.leagueId || !(await isCommissioner(v.leagueId, user).catch(() => false))) return { state: "forbidden" };
  const leagueId = v.leagueId;
  try {
    const events = await loadEvents(leagueId);
    const [picks, lg] = await Promise.all([loadRedemptions(leagueId), leagueBySlug(slug)]);
    const cached = (lg?.settings?.storeTracker as { names?: Record<string, string> } | undefined)?.names || {};
    const names = await namesFor([...new Set(picks.map((p) => p.discordUserId))], cached);
    const now = new Date();
    return {
      state: "ready",
      events: events.map((event) => {
        const own = picks.filter((p) => p.eventId === event.id);
        return {
          event, phase: eventPhase(event, now), locked: isLocked(own),
          picks: own.map((p) => ({ id: p.id, member: names.get(p.discordUserId) ?? p.discordUserId, option: event.options.find((o) => o.id === p.optionId)?.label ?? "?", redeemedAt: p.redeemedAt, status: p.status })),
        };
      }),
    };
  } catch (e) {
    if (e instanceof RedemptionsUnavailable) return { state: "unavailable", error: e.message };
    throw e;
  }
}

/** The admin panel's Redemptions tab. `error`: couldn't be read (says why). */
export type RedemptionSummary = { events: { id: string; title: string; live: boolean; phase: EventPhase; picked: number }[] } | { error: string };

/** The caller has checked the admin (drafts are included). Never throws. */
export async function redemptionSummary(leagueId: string): Promise<RedemptionSummary> {
  try {
    const events = await loadEvents(leagueId);
    const picks = events.length ? await loadRedemptions(leagueId) : [];
    const now = new Date();
    return { events: events.map((e) => ({ id: e.id, title: e.title, live: isPublished(e), phase: eventPhase(e, now), picked: picks.filter((p) => p.eventId === e.id && p.status === "active").length })) };
  } catch (e) {
    return { error: e instanceof RedemptionsUnavailable ? e.message : "Couldn't read the redemption events just now." };
  }
}
