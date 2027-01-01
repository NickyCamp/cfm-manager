// A team's inventory tab (Nick, 2026-12-25): what its member holds and has used, of store items and of redeemed ones, and where each use
// stands. Anyone can view it; the member (and a league admin) get the Refund button, an admin the Unlock button. Only item names, players
// and effects are shown, never a Discord id or Tickets balance.
import { currentUser } from "@/lib/supabase/server";
import { isCommissioner, teamsOfUser } from "@/lib/marketStore";
import { discordOfUser } from "@/lib/tickets";
import { managersByTeam } from "@/lib/discord/gameChannels";
import type { LeagueData, Team } from "@/lib/league/types";
import { heldRows } from "@/lib/store/catalog";
import { catalogOrDefault } from "@/lib/store/catalogDoc/db";
import { itemLabel } from "@/lib/store/catalogDoc/lookup";
import type { Catalog } from "@/lib/store/catalogDoc/types";
import { loadUses } from "@/lib/store/db";
import { memberStatus, viewOf, type QueueRow, type QueueView } from "@/lib/store/queueText";
import { storeSetupStrict, type Setup } from "@/lib/store/site";
import { siteDb } from "@/lib/store/siteDb";
import { siteHeld } from "@/lib/store/siteHeld";
import { makeUbPort } from "@/lib/store/ub";
import { loadEvents, loadRedemptions, loadStackableUses } from "@/lib/redemptions/db";
import { hasAdvance, holdings, type HeldGrant } from "@/lib/redemptions/holdings";
import { inventoryOrDefault } from "@/lib/redemptions/inventoryDb";
import { seasonOk, asOfUseBy, type SeasonNow } from "@/lib/redemptions/wheel";
import { grantViewOf } from "@/lib/redemptions/queue";
import type { Redemption, RedemptionEvent } from "@/lib/redemptions/types";
import { loadAllMemberUses, loadRefunds, type MemberUse } from "./db";
import { askProblem, refundWindow, type Asker, type Refund, type RefundKind } from "./rules";

export type UseLine = {
  /** The use's request id (what a refund asks for). */
  useId: string;
  item: string;
  /** "Alex Example (QB): AWR +4 (78 → 82)", one per player. */
  players: string[];
  usedAt: string;
  /** "Waiting for an admin", "Applied", "Applied, confirmed in Madden", "Refund requested", "Refunded", "Cancelled". */
  state: string;
  /** The viewer may ask for its refund now; `until`: when that ends (null: no date set). */
  refund: { until: string | null } | null;
};
export type GrantItemLine = {
  redemptionId: string; optionItemId: string; label: string; granted: number; used: number; left: number;
  useBy: string | null; expired: boolean; unlocked: boolean;
  /** Refunded after the use-by, so usable again (`left` is those units). */
  returned: boolean;
  /** The viewer is an admin and this is expired with some left. */
  canUnlock: boolean;
};
export type GrantEventLines = { id: string; title: string; useBy: string | null; superBowl: boolean; /** The use-by week of a wheel, or of an event with a week deadline. */ wheelWeek?: number; option: string; items: GrantItemLine[]; uses: UseLine[] };

export type Inventory =
  | { state: "cpu" }
  | { state: "unlinked" }
  | { state: "unread" }
  | {
    state: "ready";
    /** null: this league has no store. */
    store: { held: { label: string; qty: number }[]; uses: UseLine[] } | null;
    /** null: redemptions couldn't be read (or aren't switched on). */
    events: GrantEventLines[] | null;
    /** false: refunds aren't switched on or couldn't be read: no refund state and no Refund button. */
    refundsOn: boolean;
    problems: string[];
  };

const STATE: Record<string, string> = { pending: "Refund requested", applying: "Refund requested" };

export type LineInput = {
  kind: RefundKind;
  use: MemberUse;
  view: QueueView;
  refund: Refund | undefined;
  asker: Asker;
  useBy: string | null;
  catalog: Catalog;
  refundsOn: boolean;
  now: Date;
};

