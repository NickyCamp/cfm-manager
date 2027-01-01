// The site's store (/l/<slug>/store): who may use it, what the page shows, and the buy and use routes' work.
// The rules and the order of things are in actions.ts, eligibility.ts and limits.ts (pure, tested); this file connects them to the
// signed-in member, UnbelievaBoat (ub.ts), the database (siteDb.ts), the league data and the store tracker.
import { after } from "next/server";
import { currentUser } from "@/lib/supabase/server";
import { getLeagueData } from "@/lib/league/load";
import { getMyTeam } from "@/lib/league/myTeam";
import { RATING_KEYS } from "@/lib/league/ratings";
import { isCommissioner, isMember, teamsOfUser } from "@/lib/marketStore";
import { supabaseAdmin } from "@/lib/supabase/server";
import { leagueBySlug, leagueBySlugStrict, type LinkedLeague } from "@/lib/discord/links";
import { discordOfUser, LINK_UNREAD, storeWalletConfig, UB_AUTHORIZE_URL, userForDiscord, type TicketsConfig } from "@/lib/tickets";
import type { LeagueData, Player } from "@/lib/league/types";
import { announcePurchase, announceRefund, announceUse } from "./announce";
import { buyItem, checkUseRequest, httpStatus, isRequestId, consumeItem, refundItem, NEEDS_ADMIN_TEXT, StoreUnavailable, type BuyDone, type Deps, type Fail, type RefundDone, type UseDone } from "./actions";
import { refundViews, type RefundView } from "./refund";
import { buyRoom, limitRows, type LimitRow } from "./limits";
import { affordable, MAX_UNITS, unitsOf, type Room } from "./quantity";
import { loadCalcRedeemed } from "@/lib/redemptions/calcLoad";
import type { CalcRedeemed } from "@/lib/redemptions/calcPlan";
import { heldRows, storeItemFor, type HeldRow, type UbItem } from "./catalog";
import { applyPending, cleanAdd, RATING_KEY, kindOfUse, type PendingUse, type BoostExpect, type PlayerInfo, type UseKind, type UseRequest } from "./eligibility";
import { boostOptions, heldCounts } from "./plan";
import type { PathBoost, PathLimit } from "@/lib/league/archetypeCalc";
import { otaSeasonCap } from "./rules";
import { catalogOrDefault, loadCatalog } from "./catalogDoc/db";
import { DEFAULT_CATALOG } from "./catalogDoc/defaults";
import { RATING_NAMES } from "./catalogDoc/codes";
import { attributesOf, CATALOG_UNREAD, forSale, isSiteKey, itemLabel, listedItems } from "./catalogDoc/lookup";
import { needsUbHeld, SITE_ITEMS_UNREAD, siteHeld, siteItemId, UB_ITEMS_UNREAD, ubUnread } from "./siteHeld";
import { PLAYERS_MAX } from "./catalogDoc/parse";
import type { Catalog } from "./catalogDoc/types";
import { seasonOf, startDayEnd, type StoredPurchase, type StoredUse } from "./report";
import { isMissingColumn, resolveDb, siteDb, siteLocksReady, siteRefundsReady, siteUsesReady } from "./siteDb";
import { resolveReview, stillInProgress } from "./resolve";
import { loadMemberUses } from "./queueDb";
import { snapshotOf } from "./verify";
import { memberStatus, viewOf, type UseStatus } from "./queueText";
import { PERMISSION_TEXT, UbError, makeUbPort, ubMessage } from "./ub";

export { UB_AUTHORIZE_URL };

/** The saved store tracker state, as far as the site needs it (the whole type is in src/lib/discord/storeTracker.ts). */
type TrackerSaved = { off?: boolean; guildId?: string; auditChannelId?: string; trackerChannelId?: string; seasonStarts?: string[]; eaYear?: number };

export type Setup = { lg: LinkedLeague; cfg: TicketsConfig; starts: string[] };

/** The season starts of a league whose store tracker is on for the Discord server it is linked to, from its settings; else null. */
export function trackerStarts(settings: Record<string, unknown> | null | undefined): string[] | null {
  const guildId = (settings?.discord as { guildId?: string } | undefined)?.guildId;
  const st = settings?.storeTracker as TrackerSaved | undefined;
  if (!guildId || !st || st.off || !st.auditChannelId || !st.trackerChannelId || !st.seasonStarts?.length) return null;
  if (st.guildId && st.guildId !== guildId) return null;
  return st.seasonStarts;
}

/** The store exists for a league with UnbelievaBoat set up (a token and a linked Discord server) and the store tracker on: the tracker knows the seasons. */
async function storeSetup(slug: string): Promise<Setup | null> {
  const cfg = await storeWalletConfig(slug).catch(() => null); // not ticketsConfig: Markets may bet play money while the store spends Tickets
  if (!cfg) return null;
  const lg = await leagueBySlug(slug);
  if (!lg) return null;
  const starts = trackerStarts(lg.settings);
  return starts ? { lg, cfg, starts } : null;
}

/** storeSetup that throws when the league can't be read: null only means the store isn't on. `league` is for tests. */
export async function storeSetupStrict(slug: string, league: typeof leagueBySlug = leagueBySlugStrict): Promise<Setup | null> {
  const lg = await league(slug);
  if (!lg) return null;
  const cfg = await storeWalletConfig(slug, async () => lg);
  const starts = trackerStarts(lg.settings);
  return cfg && starts ? { lg, cfg, starts } : null;
}

/** For the league nav: does this league have a store page? */
export const storeEnabled = async (slug: string): Promise<boolean> => Boolean(await storeSetup(slug).catch(() => null));

// ---------- who is asking ----------

type Who = { ok: true; setup: Setup; userId: string; discordId: string } | { ok: false; state: "off" | "signin" | "notMember" | "nolink"; status: number; error: string };

/** The signed-in member and their own linked Discord account. The Discord id never comes from the request. */
async function whoIsAsking(slug: string, known?: Setup | null): Promise<Who> {
  const setup = known === undefined ? await storeSetup(slug) : known;
  if (!setup) return { ok: false, state: "off", status: 404, error: "This league doesn't have a store yet." };
  const user = await currentUser().catch(() => null);
  if (!user) return { ok: false, state: "signin", status: 401, error: "Sign in first." };
  if (!(await isMember(setup.lg.id, user.id).catch(() => false))) return { ok: false, state: "notMember", status: 403, error: "Only members of this league can use the store." };
  const disc = await discordOfUser(user.id).catch(() => null);
  if (!disc) return { ok: false, state: "nolink", status: 403, error: "Link your Discord account first (/connect in the league's server)." };
  return { ok: true, setup, userId: user.id, discordId: disc.id };
}

// ---------- the page ----------

export type CatalogRow = {
  key: string; label: string; group: string; price: number; /** Why it can't be bought right now. */ blocked?: string;
  /** For a row that can be bought: how many at once (its limits and the Tickets). */
  most?: number;
  /** The limits' reason when they, not the Tickets, are what stops at `most`. */
  mostWhy?: string;
};
export type HeldView = HeldRow & { label: string; kind: UseKind };
/** One of the member's own uses, as the "Your uses" list shows it. */
export type MyUse = { requestId: string; item: string; /** "Alex Example (QB)", one per player. */ players: string[]; usedAt: string; status: UseStatus; /** In the member's own words: "Waiting for an admin", "Applied", "Cancelled: reason". */ text: string };

