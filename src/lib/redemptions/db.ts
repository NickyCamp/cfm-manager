// The redemption tables (migration 0024). Service role only. Until the migration has been run, every call throws RedemptionsUnavailable
// with one logged line, and the pages say redemptions aren't switched on.
import type { SupabaseClient } from "@supabase/supabase-js";
import { supabaseAdmin } from "@/lib/supabase/server";
import { StoreUnavailable } from "@/lib/store/actions";
import { NOT_A_USE } from "@/lib/store/db";
import { loadStackableStoreUses, queueDb, rowOf } from "@/lib/store/queueDb";
import type { QueueRow } from "@/lib/store/queueText";
import { siteDb } from "@/lib/store/siteDb";
import { NO_CLOSE, RedemptionsUnavailable, type RedemptionDb } from "./actions";
import { redeemedUses, type GrantLimitRow } from "./limitUses";
import type { GrantQueueDb } from "./queue";
import type { Deadline, EventPosts, GrantUse, GrantUseStatus, Redemption, RedemptionEvent, SpecialDef } from "./types";
import type { SeenPull, SuperBowlEvent } from "./superBowl";
import type { GrantUseDb } from "./use";

export const NOT_READY = "Redemptions aren't switched on yet (a database update hasn't been applied). Tell the site's owner.";

type DbError = { code?: string; message?: string };
/** A missing table or function, by Postgres' or PostgREST's code alone (a message about a missing column reads much the same). */
export const isMissing = (e: DbError | null | undefined): boolean => ["42P01", "PGRST205", "42883", "PGRST202"].includes(e?.code ?? "");

const said = new Set<string>();
function unavailable(what: string, error: DbError): never {
  const line = `redemptions: ${what}: ${error.message || error.code}`;
  if (!said.has(line)) { said.add(line); console.error(line); }
  throw new RedemptionsUnavailable(isMissing(error) ? NOT_READY : `Couldn't read the database (${what}). Try again in a minute.`);
}

type Client = () => SupabaseClient;
type Row = Record<string, unknown>;

/** Every row of a query, a page of 1,000 at a time (Supabase returns no more). `page` must order on something unique. */
async function allRows(what: string, page: (from: number, to: number) => PromiseLike<{ data: unknown; error: DbError | null }>): Promise<Row[]> {
  const out: Row[] = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await page(from, from + 999);
    if (error) return unavailable(what, error);
    const rows = (data || []) as Row[];
    out.push(...rows);
    if (rows.length < 1000) return out;
  }
}

const iso = (x: unknown) => new Date(String(x)).toISOString();
const isoOrNull = (x: unknown) => (x == null ? null : iso(x));
const EVENT_COLS = "id, title, opens_at, closes_at, use_by, published_at, redemption_options(id, position, label, redemption_option_items(id, position, grant_key, label, qty, special))";
// what migration 0037 (wheels) adds: the event's columns, and the roll numbers on each option. apply_rating_caps is older (0024); it means
// something on a wheel only: it follows the store's OTA caps (0038)
const WHEEL_EVENT_COLS = EVENT_COLS.replace("published_at, ", "published_at, kind, use_by_week, use_by_season, apply_rating_caps, ").replace("position, label, ", "position, label, roll_min, roll_max, ");
const byPosition = (a: Row, b: Row) => Number(a.position) - Number(b.position);

/** `use_by_seen`, which holds one of two things by the event's deadline. Super Bowl: {year, pulledAt}, the last pull before it opened.
 *  A special event's week: {week} (`use_by_week` is a wheel's only, by the check of migration 0037). */
function seenOf(x: unknown): { seen: SeenPull | null; week: number | null } {
  const s = (x && typeof x === "object" ? x : {}) as { year?: unknown; pulledAt?: unknown; week?: unknown };
  return {
    seen: Number.isInteger(Number(s.year)) && typeof s.pulledAt === "string" ? { year: Number(s.year), pulledAt: s.pulledAt } : null,
    week: Number.isInteger(s.week) ? (s.week as number) : null,
  };
}

/** A special event's deadline columns, or a wheel's. */
function deadlineOf(r: Row): Partial<RedemptionEvent> {
  const season = r.use_by_season == null ? {} : { useBySeason: Number(r.use_by_season) };
  if (r.kind === "wheel") return { kind: "wheel", useByWeek: Number(r.use_by_week), ...season, ...(r.apply_rating_caps === true ? { storeCaps: true } : {}) };
  const { seen, week } = seenOf(r.use_by_seen);
  if (r.use_by_super_bowl === true) return { useBySuperBowl: true, ...season, ...(seen ? { useBySeen: seen } : {}) };
  return week == null ? {} : { useByWeek: week, ...season };
}

function eventOf(r: Row): RedemptionEvent {
  return {
    id: String(r.id), title: String(r.title), opensAt: iso(r.opens_at), closesAt: iso(r.closes_at), useBy: isoOrNull(r.use_by),
    publishedAt: isoOrNull(r.published_at),
    ...deadlineOf(r),
    options: [...((r.redemption_options as Row[] | null) || [])].sort(byPosition).map((o) => ({
      id: String(o.id), label: String(o.label),
      ...(o.roll_min == null || o.roll_max == null ? {} : { roll: { min: Number(o.roll_min), max: Number(o.roll_max) } }),
      items: [...((o.redemption_option_items as Row[] | null) || [])].sort(byPosition).map((i) => ({
        id: String(i.id), grantKey: String(i.grant_key), label: String(i.label), qty: Number(i.qty), special: (i.special as SpecialDef | null) ?? null,
      })),
    })),
  };
}