/** One use as the tab lists it (pure). */
export function inventoryLine(o: LineInput): UseLine {
  const { use, view } = o;
  const waiting = o.refund && STATE[o.refund.status];
  // an admin's reason for cancelling is for the member and the admins, not for everyone who looks
  const own = o.asker.admin || o.asker.discordId === use.row.discordUserId;
  const status = memberStatus(own ? view : { ...view, reason: null });
  const state = !use.site ? "Used in UnbelievaBoat" : waiting && view.status === "applied" ? `${status} · ${waiting}` : status;
  const can = o.refundsOn && use.site && !o.refund?.status.match(/pending|applying/) && askProblem(o.kind, use.row, o.asker, o.useBy, o.now, o.catalog) === "";
  const window = can ? refundWindow(o.kind, use.row, o.useBy, o.now) : null;
  return {
    useId: view.requestId, item: view.item,
    players: view.players.map((p) => `${p.name} (${p.position})${p.todo ? `: ${p.todo}` : ""}`),
    usedAt: view.usedAt, state,
    // an admin can refund past the windows: then there is no end to show
    refund: can ? { until: window?.open ? window.until : null } : null,
  };
}

/** The items of one member's picks, with whether each can be unlocked (pure). */
export function grantLines(event: RedemptionEvent, pick: Redemption, uses: readonly MemberUse[], admin: boolean, now: Date, unlockOn = true, season: SeasonNow | null = null): { option: string; items: GrantItemLine[] } | null {
  const option = event.options.find((o) => o.id === pick.optionId);
  if (!option || pick.status !== "active") return null;
  const spent = uses.map((u) => ({
    redemptionId: u.redemptionId ?? "", optionItemId: u.optionItemId ?? "", qty: u.qty, status: u.row.status, usedAt: u.row.usedAt,
    // a refunded use's appliedAt is when the refund was applied
    ...(u.row.status === "refunded" ? { refundedAt: u.row.appliedAt } : {}),
  }));
  // a wheel whose week has passed shows as expired (and can be unlocked) before the cron has stamped it
  const items = holdings(pick, option.items, spent, asOfUseBy(event, season, now), now).map((h: HeldGrant): GrantItemLine => ({
    redemptionId: pick.id, optionItemId: h.optionItemId, label: h.label, granted: h.granted, used: h.used, left: h.left, useBy: event.useBy,
    expired: h.expired, unlocked: Boolean(h.unlocked), returned: Boolean(h.returned),
    canUnlock: unlockOn && admin && ((h.expired && h.left > 0) || (Boolean(h.returned) && (h.expiredLeft ?? 0) > 0)),
  }));
  return { option: pick.flip ? `${option.label} (${pick.flip === "doubled" ? "doubled" : "wiped by the coin flip"})` : option.label, items };
}

/** Who is looking: their Discord id, whether they're a league admin, and their own players. All empty when signed out. */
async function viewerOf(leagueId: string, d: LeagueData): Promise<Asker> {
  const user = await currentUser().catch(() => null);
  if (!user) return { discordId: null, admin: false, team: null };
  const [disc, admin, abbrs] = await Promise.all([
    discordOfUser(user.id).catch(() => null), isCommissioner(leagueId, user.id).catch(() => false), teamsOfUser(leagueId, user.id).catch(() => null),
  ]);
  const teams = abbrs && new Set(d.teams.filter((t) => abbrs.some((a) => a.toLowerCase() === t.abbr.toLowerCase())).map((t) => t.id));
  return { discordId: disc?.id ?? null, admin, team: teams && new Set(d.players.filter((p) => teams.has(p.team) && !p.gone).map((p) => String(p.id))) };
}

const message = (e: unknown) => (e as Error).message || "no answer";