export type StoreView = {
  season: number;
  field: "cash" | "bank";
  balance: number | null;
  team: { abbr: string; name: string } | null;
  held: HeldView[];
  limits: LimitRow[];
  catalog: CatalogRow[];
  /** The league's catalog document: what the page's own checks and group headings go by. */
  rules: Catalog;
  /** The league's catalog couldn't be read: nothing is bought, used or refunded, and `rules` is the built-in one. */
  rulesError?: string;
  /** The member's own team's players (ratings only when they hold an OTA). Ratings include uses still waiting for an admin. */
  roster: PlayerInfo[];
  buyReady: boolean;
  useReady: boolean;
  /** Refunds are switched on (migration 0020) and the member's purchases could be read: only then does the page show a Refund button. */
  refundsOn: boolean;
  /** What can be refunded (items bought in the new store, unused, still held), with the Tickets each next refund gives back. */
  refunds: RefundView[];
  /** The member's recent uses made on the site or with /store, newest first, with where each stands (waiting for an admin, applied, cancelled). */
  myUses: MyUse[];
  /** An earlier purchase or use of the member's is marked for an admin: nothing can be bought or used until an admin resolves it. */
  blocked: boolean;
  /** Season start days: a limit that looks full may still have room in the previous season (limits.ts), so the page doesn't block on it. */
  startDay: boolean;
  /** UnbelievaBoat refused the app's inventory or item access. */
  needsAccess: boolean;
  /** Things that went wrong loading, in plain words. */
  problems: string[];
};
/** A purchase or use an admin has to look at (needs_review): still in progress, or its outcome is unknown. */
export type ReviewRow = {
  /** "refund": a purchase whose refund is stuck; its request id is the refund's (the one the member was given). */
  kind: "purchase" | "use" | "refund"; at: string; who: string; item: string; requestId: string; note: string;
  /** The admin looking at the list is the member: another admin has to resolve it. */
  own: boolean;
  /** Still going through (younger than two minutes; a cancel, eleven): not resolvable yet. */
  inProgress: boolean;
  /** An item held on the site: nothing of it is in UnbelievaBoat. */
  onSite: boolean;
};
export type StorePage = { state: "off" | "signin" | "notMember" | "nolink" } | { state: "ready"; /** The signed-in user's id (their own), for keying what the page keeps per person. */ viewer: string; view: StoreView; /** For league admins only. null: the lists couldn't be read. */ review?: ReviewRow[] | null };

/** Rows marked needs_review, newest first (at most 100 of each kind). A read-only list until the admin queue exists. null: it couldn't be
 *  read (logged). */
export async function loadReview(setup: Setup, viewerDiscordId: string | null, client: typeof supabaseAdmin = supabaseAdmin): Promise<ReviewRow[] | null> {
  try { return await readReview(setup, viewerDiscordId, client); } catch (e) {
    console.error(`store: couldn't read the requests that need an admin: ${(e as Error).message}`);
    return null;
  }
}
async function readReview(setup: Setup, viewerDiscordId: string | null, client: typeof supabaseAdmin): Promise<ReviewRow[]> {
  const db = client();
  const catalog = await catalogOrDefault(setup.lg.id, client);
  const names = (setup.lg.settings?.storeTracker as { names?: Record<string, string> } | undefined)?.names || {};
  const purchases = (cols: string) => db.from("store_purchases").select(cols).eq("league_id", setup.lg.id).eq("needs_review", true).order("bought_at", { ascending: false }).limit(100);
  const [p0, u] = await Promise.all([
    purchases("message_id, discord_user_id, item_key, raw_name, qty, bought_at, review_note, refund_state, refund_request_id"),
    db.from("store_uses").select("message_id, discord_user_id, item_key, raw_name, used_at, review_note").eq("league_id", setup.lg.id).eq("needs_review", true).order("used_at", { ascending: false }).limit(100),
  ]);
  // before migration 0020 there are no refund columns (and no refunds)
  const p = p0.error && isMissingColumn(p0.error) ? await purchases("message_id, discord_user_id, item_key, raw_name, qty, bought_at, review_note") : p0;
  const failed = p.error ?? u.error;
  if (failed) throw new Error(failed.message || failed.code);
  const label = (key: string, raw: string) => itemLabel(catalog, key, raw);
  const who = (id: string) => names[id] || id;
  const request = (messageId: string) => messageId.replace(/^site:/, "");
  const now = new Date();
  const extra = (discord: unknown, at: unknown, note: unknown) => ({ own: viewerDiscordId != null && String(discord) === viewerDiscordId, inProgress: stillInProgress({ at: String(at), note: note == null ? null : String(note) }, now) });
  const rows: ReviewRow[] = [
    ...((p.data || []) as unknown as Record<string, unknown>[]).map((r) => {
      // a stuck refund is listed under the refund's own request id (the one the member was given); admins settle it with an outcome
      const refund = r.refund_state === "refunding" && r.refund_request_id != null;
      return { kind: (refund ? "refund" : "purchase") as "refund" | "purchase", onSite: isSiteKey(String(r.item_key)), at: String(r.bought_at), who: who(String(r.discord_user_id)), item: unitsOf(label(String(r.item_key), String(r.raw_name)), Number(r.qty)), requestId: request(String(refund ? r.refund_request_id : r.message_id)), note: String(r.review_note || ""), ...extra(r.discord_user_id, r.bought_at, r.review_note) };
    }),
    ...(u.data || []).map((r) => ({ kind: "use" as const, onSite: isSiteKey(String(r.item_key)), at: String(r.used_at), who: who(String(r.discord_user_id)), item: label(String(r.item_key), String(r.raw_name)), requestId: request(String(r.message_id)), note: String(r.review_note || ""), ...extra(r.discord_user_id, r.used_at, r.review_note) })),
  ];
  return rows.sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
}

type Settled<T> = { ok: true; v: T } | { ok: false; e: unknown };
const settle = <T,>(p: Promise<T>): Promise<Settled<T>> => p.then((v) => ({ ok: true as const, v }), (e) => ({ ok: false as const, e }));

/** A player the way the checks read him: ratings by the store's rating codes. */
function playerInfo(p: Player, withRatings: boolean): PlayerInfo {
  const ratings: Record<string, number> = {};
  if (withRatings && p.ratings) for (const [code, key] of Object.entries(RATING_KEY)) { const v = p.ratings[RATING_KEYS.indexOf(key as (typeof RATING_KEYS)[number])]; if (typeof v === "number") ratings[code] = v; }
  return { id: p.id, name: `${p.first} ${p.last}`.trim(), pos: p.pos, dev: p.dev, ratings };
}

/** One team's players, as the checks read them. */
function rosterOf(d: LeagueData, teamId: number, withRatings: boolean): PlayerInfo[] {
  return d.players.filter((p) => p.team === teamId && !p.gone).map((p) => playerInfo(p, withRatings)).sort((a, b) => a.name.localeCompare(b.name));
}

/** The members' own team's players (never anyone else's). `syncedAt`: when the data they come from was pulled. */
export async function ownRoster(slug: string, withRatings: boolean): Promise<{ team: { id: number; abbr: string; name: string } | null; players: PlayerInfo[]; syncedAt?: string }> {
  const [team, d] = await Promise.all([getMyTeam(slug).catch(() => null), getLeagueData(slug).catch(() => null)]);
  if (!team || !d) return { team: null, players: [] };
  return { team, players: rosterOf(d, team.id, withRatings), syncedAt: d.pulledAt };
}

/** What the store knows about one member right now: Tickets, items, waiting uses and what is switched on. */
type MemberState = {
  held: HeldRow[];
  /** UnbelievaBoat's store items; null when they couldn't be read. */
  items: UbItem[] | null;
  invOk: boolean;
  /** Uses waiting for an admin, and applied ones the league data doesn't show yet. */
  pending: PendingUse[];
  purchases: StoredPurchase[];
  usesList: StoredUse[];
  refundsOn: boolean;
  refunds: RefundView[];
  balance: number | null;
  season: number;
  now: Date;
  buyReady: boolean;
  useReady: boolean;
  /** The uses waiting for an admin could be read. */
  pendingRead: boolean;
  /** useReady without what UnbelievaBoat has to answer: what a redeemed item's use needs. */
  grantReady: boolean;
  blocked: boolean;
  needsAccess: boolean;
  problems: string[];
  starts: string[];
  /** The league's catalog; the built-in one when `catalogOk` is false, and then nothing can be bought, used or refunded. */
  catalog: Catalog;
  catalogOk: boolean;
  /** The items an admin added (held on this site) can be bought: what is held of them could be read. They need no UnbelievaBoat inventory. */
  siteReady: boolean;
};