const REDEMPTION_COLS = "id, event_id, discord_user_id, option_id, status, redeemed_at";
const redemptionOf = (r: Row): Redemption => ({
  id: String(r.id), eventId: String(r.event_id), discordUserId: String(r.discord_user_id), optionId: String(r.option_id),
  status: r.status === "cancelled" ? "cancelled" : "active", redeemedAt: iso(r.redeemed_at),
  ...(r.flip === "doubled" || r.flip === "busted" ? { flip: r.flip } : {}),
});

const USE_COLS = "redemption_id, option_item_id, qty, status, used_at, applied_at";
const useOf = (r: Row): GrantUse => ({
  redemptionId: String(r.redemption_id), optionItemId: String(r.option_item_id), qty: Number(r.qty), status: r.status as GrantUseStatus,
  ...(r.used_at ? { usedAt: iso(r.used_at) } : {}), ...(r.status === "refunded" ? { refundedAt: isoOrNull(r.applied_at) } : {}),
});

// What migration 0036 adds is read on its own: without it (the column isn't there) events, picks and uses are read as before.

const noColumn = (e: DbError | null | undefined) => isMissing(e) || e?.code === "42703" || e?.code === "PGRST204";

// Without migration 0037 the wheel columns aren't there: events and picks are then read with the old columns (no wheel can exist). As with
// the Super Bowl columns, any other failed read throws, so a wheel is never read as a special event, nor a wiped reward as a held one.
const wheelColsMissing = new WeakMap<Client, number>();
const knownMissing = (m: WeakMap<Client, number>, client: Client) => (m.get(client) ?? 0) > Date.now();

/** A read of the picks: with the coin flip, then (once it's known to be missing for this client) without. */
async function pickRead<T>(client: Client, extra: string, read: (cols: string) => PromiseLike<{ data: T; error: DbError | null }>, wheelExtra = ""): Promise<{ data: T; error: DbError | null }> {
  if (!knownMissing(wheelColsMissing, client)) {
    const r = await read(`${REDEMPTION_COLS}, flip${wheelExtra}${extra}`);
    if (!r.error || !noColumn(r.error) || isMissing(r.error)) return r;
    wheelColsMissing.set(client, Date.now() + COLS_MISSING_MS);
  }
  return read(`${REDEMPTION_COLS}${extra}`);
}

// An event's deadline is read with the event itself when migration 0036's columns are there; without them (42703 / PGRST204) the event
// is read with the old columns and has its calendar dates only. Any other failed read throws, so a deadline is never read as "none" by
// mistake (the placeholder close time would then count), and there is no second query that could fail the whole list.
const SUPER_BOWL_COLS = ", use_by_super_bowl, use_by_seen";
// per client, so one without the columns (a test's, or before the migration) is asked once and the others aren't affected; remembered for
// 30 s (as store/db.ts does), so the columns are used soon after the migration is run
const superBowlColsMissing = new WeakMap<Client, number>();
const COLS_MISSING_MS = 30_000;

/** Runs `read` with the new columns, then (once they're known to be missing for this client) with the old ones. */
async function eventRead<T>(client: Client, what: string, read: (cols: string) => PromiseLike<{ data: T; error: DbError | null }>): Promise<T> {
  // wheels need 0036 too (the season column), so they are only asked for along with the Super Bowl setting
  if (!knownMissing(superBowlColsMissing, client) && !knownMissing(wheelColsMissing, client)) {
    const r = await read(WHEEL_EVENT_COLS + SUPER_BOWL_COLS);
    if (!r.error) return r.data;
    if (!noColumn(r.error) || isMissing(r.error)) return unavailable(what, r.error);
    wheelColsMissing.set(client, Date.now() + COLS_MISSING_MS);
  }
  if (!knownMissing(superBowlColsMissing, client)) {
    const r = await read(EVENT_COLS + SUPER_BOWL_COLS + ", use_by_season");
    if (!r.error) return r.data;
    if (!noColumn(r.error) || isMissing(r.error)) return unavailable(what, r.error);
    superBowlColsMissing.set(client, Date.now() + COLS_MISSING_MS);
  }
  const r = await read(EVENT_COLS);
  if (r.error) return unavailable(what, r.error);
  return r.data;
}

/** The league's admin unlocks: redemption id -> option item ids. `strict`: a failed read throws instead of counting as no unlocks. */
export async function loadUnlocks(leagueId: string, client: Client = supabaseAdmin, strict = false): Promise<Map<string, string[]>> {
  const out = new Map<string, string[]>();
  try {
    for (let from = 0; ; from += 1000) {
      const { data, error } = await client().from("redemption_unlocks").select("redemption_id, option_item_id").eq("league_id", leagueId)
        .order("redemption_id").order("option_item_id").range(from, from + 999);
      // not there (migration 0036 not run): nothing is unlocked, and nothing to log
      if (error) {
        if (isMissing(error)) return out;
        if (strict) throw new Error(`couldn't read the unlocked items: ${error.message}`);
        console.error(`redemptions: couldn't read the unlocked items: ${error.message}`);
        return out;
      }
      for (const r of (data || []) as Row[]) out.set(String(r.redemption_id), [...(out.get(String(r.redemption_id)) ?? []), String(r.option_item_id)]);
      if ((data || []).length < 1000) return out;
    }
  } catch (e) {
    if (strict) throw e;
    console.error(`redemptions: couldn't read the unlocked items: ${(e as Error).message}`);
    return out;
  }
}
const withUnlocks = (r: Redemption, unlocks: Map<string, string[]>): Redemption => (unlocks.has(r.id) ? { ...r, unlocked: unlocks.get(r.id) } : r);