export async function loadInventory(slug: string, leagueId: string, d: LeagueData, team: Team, now = new Date()): Promise<Inventory> {
  let discordId: string | undefined;
  try { discordId = (await managersByTeam(leagueId, [team], { strict: true })).get(team.abbr.toLowerCase()); } catch (e) {
    console.error(`inventory: couldn't find the team's member: ${message(e)}`);
    return { state: "unread" };
  }
  if (!discordId) return { state: team.user ? "unlinked" : "cpu" };
  const member = discordId;
  const problems: string[] = [];
  const asker = await viewerOf(leagueId, d);
  const [setup, refunds, others] = await Promise.all([
    storeSetupStrict(slug).catch((e) => { console.error(`inventory: the store's setup: ${message(e)}`); problems.push("Couldn't read the store right now."); return null; }),
    loadRefunds(leagueId, { discordId: member }).catch((e) => { console.error(`inventory: refunds: ${message(e)}`); return null; }),
    loadStackableUses(leagueId).catch(() => undefined),
  ]);
  const live = new Map((refunds ?? []).filter((r) => r.status !== "cancelled").map((r) => [r.useMessageId, r] as const));
  const refundsOn = refunds != null;

  const store = setup ? await storeSection(setup, member, { asker, live, others, refundsOn, now }, problems) : null;

  let events: GrantEventLines[] | null = null;
  try {
    const all = await loadEvents(leagueId, { publishedOnly: true });
    const picks = all.length ? await loadRedemptions(leagueId, member) : [];
    const uses = picks.length ? await loadAllMemberUses(leagueId, member, "redemption_uses") : [];
    const catalog = picks.length ? await inventoryOrDefault(leagueId) : null;
    events = all.flatMap((event) => {
      const pick = picks.find((p) => p.eventId === event.id && p.status === "active");
      // the unlock is migration 0036's, as refunds are: no Unlock button while they can't be read
      const season = seasonOk(d.season) ? { ...d.season, pulledAt: d.pulledAt } : null;
      const held = pick && grantLines(event, pick, uses, asker.admin, now, refundsOn, season);
      if (!pick || !held) return [];
      // no Refund button once an advance deadline has come, stamped or not
      const refundBy = hasAdvance(event) ? asOfUseBy(event, season, now) : event.useBy;
      return [{
        id: event.id, title: event.title, useBy: event.useBy, superBowl: Boolean(event.useBySuperBowl), ...(event.useByWeek != null ? { wheelWeek: event.useByWeek } : {}), ...held,
        uses: uses.filter((u) => u.eventId === event.id).map((u) => inventoryLine({
          kind: "grant", use: u, view: grantViewOf(u.row, { catalog: catalog!, others }), refund: live.get(u.row.messageId), asker, useBy: refundBy, catalog: catalog!, refundsOn, now,
        })),
      }];
    });
  } catch (e) {
    console.error(`inventory: redemptions: ${message(e)}`);
    problems.push("Couldn't read the redemptions right now.");
  }
  return { state: "ready", store, events, refundsOn, problems };
}

// Anyone can open this tab, so UnbelievaBoat is asked at most once a minute per member (on each instance): page views must never use up
// the rate limit the store itself runs on. A failed read is kept briefly too.
const HELD_MS = 60_000, FAILED_MS = 15_000;
const reads = new Map<string, { until: number; value: Promise<{ label: string; qty: number }[]> }>();

function ubHeld(key: string, read: () => Promise<{ label: string; qty: number }[]>, now = Date.now()): Promise<{ label: string; qty: number }[]> {
  const kept = reads.get(key);
  if (kept && now < kept.until) return kept.value;
  if (reads.size > 500) reads.clear();
  const entry = { until: now + HELD_MS, value: read() };
  entry.value.catch(() => { entry.until = now + FAILED_MS; });
  reads.set(key, entry);
  return entry.value;
}

type StoreContext = { asker: Asker; live: Map<string, Refund>; others: QueueRow[] | undefined; refundsOn: boolean; now: Date };

async function storeSection(setup: Setup, member: string, c: StoreContext, problems: string[]): Promise<{ held: { label: string; qty: number }[]; uses: UseLine[] }> {
  const leagueId = setup.lg.id, catalog = await catalogOrDefault(leagueId);
  const ub = makeUbPort(setup.cfg), db = siteDb(leagueId);
  let held: { label: string; qty: number }[] = [];
  try {
    held = [...await ubHeld(`${leagueId}:${member}`, async () => {
      const [inventory, items] = await Promise.all([ub.inventory(member), ub.storeItems()]);
      return heldRows(inventory, items, catalog).map((h) => ({ label: itemLabel(catalog, h.key, h.name), qty: h.qty }));
    })];
  } catch (e) {
    console.error(`inventory: UnbelievaBoat: ${message(e)}`);
    problems.push("Couldn't read the items held in UnbelievaBoat right now.");
  }
  // the items held on the site: bought there, minus used
  try {
    const [purchases, uses] = await Promise.all([db.sitePurchases(member), loadUses(leagueId, member)]);
    if (!uses.ok) throw new Error(uses.error);
    held.push(...siteHeld(purchases, uses.data, catalog).map((h) => ({ label: h.name, qty: h.qty })));
  } catch (e) {
    console.error(`inventory: items held on the site: ${message(e)}`);
    problems.push("Couldn't read the items held on the site right now.");
  }
  let uses: UseLine[] = [];
  try {
    uses = (await loadAllMemberUses(leagueId, member, "store_uses")).map((u) => inventoryLine({
      kind: "store", use: u, view: viewOf(u.row, { catalog, others: c.others }), refund: c.live.get(u.row.messageId), asker: c.asker, useBy: null, catalog, refundsOn: c.refundsOn, now: c.now,
    }));
  } catch (e) {
    console.error(`inventory: store uses: ${message(e)}`);
    problems.push("Couldn't read the store uses right now.");
  }
  return { held, uses };
}
