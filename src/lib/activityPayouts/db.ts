// The activity_payouts table (migration 0028). Every change is a compare-and-set, and a new row is refused by the table's unique keys,
// so two admins (or a double click) can't both get to send the same payout.
import type { SupabaseClient } from "@supabase/supabase-js";
import { supabaseAdmin } from "@/lib/supabase/server";
import type { PayoutRecord } from "./rules";

const TABLE = "activity_payouts";
const COLUMNS = "id, season, user_key, user_name, aliases, discord_user_id, status, source, amount, misses, pending_amount, pending_misses, base, per_miss, claim, claimed_at, move_id, error, paid_at, paid_by";

export type NewPayout = Omit<PayoutRecord, "id" | "paid_at" | "paid_by" | "move_id" | "error"> & { season: number; paid_at?: string; paid_by?: string };
/** A change applies only while the row still looks like this. */
export type Match = { status: PayoutRecord["status"]; amount?: number; claim?: string | null };

export type PayoutDb = {
  /** null: every season's. `missing`: the table isn't there yet (0028 not applied). */
  list(leagueId: string, season: number | null): Promise<{ ok: true; rows: PayoutRecord[] } | { ok: false; missing: boolean }>;
  /** `taken`: this user (or Discord account) already has a row for the season. */
  insert(leagueId: string, row: NewPayout): Promise<{ ok: true; id: string } | { ok: false; taken: boolean }>;
  update(leagueId: string, id: string, match: Match, patch: Partial<PayoutRecord>): Promise<{ ok: true; changed: boolean } | { ok: false; taken: boolean }>;
};

/** By code alone: a failed or refused read must never look like "nothing has been paid". */
export const noTable = (e: { code?: string }) => e.code === "42P01" || e.code === "PGRST205";
const taken = (e: { code?: string }) => e.code === "23505";
const num = (x: unknown) => (x == null ? null : Number(x));

/** A payment table's two writes: a new row, and a change that applies only while the row still looks as expected. */
export function claimWrites(client: () => SupabaseClient, table: string, failed: (what: string, message: string) => void) {
  return {
    async insert(leagueId: string, row: object): Promise<{ ok: true; id: string } | { ok: false; taken: boolean }> {
      const { data, error } = await client().from(table).insert({ league_id: leagueId, ...row }).select("id").single();
      if (error || !data) {
        if (error && !taken(error)) failed("couldn't claim one", error.message);
        return { ok: false, taken: Boolean(error && taken(error)) };
      }
      return { ok: true, id: String((data as { id: unknown }).id) };
    },
    async update(leagueId: string, id: string, match: Match, patch: object): Promise<{ ok: true; changed: boolean } | { ok: false; taken: boolean }> {
      let q = client().from(table).update(patch as Record<string, unknown>).eq("league_id", leagueId).eq("id", id).eq("status", match.status);
      if (match.amount !== undefined) q = q.eq("amount", match.amount);
      if (match.claim !== undefined) q = match.claim === null ? q.is("claim", null) : q.eq("claim", match.claim);
      const { data, error } = await q.select("id");
      if (error) {
        if (!taken(error)) failed("couldn't save one", error.message);
        return { ok: false, taken: taken(error) };
      }
      return { ok: true, changed: Boolean(data?.length) };
    },
  };
}

export function payoutDb(client: () => SupabaseClient = supabaseAdmin): PayoutDb {
  const failed = (what: string, message: string) => console.error(`activity payouts: ${what}: ${message}`);
  return {
    ...claimWrites(client, TABLE, failed),
    async list(leagueId, season) {
      const rows: PayoutRecord[] = [];
      for (let from = 0; ; from += 1000) {
        const all = client().from(TABLE).select(COLUMNS).eq("league_id", leagueId);
        const { data, error } = await (season == null ? all : all.eq("season", season)).order("id").range(from, from + 999);
        if (error) {
          if (!noTable(error)) failed("couldn't read them", error.message);
          return { ok: false, missing: noTable(error) };
        }
        for (const r of (data || []) as unknown as PayoutRecord[]) {
          if (r.status === "superseded") continue; // a retired failed row: nothing was sent for it
          rows.push({ ...r, season: Number(r.season), aliases: r.aliases || [], amount: Number(r.amount), base: Number(r.base), per_miss: Number(r.per_miss), pending_amount: num(r.pending_amount), move_id: num(r.move_id) });
        }
        if ((data || []).length < 1000) return { ok: true, rows };
      }
    },
  };
}