async function readMember(setup: Setup, discordId: string): Promise<MemberState> {
  const ub = makeUbPort(setup.cfg), db = siteDb(setup.lg.id), now = new Date();
  const synced = getLeagueData(setup.lg.slug).then((d) => d?.pulledAt ?? null, () => null);
  const [bal, inv, items, buys, uses, pend, usesCol, locksCol, stuck, sp, loaded] = await Promise.all([
    settle(ub.balance(discordId)), settle(ub.inventory(discordId)), settle(ub.storeItems()),
    settle(db.purchases(discordId)), settle(db.uses(discordId)),
    // the applied ones after the waiting ones (StoreDb.applied)
    settle(db.pending(discordId).then(async (waiting) => [...(await db.applied(discordId, await synced)), ...waiting])), siteUsesReady(), siteLocksReady(),
    settle(db.blocked(discordId)), // not readable: not shown as blocked here; buying and using refuse on their own when it can't be read
    // the new store's own purchases, only once migration 0020 is run (before it, no Refund button and no extra query)
    siteRefundsReady().then((on) => (on ? settle(db.sitePurchases(discordId)) : null), () => null),
    loadCatalog(setup.lg.id),
  ]);
  const catalog = loaded.ok ? loaded.catalog : DEFAULT_CATALOG;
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
  if (!loaded.ok) problems.push(loaded.error);
  if (needsAccess) problems.unshift(PERMISSION_TEXT);
  // the items held on the site: bought minus used, from the same rows refunds are judged by. A failed read hides them and nothing else.
  const onSite = sp?.ok && uses.ok ? siteHeld(sp.v, uses.v, catalog) : [];
  if (catalog.items.some((i) => isSiteKey(i.key)) && !(sp?.ok && uses.ok)) problems.push(SITE_ITEMS_UNREAD);
  const held = [...(inv.ok ? heldRows(inv.v, items.ok ? items.v : undefined, catalog) : []), ...onSite];
  // a refund needs every read to have worked: what is held, what was bought in the new store, what was used. UnbelievaBoat's only for its own items.
  const ready = Boolean(sp && sp.ok && uses.ok && locksCol && loaded.ok);
  const ubRefunds = ready && inv.ok && items.ok && !needsAccess;
  const refundsOn = ubRefunds || (ready && onSite.length > 0);
  return {
    held,
    refundsOn,
    refunds: refundsOn && sp && sp.ok && uses.ok ? refundViews(ubRefunds ? held : onSite, sp.v, uses.v, catalog) : [],
    items: items.ok ? items.v : null,
    invOk: inv.ok,
    pending: pend.ok ? pend.v : [],
    purchases: buys.ok ? buys.v : [],
    usesList: uses.ok ? uses.v : [],
    balance: bal.ok ? bal.v : null,
    season: seasonOf(now, setup.starts),
    now,
    buyReady: buys.ok && uses.ok && locksCol && !needsAccess && loaded.ok, // buying and using both need the lock table (migration 0019)
    useReady: uses.ok && pend.ok && usesCol && locksCol && (inv.ok || onSite.length > 0) && loaded.ok,
    pendingRead: pend.ok,
    grantReady: uses.ok && pend.ok && usesCol && locksCol && loaded.ok,
    siteReady: Boolean(sp?.ok) && buys.ok && uses.ok && locksCol && loaded.ok,
    blocked: stuck.ok && stuck.v,
    needsAccess, problems,
    starts: setup.starts, catalog, catalogOk: loaded.ok,
  };
}

/** Every item on sale with why it can't be bought right now (the Store page's and /store buy's). Items added by an admin are held on the
 *  site: UnbelievaBoat's store and inventory have nothing to do with them. */
export function catalogFor(m: Pick<MemberState, "held" | "items" | "invOk" | "purchases" | "usesList" | "balance" | "buyReady" | "needsAccess" | "blocked">
  & Partial<Pick<MemberState, "starts" | "now" | "catalog" | "catalogOk" | "siteReady">>): CatalogRow[] {
  const { held, items, purchases, usesList, balance, buyReady, needsAccess } = m;
  const catalog = m.catalog ?? DEFAULT_CATALOG, when = { starts: m.starts ?? [], now: m.now ?? new Date() };
  return listedItems(catalog).filter(forSale).map((it) => {
    let blocked: string | undefined, fit: Room | undefined, can = 0;
    const onSite = it.holding === "site";
    if (needsAccess && !onSite) blocked = "Needs UnbelievaBoat inventory access";
    else if (m.blocked) blocked = "A previous request needs an admin";
    else if (m.catalogOk === false) blocked = CATALOG_UNREAD;
    else if (!(onSite ? m.siteReady : buyReady)) blocked = "Not available right now";
    else if (!onSite && items && m.invOk && !storeItemFor(it.key, items, catalog)) blocked = "Not in UnbelievaBoat's store yet";
    else if ((!onSite || needsUbHeld(it.key, catalog)) && (!items || !m.invOk)) blocked = "Not available right now";
    else if (onSite && balance == null) blocked = "Not available right now";
    else {
      // an unread balance: only the limits bound the picker (the server checks the Tickets)
      can = balance == null ? MAX_UNITS : Math.min(affordable(balance, it.price), MAX_UNITS);
      fit = buyRoom(it.key, purchases, usesList, heldCounts(held), catalog, when, Math.max(1, can));
      if (fit.room < 1) blocked = fit.block!;
      else if (balance != null && balance < it.price) blocked = "Not enough Tickets";
    }
    const most = blocked || !fit ? {} : { most: Math.min(fit.room, can), ...(fit.room < can ? { mostWhy: fit.block! } : {}) };
    return { key: it.key, label: it.label, group: it.group, price: it.price, ...(blocked ? { blocked } : {}), ...most };
  });
}

export async function loadStorePage(slug: string): Promise<StorePage> {
  const who = await whoIsAsking(slug);
  if (!who.ok) return { state: who.state };
  const { setup, discordId } = who;
  const m = await readMember(setup, discordId);
  const { held, pending, usesList, balance, season, now, buyReady, useReady, needsAccess, catalog: rules } = m;

  const catalog = catalogFor(m);

  const wantsRatings = held.some((h) => kindOfUse(h.key, rules) === "ota");
  const roster = await ownRoster(slug, wantsRatings);
  const myUses: MyUse[] = (await loadMemberUses(setup.lg.id, discordId)).map((r) => {
    const v = viewOf(r, { catalog: rules });
    return { requestId: v.requestId, item: v.item, players: v.players.map((p) => `${p.name} (${p.position})`), usedAt: v.usedAt, status: v.status, text: memberStatus(v) };
  });
  const review = await isCommissioner(setup.lg.id, who.userId).catch(() => false) ? await loadReview(setup, discordId).catch(() => null) : undefined;
  return {
    state: "ready",
    viewer: who.userId,
    ...(review !== undefined ? { review } : {}),
    view: {
      season, field: setup.cfg.field, balance, team: roster.team ? { abbr: roster.team.abbr, name: roster.team.name } : null,
      held: held.map((h) => heldView(h, rules)),
      limits: limitRows(setup.starts, now, usesList, rules, m.purchases).rows,
      catalog, rules, ...(m.catalogOk ? {} : { rulesError: CATALOG_UNREAD }), roster: roster.players.map((p) => applyPending(p, pending, rules)),
      buyReady, useReady, refundsOn: m.refundsOn, refunds: m.refunds, myUses, blocked: m.blocked, startDay: season >= 2 && now.getTime() < startDayEnd(setup.starts[season - 1]), needsAccess, problems: m.problems,
    },
  };
}

