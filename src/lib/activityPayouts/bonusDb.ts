// The activity_bonuses table (migration 0029), written the same way as activity_payouts (db.ts): compare-and-set changes, and unique
// keys that refuse a second row for the same user and week.
import type { SupabaseClient } from "@supabase/supabase-js";
import { supabaseAdmin } from "@/lib/supabase/server";
import type { BonusRecord } from "./bonusRules";
import { claimWrites, noTable } from "./db";
import type { ClaimStore } from "./pay";

const TABLE = "activity_bonuses";
const COLUMNS = "id, week, kind, pending_kind, user_key, user_name, aliases, discord_user_id, status, source, amount, pending_amount, claim, claimed_at, move_id, error, paid_at, paid_by";

export type BonusDb = ClaimStore & {
  /** `missing`: the table isn't there yet (0029 not applied). */
  list(leagueId: string, season: number): Promise<{ ok: true; rows: BonusRecord[] } | { ok: false; missing: boolean }>;
};

const num = (x: unknown) => (x == null ? null : Number(x));

export function bonusDb(client: () => SupabaseClient = supabaseAdmin): BonusDb {
  const failed = (what: string, message: string) => console.error(`activity bonuses: ${what}: ${message}`);
  return {
    ...claimWrites(client, TABLE, failed),
    async list(leagueId, season) {
      const rows: BonusRecord[] = [];
      for (let from = 0; ; from += 1000) {
        const { data, error } = await client().from(TABLE).select(COLUMNS).eq("league_id", leagueId).eq("season", season).order("id").range(from, from + 999);
        if (error) {
          if (!noTable(error)) failed("couldn't read them", error.message);
          return { ok: false, missing: noTable(error) };
        }
        for (const r of (data || []) as unknown as BonusRecord[]) {
          if (r.status === "superseded") continue; // a retired failed row: nothing was sent for it
          rows.push({ ...r, week: Number(r.week), aliases: r.aliases || [], amount: Number(r.amount), pending_amount: num(r.pending_amount), move_id: num(r.move_id) });
        }
        if ((data || []).length < 1000) return { ok: true, rows };
      }
    },
  };
}