/** A league's events with their options and items, the latest to open first. `publishedOnly`: what members may see (no drafts). */
export async function loadEvents(leagueId: string, o: { publishedOnly?: boolean } = {}, client: Client = supabaseAdmin): Promise<RedemptionEvent[]> {
  const rows: Row[] = [];
  for (let from = 0; ; from += 1000) {
    const page = await eventRead(client, "the events", (cols) => {
      let q = client().from("redemption_events").select(cols).eq("league_id", leagueId);
      if (o.publishedOnly) q = q.not("published_at", "is", null);
      return q.order("opens_at", { ascending: false }).order("id").range(from, from + 999) as unknown as PromiseLike<{ data: Row[] | null; error: DbError | null }>;
    });
    rows.push(...(page || []));
    if ((page || []).length < 1000) break;
  }
  return rows.map(eventOf);
}

/** The league's picks, oldest first; `discordId`: one member's only. */
export async function loadRedemptions(leagueId: string, discordId?: string, client: Client = supabaseAdmin, o: { strictUnlocks?: boolean } = {}): Promise<Redemption[]> {
  const rows = await allRows("the picks", (from, to) => pickRead(client, "", (cols) => {
    let q = client().from("redemptions").select(cols).eq("league_id", leagueId);
    if (discordId) q = q.eq("discord_user_id", discordId);
    return q.order("redeemed_at").order("id").range(from, to);
  }));
  if (!rows.length) return [];
  const unlocks = await loadUnlocks(leagueId, client, o.strictUnlocks);
  return rows.map((r) => withUnlocks(redemptionOf(r), unlocks));
}

/** One member's uses of granted items. */
export async function loadMemberGrantUses(leagueId: string, discordId: string, client: Client = supabaseAdmin): Promise<GrantUse[]> {
  const rows = await allRows("your uses", (from, to) => client().from("redemption_uses").select(USE_COLS).eq("league_id", leagueId).eq("discord_user_id", discordId)
    .order("used_at").order("message_id").range(from, to));
  return rows.map(useOf);
}

/** One member's uses still waiting for an admin, with the event each is from, oldest first (/redeem mine). */
export async function loadMemberPendingUses(leagueId: string, discordId: string, client: Client = supabaseAdmin): Promise<{ eventId: string; row: QueueRow }[]> {
  const rows = await allRows("your waiting uses", (from, to) => client().from("redemption_uses").select(POST_USE_COLS)
    .eq("league_id", leagueId).eq("discord_user_id", discordId).eq("status", "pending").order("used_at").order("message_id").range(from, to));
  return rows.map((r) => ({ eventId: String(r.event_id), row: rowOf(r) }));
}

