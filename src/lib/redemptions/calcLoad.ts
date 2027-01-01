// What the archetype calculator is told of one member's redeemed items (calcPlan.ts plans with it). Server only, read-only. It never
// throws and never takes long: whatever goes wrong here, the calculator's store side works as before and says these couldn't be loaded.
import type { SupabaseClient } from "@supabase/supabase-js";
import { supabaseAdmin } from "@/lib/supabase/server";
import { siteDb } from "@/lib/store/siteDb";
import type { CalcGrant, CalcRedeemed } from "./calcPlan";
import { grantUseDb, loadEvents, loadMemberGrantUses, loadRedemptions } from "./db";
import { devWaiting, grantKind } from "./grantCheck";
import { memberEvents } from "./holdings";
import { DEFAULT_REDEMPTION_CATALOG } from "./inventory";
import { inventoryOrNull } from "./inventoryDb";
import { wheelCapSeason } from "./wheel";

export const REDEEMED_UNREAD = "Couldn't load your redeemed items just now, so this plan uses store items only. You can still use them on the Redeem page.";
/** The calc route has 30 s for everything. */
const WAIT_MS = 8000;

async function read(leagueId: string, discordId: string, o: { playerId: number; starts: string[]; eaYear?: number | null; now: Date }, client: () => SupabaseClient): Promise<CalcRedeemed> {
  const none: CalcRedeemed = { ok: true, items: [], catalog: DEFAULT_REDEMPTION_CATALOG, uses: [], starts: o.starts, now: o.now.toISOString(), devWaiting: false };
  const events = await loadEvents(leagueId, { publishedOnly: true }, client);
  if (!events.length) return none;
  // a failed read of the unlocks would hide items: they are not read as "none unlocked" here
  const picks = await loadRedemptions(leagueId, discordId, client, { strictUnlocks: true });
  if (!picks.length) return none;
  const [made, catalog] = await Promise.all([loadMemberGrantUses(leagueId, discordId, client), inventoryOrNull(leagueId, client)]);
  // the built-in inventory has other points and rules than the league's own may have: better nothing than a plan by the wrong ones
  if (!catalog) throw new Error("couldn't read the redemption inventory");
  // held, and not expired (an unlocked or returned one isn't): only what a rating or dev plan can use
  const items: CalcGrant[] = memberEvents(events, picks, made, o.now).flatMap(({ event, mine }) => (mine?.held ?? []).flatMap((h) => {
    if (h.left < 1 || h.expired || !["ota", "dev", "dev_step"].includes(grantKind(h.grantKey, catalog) ?? "")) return [];
    return [{
      eventId: event.id, optionItemId: h.optionItemId, grantKey: h.grantKey, label: h.label, event: event.title, useBy: h.useBy, left: h.left,
      ...(event.useBySuperBowl ? { superBowl: true } : {}), ...(event.useByWeek != null ? { week: event.useByWeek } : {}), ...(event.kind === "wheel" ? { wheel: true, ...(event.storeCaps ? { storeCaps: true, capSeason: wheelCapSeason(event.useBySeason, o.starts, o.eaYear) } : {}) } : {}), ...(h.unlocked ? { unlocked: true } : {}), ...(h.returned ? { returned: true } : {}),
    }];
  }));
  if (!items.length) return none;
  const [uses, pending] = await Promise.all([grantUseDb(leagueId, client).limitUses(discordId), siteDb(leagueId, client).pending(discordId)]);
  return { ...none, items, catalog, uses, devWaiting: devWaiting(pending, o.playerId, catalog) };
}

export async function loadCalcRedeemed(
  leagueId: string, discordId: string, o: { playerId: number; starts: string[]; eaYear?: number | null; now?: Date; waitMs?: number }, client: () => SupabaseClient = supabaseAdmin,
): Promise<CalcRedeemed> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const late = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("timed out")), o.waitMs ?? WAIT_MS); });
    return await Promise.race([read(leagueId, discordId, { ...o, now: o.now ?? new Date() }, client), late]);
  } catch (e) {
    console.error(`redemptions: couldn't load a member's items for the archetype calculator: ${(e as Error).message}`);
    return { ok: false, error: REDEEMED_UNREAD };
  } finally {
    clearTimeout(timer);
  }
}
