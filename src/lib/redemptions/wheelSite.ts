// The commissioner's Wheels page: what it shows. Its actions are the redemption admin route's (site.ts siteRedemptionAdmin).
import { currentUser, supabaseAdmin } from "@/lib/supabase/server";
import { leagueBySlug } from "@/lib/discord/links";
import { isCommissioner, viewer } from "@/lib/marketStore";
import { RedemptionsUnavailable } from "./actions";
import { loadEvents, loadRedemptions, redemptionPostDb } from "./db";
import { countsAsGrantUse, holdings, isExpired, isPublished } from "./holdings";
import { grantChoices, grantDescription, type GrantChoice } from "./inventory";
import { inventoryOrDefault } from "./inventoryDb";
import { namesFor } from "./site";
import type { GrantUse, Redemption, RedemptionEvent } from "./types";
import { rollText } from "./wheel";

export type AdminWheelPick = {
  id: string; member: string; option: string; roll: string; assignedAt: string; status: "active" | "cancelled";
  flip: Redemption["flip"] | null;
  /** "returned": used once, but every use was cancelled or refunded. */
  used: "yes" | "no" | "returned";
  /** What is left, item by item (an active reward only). */
  held: string;
  cancellable: boolean;
};
export type AdminWheel = { event: RedemptionEvent; live: boolean; expired: boolean; /** Someone has been given a reward: the rewards can't change. */ locked: boolean; picks: AdminWheelPick[] };
export type AdminWheels =
  | { state: "signin" }
  | { state: "forbidden" }
  | { state: "unavailable"; error: string }
  | { state: "ready"; wheels: AdminWheel[]; items: (GrantChoice & { description?: string })[] };

/** One wheel as the page shows it (pure). `picks` and `uses` are that wheel's. */
export function adminWheel(event: RedemptionEvent, picks: readonly Redemption[], uses: readonly GrantUse[], names: ReadonlyMap<string, string>, now: Date): AdminWheel {
  return {
    event, live: isPublished(event), expired: isExpired(event.useBy, now), locked: picks.length > 0,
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
    const posts = redemptionPostDb(leagueId, supabaseAdmin);
    const uses = await Promise.all(events.map((e) => (picks.some((p) => p.eventId === e.id) ? posts.uses(e.id) : Promise.resolve([] as GrantUse[]))));
    const cached = (lg?.settings?.storeTracker as { names?: Record<string, string> } | undefined)?.names || {};
    const names = await namesFor([...new Set(picks.filter((p) => events.some((e) => e.id === p.eventId)).map((p) => p.discordUserId))], cached);
    const now = new Date();
    return {
      state: "ready",
      items: grantChoices(catalog).map((c) => ({ ...c, description: grantDescription(c.key, catalog) })),
      wheels: events.map((event, n) => adminWheel(event, picks.filter((p) => p.eventId === event.id), uses[n], names, now)),
    };
  } catch (e) {
    if (e instanceof RedemptionsUnavailable) return { state: "unavailable", error: e.message };
    throw e;
  }
}