export function redemptionDb(leagueId: string, client: Client = supabaseAdmin): RedemptionDb {
  const db = client;
  /** The store's member lock; its "not ready" is ours. */
  const locked = async <T>(work: () => Promise<T>): Promise<T> => {
    try { return await work(); } catch (e) { if (e instanceof StoreUnavailable) throw new RedemptionsUnavailable(e.message); throw e; }
  };
  return {
    async event(eventId) {
      const data = await eventRead(db, "the event", (cols) => db().from("redemption_events").select(cols).eq("league_id", leagueId).eq("id", eventId).maybeSingle() as unknown as PromiseLike<{ data: Row | null; error: DbError | null }>);
      return data ? eventOf(data) : null;
    },
    async hasRedemption(eventId) {
      const { count, error } = await db().from("redemptions").select("id", { head: true, count: "exact" }).eq("league_id", leagueId).eq("event_id", eventId);
      // a count that didn't come back must not read as "nobody picked"
      if (error || count == null) return unavailable("looking for picks", error ?? { message: "no count" });
      return count > 0;
    },
    async saveEvent(eventId, f, options, by) {
      // Two switches nothing reads any more (0027). The function before it (0024) takes a different value for a change to them, and
      // refuses that once someone has picked: so an event's stored ones are passed back as they are.
      let switches = { count_limits: false, apply_rating_caps: false };
      if (eventId) {
        const kept = await db().from("redemption_events").select("count_limits, apply_rating_caps").eq("league_id", leagueId).eq("id", eventId).maybeSingle();
        if (kept.error) return unavailable("the event", kept.error);
        if (kept.data) switches = kept.data as typeof switches;
      }
      const { data, error } = await db().rpc("redemption_save_event", {
        p_league: leagueId, p_event: eventId, p_title: f.title, p_opens: f.opensAt, p_closes: f.closesAt, p_use_by: f.useBy,
        p_count_limits: switches.count_limits, p_apply_rating_caps: switches.apply_rating_caps, p_created_by: by,
        p_options: options && options.map((o) => ({ label: o.label, items: o.items.map((i) => ({ grant_key: i.grantKey, label: i.label, qty: i.qty, special: i.special })) })),
      });
      if (error) return unavailable("saving the event", error);
      const r = (data || {}) as { status?: string; id?: string };
      if (r.status === "ok" && r.id) return { status: "ok", id: r.id };
      if (r.status === "locked" || r.status === "not_found") return { status: r.status };
      return unavailable("saving the event", { message: "an unexpected answer" });
    },
    async publishEvent(eventId, by, at, season) {
      // a week deadline's season is recorded in the same write, so a posted one always has it
      const { data, error } = await db().from("redemption_events").update({ published_at: at, published_by: by, ...(season == null ? {} : { use_by_season: season }) })
        .eq("league_id", leagueId).eq("id", eventId).is("published_at", null).select("id");
      if (error) return unavailable("publishing the event", error);
      return (data?.length ?? 0) === 1;
    },
    async unpublishEvent(eventId) {
      const { data, error } = await db().rpc("redemption_unpublish_event", { p_league: leagueId, p_event: eventId });
      if (error) return unavailable("hiding the event", error);
      if (data === "ok" || data === "redeemed" || data === "not_found") return data;
      return unavailable("hiding the event", { message: "an unexpected answer" });
    },
    async deleteDraft(eventId) {
      const { data, error } = await db().from("redemption_events").delete().eq("league_id", leagueId).eq("id", eventId).is("published_at", null).select("id");
      if (error) return unavailable("deleting the draft", error);
      return (data?.length ?? 0) === 1;
    },
    async activeRedemption(eventId, discordId) {
      const { data, error } = await pickRead(db, "", (cols) => db().from("redemptions").select(cols)
        .eq("league_id", leagueId).eq("event_id", eventId).eq("discord_user_id", discordId).eq("status", "active").maybeSingle());
      if (error) return unavailable("your pick", error);
      return data ? withUnlocks(redemptionOf(data as unknown as Row), await loadUnlocks(leagueId, db)) : null;
    },
    async addRedemption({ eventId, discordId, optionId }) {
      const { error } = await db().from("redemptions").insert({ league_id: leagueId, event_id: eventId, discord_user_id: discordId, option_id: optionId });
      if (!error) return "ok";
      if (error.code === "23505") return "already"; // redemptions_one_active
      if (error.code === "23503") return "changed"; // the option (or event) was replaced a moment ago
      if (error.code === "RD001" || error.code === "RD002") return "hidden"; // back to draft a moment ago, or a wheel (0037)
      return unavailable("saving your pick", error);
    },
    async redemption(id) {
      const { data, error } = await pickRead(db, "", (cols) => db().from("redemptions").select(cols).eq("league_id", leagueId).eq("id", id).maybeSingle());
      if (error) return unavailable("the pick", error);
      return data ? withUnlocks(redemptionOf(data as unknown as Row), await loadUnlocks(leagueId, db)) : null;
    },
    async addUnlock({ redemptionId, optionItemId, by, at }) {
      const { error } = await db().from("redemption_unlocks").insert({ league_id: leagueId, redemption_id: redemptionId, option_item_id: optionItemId, unlocked_by: by, unlocked_at: at });
      if (!error) return "ok";
      if (error.code === "23505") return "already";
      return unavailable("unlocking the item", error);
    },
    async deadlineReady() {
      // not a head read: that one comes back with no error message
      const { error } = await db().from("redemption_events").select("use_by_super_bowl, use_by_season, use_by_seen").limit(1);
      if (error) console.error(`redemptions: a deadline can't be saved: ${noColumn(error) ? "migration 0036 hasn't been run" : error.message}`);
      return !error;
    },
    async setDeadline(eventId, deadline: Deadline, o = {}) {
      // one write: the calendar dates go as the deadline arrives, so a failed second write never leaves the event with neither. A Super
      // Bowl deadline's season is worked out afresh by the cron (superBowl.ts); a week's is the caller's (null for a draft).
      const week = deadline.kind === "week";
      let q = db().from("redemption_events").update({
        use_by_super_bowl: !week, use_by_season: week ? o.season ?? null : null, use_by_seen: week ? { week: deadline.week } : null,
        use_by: null, closes_at: NO_CLOSE,
      }).eq("league_id", leagueId).eq("id", eventId);
      // a stamp that landed since the event was read stays
      if (o.unstamped) q = q.is("use_by", null);
      const { data, error } = await q.select("id");
      if (error) return unavailable("saving the deadline", error);
      return (data?.length ?? 0) === 1;
    },
    async usesOf(redemptionId) {
      const rows = await allRows("the pick's uses", (from, to) => db().from("redemption_uses").select(USE_COLS)
        .eq("league_id", leagueId).eq("redemption_id", redemptionId).order("used_at").order("message_id").range(from, to));
      return rows.map(useOf);
    },
    async cancelRedemption(id, by, at) {
      const { data, error } = await db().from("redemptions").update({ status: "cancelled", cancelled_by: by, cancelled_at: at })
        .eq("league_id", leagueId).eq("id", id).eq("status", "active").select("id");
      if (error) return unavailable("cancelling the pick", error);
      return (data?.length ?? 0) === 1;
    },
    lock: (discordId, requestId) => locked(() => siteDb(leagueId, client).lock(discordId, requestId)),
    unlock: (discordId, requestId) => locked(() => siteDb(leagueId, client).unlock(discordId, requestId)),
  };
}

/** Using a redeemed item (use.ts): the pick and its uses as above, the waiting uses the store's way (siteDb: a player's waiting upgrades
 *  from either side), the member's redeemed uses for the limits, and the insert. */
export function grantUseDb(leagueId: string, client: Client = supabaseAdmin): GrantUseDb {
  const base = redemptionDb(leagueId, client), store = siteDb(leagueId, client);
  const uses = () => client().from("redemption_uses");
  /** The store's "couldn't read" is ours. */
  const viaStore = async <T>(work: () => Promise<T>): Promise<T> => {
    try { return await work(); } catch (e) { if (e instanceof StoreUnavailable) throw new RedemptionsUnavailable(e.message); throw e; }
  };
  return {
    event: base.event, activeRedemption: base.activeRedemption, usesOf: base.usesOf, lock: base.lock, unlock: base.unlock,
    async exists(messageId) {
      const { count, error } = await uses().select("message_id", { head: true, count: "exact" }).eq("league_id", leagueId).eq("message_id", messageId);
      if (error || count == null) return unavailable("looking for the request", error ?? { message: "no count" });
      return count > 0;
    },
    pending: (discordId) => viaStore(() => store.pending(discordId)),
    applied: (discordId, syncedAt) => viaStore(() => store.applied(discordId, syncedAt)),
    async limitUses(discordId) {
      const rows = await allRows("your redeemed uses", (from, to) => uses().select("discord_user_id, grant_key, item_key, raw_name, qty, used_at, details")
        .eq("league_id", leagueId).eq("discord_user_id", discordId).not("status", "in", `(${NOT_A_USE.join(",")})`)
        .order("used_at").order("message_id").range(from, to));
      return redeemedUses(rows as unknown as GrantLimitRow[]);
    },
    async addUse(row) {
      const { error } = await uses().insert({
        league_id: leagueId, message_id: row.messageId, event_id: row.eventId, redemption_id: row.redemptionId, option_item_id: row.optionItemId,
        discord_user_id: row.discordUserId, grant_key: row.grantKey, item_key: row.itemKey, raw_name: row.rawName, qty: row.qty, carried: false,
        used_at: row.usedAt, source: "site", details: row.details, status: "pending", before_snapshot: row.before,
      });
      if (!error) return "ok";
      if (error.code === "23505") return "duplicate";
      if (error.code === "23503") return "changed";
      return unavailable("saving the use", error);
    },
  };
}

