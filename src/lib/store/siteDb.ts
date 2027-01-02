// The database side of the site's store (StoreDb in actions.ts): store_purchases (migration 0017) and store_uses (0018, and 0019's
// status column for uses made on the site, needs_review columns and the store_locks table). Service role only. A missing table or column is reported as "unavailable", never a crash.
import type { SupabaseClient } from "@supabase/supabase-js";
import { supabaseAdmin } from "@/lib/supabase/server";
import { loadPurchases, loadUses, isMissingColumn, isMissingTable } from "./db";
import type { PendingUse, UseDetails } from "./eligibility";
import { StoreUnavailable, type PurchaseRow, type StoreDb, type UseRow } from "./actions";
import { acquireLock, releaseLock, type LockStore } from "./locks";
import type { SitePurchase } from "./refund";
import type { ResolveDb } from "./resolve";
import { CANCEL_BY_HAND } from "./queueText";

const NOT_READY = "The store isn't ready yet (a database update hasn't been applied). Tell an admin.";

export { isMissingColumn };

let usesReadyAt = 0, usesReady = false;
/** Has migration 0019 been run (the status column on store_uses)? Remembered for a minute when yes, 15 seconds when no. */
export async function siteUsesReady(): Promise<boolean> {
  if (Date.now() - usesReadyAt < (usesReady ? 60_000 : 15_000)) return usesReady;
  const { error } = await supabaseAdmin().from("store_uses").select("status", { head: true, count: "exact" }).limit(1);
  usesReady = !error;
  usesReadyAt = Date.now();
  if (error && !isMissingColumn(error) && !isMissingTable(error)) sayOnce(`store: couldn't check the store_uses status column: ${error.message}`);
  return usesReady;
}

let locksReadyAt = 0, locksReady = false;
/** Is everything migration 0019 gives the buy and use flows there: the store_locks table and the needs_review columns on both tables? A
 *  half-applied migration must not let a purchase run that couldn't be flagged. Remembered for a minute when yes, 15 seconds when no. */
export async function siteLocksReady(): Promise<boolean> {
  if (Date.now() - locksReadyAt < (locksReady ? 60_000 : 15_000)) return locksReady;
  const db = supabaseAdmin();
  const probes = await Promise.all([
    db.from("store_locks").select("discord_user_id", { head: true, count: "exact" }).limit(1),
    db.from("store_purchases").select("needs_review", { head: true, count: "exact" }).limit(1),
    db.from("store_uses").select("needs_review", { head: true, count: "exact" }).limit(1),
  ]);
  const error = probes.map((p) => p.error).find(Boolean) ?? null;
  locksReady = !error;
  locksReadyAt = Date.now();
  if (error && !isMissingTable(error) && !isMissingColumn(error)) sayOnce(`store: couldn't check migration 0019's tables: ${error.message}`);
  return locksReady;
}

let refundsReadyAt = 0, refundsReady = false;
/** Has migration 0020 been run (the refund columns on store_purchases), along with 0019 (locks, needs_review)? Until then no Refund button is shown and
 *  /store refund says refunds aren't switched on. Remembered for a minute when yes, 15 seconds when no. */
export async function siteRefundsReady(): Promise<boolean> {
  if (Date.now() - refundsReadyAt < (refundsReady ? 60_000 : 15_000)) return refundsReady;
  const { error } = await supabaseAdmin().from("store_purchases").select("refund_state, refunded_at, refund_amount, refund_request_id", { head: true, count: "exact" }).limit(1);
  const ready = !error && (await siteLocksReady());
  refundsReady = ready;
  refundsReadyAt = Date.now();
  if (error && !isMissingColumn(error) && !isMissingTable(error)) sayOnce(`store: couldn't check migration 0020's columns: ${error.message}`);
  return ready;
}

