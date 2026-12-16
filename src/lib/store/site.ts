// The site's store (/l/<slug>/store): who may use it, what the page shows, and the buy and use routes' work.
// The rules and the order of things are in actions.ts, eligibility.ts and limits.ts (pure, tested); this file connects them to the
// signed-in member, UnbelievaBoat (ub.ts), the database (siteDb.ts), the league data and the store tracker.
import { currentUser } from "@/lib/supabase/server";
import { getLeagueData } from "@/lib/league/load";
import { getMyTeam } from "@/lib/league/myTeam";
import { RATING_KEYS } from "@/lib/league/ratings";
import { isCommissioner, isMember } from "@/lib/marketStore";
import { supabaseAdmin } from "@/lib/supabase/server";
import { discordOf, leagueBySlug, type LinkedLeague } from "@/lib/discord/links";
import { discordOfUser, storeWalletConfig, UB_AUTHORIZE_URL, type TicketsConfig } from "@/lib/tickets";
import type { Player } from "@/lib/league/types";
import { announcePurchase } from "./announce";
import { buyItem, httpStatus, isRequestId, consumeItem, type BuyDone, type Deps, type Fail, type UseDone } from "./actions";
import { buyBlock, limitRows, type LimitRow } from "./limits";
import { heldOf, heldRows, storeItemFor, type HeldRow } from "./catalog";
import { applyPending, cleanAdd, OTA_RATING_KEY, kindOfUse, type PendingUse, type PlayerInfo, type UseKind, type UseRequest } from "./eligibility";
import { ITEMS, type GroupKey } from "./items";
import { seasonOf, startDayEnd, type StoredPurchase, type StoredUse } from "./report";
import { siteDb, siteLocksReady, siteUsesReady } from "./siteDb";
import { PERMISSION_TEXT, UbError, makeUbPort, ubMessage } from "./ub";

export { UB_AUTHORIZE_URL };

/** The saved store tracker state, as far as the site needs it (the whole type is in src/lib/discord/storeTracker.ts). */
type TrackerSaved = { off?: boolean; guildId?: string; auditChannelId?: string; trackerChannelId?: string; seasonStarts?: string[] };

export type Setup = { lg: LinkedLeague; cfg: TicketsConfig; starts: string[] };

/** The store exists for a league with UnbelievaBoat set up (a token and a linked Discord server) and the store tracker on: the tracker knows the seasons. */
export async function storeSetup(slug: string): Promise<Setup | null> {
  const cfg = await storeWalletConfig(slug).catch(() => null); // not ticketsConfig: Markets may bet play money while the store spends Tickets
  if (!cfg) return null;
  const lg = await leagueBySlug(slug);
  if (!lg) return null;
  const st = lg.settings?.storeTracker as TrackerSaved | undefined;
  if (!st || st.off || !st.auditChannelId || !st.trackerChannelId || !st.seasonStarts?.length) return null;
  if (st.guildId && st.guildId !== (discordOf(lg)?.guildId ?? cfg.guildId)) return null;
  return { lg, cfg, starts: st.seasonStarts };
}

/** For the league nav: does this league have a store page? */
export const storeEnabled = async (slug: string): Promise<boolean> => Boolean(await storeSetup(slug).catch(() => null));

// ---------- who is asking ----------

export type Who = { ok: true; setup: Setup; userId: string; discordId: string } | { ok: false; state: "off" | "signin" | "notMember" | "nolink"; status: number; error: string };

/** The signed-in member and their own linked Discord account. The Discord id never comes from the request. */
export async function whoIsAsking(slug: string): Promise<Who> {
  const setup = await storeSetup(slug);
  if (!setup) return { ok: false, state: "off", status: 404, error: "This league doesn't have a store yet." };
  const user = await currentUser().catch(() => null);
  if (!user) return { ok: false, state: "signin", status: 401, error: "Sign in first." };
  if (!(await isMember(setup.lg.id, user.id).catch(() => false))) return { ok: false, state: "notMember", status: 403, error: "Only members of this league can use the store." };
  const disc = await discordOfUser(user.id).catch(() => null);
  if (!disc) return { ok: false, state: "nolink", status: 403, error: "Link your Discord account first (/connect in the league's server)." };
  return { ok: true, setup, userId: user.id, discordId: disc.id };
}