/** The admin queue over redemption_uses: the store's reads and Applied (queueDb), and a Cancel that only changes the row. */
export function grantQueueDb(leagueId: string, client: Client = supabaseAdmin): GrantQueueDb {
  const base = queueDb(leagueId, client, "redemption_uses");
  return {
    get: base.get, markApplied: base.markApplied,
    async cancel(messageId, by, at, note) {
      const { data, error } = await client().from("redemption_uses").update({ status: "cancelled", applied_by: by, applied_at: at, review_note: note.slice(0, 500) })
        .eq("league_id", leagueId).eq("message_id", messageId).eq("status", "pending").eq("needs_review", false).select("message_id");
      if (error) return unavailable("cancelling the use", error);
      return (data?.length ?? 0) === 1;
    },
    async resolve(messageId, note) {
      const { data, error } = await client().from("redemption_uses").update({ needs_review: false, review_note: note.slice(0, 500) })
        .eq("league_id", leagueId).eq("message_id", messageId).eq("needs_review", true).select("message_id");
      if (error) return unavailable("marking the use resolved", error);
      return (data?.length ?? 0) === 1;
    },
  };
}

// ---------- what the Discord posts read and save (discord/redemptionTracker.ts) ----------

/** The columns the queue reads (store/queueDb.ts), plus which event the use is of and its line in the log. */
const POST_USE_COLS = "message_id, discord_user_id, grant_key, item_key, raw_name, carried, used_at, details, status, needs_review, review_note, applied_by, applied_at, queue_message_id, completed_message_id, verify_state, verify_checks, verify_sync_at, verified_at, verify_note, before_snapshot, event_id, log_message_id";
const USE_ID_COLUMN = { queue: "queue_message_id", completed: "completed_message_id", log: "log_message_id" } as const;

// ---------- what the cron reads (cron.ts): every league at once, one query when there is nothing to do ----------

/** Applied uses of any league still waiting to be seen in Madden, the longest waiting first. */
export async function loadWaitingGrantVerify(client: Client = supabaseAdmin): Promise<{ leagueId: string; row: QueueRow }[]> {
  const rows = await allRows("the uses waiting to be checked", (from, to) => client().from("redemption_uses").select(`league_id, ${POST_USE_COLS}`)
    .eq("source", "site").eq("status", "applied").eq("verify_state", "waiting").order("applied_at").order("league_id").order("message_id").range(from, to));
  return rows.map((r) => ({ leagueId: String(r.league_id), row: rowOf(r) }));
}

/** Waiting redeemed uses of every league that have a snapshot from when they were made (store/follow.ts). */
export async function loadPendingGrantUses(client: Client = supabaseAdmin): Promise<{ leagueId: string; row: QueueRow }[]> {
  const rows = await allRows("the waiting uses", (from, to) => client().from("redemption_uses").select(`league_id, ${POST_USE_COLS}`)
    .eq("source", "site").eq("status", "pending").not("before_snapshot", "is", null).order("used_at").order("league_id").order("message_id").range(from, to));
  return rows.map((r) => ({ leagueId: String(r.league_id), row: rowOf(r) }));
}

/** The league's uses that aren't cancelled, store and redeemed, every member's (a player can change hands): what a post's exact numbers
 *  depend on (store/boostText.ts). */
export async function loadStackableUses(leagueId: string, client: Client = supabaseAdmin): Promise<QueueRow[]> {
  const [store, grants] = await Promise.all([loadStackableStoreUses(leagueId, client), allRows("the league's other uses", (from, to) => client().from("redemption_uses")
    .select(POST_USE_COLS).eq("league_id", leagueId).in("status", ["pending", "applied", "refunded"]).order("used_at").order("message_id").range(from, to))]);
  return [...store, ...grants.map(rowOf)];
}

/** The dates an event's posts have been redrawn for (kept in info_message_ids beside the post ids): an admin who moves one gets the posts
 *  redrawn again when the new date passes. */
export type PassedDates = { closedFor?: string; expiredFor?: string };

let toldSuperBowlMissing = false;
/** Every league's published events waiting for their Super Bowl use-by. None without migration 0036 (logged once per process). */
export async function loadSuperBowlEvents(client: Client = supabaseAdmin): Promise<(SuperBowlEvent & { leagueId: string; eventId: string })[]> {
  const out: (SuperBowlEvent & { leagueId: string; eventId: string })[] = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await client().from("redemption_events").select("id, league_id, opens_at, published_at, use_by_season, use_by_seen")
      .eq("use_by_super_bowl", true).is("use_by", null).not("published_at", "is", null).order("id").range(from, from + 999);
    if (error) {
      if (noColumn(error)) {
        if (!toldSuperBowlMissing) { toldSuperBowlMissing = true; console.error(`redemptions: no Super Bowl use-by is stamped until migration 0036 is run (${error.code}: ${error.message})`); }
        return out;
      }
      return unavailable("the Super Bowl events", error);
    }
    for (const r of (data || []) as Row[]) {
      out.push({
        leagueId: String(r.league_id), eventId: String(r.id), opensAt: iso(r.opens_at), publishedAt: isoOrNull(r.published_at),
        useBySeason: r.use_by_season == null ? null : Number(r.use_by_season),
        seen: seenOf(r.use_by_seen).seen,
      });
    }
    if ((data || []).length < 1000) return out;
  }
}

