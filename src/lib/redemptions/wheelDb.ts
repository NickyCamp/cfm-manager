// The wheel's reads and writes (migrations 0037 and 0038). Service role only. Until the migration has been run no wheel can exist: saving one says
// redemptions aren't switched on, and the cron's read finds none.
import type { SupabaseClient } from "@supabase/supabase-js";
import { supabaseAdmin } from "@/lib/supabase/server";
import { RedemptionsUnavailable } from "./actions";
import { isMissing, NOT_READY, redemptionDb } from "./db";
import type { WheelDb } from "./wheelActions";

type DbError = { code?: string; message?: string };
type Client = () => SupabaseClient;
type Row = Record<string, unknown>;

const noColumn = (e: DbError) => isMissing(e) || e.code === "42703" || e.code === "PGRST204";

function unavailable(what: string, error: DbError): never {
  console.error(`redemptions: ${what}: ${error.message || error.code}`);
  throw new RedemptionsUnavailable(noColumn(error) ? NOT_READY : `Couldn't read the database (${what}). Try again in a minute.`);
}

export function wheelDb(leagueId: string, client: Client = supabaseAdmin): WheelDb {
  const base = redemptionDb(leagueId, client);
  return {
    event: base.event, hasRedemption: base.hasRedemption, activeRedemption: base.activeRedemption, lock: base.lock, unlock: base.unlock,
    async hasUsed(eventId, discordId) {
      const { count, error } = await client().from("redemption_uses").select("message_id", { head: true, count: "exact" })
        .eq("league_id", leagueId).eq("event_id", eventId).eq("discord_user_id", discordId);
      // a count that didn't come back must not read as "never used"
      if (error || count == null) return unavailable("looking for uses", error ?? { message: "no count" });
      return count > 0;
    },
    async saveWheel(eventId, f, options, by, season) {
      const args = {
        p_league: leagueId, p_event: eventId, p_title: f.title, p_week: f.useByWeek, p_created_by: by, p_season: season ?? null,
        p_options: options && options.map((o) => ({
          label: o.label, roll_min: o.roll.min, roll_max: o.roll.max,
          items: o.items.map((i) => ({ grant_key: i.grantKey, label: i.label, qty: i.qty, special: i.special })),
        })),
      };
      let { data, error } = await client().rpc("redemption_save_wheel", f.storeCaps === undefined ? args : { ...args, p_caps: f.storeCaps });
      // Before migration 0038 the function takes no p_caps. No wheel can follow the store's caps yet, so "off" is saved the old way;
      // "on" saves nothing rather than a wheel without the caps the admin asked for.
      if (error && isMissing(error) && f.storeCaps !== undefined) {
        if (f.storeCaps) return { status: "caps_not_ready" };
        ({ data, error } = await client().rpc("redemption_save_wheel", args));
      }
      if (error) return unavailable("saving the wheel", error);
      const r = (data || {}) as { status?: string; id?: string };
      if (r.status === "ok" && r.id) return { status: "ok", id: r.id };
      if (r.status === "locked" || r.status === "not_found" || r.status === "changed" || r.status === "closed" || r.status === "caps_locked") return { status: r.status };
      return unavailable("saving the wheel", { message: "an unexpected answer" });
    },
    async publishWheel(eventId, by, at, season, week) {
      const { data, error } = await client().from("redemption_events").update({ published_at: at, published_by: by, use_by_season: season })
        // a stamped wheel is never posted again
        .eq("league_id", leagueId).eq("id", eventId).eq("kind", "wheel").eq("use_by_week", week).is("published_at", null).is("use_by", null).select("id");
      if (error) return unavailable("posting the wheel", error);
      return (data?.length ?? 0) === 1;
    },
    async assign({ eventId, discordId, optionId, by }) {
      const { error } = await client().from("redemptions").insert({ league_id: leagueId, event_id: eventId, discord_user_id: discordId, option_id: optionId, assigned_by: by });
      if (!error) return "ok";
      if (error.code === "23505") return "already"; // redemptions_one_active
      if (error.code === "23503") return "changed";
      if (error.code === "RD001") return "hidden";
      return unavailable("saving the reward", error);
    },
    async flip(redemptionId, flip, by, at) {
      const { data, error } = await client().from("redemptions").update({ flip, flipped_at: at, flipped_by: by })
        .eq("league_id", leagueId).eq("id", redemptionId).eq("status", "active").is("flip", null).select("id");
      if (error) return unavailable("saving the coin flip", error);
      return (data?.length ?? 0) === 1;
    },
  };
}

// ---------- the use-by week (cron.ts): every league at once ----------

export type WaitingWheel = { leagueId: string; eventId: string; week: number; season: number | null };

/** The clients already told that the wheels can't be read yet, so the cron says so once and not every run. */
const noWheelsLogged = new WeakSet<Client>();

/** Posted wheels whose use-by isn't stamped yet. None without migration 0037. */
export async function loadWaitingWheels(client: Client = supabaseAdmin): Promise<WaitingWheel[]> {
  const out: WaitingWheel[] = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await client().from("redemption_events").select("id, league_id, use_by_week, use_by_season")
      .eq("kind", "wheel").is("use_by", null).not("published_at", "is", null).order("id").range(from, from + 999);
    if (error) {
      if (noColumn(error)) {
        if (!noWheelsLogged.has(client)) console.error(`redemptions: no wheels to check until migration 0037 is run: ${error.message || error.code}`);
        noWheelsLogged.add(client);
        return out;
      }
      return unavailable("the wheels", error);
    }
    for (const r of (data || []) as Row[]) out.push({ leagueId: String(r.league_id), eventId: String(r.id), week: Number(r.use_by_week), season: r.use_by_season == null ? null : Number(r.use_by_season) });
    if ((data || []).length < 1000) return out;
  }
}

/** Stamps a wheel's use-by, only while its week and season are the ones that passed (an admin may have changed the week since the read,
 *  or another run stamped it). True when this call did. */
export async function stampWheel(w: { leagueId: string; eventId: string; week: number; season: number }, now: Date, client: Client = supabaseAdmin): Promise<boolean> {
  const { data, error } = await client().from("redemption_events").update({ use_by: now.toISOString() })
    .eq("league_id", w.leagueId).eq("id", w.eventId).eq("kind", "wheel").is("use_by", null).eq("use_by_week", w.week).eq("use_by_season", w.season).select("id");
  if (error) return unavailable("saving the wheel's use-by", error);
  return (data?.length ?? 0) === 1;
}