/** A held item with the league's name for it and the kind of form it takes. */
const heldView = (h: HeldRow, catalog: Catalog): HeldView => ({ ...h, label: itemLabel(catalog, h.key, h.name), kind: kindOfUse(h.key, catalog) });

// ---------- the archetype calculator's side (phase 3) ----------

/** The OTA cap with store rules when the league has no store (or its season isn't known): what the calculator used before. */
const DEFAULT_STORE_CAP = 91;

/** What the member can do from the calculator for one player on their own team. Loaded when Store rules is ticked (loadCalcMine). */
export type CalcMine = {
  balance: number | null;
  /** Only OTAs, dev upgrades and added stat upgrades (what a plan can use). */
  held: HeldRow[];
  /** Catalog key -> the id the use of a bought one goes by: UnbelievaBoat's item id, or "site:<key>" for an item held on the site. For the
   *  items a plan can use that are on sale. */
  ubIds: Record<string, string>;
  /** The player as the store sees him: OTA ratings by attribute code, waiting uses applied. */
  player: PlayerInfo;
  /** The league's catalog: what the planner goes by. */
  catalog: Catalog;
  /** The league's catalog couldn't be read: nothing can be bought or used. */
  catalogError?: string;
  /** The rest of the member's own team, the same way (for sharing an OTA's leftover points with a second player). */
  teammates: PlayerInfo[];
  limits: LimitRow[];
  startDay: boolean;
  buyReady: boolean;
  /** buyReady for the items held on the site (they need no UnbelievaBoat inventory). */
  siteBuyReady?: boolean;
  useReady: boolean;
  /** The uses waiting for an admin could be read; without them nothing can be used from the calculator. */
  pendingRead: boolean;
  /** A redeemed item can be used: useReady without what UnbelievaBoat has to answer. */
  grantReady: boolean;
  /** An earlier request of the member's needs an admin: nothing can be bought or used. */
  blocked: boolean;
  needsAccess: boolean;
  problems: string[];
  /** The member's redeemed items that a plan can use (redemptions/calcPlan.ts); `ok: false`: they couldn't be read, and only that. */
  redeemed?: CalcRedeemed;
};
/**
 * null: this league has no store. Otherwise the season's OTA cap (no UnbelievaBoat call: it comes from the store tracker's season
 * starts) and whether the signed-in member can act on this player. `canAct`: the player is on their team, so the panel asks for
 * their items and Tickets (`/store/calc`) once Store rules is ticked. `note`: why there is nothing to do for this player.
 */
export type CalcStore = { season: number; cap: number; /** The rating codes no points item of this league raises. */ locked?: string[]; /** The stat upgrades (rating code: how much it adds) the member can get, on sale or held: what they raise counts as raisable. */ boosts?: PathBoost[]; /** How many of them can be had. */ limits?: PathLimit[]; note?: string; canAct?: boolean; /** The signed-in user (their own id, for keying what the page caches per person). */ viewer?: string } | null;
export type CalcMineReply = { ok: true; season: number; cap: number; mine: CalcMine } | { ok: false; error: string };

type Gate = { ok: true; setup: Setup; who: Extract<Who, { ok: true }>; season: number; cap: number } | { ok: false; season: number; cap: number; note: string };

/** The ratings the store's points items can't raise (what "Store rules" locks in the calculator). */
const lockedCodes = (catalog: Catalog): string[] => {
  const raisable = new Set(listedItems(catalog).flatMap((i) => (i.effect.kind === "points" ? attributesOf(i.effect, catalog) : [])));
  return Object.keys(RATING_NAMES).filter((c) => !raisable.has(c));
};

/** What the calculator's fastest path may use of the league's stat upgrades, and how many of each can be had: of one not on sale
 *  what is held, and no more than the limits leave (`rows`, with the member's uses and purchases counted). */
export function pathUpgrades(catalog: Catalog, held: Partial<Record<string, number>>, rows: LimitRow[]): { boosts?: PathBoost[]; limits?: PathLimit[] } {
  const options = boostOptions(catalog, held).options;
  const has = (key: string) => Math.max(0, Math.floor(held[key] ?? 0));
  const limits: PathLimit[] = [...new Map(options.filter((o) => !forSale(o.item)).map((o) => [o.key, { items: [o.key], most: has(o.key) }])).values()];
  for (const row of rows) {
    const items = [...new Set(options.map((o) => o.key))].filter((k) => row.keys.includes(k));
    // a limit on purchases alone leaves what is held free to use
    if (items.length) limits.push({ items, most: Math.max(0, row.limit - row.used), ...(row.counts === "purchases" ? { held: Object.fromEntries(items.map((k) => [k, has(k)])) } : {}) });
  }
  const none = (key: string) => limits.some((l) => l.items.includes(key) && l.most + (l.held?.[key] ?? 0) <= 0);
  const boosts = options.filter((o) => !none(o.key)).map((o) => ({ item: o.key as string, add: o.add }));
  return boosts.length ? { boosts, limits } : {};
}

/** The member's own records that decide how many stat upgrades he can get, read from the site alone. Throws when they can't be. */
async function upgradeRecordsOf(leagueId: string, discordId: string, catalog: Catalog): Promise<{ held: Partial<Record<string, number>>; uses: StoredUse[]; purchases: StoredPurchase[] }> {
  const db = siteDb(leagueId);
  const [held, uses, purchases] = await Promise.all([siteHeldOf(leagueId, discordId, catalog), db.uses(discordId), db.purchases(discordId)]);
  return { held: heldCounts(held), uses, purchases };
}

/** What loadCalcStore reads through; a test stands in for it. */
export type CalcStoreDeps = { setup: typeof storeSetup; catalog: typeof catalogOrDefault; gate: typeof calcGate; records: typeof upgradeRecordsOf };
const calcStoreDeps: CalcStoreDeps = { setup: storeSetup, catalog: catalogOrDefault, gate: calcGate, records: upgradeRecordsOf };

/** Can the signed-in member act on `p` from the calculator? No UnbelievaBoat call. */
async function calcGate(slug: string, setup: Setup, p: Player, catalog: Catalog): Promise<Gate> {
  const season = seasonOf(new Date(), setup.starts);
  const base = { season, cap: season >= 1 ? otaSeasonCap(season, catalog) : DEFAULT_STORE_CAP };
  if (season < 1) return { ok: false, ...base, note: "No season has started yet, so nothing can be used from the store." };
  const who = await whoIsAsking(slug, setup);
  if (!who.ok) return { ok: false, ...base, note: who.state === "signin" ? "Sign in to turn a plan into store items." : who.error };
  const team = await getMyTeam(slug).catch(() => null);
  if (!team) return { ok: false, ...base, note: "You don't run a team in this league, so there's no one to use store items on." };
  if (p.team !== team.id || p.gone) return { ok: false, ...base, note: "Store items can only be used on your own team's players." };
  return { ok: true, setup, who, ...base };
}

/** The store's side of the archetype calculator for `p`, without asking UnbelievaBoat anything. Whatever fails, the season's cap still
 *  comes from the tracker's season starts (a failure after that only drops the "can act" part). */