// ---------- the page ----------

export type CatalogRow = { key: string; label: string; group: GroupKey; price: number; /** Why it can't be bought right now. */ blocked?: string };
export type HeldView = HeldRow & { label: string; kind: UseKind };
export type StoreView = {
  season: number;
  field: "cash" | "bank";
  balance: number | null;
  team: { abbr: string; name: string } | null;
  held: HeldView[];
  limits: LimitRow[];
  catalog: CatalogRow[];
  /** The member's own team's players (ratings only when they hold an OTA). Ratings include uses still waiting for an admin. */
  roster: PlayerInfo[];
  buyReady: boolean;
  useReady: boolean;
  /** Season start days: a limit that looks full may still have room in the previous season (limits.ts), so the page doesn't block on it. */
  startDay: boolean;
  /** UnbelievaBoat refused the app's inventory or item access. */
  needsAccess: boolean;
  /** Things that went wrong loading, in plain words. */
  problems: string[];
};
/** A purchase or use an admin has to look at (needs_review): still in progress, or its outcome is unknown. */
export type ReviewRow = { kind: "purchase" | "use"; at: string; who: string; item: string; requestId: string; note: string };
export type StorePage = { state: "off" | "signin" | "notMember" | "nolink" } | { state: "ready"; view: StoreView; /** For league admins only. null: the lists couldn't be read. */ review?: ReviewRow[] | null };

/** Rows marked needs_review, newest first (at most 100 of each kind). A read-only list until the admin queue exists. */
async function loadReview(setup: Setup): Promise<ReviewRow[] | null> {
  const db = supabaseAdmin();
  const names = (setup.lg.settings?.storeTracker as { names?: Record<string, string> } | undefined)?.names || {};
  const [p, u] = await Promise.all([
    db.from("store_purchases").select("message_id, discord_user_id, item_key, raw_name, bought_at, review_note").eq("league_id", setup.lg.id).eq("needs_review", true).order("bought_at", { ascending: false }).limit(100),
    db.from("store_uses").select("message_id, discord_user_id, item_key, raw_name, used_at, review_note").eq("league_id", setup.lg.id).eq("needs_review", true).order("used_at", { ascending: false }).limit(100),
  ]);
  if (p.error || u.error) return null;
  const label = (key: string, raw: string) => ITEMS.find((i) => i.key === key)?.label || raw;
  const who = (id: string) => names[id] || id;
  const request = (messageId: string) => messageId.replace(/^site:/, "");
  const rows: ReviewRow[] = [
    ...(p.data || []).map((r) => ({ kind: "purchase" as const, at: String(r.bought_at), who: who(String(r.discord_user_id)), item: label(String(r.item_key), String(r.raw_name)), requestId: request(String(r.message_id)), note: String(r.review_note || "") })),
    ...(u.data || []).map((r) => ({ kind: "use" as const, at: String(r.used_at), who: who(String(r.discord_user_id)), item: label(String(r.item_key), String(r.raw_name)), requestId: request(String(r.message_id)), note: String(r.review_note || "") })),
  ];
  return rows.sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
}

type Settled<T> = { ok: true; v: T } | { ok: false; e: unknown };
const settle = <T,>(p: Promise<T>): Promise<Settled<T>> => p.then((v) => ({ ok: true as const, v }), (e) => ({ ok: false as const, e }));

/** A player the way the checks read him: ratings by the OTA attribute codes. */
export function playerInfo(p: Player, withRatings: boolean): PlayerInfo {
  const ratings: Record<string, number> = {};
  if (withRatings && p.ratings) for (const [code, key] of Object.entries(OTA_RATING_KEY)) { const v = p.ratings[RATING_KEYS.indexOf(key as (typeof RATING_KEYS)[number])]; if (typeof v === "number") ratings[code] = v; }
  return { id: p.id, name: `${p.first} ${p.last}`.trim(), pos: p.pos, dev: p.dev, ratings };
}