/** The lock table behind locks.ts, for one league. */
function lockStore(leagueId: string): LockStore {
  const db = () => supabaseAdmin();
  return {
    async clearExpired(key, now) {
      const { error } = await db().from("store_locks").delete().eq("league_id", leagueId).eq("discord_user_id", key).lt("expires_at", now.toISOString());
      if (error) unavailable("clearing an old lock", error);
    },
    async insert(key, requestId, expiresAt) {
      const { error } = await db().from("store_locks").insert({ league_id: leagueId, discord_user_id: key, request_id: requestId, expires_at: expiresAt.toISOString() });
      if (!error) return "ok";
      if (error.code === "23505") return "taken";
      return unavailable("taking the member's lock", error);
    },
    async remove(key, requestId) {
      const { error } = await db().from("store_locks").delete().eq("league_id", leagueId).eq("discord_user_id", key).eq("request_id", requestId);
      if (error) sayOnce(`store: couldn't release a lock: ${error.message}`);
    },
  };
}

const said = new Set<string>();
/** Logs a problem once per server instance (the same missing table would otherwise fill the log on every tap). */
const sayOnce = (line: string) => { if (!said.has(line)) { said.add(line); console.error(line); } };

/** redemption_uses (migration 0024) isn't there: no redeemed item can have been used. By code alone: a missing column must not read as "none". */
const noGrantTable = (e: { code?: string }) => e.code === "42P01" || e.code === "PGRST205";

function unavailable(what: string, error: { code?: string; message?: string }): never {
  sayOnce(`store: ${what}: ${error.message || error.code}`);
  throw new StoreUnavailable(isMissingTable(error) || isMissingColumn(error) ? NOT_READY : `The store couldn't read the database (${what}). Try again in a minute.`);
}