export async function loadCalcStore(slug: string, p: Player, deps: CalcStoreDeps = calcStoreDeps): Promise<CalcStore> {
  let setup: Setup | null;
  try { setup = await deps.setup(slug); } catch (e) {
    console.error("store: couldn't read the league's store settings for the archetype calculator", e);
    return { season: 0, cap: DEFAULT_STORE_CAP, note: "Couldn't read this league's store settings just now, so the cap shown is the default 91, not the season's. Reload to try again." };
  }
  if (!setup) return null;
  const catalog = await deps.catalog(setup.lg.id), locked = lockedCodes(catalog), starts = setup.starts;
  // for someone who isn't acting, or whose records can't be read: what is on sale, with nothing of any limit used
  const onSale = () => pathUpgrades(catalog, {}, limitRows(starts, new Date(), [], catalog, []).rows);
  try {
    const g = await deps.gate(slug, setup, p, catalog);
    if (!g.ok) return { season: g.season, cap: g.cap, locked, ...onSale(), note: g.note };
    let upgrades = onSale();
    // the member's records are read only when they can change the answer: an upgrade that is off sale or under a limit
    if (catalog.items.some((i) => isSiteKey(i.key) && i.effect.kind === "fixed" && (!forSale(i) || catalog.limits.some((l) => l.keys.includes(i.key))))) {
      try {
        const m = await deps.records(setup.lg.id, g.who.discordId, catalog);
        upgrades = pathUpgrades(catalog, m.held, limitRows(starts, new Date(), m.uses, catalog, m.purchases).rows);
      } catch (e) {
        console.error("store: the calculator couldn't read the member's stat upgrades and limits", e);
      }
    }
    return { season: g.season, cap: g.cap, locked, ...upgrades, canAct: true, viewer: g.who.userId };
  } catch (e) {
    console.error("store: the archetype calculator's store check failed", e);
    const season = seasonOf(new Date(), setup.starts);
    return { season, cap: season >= 1 ? otaSeasonCap(season, catalog) : DEFAULT_STORE_CAP, locked, ...onSale(), note: "Couldn't check your store access just now. Reload to try again." };
  }
}

/** What loadCalcMine reads through; a test stands in for it. */
export type CalcMineDeps = {
  setup: typeof storeSetup; league: typeof getLeagueData; catalog: typeof catalogOrDefault; gate: typeof calcGate;
  member: typeof readMember; roster: typeof ownRoster; redeemed: typeof loadCalcRedeemed;
};
const calcMineDeps: CalcMineDeps = { setup: storeSetup, league: getLeagueData, catalog: catalogOrDefault, gate: calcGate, member: readMember, roster: ownRoster, redeemed: loadCalcRedeemed };

/** GET .../store/calc?player=<id>: the member's own items, Tickets and limits for a player on their team (the calculator asks once Store rules is ticked). */
export async function loadCalcMine(slug: string, playerId: number, deps: CalcMineDeps = calcMineDeps): Promise<CalcMineReply & { status: number }> {
  const fail = (status: number, error: string) => ({ ok: false as const, status, error });
  try {
    const setup = await deps.setup(slug);
    if (!setup) return fail(404, "This league doesn't have a store yet.");
    const d = await deps.league(slug);
    const p = d?.players.find((x) => x.id === playerId);
    if (!p) return fail(404, "That player isn't in the league data.");
    const g = await deps.gate(slug, setup, p, await deps.catalog(setup.lg.id));
    if (!g.ok) return fail(403, g.note);
    // the league year the last season belongs to (a capped wheel's cap season); the synced league's until the tracker has recorded it
    const eaYear = (setup.lg.settings?.storeTracker as TrackerSaved | undefined)?.eaYear ?? d!.season?.year ?? null;
    // loadCalcRedeemed never throws: a failure there is only said
    const [m, roster, redeemed] = await Promise.all([deps.member(setup, g.who.discordId), deps.roster(slug, true), deps.redeemed(setup.lg.id, g.who.discordId, { playerId: p.id, starts: setup.starts, eaYear })]);
    // an added stat upgrade (a custom fixed boost) is planned too; the built-in Steroid and Bulking Diet aren't
    const relevant = (k: string) => { const kind = kindOfUse(k, m.catalog); return kind === "ota" || kind === "dev" || (kind === "physical" && isSiteKey(k)); };
    const ubIds: Record<string, string> = {};
    // only what is on sale has a store id: the planner can't buy a hidden or deleted item
    for (const it of listedItems(m.catalog)) {
      if (!forSale(it) || !relevant(it.key)) continue;
      const id = it.holding === "site" ? (m.siteReady ? siteItemId(it.key) : undefined) : m.items ? storeItemFor(it.key, m.items, m.catalog)?.id : undefined;
      if (id) ubIds[it.key] = id;
    }
    return {
      ok: true, status: 200, season: g.season, cap: g.cap,
      mine: {
        balance: m.balance,
        held: m.held.filter((h) => relevant(h.key)),
        ubIds,
        catalog: m.catalog, ...(m.catalogOk ? {} : { catalogError: CATALOG_UNREAD }),
        player: applyPending(playerInfo(p, true), m.pending, m.catalog),
        // the member's own team only (calcGate checked p is on it): no ratings of anyone else's players leave the server
        teammates: roster.players.filter((x) => x.id !== p.id && Object.keys(x.ratings).length > 0).map((x) => applyPending(x, m.pending, m.catalog)),
        limits: limitRows(setup.starts, m.now, m.usesList, m.catalog, m.purchases).rows,
        startDay: m.season >= 2 && m.now.getTime() < startDayEnd(setup.starts[m.season - 1]),
        buyReady: m.buyReady && !m.blocked, siteBuyReady: m.siteReady && !m.blocked, useReady: m.useReady && !m.blocked, pendingRead: m.pendingRead, grantReady: m.grantReady, blocked: m.blocked, needsAccess: m.needsAccess, problems: m.problems, redeemed,
      },
    };
  } catch (e) {
    console.error("store: the archetype calculator's store data failed", e);
    return fail(502, "Couldn't load your store data just now. Try again in a moment.");
  }
}

// ---------- the routes' work ----------

/** `catalog` null: it couldn't be read, so buyItem, consumeItem and refundItem refuse (actions.ts). */
function depsFor(setup: Setup, catalog: Catalog | null): Deps {
  return {
    catalog,
    reload: async () => { const l = await loadCatalog(setup.lg.id); return l.ok ? l.catalog : null; },
    ub: makeUbPort(setup.cfg), db: siteDb(setup.lg.id), starts: setup.starts, now: () => new Date(),
    recorded: async (_kind, at) => {
      const { markStoreDirty } = await import("@/lib/discord/storeTracker"); // loaded only when something was recorded
      await markStoreDirty(setup.lg.id, at);
    },
    log: (m) => console.error(m),
    // a request flagged for an admin is also said in the admins' channel (after the response; never part of the result)
    flagged: (n) => afterResponse(async () => { const { postFlagNotice } = await import("@/lib/discord/storeQueue"); await postFlagNotice(setup.lg.id, n); }),
  };
}

/** Runs `work` after the response has gone out (next/server after()), so a slow Discord post never holds a member's reply; where after() isn't
 *  available (no request scope) it just runs without waiting. It never throws and never fails the caller. */
export function afterResponse(work: () => Promise<unknown>): void {
  const safe = () => work().catch((e) => console.error("store: work after the response failed", e));
  try { after(safe); } catch { void safe(); }
}

export type ActionReply = { status: number; body: Record<string, unknown> };
const failReply = (f: Fail): ActionReply => ({ status: httpStatus(f.code), body: { ok: false, code: f.code, error: f.error, ...(f.errors ? { errors: f.errors } : {}), ...(f.needsAdmin ? { needsAdmin: true } : {}) } });

/** Who is buying or using: their own linked Discord account and the league's store (from the site's session, or from Discord's interaction). */
type Actor = { setup: Setup; discordId: string };

/** What the buy routes go through; a test stands in for it. */
export type BuyPorts = { who: typeof whoIsAsking; catalog: typeof loadCatalog; deps: typeof depsFor; announce: typeof announcePurchase; after: typeof afterResponse };
const buyPorts: BuyPorts = { who: whoIsAsking, catalog: loadCatalog, deps: depsFor, announce: announcePurchase, after: afterResponse };

