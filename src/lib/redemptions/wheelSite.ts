// The commissioner's Wheels page and the Wheels section of the admin panel: what they show. Their actions are the redemption admin
// route's (site.ts siteRedemptionAdmin).
import { currentUser, supabaseAdmin } from "@/lib/supabase/server";
import { leagueBySlug } from "@/lib/discord/links";
import { getLeagueData } from "@/lib/league/load";
import { isCommissioner, viewer } from "@/lib/marketStore";
import { RedemptionsUnavailable } from "./actions";
import { loadEvents, loadEventsUses, loadRedemptions, loadWheelRows } from "./db";
import { countsAsGrantUse, holdings, isExpired, isPublished } from "./holdings";
import { grantChoices, grantDescription, type GrantChoice } from "./inventory";
import { inventoryOrDefault } from "./inventoryDb";
import { namesFor } from "./site";
import type { GrantUse, Redemption, RedemptionEvent } from "./types";
import { rollText, seasonOk, weekHeld, type SeasonNow } from "./wheel";

export type AdminWheelPick = {
  id: string; member: string; option: string; roll: string; assignedAt: string; status: "active" | "cancelled";
  flip: Redemption["flip"] | null;
  /** "returned": used once, but every use was cancelled or refunded. */
  used: "yes" | "no" | "returned";
  /** What is left, item by item (an active reward only). */
  held: string;
  cancellable: boolean;
};
export type AdminWheel = { event: RedemptionEvent; live: boolean; expired: boolean; /** Someone has been given a reward: the rewards can't change. */ locked: boolean; /** Why the week can't change (wheel.ts). */ weekHeld: "passed" | "unknown" | null; picks: AdminWheelPick[] };
export type AdminWheels =
  | { state: "signin" }
  | { state: "forbidden" }
  | { state: "unavailable"; error: string }
  | { state: "ready"; wheels: AdminWheel[]; items: (GrantChoice & { description?: string })[] };

/** One wheel as the page shows it (pure). `picks` and `uses` are that wheel's. */
export function adminWheel(event: RedemptionEvent, picks: readonly Redemption[], uses: readonly GrantUse[], names: ReadonlyMap<string, string>, now: Date, season: SeasonNow | null): AdminWheel {
  return {
    event, live: isPublished(event), expired: isExpired(event.useBy, now), locked: picks.length > 0, weekHeld: weekHeld(event, season),
    picks: picks.map((p) => {
      const option = event.options.find((o) => o.id === p.optionId);
      const own = uses.filter((u) => u.redemptionId === p.id);
      const counted = own.some((u) => countsAsGrantUse(u.status));
      const held = option && p.status === "active" && p.flip !== "busted"
        ? holdings(p, option.items, uses, event.useBy, now).map((h) => `${h.label}: ${h.left} of ${h.granted}${h.expired && h.left ? " expired" : " left"}`).join(", ")
        : "";
      return {
        id: p.id, member: names.get(p.discordUserId) ?? p.discordUserId, option: option?.label ?? "?", roll: option?.roll ? rollText(option.roll) : "", assignedAt: p.redeemedAt,
        status: p.status, flip: p.flip ?? null, used: counted ? "yes" : own.length ? "returned" : "no", held,
        cancellable: p.status === "active" && !counted,
      };
    }),
  };
}

/** A wheel's line on the admin panel's Redemptions tab. `closed`: its week has passed. `given`: rewards not cancelled. */
export type SummaryWheel = { id: string; title: string; live: boolean; week: number; closed: boolean; given: number; deletable: boolean; /** It follows the store's OTA caps. */ storeCaps?: boolean };

/** The Wheels section of the admin panel's Redemptions tab; the caller has checked the admin. `season`: the synced one, if it could be
 *  read. null: the migration hasn't been run, and the section is left out. "error": the wheels couldn't be read, and the section says so.
 *  Never throws. */
export async function wheelSummary(leagueId: string, season: SeasonNow | null, client = supabaseAdmin): Promise<SummaryWheel[] | null | "error"> {
  try {
    const rows = await loadWheelRows(leagueId, client);
    return rows && rows.map((w) => ({
      id: w.id, title: w.title, live: isPublished(w), week: w.useByWeek, closed: weekHeld(w, season) === "passed", given: w.given, deletable: w.ever === 0, ...(w.storeCaps ? { storeCaps: true } : {}),
    }));
  } catch (e) {
    console.error(`redemptions: the admin panel couldn't read the wheels: ${(e as Error).message}`);
    return "error";
  }
}

export async function loadAdminWheels(slug: string): Promise<AdminWheels> {
  const v = await viewer(slug);
  const user = v.userId ?? (await currentUser().catch(() => null))?.id ?? null;
  if (!user) return { state: "signin" };
  if (!v.leagueId || !(await isCommissioner(v.leagueId, user).catch(() => false))) return { state: "forbidden" };
  const leagueId = v.leagueId;
  try {
    const events = (await loadEvents(leagueId)).filter((e) => e.kind === "wheel");
    const [picks, lg, catalog] = await Promise.all([
      events.length ? loadRedemptions(leagueId) : Promise.resolve([] as Redemption[]), leagueBySlug(slug), inventoryOrDefault(leagueId),
    ]);
    const uses = await loadEventsUses(leagueId, events.map((e) => e.id));
    const cached = (lg?.settings?.storeTracker as { names?: Record<string, string> } | undefined)?.names || {};
    const names = await namesFor([...new Set(picks.filter((p) => events.some((e) => e.id === p.eventId)).map((p) => p.discordUserId))], cached);
    // the cached copy is enough to show the page; saving reads it fresh
    const data = await getLeagueData(slug).catch(() => null);
    const now = new Date(), season = seasonOk(data?.season) ? data.season : null;
    return {
      state: "ready",
      items: grantChoices(catalog).map((c) => ({ ...c, description: grantDescription(c.key, catalog) })),
      wheels: events.map((event) => adminWheel(event, picks.filter((p) => p.eventId === event.id), uses.get(event.id) ?? [], names, now, season)),
    };
  } catch (e) {
    if (e instanceof RedemptionsUnavailable) return { state: "unavailable", error: e.message };
    throw e;
  }
}