/** Saves the season that closes an event, or stamps its use-by; each only once. The stamp is the event's one deadline: picking closes at the
 *  same moment (`closes_at`), whatever it held before. */
export async function saveSuperBowlStep(leagueId: string, eventId: string, step: { season: number } | { seen: SeenPull | null } | { stamp: number }, now: Date, client: Client = supabaseAdmin): Promise<void> {
  const at = now.toISOString();
  if ("seen" in step) {
    const { error } = await client().from("redemption_events").update({ use_by_seen: step.seen }).eq("league_id", leagueId).eq("id", eventId).eq("use_by_super_bowl", true).is("use_by_season", null);
    if (error) unavailable("saving the last pull before the event opened", error);
    return;
  }
  const q = client().from("redemption_events").update("stamp" in step ? { use_by: at, closes_at: at } : { use_by_season: step.season })
    .eq("league_id", leagueId).eq("id", eventId).eq("use_by_super_bowl", true).is("use_by", null);
  // a stamp only for the season it was planned for: an editor who switched the setting off and on since has cleared it
  const { error } = await ("stamp" in step ? q.eq("use_by_season", step.stamp) : q.is("use_by_season", null));
  if (error) unavailable("saving the Super Bowl use-by", error);
}

/** A posted special event waiting for the advance out of its week. */
export type WaitingWeek = { leagueId: string; eventId: string; week: number; season: number };

/** Every league's posted special events with a week deadline that isn't stamped. None without migration 0036. */
export async function loadWaitingWeekEvents(client: Client = supabaseAdmin): Promise<WaitingWeek[]> {
  const out: WaitingWeek[] = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await client().from("redemption_events").select("id, league_id, use_by_season, use_by_seen")
      .eq("use_by_super_bowl", false).is("use_by", null).not("published_at", "is", null).not("use_by_season", "is", null).order("id").range(from, from + 999);
    if (error) {
      if (noColumn(error)) return out; // loadSuperBowlEvents says so
      return unavailable("the events with a week deadline", error);
    }
    for (const r of (data || []) as Row[]) {
      const { week } = seenOf(r.use_by_seen);
      // a wheel has no week here (wheelDb.ts reads those)
      if (week != null) out.push({ leagueId: String(r.league_id), eventId: String(r.id), week, season: Number(r.use_by_season) });
    }
    if ((data || []).length < 1000) return out;
  }
}

/** Stamps a week deadline (use-by and close together), only while its week and season are still the ones that passed. True when this
 *  call did. */
export async function stampWeekEvent(w: WaitingWeek, now: Date, client: Client = supabaseAdmin): Promise<boolean> {
  const at = now.toISOString();
  const { data, error } = await client().from("redemption_events").update({ use_by: at, closes_at: at })
    .eq("league_id", w.leagueId).eq("id", w.eventId).eq("use_by_super_bowl", false).is("use_by", null).eq("use_by_season", w.season)
    .eq("use_by_seen", JSON.stringify({ week: w.week })).select("id");
  if (error) return unavailable("saving the week's use-by", error);
  return (data?.length ?? 0) === 1;
}

/** Published events with a date that has passed and isn't recorded yet: the close of picking, the use-by date or both. One query: the use-by
 *  date is never before the close (an advance stamps both together; older calendar dates were saved that way), so every event with either has
 *  closed. An older advance event still holding a calendar close is picked up when that passes: its posts are redrawn with the advance. */
export async function loadPassedDates(now: Date, client: Client = supabaseAdmin): Promise<{ leagueId: string; eventId: string; due: PassedDates }[]> {
  const rows = await allRows("the closed events", (from, to) => client().from("redemption_events").select("id, league_id, closes_at, use_by, info_message_ids")
    .not("published_at", "is", null).lte("closes_at", now.toISOString()).order("closes_at").order("id").range(from, to));
  return rows.flatMap((r) => {
    const done = (r.info_message_ids ?? {}) as PassedDates, closes = iso(r.closes_at), useBy = isoOrNull(r.use_by);
    const due: PassedDates = {
      ...(done.closedFor !== closes ? { closedFor: closes } : {}),
      ...(useBy && Date.parse(useBy) <= now.getTime() && done.expiredFor !== useBy ? { expiredFor: useBy } : {}),
    };
    return due.closedFor || due.expiredFor ? [{ leagueId: String(r.league_id), eventId: String(r.id), due }] : [];
  });
}

type PostUse = { row: QueueRow; eventId: string; logMessageId: string | null };
export type PostPick = Redemption & {
  logMessageId: string | null;
  /** A wheel reward's: who gave it, who recorded the flip, and the flip's log line. */
  assignedBy?: string; flippedBy?: string; flipLogMessageId?: string;
};
/** What a wheel reward's posts read besides (migration 0037). */
const WHEEL_PICK_COLS = ", assigned_by, flipped_by, flip_log_message_id";