/** Buys `quantity` of one item for the actor (the site's POST .../store/buy and /store buy both come here), then announces it once. */
async function buyFor(a: Actor, itemKey: string, requestId: string, price: number, expect: (BoostExpect & { choice?: string }) | undefined, quantity: number, ports: BuyPorts): Promise<ActionReply> {
  const loaded = await ports.catalog(a.setup.lg.id), catalog = loaded.ok ? loaded.catalog : null;
  const r: BuyDone | Fail = await buyItem(ports.deps(a.setup, catalog), { discordId: a.discordId, itemKey, requestId, quantity, expectPrice: price, expect });
  if (!r.ok) return failReply(r);
  // after the Tickets and the item are confirmed: announcing can't change or fail the purchase (announce.ts never throws)
  const notice = { leagueId: a.setup.lg.id, discordId: a.discordId, itemKey, qty: r.qty ?? 1, price: r.price, balance: r.balance, at: new Date().toISOString(), ...(catalog ? { catalog } : {}) };
  ports.after(() => ports.announce(notice));
  return { status: 200, body: { ok: true, item: r.item, price: r.price, ...(r.qty ? { qty: r.qty } : {}), balance: r.balance ?? null } };
}

/** What a planned stat upgrade was shown to add, as the calculator's run sends it (none sent: nothing to compare). One that can't be
 *  read matches no item, so it is refused rather than skipped. */
function parseExpect(v: unknown): (BoostExpect & { choice?: string }) | undefined {
  if (v === undefined) return undefined;
  const e = (v && typeof v === "object" ? v : {}) as { add?: unknown; weight?: unknown; choice?: unknown };
  const add = e.add && typeof e.add === "object" ? Object.fromEntries(Object.entries(e.add).slice(0, 60).map(([k, n]) => [k.slice(0, 8), Number(n)])) : {};
  return { add, weight: Number(e.weight), ...(typeof e.choice === "string" ? { choice: e.choice.slice(0, 20) } : {}) };
}

/** POST .../store/buy  { itemKey, requestId, price, quantity?, expect? }: `price` is the Tickets the member was shown for one; another price
 *  now charges nothing, and neither does a stat upgrade that changed since `expect`. `quantity` left out: one. */
export async function siteBuy(slug: string, input: { itemKey?: unknown; requestId?: unknown; price?: unknown; quantity?: unknown; expect?: unknown }, ports: BuyPorts = buyPorts): Promise<ActionReply> {
  const who = await ports.who(slug);
  if (!who.ok) return { status: who.status, body: { ok: false, error: who.error } };
  if (typeof input.itemKey !== "string" || !isRequestId(input.requestId)) return { status: 400, body: { ok: false, error: "That request wasn't understood." } };
  // a page opened before the price was sent along
  if (typeof input.price !== "number" || !Number.isInteger(input.price) || input.price < 0) return { status: 400, body: { ok: false, error: "Reload the page and try again." } };
  // buyItem refuses anything but a whole number of 1 or more
  return buyFor(who, input.itemKey, input.requestId, input.price, parseExpect(input.expect), (input.quantity ?? 1) as number, ports);
}

/** Reads the use form's fields (the site's JSON, or what /store use builds): an error text, or the checked fields. */
export function parseUse(input: Record<string, unknown>): { error: string } | { ubItemId: string; requestId: string; players: UseRequest["players"]; choice?: string; note?: string; expect?: BoostExpect } {
  const bad = (error: string) => ({ error });
  if (typeof input.ubItemId !== "string" || !input.ubItemId || input.ubItemId.length > 40 || !isRequestId(input.requestId)) return bad("That request wasn't understood.");
  const playersIn = Array.isArray(input.players) ? input.players : null;
  // the bound only; the item's own number of players is checked with the use (rules.ts checkOtaUse)
  if (!playersIn || playersIn.length > PLAYERS_MAX) return bad("Pick the player (or players) first.");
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
  return { ubItemId: input.ubItemId, requestId: input.requestId as string, players, choice, note, expect: parseExpect(input.expect) };
}

/** Uses one held item for the actor on players of `roster` (their own team's, never anyone else's), then announces it. The site's POST .../store/use and /store use both come here. */
async function consumeFor(a: Actor, input: Record<string, unknown>, roster: { team: { abbr: string } | null; players: PlayerInfo[]; syncedAt?: string }): Promise<ActionReply> {
  const parsed = parseUse(input);
  if ("error" in parsed) return { status: 400, body: { ok: false, error: parsed.error } };
  if (!roster.team) return { status: 403, body: { ok: false, error: "You don't run a team in this league, so there's no one to use an item on." } };
  // the players' ratings as the last sync has them, kept with the use: after an admin applies it, the next sync is compared with this (verify.ts)
  const league = await getLeagueData(a.setup.lg.slug).catch(() => null);
  const before = league ? snapshotOf(league.players, parsed.players.map((p) => String(p.id)), "use", league.pulledAt) : null;
  const loaded = await loadCatalog(a.setup.lg.id), catalog = loaded.ok ? loaded.catalog : null;
  const r: UseDone | Fail = await consumeItem(depsFor(a.setup, catalog), {
    discordId: a.discordId, ubItemId: parsed.ubItemId, requestId: parsed.requestId, players: parsed.players, choice: parsed.choice, note: parsed.note, expect: parsed.expect,
    roster: new Map(roster.players.map((p) => [p.id, p] as const)),
    team: roster.team.abbr, before, syncedAt: roster.syncedAt ?? league?.pulledAt ?? null,
  });
  if (!r.ok) return failReply(r);
  const notice = { leagueId: a.setup.lg.id, discordId: a.discordId, itemKey: r.key, team: roster.team.abbr, details: r.details, at: new Date().toISOString(), messageId: `site:${parsed.requestId}`, ...(catalog ? { catalog } : {}) };
  // the use is saved by now, so the exact numbers can be read from it
  afterResponse(() => announceUse(notice));
  // the admins' queue: the use is posted with Applied / Cancel buttons (after the response: it can't fail or delay the use)
  afterResponse(async () => { const { refreshQueueMessage } = await import("@/lib/discord/storeQueue"); await refreshQueueMessage(a.setup.lg.id, `site:${parsed.requestId}`); });
  return { status: 200, body: { ok: true, item: r.item, details: r.details } };
}

const isAmount = (n: unknown): n is number => typeof n === "number" && Number.isInteger(n) && n > 0 && n < 1e12;

/** What a refund says until migration 0020 has been run. */
const REFUNDS_OFF = "Refunds aren't switched on yet. An admin has to finish setting them up.";

/** Refunds one item the actor bought in the new store (the site's POST .../store/refund and /store refund both come here), then announces it. */
async function refundFor(a: Actor, itemKey: string, requestId: string, amount: number): Promise<ActionReply> {
  // before migration 0020 nothing is claimed, taken or credited
  if (!(await siteRefundsReady().catch(() => false))) return { status: 503, body: { ok: false, code: "unavailable", error: REFUNDS_OFF } };
  const loaded = await loadCatalog(a.setup.lg.id), catalog = loaded.ok ? loaded.catalog : null;
  const r: RefundDone | Fail = await refundItem(depsFor(a.setup, catalog), { discordId: a.discordId, itemKey, requestId, expectAmount: amount });
  if (!r.ok) return failReply(r);
  // after the item is taken and the Tickets are confirmed: announcing can't change or fail the refund (announce.ts never throws)
  const notice = { leagueId: a.setup.lg.id, discordId: a.discordId, itemKey, price: r.price, at: new Date().toISOString(), ...(catalog ? { catalog } : {}) };
  afterResponse(() => announceRefund(notice));
  return { status: 200, body: { ok: true, item: r.item, price: r.price, balance: r.balance ?? null } };
}

