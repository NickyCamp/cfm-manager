// What /redeem (discord/redeemCommands.ts) needs from the database and the site. The reads are here; a pick and a use go through site.ts's
// pickFor and grantUseFor, which the site's Redeem page uses too, so they lock, check and post to Discord the same way.
import type { SupabaseClient } from "@supabase/supabase-js";
import type { RedeemPort } from "@/lib/discord/redeemCommands";
import { LINK_HELP, rosterOfUser } from "@/lib/store/site";
import { supabaseAdmin } from "@/lib/supabase/server";
import { DEFAULT_REDEMPTION_CATALOG } from "./inventory";
import { loadEvents, loadMemberGrantUses, loadMemberPendingUses, loadRedemptions } from "./db";
import { grantUseFor, pickFor, realActionDeps, whoMayRedeemInDiscord, type ActionDeps, type Member, type MemberTeam } from "./site";

export type PortDeps = ActionDeps & {
  client(): SupabaseClient;
  /** The member check for the interaction's user. */
  member(slug: string, discordId: string): Promise<Member>;
  /** That member's own team. */
  team(slug: string, leagueId: string, userId: string, withRatings: boolean): Promise<MemberTeam>;
};

const realDeps: PortDeps = { ...realActionDeps, client: supabaseAdmin, member: (slug, discordId) => whoMayRedeemInDiscord(slug, discordId), team: rosterOfUser };

export function redeemPort(d: PortDeps = realDeps): RedeemPort {
  return {
    async who(slug, discordId) {
      const m = await d.member(slug, discordId);
      if (m.ok) return { ok: true, who: { leagueId: m.leagueId, userId: m.userId, discordId: m.discordId } };
      // the site's "sign in first" is, from Discord, "link your account"
      return { ok: false, error: m.state === "signin" || m.state === "nolink" ? LINK_HELP : m.error };
    },
    async data(who) {
      // published only: a draft never gets as far as a reply or a box
      const events = await loadEvents(who.leagueId, { publishedOnly: true }, d.client);
      if (!events.length) return { events, picks: [], uses: [] };
      const [picks, uses] = await Promise.all([loadRedemptions(who.leagueId, who.discordId, d.client), loadMemberGrantUses(who.leagueId, who.discordId, d.client)]);
      return { events, picks, uses };
    },
    team: (slug, who, withRatings) => d.team(slug, who.leagueId, who.userId, withRatings),
    // never fails: null when the league's can't be read
    catalog: async (who) => (d.catalog ? d.catalog(who.leagueId) : DEFAULT_REDEMPTION_CATALOG),
    storeCatalog: async (who) => (await d.storeCatalog?.(who.leagueId)) ?? null,
    async useContext(slug, who) {
      const [starts, league, eaYear] = await Promise.all([d.seasonStarts(who.leagueId), d.leagueData(slug), d.eaYear?.(who.leagueId)]);
      const db = d.useDb(who.leagueId);
      const [pending, uses] = await Promise.all([db.pending(who.discordId), db.limitUses(who.discordId)]);
      const applied = await db.applied(who.discordId, league?.pulledAt ?? null);
      return { starts, eaYear: eaYear ?? league?.season?.year ?? null, pending, applied, uses };
    },
    waiting: (who) => loadMemberPendingUses(who.leagueId, who.discordId, d.client),
    pick: (who, eventId, optionId) => pickFor(who, { eventId, optionId }, d),
    use: (slug, who, form, team) => grantUseFor(who, slug, form, team, d),
  };
}