/** The database side of the Discord posts, for one league. Methods throw RedemptionsUnavailable when something can't be read or saved. */
export type PostDb = {
  /** Every event, drafts included (the caller posts nothing about those). */
  events(): Promise<RedemptionEvent[]>;
  event(eventId: string): Promise<RedemptionEvent | null>;
  posts(eventId: string): Promise<EventPosts>;
  /** Saves one of the two lists, leaving the other as it is saved now. false (nothing written): the list is no longer `was` (another run
   *  saved it), or the event is gone. */
  savePosts(eventId: string, key: keyof EventPosts, ids: string[], was: readonly string[]): Promise<boolean>;
  /** Records the dates the posts now show as passed (beside the post ids, leaving them as they are). */
  markPassed(eventId: string, dates: PassedDates): Promise<void>;
  /** The event's picks, cancelled ones included, oldest first. */
  picks(eventId: string): Promise<Redemption[]>;
  uses(eventId: string): Promise<GrantUse[]>;
  pick(redemptionId: string): Promise<PostPick | null>;
  activePick(eventId: string, discordId: string): Promise<PostPick | null>;
  savePickLog(redemptionId: string, messageId: string): Promise<void>;
  saveFlipLog(redemptionId: string, messageId: string): Promise<void>;
  /** The #redemption-log messages saved on any of one member's picks (rewards and flips). */
  memberLogs(discordId: string): Promise<Set<string>>;
  use(messageId: string): Promise<PostUse | null>;
  /** The league's uses that aren't cancelled, store and redeemed (loadStackableUses). */
  others(): Promise<QueueRow[]>;
  /** The event's uses that have a post for the admins or a completed one, any status, oldest first. */
  posted(eventId: string): Promise<string[]>;
  /** The event's waiting uses (flagged ones too) with no post for the admins yet, oldest first. */
  unqueued(eventId: string): Promise<string[]>;
  /** Saved once, never over another message ("taken": a second post, which the caller deletes). */
  saveUseId(messageId: string, which: keyof typeof USE_ID_COLUMN, discordMessageId: string): Promise<"saved" | "taken" | "error">;
};

const strings = (x: unknown): string[] => (Array.isArray(x) ? x.map(String) : []);
const postsOf = (x: unknown): EventPosts => {
  const p = (x && typeof x === "object" ? x : {}) as { info?: unknown; tracker?: unknown };
  return { info: strings(p.info), tracker: strings(p.tracker) };
};

/** A wheel's line on the admin panel's Redemptions tab, as stored. */
export type WheelRow = { id: string; title: string; publishedAt: string | null; useBy: string | null; useByWeek: number; useBySeason?: number; storeCaps?: boolean; /** Rewards given and not cancelled. */ given: number; /** Rewards given, cancelled ones too. */ ever: number };

/** The league's wheels, newest first, with how many rewards each has. Its own reads, apart from the events'. Throws without migration 0037
 *  too. */
export async function loadWheelRows(leagueId: string, client: Client = supabaseAdmin): Promise<WheelRow[] | null> {
  let missing = false;
  const events = await allRows("the wheels", async (from, to) => {
    const r = await client().from("redemption_events").select("id, title, published_at, use_by, use_by_week, use_by_season, apply_rating_caps")
      .eq("league_id", leagueId).eq("kind", "wheel").order("opens_at", { ascending: false }).order("id").range(from, to);
    // without migration 0037 there are no wheels to show: null, not an error
    if (!noColumn(r.error)) return r;
    missing = true;
    return { data: [], error: null };
  });
  if (missing) return null;
  if (!events.length) return [];
  const given = await allRows("the wheels' rewards", (from, to) => client().from("redemptions").select("id, event_id, status")
    .eq("league_id", leagueId).in("event_id", events.map((e) => String(e.id))).order("id").range(from, to));
  return events.map((e) => {
    const own = given.filter((r) => r.event_id === e.id);
    return {
      id: String(e.id), title: String(e.title), publishedAt: isoOrNull(e.published_at), useBy: isoOrNull(e.use_by), useByWeek: Number(e.use_by_week),
      ...(e.use_by_season == null ? {} : { useBySeason: Number(e.use_by_season) }), ...(e.apply_rating_caps === true ? { storeCaps: true } : {}),
      given: own.filter((r) => r.status === "active").length, ever: own.length,
    };
  });
}

/** The uses of several events at once (the Wheels page), by event. */
export async function loadEventsUses(leagueId: string, eventIds: readonly string[], client: Client = supabaseAdmin): Promise<Map<string, GrantUse[]>> {
  const out = new Map<string, GrantUse[]>();
  if (!eventIds.length) return out;
  const rows = await allRows("the events' uses", (from, to) => client().from("redemption_uses").select(`${USE_COLS}, event_id`)
    .eq("league_id", leagueId).in("event_id", [...eventIds]).order("used_at").order("message_id").range(from, to));
  const uses = rows.map(useOf);
  rows.forEach((r, n) => out.set(String(r.event_id), [...(out.get(String(r.event_id)) ?? []), uses[n]]));
  return out;
}