/** POST .../store/refund  { itemKey, requestId, amount }: `amount` is the Tickets the member was shown; the server refunds only when it would give exactly that. */
export async function siteRefund(slug: string, input: { itemKey?: unknown; requestId?: unknown; amount?: unknown }): Promise<ActionReply> {
  const who = await whoIsAsking(slug);
  if (!who.ok) return { status: who.status, body: { ok: false, error: who.error } };
  if (typeof input.itemKey !== "string" || !isRequestId(input.requestId) || !isAmount(input.amount)) return { status: 400, body: { ok: false, error: "That request wasn't understood." } };
  return refundFor(who, input.itemKey, input.requestId, input.amount);
}

/** POST .../store/use  { ubItemId, requestId, players: [{id, add?}], choice?, note? } */
export async function siteUse(slug: string, input: Record<string, unknown>): Promise<ActionReply> {
  const who = await whoIsAsking(slug);
  if (!who.ok) return { status: who.status, body: { ok: false, error: who.error } };
  const early = parseUse(input); // a bad form is answered before the league data is loaded
  if ("error" in early) return { status: 400, body: { ok: false, error: early.error } };
  // only the member's own team: nobody else's players are ever in the roster the checks see
  return consumeFor(who, input, await ownRoster(slug, true));
}

// ---------- /store in Discord (phase 4) ----------
// The same buy and use paths as the site (buyFor, consumeFor above: the member lock, the needs_review guard, refunds, the flags, the
// announcement); only who is asking differs. The Discord id comes from the interaction, the site account from the /connect link, the
// team from that account, and the roster is that team's: no id from an option or a button is trusted beyond a lookup in it.

export const LINK_HELP = "Link your Discord to your CFM Manager account first: run /connect and open the link it gives you while signed in to the site.";

/** A member asking from Discord. `players`: their own team's (empty without a team). */
export type DiscordWho = { setup: Setup; userId: string; discordId: string; team: { id: number; abbr: string; name: string } | null; players: PlayerInfo[]; /** When the data the players come from was pulled. */ syncedAt?: string };
export type DiscordWhoReply = { ok: true; who: DiscordWho } | { ok: false; state: "off" | "unread" | "nolink" | "notMember" | "noteam"; error: string };

/**
 * The member behind a Discord user in this league's server: the league must have the store on, the Discord account must be linked to a
 * site account that is a member of the league, and (with `team`) that account must run a team. The roster is that team's players
 * (with `ratings`, their OTA ratings too).
 */
export async function whoIsDiscord(slug: string, discordId: string, o: { team?: boolean; /** The players' OTA ratings too (for an OTA). */ ratings?: boolean } = {}): Promise<DiscordWhoReply> {
  const setup = await storeSetup(slug).catch(() => null);
  if (!setup) return { ok: false, state: "off", error: "This league doesn't have a store yet." };
  const userId = discordId ? await userForDiscord(discordId).catch((e: Error) => { console.error("store: linked account", e.message); return undefined; }) : null;
  if (userId === undefined) return { ok: false, state: "unread", error: LINK_UNREAD };
  if (!userId) return { ok: false, state: "nolink", error: LINK_HELP };
  if (!(await isMember(setup.lg.id, userId).catch(() => false))) return { ok: false, state: "notMember", error: "Only members of this league can use the store." };
  if (!o.team) return { ok: true, who: { setup, userId, discordId, team: null, players: [] } };
  const mine = await rosterOfUser(slug, setup.lg.id, userId, Boolean(o.ratings));
  if (!mine.team) return { ok: false, state: "noteam", error: NO_TEAM_FOR_DISCORD };
  return { ok: true, who: { setup, userId, discordId, team: mine.team, players: mine.players, syncedAt: mine.syncedAt } };
}

const NO_TEAM_FOR_DISCORD = "I can't tell which team is yours: connect your EA account on the site (or ask an admin to set your team), then try again.";

/** The team a site user runs in this league and its players (ownRoster for someone who isn't the signed-in visitor: /store, /redeem). */
export async function rosterOfUser(slug: string, leagueId: string, userId: string, withRatings: boolean): Promise<{ team: { id: number; abbr: string; name: string } | null; players: PlayerInfo[]; syncedAt?: string }> {
  const [abbrs, d] = await Promise.all([teamsOfUser(leagueId, userId).catch(() => [] as string[]), getLeagueData(slug).catch(() => null)]);
  const t = d ? abbrs.map((a) => d.teams.find((x) => x.abbr.toLowerCase() === a.toLowerCase())).find(Boolean) : undefined;
  if (!d || !t) return { team: null, players: [] };
  return { team: { id: t.id, abbr: t.abbr, name: t.name }, players: rosterOf(d, t.id, withRatings), syncedAt: d.pulledAt };
}

/** What /store inventory and /store buy show. */
export type DiscordSnapshot = {
  season: number; balance: number | null; held: HeldView[]; limits: LimitRow[]; catalog: CatalogRow[];
  blocked: boolean; needsAccess: boolean; buyReady: boolean; useReady: boolean; problems: string[];
};
export async function discordSnapshot(who: DiscordWho): Promise<DiscordSnapshot> {
  const m = await readMember(who.setup, who.discordId);
  return {
    season: m.season, balance: m.balance,
    held: m.held.map((h) => heldView(h, m.catalog)),
    limits: limitRows(who.setup.starts, m.now, m.usesList, m.catalog, m.purchases).rows, catalog: catalogFor(m),
    blocked: m.blocked, needsAccess: m.needsAccess, buyReady: m.buyReady && !m.blocked, useReady: m.useReady && !m.blocked, problems: m.problems,
  };
}

/** The league's catalog for /store's words and item boxes; null: it couldn't be read (nothing is bought, used or refunded then). */
export async function discordCatalog(slug: string): Promise<Catalog | null> {
  const setup = await storeSetup(slug).catch(() => null);
  if (!setup) return DEFAULT_CATALOG; // no store: the reply that follows says so
  const loaded = await loadCatalog(setup.lg.id);
  return loaded.ok ? loaded.catalog : null;
}

/** What the member holds of the items held on the site. Throws when it can't be read (migration 0020 included). */
async function siteHeldOf(leagueId: string, discordId: string, catalog: Catalog): Promise<HeldRow[]> {
  const db = siteDb(leagueId);
  const [rows, uses] = await Promise.all([db.sitePurchases(discordId), db.uses(discordId)]);
  return siteHeld(rows, uses, catalog);
}

/** `ubFailed` / `siteFailed`: that side couldn't be read, so its items are missing and nothing may be said about holding one. */
export type HeldList = { items: HeldView[]; ubFailed?: true; siteFailed?: true };

/** What the member holds that can go on a player (for the item box of /store use). null: it couldn't be read. Either side failing alone
 *  (UnbelievaBoat, or the site's own records) still shows the other's items, marked as partial. */
export async function discordHeld(slug: string, discordId: string): Promise<HeldList | null> {
  const setup = await storeSetup(slug).catch(() => null);
  if (!setup) return null;
  const ub = makeUbPort(setup.cfg);
  try {
    const catalog = await catalogOrDefault(setup.lg.id);
    const [fromUb, onSite] = await Promise.all([
      Promise.all([ub.inventory(discordId), ub.storeItems().catch(() => undefined)]).then(([inv, items]) => heldRows(inv, items, catalog), () => null),
      siteHeldOf(setup.lg.id, discordId, catalog).catch(() => null),
    ]);
    if (!fromUb && !onSite?.length) return null;
    // without the added items in the catalog there is nothing of the site's to miss (and before migration 0020 the read always fails)
    const siteFailed = !onSite && catalog.items.some((i) => isSiteKey(i.key));
    return {
      items: [...(fromUb ?? []), ...(onSite ?? [])].map((h) => heldView(h, catalog)),
      ...(fromUb ? {} : { ubFailed: true as const }), ...(siteFailed ? { siteFailed: true as const } : {}),
    };
  } catch { return null; }
}

/**
 * The read-only part of a use, before /store use shows Confirm: the same checks consumeItem makes (blocked, season, the item's rules on the
 * member's own players with waiting uses applied, the season's limits). Returns the reason in plain words, or null when it looks fine.
 * Nothing is written; Confirm checks again under the member's lock.
 */