export function siteDb(leagueId: string, client: () => SupabaseClient = supabaseAdmin): StoreDb {
  const db = client;
  const locks = lockStore(leagueId);
  const purchaseColumns = (row: PurchaseRow) => ({
    league_id: leagueId, message_id: row.messageId, discord_user_id: row.discordUserId, item_key: row.itemKey, raw_name: row.rawName,
    qty: row.qty, amount: row.amount, price_mismatch: false, bought_at: row.boughtAt, needs_review: row.needsReview, review_note: row.reviewNote,
  });
  return {
    async purchases(discordId) {
      const r = await loadPurchases(leagueId, discordId);
      if (!r.ok) return unavailable("purchases", { code: r.missingTable ? "42P01" : undefined, message: r.error });
      return r.data;
    },
    async uses(discordId) {
      const r = await loadUses(leagueId, discordId, db());
      if (!r.ok) return unavailable("uses", { code: r.missingTable ? "42P01" : undefined, message: r.error });
      return r.data;
    },
    async pending(discordId): Promise<PendingUse[]> {
      const { data, error } = await db().from("store_uses").select("item_key, details")
        .eq("league_id", leagueId).eq("discord_user_id", discordId).eq("source", "site").eq("status", "pending");
      if (error) return unavailable("waiting uses", error);
      // redeemed items' uses waiting for an admin count the same way (no stacking across the two tables)
      const g = await db().from("redemption_uses").select("item_key, details").eq("league_id", leagueId).eq("discord_user_id", discordId).eq("status", "pending");
      if (g.error && !noGrantTable(g.error)) return unavailable("waiting redeemed items", g.error);
      const rows = (list: Record<string, unknown>[] | null) => (list || []).map((r) => ({ itemKey: r.item_key as string, details: (r.details as UseDetails | null) ?? null }));
      return [...rows(data), ...rows(g.data).map((u) => ({ ...u, grant: true }))];
    },
    async applied(discordId, syncedAt): Promise<PendingUse[]> {
      // no `grant` mark: these are done in Madden, so they count toward ratings and dev and block nothing
      const read = async (table: "store_uses" | "redemption_uses") => {
        const go = (cols: string) => {
          let q = db().from(table).select(cols).eq("league_id", leagueId).eq("discord_user_id", discordId).eq("status", "applied");
          // a store use made in UnbelievaBoat itself isn't the site's; every redeemed use is (its column only defaults to "site")
          if (table === "store_uses") q = q.eq("source", "site");
          // data of an unknown age: only the ones still being checked against Madden, so old ones don't pile up
          q = syncedAt ? q.gt("applied_at", syncedAt) : q.eq("verify_state", "waiting");
          return q.order("applied_at").order("message_id");
        };
        let res = await go("item_key, details, applied_at, verify_state");
        // before migration 0021 there is no check against Madden, so nothing is confirmed
        if (res.error && syncedAt && isMissingColumn(res.error)) res = await go("item_key, details, applied_at");
        if (res.error) {
          if (table === "redemption_uses" && noGrantTable(res.error)) return [];
          if (table === "store_uses" && !syncedAt && isMissingColumn(res.error)) return [];
          return unavailable(table === "store_uses" ? "applied uses" : "applied redeemed items", res.error);
        }
        return (res.data || []) as unknown as Record<string, unknown>[];
      };
      const [store, grants] = await Promise.all([read("store_uses"), read("redemption_uses")]);
      return [...store, ...grants].filter((r) => r.verify_state !== "confirmed")
        .sort((a, b) => String(a.applied_at).localeCompare(String(b.applied_at)))
        .map((r) => ({ itemKey: r.item_key as string, details: (r.details as UseDetails | null) ?? null }));
    },
    async addPurchase(row: PurchaseRow) {
      const { error } = await db().from("store_purchases").insert(purchaseColumns(row));
      if (!error) return "ok";
      if (error.code === "23505") return "duplicate";
      return unavailable("saving the purchase", error);
    },
    async splitPurchase(rows: PurchaseRow[]) {
      // one statement: the request's row becomes one unit and the others are added, or nothing changes
      const { error } = await db().from("store_purchases").upsert(rows.map(purchaseColumns), { onConflict: "league_id,message_id" });
      if (error) console.error(`store: couldn't split the purchase ${rows[0]?.messageId} into its units: ${error.message}`);
      return !error;
    },
    async addUse(row: UseRow) {
      const base: Record<string, unknown> = {
        league_id: leagueId, message_id: row.messageId, discord_user_id: row.discordUserId, item_key: row.itemKey, raw_name: row.rawName,
        qty: row.qty, carried: row.carried, used_at: row.usedAt, source: "site", details: row.details, status: row.status, needs_review: row.needsReview, review_note: row.reviewNote,
      };
      // the ratings before the use (migration 0021's column): saved when the column is there, left out when it isn't (the use never waits for the migration)
      let { error } = await db().from("store_uses").insert(row.before ? { ...base, before_snapshot: row.before } : base);
      if (error && row.before && isMissingColumn(error)) ({ error } = await db().from("store_uses").insert(base));
      if (!error) return "ok";
      if (error.code === "23505") return "duplicate";
      return unavailable("saving the use", error);
    },
    async exists(kind, messageId) {
      const { count, error } = await db().from(kind === "purchase" ? "store_purchases" : "store_uses").select("message_id", { head: true, count: "exact" }).eq("league_id", leagueId).eq("message_id", messageId);
      if (error) return unavailable("looking for the request's row", error);
      return (count ?? 0) > 0;
    },
    async drop(kind, messageId) {
      const { error } = await db().from(kind === "purchase" ? "store_purchases" : "store_uses").delete().eq("league_id", leagueId).eq("message_id", messageId);
      if (error) console.error(`store: couldn't remove the ${kind} row ${messageId}: ${error.message}`);
      return !error;
    },
    async clearFlag(kind, messageId) {
      const { error } = await db().from(kind === "purchase" ? "store_purchases" : "store_uses").update({ needs_review: false, review_note: null }).eq("league_id", leagueId).eq("message_id", messageId);
      return !error;
    },
    async blocked(discordId, exceptPurchase) {
      const one = async (table: "store_purchases" | "store_uses") => {
        let q = db().from(table).select("message_id", { head: true, count: "exact" })
          .eq("league_id", leagueId).eq("discord_user_id", discordId).eq("needs_review", true);
        if (exceptPurchase && table === "store_purchases") q = q.neq("message_id", exceptPurchase);
        const { count, error } = await q;
        if (error) return unavailable("looking for requests waiting for an admin", error);
        return (count ?? 0) > 0;
      };
      return (await Promise.all([one("store_purchases"), one("store_uses")])).some(Boolean);
    },
    async flag(kind, messageId, note) {
      const { error } = await db().from(kind === "purchase" ? "store_purchases" : "store_uses")
        .update({ needs_review: true, review_note: note.slice(0, 500) }).eq("league_id", leagueId).eq("message_id", messageId);
      if (error && isMissingColumn(error)) sayOnce("store: the needs_review columns aren't there yet (migration 0019): rows can't be flagged, only logged");
      return !error;
    },
    async sitePurchases(discordId): Promise<SitePurchase[]> {
      // every page: a member's newest purchases must never be dropped silently (the refund is of the newest one)
      const out: SitePurchase[] = [];
      for (let from = 0, page = 0; ; from += 1000, page++) {
        if (page >= 50) return unavailable("your purchases", { message: "more than 50,000 purchases" });
        const { data, error } = await db().from("store_purchases")
          .select("message_id, item_key, raw_name, qty, amount, bought_at, needs_review, review_note, refund_state, refund_request_id")
          .eq("league_id", leagueId).eq("discord_user_id", discordId).like("message_id", "site:%")
          .order("bought_at", { ascending: true }).order("message_id", { ascending: true }).range(from, from + 999);
        if (error) return unavailable("your purchases", error);
        for (const r of data || []) {
          out.push({
            messageId: String(r.message_id), itemKey: String(r.item_key), rawName: String(r.raw_name ?? ""), qty: Number(r.qty), amount: Number(r.amount), boughtAt: String(r.bought_at),
            needsReview: Boolean(r.needs_review), reviewNote: r.review_note == null ? null : String(r.review_note),
            refundState: r.refund_state === "refunding" || r.refund_state === "refunded" ? r.refund_state : null,
            refundRequestId: r.refund_request_id == null ? null : String(r.refund_request_id),
          });
        }
        if ((data || []).length < 1000) break;
      }
      return out;
    },
    async claimRefund(messageId, refundRequestId, note, previousNote) {
      // one conditional update: only a purchase that isn't refunded, claimed or flagged, with the note we read, can be taken
      let q = db().from("store_purchases")
        .update({ refund_state: "refunding", refund_request_id: refundRequestId, needs_review: true, review_note: (previousNote ? `${note} (earlier note: ${previousNote})` : note).slice(0, 500) })
        .eq("league_id", leagueId).eq("message_id", messageId).eq("needs_review", false).is("refund_state", null);
      q = previousNote == null ? q.is("review_note", null) : q.eq("review_note", previousNote);
      const { data, error } = await q.select("message_id");
      if (error) { if (error.code === "23505") return false; return unavailable("claiming the purchase for a refund", error); }
      return (data?.length ?? 0) === 1;
    },
    async releaseRefund(messageId, refundRequestId, previousNote) {
      const { data, error } = await db().from("store_purchases")
        .update({ refund_state: null, refund_request_id: null, needs_review: false, review_note: previousNote })
        .eq("league_id", leagueId).eq("message_id", messageId).eq("refund_state", "refunding").eq("refund_request_id", refundRequestId).select("message_id");
      return !error && (data?.length ?? 0) === 1;
    },
    async finishRefund(messageId, refundRequestId, amount, at) {
      const { data, error } = await db().from("store_purchases")
        .update({ refund_state: "refunded", refunded_at: at, refund_amount: amount, needs_review: false, review_note: null })
        .eq("league_id", leagueId).eq("message_id", messageId).eq("refund_state", "refunding").eq("refund_request_id", refundRequestId).select("message_id");
      return !error && (data?.length ?? 0) === 1;
    },
    lock: (discordId, requestId) => acquireLock(locks, discordId, requestId, new Date()),
    unlock: (discordId, requestId) => releaseLock(locks, discordId, requestId),
  };
}