/** The members' own team's players (never anyone else's). */
async function ownRoster(slug: string, withRatings: boolean): Promise<{ team: { id: number; abbr: string; name: string } | null; players: PlayerInfo[] }> {
  const [team, d] = await Promise.all([getMyTeam(slug).catch(() => null), getLeagueData(slug).catch(() => null)]);
  if (!team || !d) return { team: null, players: [] };
  return { team, players: d.players.filter((p) => p.team === team.id && !p.gone).map((p) => playerInfo(p, withRatings)).sort((a, b) => a.name.localeCompare(b.name)) };
}

export async function loadStorePage(slug: string): Promise<StorePage> {
  const who = await whoIsAsking(slug);
  if (!who.ok) return { state: who.state };
  const { setup, discordId } = who;
  const ub = makeUbPort(setup.cfg), db = siteDb(setup.lg.id), now = new Date();
  const [bal, inv, items, buys, uses, pend, usesCol, locksCol] = await Promise.all([
    settle(ub.balance(discordId)), settle(ub.inventory(discordId)), settle(ub.storeItems()),
    settle(db.purchases(discordId)), settle(db.uses(discordId)), settle(db.pending(discordId)), siteUsesReady(), siteLocksReady(),
  ]);
  const problems: string[] = [];
  let needsAccess = false;
  const note = (what: string, e: unknown) => {
    if (e instanceof UbError && e.kind === "permission") { needsAccess = true; return; }
    problems.push(`${what}: ${ubMessage(e)}`);
  };
  if (!bal.ok) note("Couldn't read your Tickets", bal.e);
  if (!inv.ok) note("Couldn't read your items", inv.e);
  if (!items.ok) note("Couldn't read the store's items", items.e);
  for (const r of [buys, uses]) if (!r.ok) problems.push((r.e as Error).message);
  if (needsAccess) problems.unshift(PERMISSION_TEXT);

  const held = inv.ok ? heldRows(inv.v, items.ok ? items.v : undefined) : [];
  const pending: PendingUse[] = pend.ok ? pend.v : [];
  const season = seasonOf(now, setup.starts);
  const balance = bal.ok ? bal.v : null;
  const purchases: StoredPurchase[] = buys.ok ? buys.v : [], usesList: StoredUse[] = uses.ok ? uses.v : [];
  const buyReady = buys.ok && uses.ok && locksCol && !needsAccess; // buying and using both need the lock table (migration 0019)
  const useReady = uses.ok && pend.ok && usesCol && locksCol && inv.ok;

  const catalog: CatalogRow[] = ITEMS.map((it) => {
    let blocked: string | undefined;
    if (needsAccess) blocked = "Needs UnbelievaBoat inventory access";
    else if (!buyReady) blocked = "Not available right now";
    else if (items.ok && inv.ok && !storeItemFor(it.key, items.v)) blocked = "Not in UnbelievaBoat's store yet";
    else if (!items.ok || !inv.ok) blocked = "Not available right now";
    else {
      blocked = buyBlock(it.key, purchases, usesList, heldOf(it.key, held)) ?? undefined;
      if (!blocked && balance != null && balance < it.price) blocked = "Not enough Tickets";
    }
    return { key: it.key, label: it.label, group: it.group, price: it.price, ...(blocked ? { blocked } : {}) };
  });

  const wantsRatings = held.some((h) => kindOfUse(h.key) === "ota");
  const roster = await ownRoster(slug, wantsRatings);
  const review = await isCommissioner(setup.lg.id, who.userId).catch(() => false) ? await loadReview(setup).catch(() => null) : undefined;
  return {
    state: "ready",
    ...(review !== undefined ? { review } : {}),
    view: {
      season, field: setup.cfg.field, balance, team: roster.team ? { abbr: roster.team.abbr, name: roster.team.name } : null,
      held: held.map((h) => ({ ...h, label: ITEMS.find((i) => i.key === h.key)?.label || h.name, kind: kindOfUse(h.key) })),
      limits: limitRows(setup.starts, now, usesList).rows,
      catalog, roster: roster.players.map((p) => applyPending(p, pending)),
      buyReady, useReady, startDay: season >= 2 && now.getTime() < startDayEnd(setup.starts[season - 1]), needsAccess, problems,
    },
  };
}

// ---------- the routes' work ----------

