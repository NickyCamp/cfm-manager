import { cache } from "react";
import { currentUser, supabaseAdmin } from "@/lib/supabase/server";
import { getLeagueData, getLeagueRow } from "./load";

export type MyTeam = { id: number; abbr: string; name: string };

/** The team the signed-in visitor runs in this league, or null (signed out, no team, or local data).
 *  A hand-set league_members.team_abbr wins; otherwise the EA export's controller name (Team.user)
 *  matched against the EA personas the user connected. Same rule as teamsOfUser / the card-art lock.
 *  Cached per request, so the layout and the page share one lookup. */
export const getMyTeam = cache(async (slug: string): Promise<MyTeam | null> => {
  const row = await getLeagueRow(slug);
  if (!row || row.id === "local") return null;
  const user = await currentUser().catch(() => null);
  if (!user) return null;
  const admin = supabaseAdmin();
  const [data, personas, pinned] = await Promise.all([
    getLeagueData(slug),
    admin.from("ea_connections").select("persona_name").eq("user_id", user.id)
      .then((r) => (r.data || []).map((c) => String(c.persona_name || "").trim().toLowerCase()).filter(Boolean), () => [] as string[]),
    admin.from("league_members").select("team_abbr").eq("league_id", row.id).eq("user_id", user.id).maybeSingle()
      .then((r) => (r.data?.team_abbr as string | null) || null, () => null),
  ]);
  if (!data) return null;
  const names = new Set(personas);
  const t = (pinned && data.teams.find((x) => x.abbr.toLowerCase() === pinned.toLowerCase()))
    || data.teams.find((x) => x.user && names.has(x.user.trim().toLowerCase()));
  return t ? { id: t.id, abbr: t.abbr, name: t.name } : null;
});