/** The admin's "Mark resolved" (resolve.ts): clears needs_review on one site row. "not_found": no such row waiting for review.
 *  "cancelled": the row was a use whose cancel wasn't confirmed ('cancelling'): it is settled as cancelled, in the same single update. */
export function resolveDb(leagueId: string, client: () => SupabaseClient = supabaseAdmin): ResolveDb {
  return {
    async find(kind, ref) {
      const t = kind === "use" ? "store_uses" : "store_purchases", at = kind === "use" ? "used_at" : "bought_at";
      const base = (cols: string) => {
        let q = client().from(t).select(cols).eq("league_id", leagueId).eq("needs_review", true);
        // a refund is found by its own request id (the one the member was given), a purchase or use by its message id
        q = kind === "refund" ? q.eq("refund_request_id", ref).eq("refund_state", "refunding") : q.eq("message_id", ref);
        return q.maybeSingle();
      };
      // the refund columns exist only after migration 0020: without them there are no refunds to find, and a purchase is read as before
      let res = await base(kind === "use" ? `discord_user_id, review_note, ${at}` : `discord_user_id, review_note, ${at}, amount, refund_state`);
      if (res.error && kind !== "use" && isMissingColumn(res.error)) {
        if (kind === "refund") return null;
        res = await base(`discord_user_id, review_note, ${at}`);
      }
      if (res.error) return unavailable("looking for the request", res.error);
      if (!res.data) return null;
      const r = res.data as unknown as Record<string, string | number | null>;
      const state = r.refund_state === "refunding" || r.refund_state === "refunded" ? r.refund_state : null;
      return { discordUserId: String(r.discord_user_id), at: String(r[at]), note: r.review_note == null ? null : String(r.review_note), ...(kind === "use" ? {} : { refundState: state, amount: Number(r.amount) }) };
    },
    async resolve(kind, messageId, note, by, at) {
      // a use whose cancel wasn't confirmed ('cancelling', admin queue): the admin checked the member's inventory and fixed it by hand, so the use is
      // cancelled now. ONE conditional update (status, flag and note together): two separate updates could leave a cleared flag on a use still marked
      // 'cancelling', which nothing could settle any more. Only while it is still 'cancelling' and flagged; otherwise the plain update below.
      if (kind === "use") {
        const fin = await client().from("store_uses")
          .update({ status: "cancelled", needs_review: false, review_note: `${CANCEL_BY_HAND}: ${note}`.slice(0, 500), applied_by: by ?? null, applied_at: at ?? new Date().toISOString() })
          .eq("league_id", leagueId).eq("message_id", messageId).eq("status", "cancelling").eq("needs_review", true).select("message_id");
        // a missing status column (migration 0019 not run) means there is no 'cancelling' to settle: carry on with the plain update
        if (fin.error && !isMissingColumn(fin.error)) return unavailable("settling the cancel", fin.error);
        if (!fin.error && (fin.data?.length ?? 0) === 1) return "cancelled";
      }
      const { data, error } = await client().from(kind === "purchase" ? "store_purchases" : "store_uses")
        .update({ needs_review: false, review_note: note })
        .eq("league_id", leagueId).eq("message_id", messageId).eq("needs_review", true).select("message_id");
      if (error) return unavailable("marking the request resolved", error);
      return (data?.length ?? 0) === 0 ? "not_found" : "ok";
    },
    async removePurchase(messageId, note, at) {
      const { data, error } = await client().from("store_purchases")
        .update({ refund_state: "refunded", refunded_at: at, refund_amount: 0, needs_review: false, review_note: note.slice(0, 500) })
        .eq("league_id", leagueId).eq("message_id", messageId).eq("needs_review", true).is("refund_state", null).select("message_id");
      if (error) return unavailable("removing the purchase", error);
      return (data?.length ?? 0) === 1 ? "ok" : "not_found";
    },
    async resolveRefund(refundRequestId, outcome, note, amount, at) {
      // atomic: only while the purchase is still claimed by this refund and flagged
      const change = outcome === "finished"
        ? { refund_state: "refunded", refunded_at: at, refund_amount: amount, needs_review: false, review_note: note }
        : { refund_state: null, refund_request_id: null, needs_review: false, review_note: note };
      const { data, error } = await client().from("store_purchases").update(change)
        .eq("league_id", leagueId).eq("refund_request_id", refundRequestId).eq("refund_state", "refunding").eq("needs_review", true).select("message_id");
      if (error) return unavailable("settling the refund", error);
      return (data?.length ?? 0) > 0 ? "ok" : "not_found";
    },
  };
}