export function redemptionPostDb(leagueId: string, client: Client = supabaseAdmin): PostDb {
  const base = redemptionDb(leagueId, client);
  /** Changes info_message_ids without losing what another run saved: the write is guarded by what was just read, so a save in between is read
   *  again; the last try is a plain write. `change` gets the column as it is and returns the new one, or null to write nothing. */
  const changePosts = async (eventId: string, what: string, change: (old: unknown) => Row | null): Promise<boolean> => {
    for (const guarded of [true, true, true, false]) {
      const { data, error } = await client().from("redemption_events").select("info_message_ids").eq("league_id", leagueId).eq("id", eventId).maybeSingle();
      if (error) return unavailable(what, error);
      if (!data) return false; // the event was deleted
      const old = (data as Row).info_message_ids ?? null, next = change(old);
      if (!next) return false;
      let q = client().from("redemption_events").update({ info_message_ids: next }).eq("league_id", leagueId).eq("id", eventId);
      if (guarded) q = old === null ? q.is("info_message_ids", null) : q.eq("info_message_ids", JSON.stringify(old));
      const done = await q.select("id");
      if (!done.error && done.data?.length) return true;
      if (done.error && !guarded) return unavailable(what, done.error);
    }
    return false;
  };
  const pickRow = (r: Row): PostPick => ({
    ...redemptionOf(r), logMessageId: r.log_message_id == null ? null : String(r.log_message_id),
    ...(r.assigned_by == null ? {} : { assignedBy: String(r.assigned_by) }), ...(r.flipped_by == null ? {} : { flippedBy: String(r.flipped_by) }),
    ...(r.flip_log_message_id == null ? {} : { flipLogMessageId: String(r.flip_log_message_id) }),
  });
  return {
    events: () => loadEvents(leagueId, {}, client),
    event: base.event,
    async posts(eventId) {
      const { data, error } = await client().from("redemption_events").select("info_message_ids").eq("league_id", leagueId).eq("id", eventId).maybeSingle();
      if (error) return unavailable("the event's posts", error);
      return postsOf((data as Row | null)?.info_message_ids);
    },
    savePosts: (eventId, key, ids, was) => changePosts(eventId, "saving the event's posts", (old) => {
      const now = postsOf(old);
      return now[key].join() !== was.join() ? null : { ...(old as Row | null), ...now, [key]: ids };
    }),
    async markPassed(eventId, dates) {
      await changePosts(eventId, "recording a passed date", (old) => ({ ...(old as Row | null), ...postsOf(old), ...dates }));
    },
    async picks(eventId) {
      const rows = await allRows("the event's picks", (from, to) => pickRead(client, "", (cols) => client().from("redemptions").select(cols)
        .eq("league_id", leagueId).eq("event_id", eventId).order("redeemed_at").order("id").range(from, to)));
      const unlocks = await loadUnlocks(leagueId, client);
      return rows.map((r) => withUnlocks(redemptionOf(r), unlocks));
    },
    async uses(eventId) {
      const rows = await allRows("the event's uses", (from, to) => client().from("redemption_uses").select(USE_COLS)
        .eq("league_id", leagueId).eq("event_id", eventId).order("used_at").order("message_id").range(from, to));
      return rows.map(useOf);
    },
    async pick(redemptionId) {
      const { data, error } = await pickRead(client, ", log_message_id", (cols) => client().from("redemptions").select(cols).eq("league_id", leagueId).eq("id", redemptionId).maybeSingle(), WHEEL_PICK_COLS);
      if (error) return unavailable("the pick", error);
      return data ? pickRow(data as unknown as Row) : null;
    },
    async activePick(eventId, discordId) {
      const { data, error } = await pickRead(client, ", log_message_id", (cols) => client().from("redemptions").select(cols)
        .eq("league_id", leagueId).eq("event_id", eventId).eq("discord_user_id", discordId).eq("status", "active").maybeSingle(), WHEEL_PICK_COLS);
      if (error) return unavailable("the pick", error);
      return data ? pickRow(data as unknown as Row) : null;
    },
    async savePickLog(redemptionId, messageId) {
      const { error } = await client().from("redemptions").update({ log_message_id: messageId }).eq("league_id", leagueId).eq("id", redemptionId);
      if (error) return unavailable("saving the pick's log line", error);
    },
    async saveFlipLog(redemptionId, messageId) {
      const { error } = await client().from("redemptions").update({ flip_log_message_id: messageId }).eq("league_id", leagueId).eq("id", redemptionId);
      if (error) return unavailable("saving the coin flip's log line", error);
    },
    async memberLogs(discordId) {
      const rows = await allRows("the member's log lines", (from, to) => client().from("redemptions").select("id, log_message_id, flip_log_message_id")
        .eq("league_id", leagueId).eq("discord_user_id", discordId).order("id").range(from, to));
      return new Set(rows.flatMap((r) => [r.log_message_id, r.flip_log_message_id]).filter((x) => x != null).map(String));
    },
    async use(messageId) {
      const { data, error } = await client().from("redemption_uses").select(POST_USE_COLS).eq("league_id", leagueId).eq("message_id", messageId).maybeSingle();
      if (error) return unavailable("the use", error);
      if (!data) return null;
      const r = data as unknown as Row;
      return { row: rowOf(r), eventId: String(r.event_id), logMessageId: r.log_message_id == null ? null : String(r.log_message_id) };
    },
    others: () => loadStackableUses(leagueId, client),
    async posted(eventId) {
      const rows = await allRows("the posted uses", (from, to) => client().from("redemption_uses").select("message_id, queue_message_id, completed_message_id")
        .eq("league_id", leagueId).eq("event_id", eventId).order("used_at").order("message_id").range(from, to));
      return rows.filter((r) => r.queue_message_id != null || r.completed_message_id != null).map((r) => String(r.message_id));
    },
    async unqueued(eventId) {
      const rows = await allRows("the uses waiting to be posted", (from, to) => client().from("redemption_uses").select("message_id")
        .eq("league_id", leagueId).eq("event_id", eventId).eq("status", "pending").is("queue_message_id", null)
        .order("used_at").order("message_id").range(from, to));
      return rows.map((r) => String(r.message_id));
    },
    async saveUseId(messageId, which, discordMessageId) {
      const col = USE_ID_COLUMN[which];
      const { data, error } = await client().from("redemption_uses").update({ [col]: discordMessageId })
        .eq("league_id", leagueId).eq("message_id", messageId).is(col, null).select("message_id");
      if (error) { console.error(`redemptions: couldn't save a message id: ${error.message}`); return "error"; }
      return (data?.length ?? 0) === 1 ? "saved" : "taken";
    },
  };
}