export async function discordCheckUse(who: DiscordWho, u: Omit<DiscordUse, "requestId">): Promise<string | { players: PlayerInfo[] } | null> {
  const m = await readMember(who.setup, who.discordId);
  if (m.needsAccess && !isSiteKey(u.itemKey)) return PERMISSION_TEXT; // a site-held item needs no inventory
  if (m.blocked) return NEEDS_ADMIN_TEXT;
  if (!m.catalogOk) return CATALOG_UNREAD;
  if (!m.useReady) return "Using items isn't available right now. Try again in a minute.";
  if (m.season < 1) return "No season has started yet, so nothing can be used.";
  const row = m.held.find((h) => h.key === u.itemKey);
  if (!row) return ubUnread(u.itemKey, !m.invOk) ? UB_ITEMS_UNREAD : "You don't hold that item.";
  if (!kindOfUse(row.key, m.catalog)) return `That item can't be used from here.`;
  const roster = new Map(who.players.map((p) => [p.id, p] as const));
  const c = checkUseRequest(who.setup.starts, m.now, row.key, m.season, m.usesList, m.pending, roster, { players: playersOf(u), choice: u.choice, note: u.note }, m.catalog);
  if (!c.ok) return c.error;
  // the players as they will be once the waiting uses are applied: what an OTA's "from -> to" starts from
  return { players: playersOf(u).map((w) => roster.get(w.id)).filter((p): p is PlayerInfo => Boolean(p)).map((p) => applyPending(p, m.pending, m.catalog)) };
}

export const discordBuy = (who: DiscordWho, itemKey: string, requestId: string, price: number, quantity = 1, ports: BuyPorts = buyPorts): Promise<ActionReply> => buyFor(who, itemKey, requestId, price, undefined, quantity, ports);
export const discordRefund = (who: DiscordWho, itemKey: string, requestId: string, amount: number): Promise<ActionReply> => refundFor(who, itemKey, requestId, amount);

/** What /store refund offers (and its item box): what the member can refund now, or why nothing can be. Read-only; Confirm checks again under the lock. */
export type RefundList = { ok: true; items: RefundView[]; /** UnbelievaBoat's items couldn't be read: only the site's are listed. */ ubError?: string } | { ok: false; error: string };
export async function discordRefundables(slug: string, discordId: string): Promise<RefundList> {
  const setup = await storeSetup(slug).catch(() => null);
  if (!setup) return { ok: false, error: "This league doesn't have a store yet." };
  if (!(await siteRefundsReady().catch(() => false))) return { ok: false, error: REFUNDS_OFF };
  const loaded = await loadCatalog(setup.lg.id);
  if (!loaded.ok) return { ok: false, error: loaded.error };
  const ub = makeUbPort(setup.cfg), db = siteDb(setup.lg.id);
  try {
    if (await db.blocked(discordId)) return { ok: false, error: NEEDS_ADMIN_TEXT };
    const [fromUb, purchases, uses] = await Promise.all([
      Promise.all([ub.inventory(discordId), ub.storeItems()]).then(([inv, items]) => ({ ok: true as const, held: heldRows(inv, items, loaded.catalog) }), (e: unknown) => ({ ok: false as const, e })),
      db.sitePurchases(discordId), db.uses(discordId),
    ]);
    // UnbelievaBoat down: the items held on the site can still be refunded
    const onSite = siteHeld(purchases, uses, loaded.catalog);
    const ubError = fromUb.ok ? undefined : `Couldn't read your items: ${ubMessage(fromUb.e)}`;
    if (ubError && !onSite.length) return { ok: false, error: ubError };
    return { ok: true, items: refundViews([...(fromUb.ok ? fromUb.held : []), ...onSite], purchases, uses, loaded.catalog), ...(ubError ? { ubError } : {}) };
  } catch (e) {
    return { ok: false, error: e instanceof StoreUnavailable ? e.message : `Couldn't read your items: ${ubMessage(e)}` };
  }
}

/**
 * What /store use sends: the catalog key of the held item, one player of the member's team, and the item's choice or note. An OTA also
 * carries the points per rating (`add`), and may share them with a second player of the team (`second`).
 */
export type DiscordUse = { itemKey: string; requestId: string; playerId: number; choice?: string; note?: string; add?: Record<string, number>; second?: { playerId: number; add: Record<string, number> } };
/** The players of a use, in the order the shared check reads them (the first one, then the second). */
const playersOf = (u: Omit<DiscordUse, "requestId">): UseRequest["players"] => [
  { id: u.playerId, ...(u.add ? { add: u.add } : {}) },
  ...(u.second ? [{ id: u.second.playerId, add: u.second.add }] : []),
];
export async function discordUse(who: DiscordWho, u: DiscordUse): Promise<ActionReply> {
  const held = await discordHeld(who.setup.lg.slug, who.discordId);
  const unread: ActionReply = { status: 502, body: { ok: false, code: "ub", error: UB_ITEMS_UNREAD } };
  if (!held) return unread;
  const row = held.items.find((h) => h.key === u.itemKey);
  if (!row) {
    if (ubUnread(u.itemKey, Boolean(held.ubFailed))) return unread;
    if (held.siteFailed && isSiteKey(u.itemKey)) return { status: 503, body: { ok: false, code: "unavailable", error: SITE_ITEMS_UNREAD } };
    return { status: 409, body: { ok: false, code: "not_held", error: "You don't hold that item." } };
  }
  return consumeFor(who, { ubItemId: row.itemId, requestId: u.requestId, players: playersOf(u), choice: u.choice, note: u.note }, { team: who.team, players: who.players, syncedAt: who.syncedAt });
}

/** POST .../store/resolve  { kind, requestId, note? }: a league admin clears a request marked for review (resolve.ts). */
export async function siteResolve(slug: string, input: Record<string, unknown>): Promise<ActionReply> {
  const setup = await storeSetup(slug);
  if (!setup) return { status: 404, body: { ok: false, error: "This league doesn't have a store yet." } };
  const user = await currentUser().catch(() => null);
  const r = await resolveReview({
    userId: user?.id ?? null,
    isAdmin: (id) => isCommissioner(setup.lg.id, id),
    discordId: async (id) => (await discordOfUser(id).catch(() => null))?.id ?? null,
    whoLabel: async (id) => (await discordOfUser(id).catch(() => null))?.id ?? id,
    db: resolveDb(setup.lg.id), now: () => new Date(),
  }, input);
  // a use that is settled joins the admins' queue (or its queue post is edited): after the response, never part of the answer
  if (r.status === 200 && input.kind === "use" && typeof input.requestId === "string") {
    const messageId = `site:${input.requestId}`;
    afterResponse(async () => { const { refreshQueueMessage } = await import("@/lib/discord/storeQueue"); await refreshQueueMessage(setup.lg.id, messageId); });
  }
  // a cancel that wasn't confirmed and was settled by hand, or a removed purchase: it no longer counts, so its season's chart is drawn again
  // (as queueSite.ts does for a cancel)
  const gone = r.status !== 200 ? undefined : r.body.cancelled === true ? r.body.usedAt : r.body.removed === true ? r.body.boughtAt : undefined;
  if (typeof gone === "string") afterResponse(async () => {
    try { const { markStoreDirty } = await import("@/lib/discord/storeTracker"); await markStoreDirty(setup.lg.id, gone); } finally {
      // a use settled as cancelled: the other posts on its players no longer go on top of it
      if (input.kind === "use" && typeof input.requestId === "string") {
        const [{ loadUse }, { redrawStoreOthers }] = await Promise.all([import("./queueDb"), import("./queueSite")]);
        const row = await loadUse(setup.lg.id, `site:${input.requestId}`);
        if (row) await redrawStoreOthers(setup.lg.id, row);
      }
    }
  });
  return r;
}