function depsFor(setup: Setup): Deps {
  return {
    ub: makeUbPort(setup.cfg), db: siteDb(setup.lg.id), starts: setup.starts, now: () => new Date(),
    recorded: async (_kind, at) => {
      const { markStoreDirty } = await import("@/lib/discord/storeTracker"); // loaded only when something was recorded
      await markStoreDirty(setup.lg.id, at);
    },
    log: (m) => console.error(m),
  };
}

export type ActionReply = { status: number; body: Record<string, unknown> };
const failReply = (f: Fail): ActionReply => ({ status: httpStatus(f.code), body: { ok: false, code: f.code, error: f.error, ...(f.errors ? { errors: f.errors } : {}), ...(f.needsAdmin ? { needsAdmin: true } : {}) } });

/** POST .../store/buy  { itemKey, requestId } */
export async function siteBuy(slug: string, input: { itemKey?: unknown; requestId?: unknown }): Promise<ActionReply> {
  const who = await whoIsAsking(slug);
  if (!who.ok) return { status: who.status, body: { ok: false, error: who.error } };
  if (typeof input.itemKey !== "string" || !isRequestId(input.requestId)) return { status: 400, body: { ok: false, error: "That request wasn't understood." } };
  const r: BuyDone | Fail = await buyItem(depsFor(who.setup), { discordId: who.discordId, itemKey: input.itemKey, requestId: input.requestId });
  if (!r.ok) return failReply(r);
  await announcePurchase({ leagueId: who.setup.lg.id, discordId: who.discordId, itemKey: input.itemKey, price: r.price, balance: r.balance, at: new Date().toISOString() }).catch((e) => console.error("store: announcePurchase failed", e));
  return { status: 200, body: { ok: true, item: r.item, price: r.price, balance: r.balance ?? null } };
}

/** POST .../store/use  { ubItemId, requestId, players: [{id, add?}], choice?, note? } */
export async function siteUse(slug: string, input: Record<string, unknown>): Promise<ActionReply> {
  const who = await whoIsAsking(slug);
  if (!who.ok) return { status: who.status, body: { ok: false, error: who.error } };
  const bad = (error: string): ActionReply => ({ status: 400, body: { ok: false, error } });
  if (typeof input.ubItemId !== "string" || !input.ubItemId || input.ubItemId.length > 40 || !isRequestId(input.requestId)) return bad("That request wasn't understood.");
  const playersIn = Array.isArray(input.players) ? input.players : null;
  if (!playersIn || playersIn.length > 4) return bad("Pick the player (or players) first.");
  const players: UseRequest["players"] = [];
  for (const p of playersIn as Record<string, unknown>[]) {
    const id = Number(p?.id);
    if (!Number.isInteger(id) || id <= 0) return bad("That request wasn't understood.");
    let add: Record<string, number> | undefined;
    if (p.add && typeof p.add === "object") {
      const entries = Object.entries(p.add as Record<string, unknown>);
      if (entries.length > 60) return bad("That request wasn't understood.");
      // codes are trimmed and upper-cased and the same attribute written twice is added up, before the checks and before it is stored
      add = cleanAdd(Object.fromEntries(entries.map(([k, v]) => [String(k).trim().slice(0, 8), typeof v === "number" ? v : Number(v)])));
    }
    players.push({ id, ...(add ? { add } : {}) });
  }
  const choice = typeof input.choice === "string" ? input.choice.slice(0, 20) : undefined;
  const note = typeof input.note === "string" ? input.note.slice(0, 1000) : undefined;

  // only the member's own team: nobody else's players are ever in the roster the checks see
  const roster = await ownRoster(slug, true);
  if (!roster.team) return { status: 403, body: { ok: false, error: "You don't run a team in this league, so there's no one to use an item on." } };
  const r: UseDone | Fail = await consumeItem(depsFor(who.setup), {
    discordId: who.discordId, ubItemId: input.ubItemId, requestId: input.requestId, players, choice, note,
    roster: new Map(roster.players.map((p) => [p.id, p] as const)),
  });
  if (!r.ok) return failReply(r);
  return { status: 200, body: { ok: true, item: r.item, details: r.details } };
}
