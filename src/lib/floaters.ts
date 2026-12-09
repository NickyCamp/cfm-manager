// Floaters (Nick, 2026-12-09): people in the league's Discord who don't run a team but want to bet "just for
// bragging rights". They bet in Option B (or play money) by the same rules as everyone else, their bets move the
// odds like anyone's, and they're on the leaderboard, but they never get Ticket prizes and never get a
// payouts card. Option A (real Tickets) is closed to them.
//
// Stored in leagues.settings.floaters = { "<site user id>": { discord, name, stints: [{ since, until? }], by } }.
// A floater with no CFM Manager account gets a bot-made one (no email, no way to sign in) linked to their
// Discord, so bets, names and the leaderboard work the same as for members. If they later sign up and run
// /connect, their Discord moves to the real account (the floater one keeps its history under its name).
// Removing a floater closes their stint (kept, so the weeks they played as a floater still never pay a prize).
import { supabaseAdmin } from "@/lib/supabase/server";
import { leagueSettingsById, updateLeagueSettings } from "@/lib/leagueSettings";
import { linkDiscord, userForDiscord } from "@/lib/tickets";

export type Stint = { since: string; until?: string };
export type Floater = { discord: string; name: string; stints: Stint[]; by?: string };

export function floatersOf(settings: Record<string, unknown> | null | undefined): Record<string, Floater> {
  const raw = settings?.floaters;
  if (!raw || typeof raw !== "object") return {};
  const out: Record<string, Floater> = {};
  for (const [id, v] of Object.entries(raw as Record<string, Partial<Floater>>)) {
    const stints = Array.isArray(v?.stints) ? v.stints.filter((x) => x && typeof x.since === "string") : [];
    if (v && typeof v.discord === "string" && stints.length) out[id] = { discord: v.discord, name: String(v.name || "Floater"), stints, by: v.by };
  }
  return out;
}

/** Floater right now (can bet, gets no prizes). */
export const activeFloater = (f: Floater | undefined) => Boolean(f && f.stints.length && !f.stints[f.stints.length - 1].until);

/** Was this person a floater at this moment (for weeks they played while one). */
export const floaterAt = (f: Floater | undefined, iso: string) => Boolean(f && f.stints.some((x) => iso >= x.since && (!x.until || iso < x.until)));

export async function leagueFloaters(leagueId: string) {
  return floatersOf(await leagueSettingsById(leagueId));
}

export async function isFloater(leagueId: string, userId: string) {
  return activeFloater((await leagueFloaters(leagueId))[userId]);
}

/** The site account for a Discord user: their own if they've run /connect, else a bot-made floater account. */
async function accountFor(discordId: string, name: string): Promise<{ userId: string; made: boolean }> {
  const found = await userForDiscord(discordId);
  if (found) return { userId: found, made: false };
  const admin = supabaseAdmin();
  const email = `floater-${discordId}@floaters.cfm-manager.invalid`; // .invalid: can never receive mail or sign in
  const { data, error } = await admin.auth.admin.createUser({ email, email_confirm: true, app_metadata: { floater: true } });
  let id = data?.user?.id;
  if (error || !id) {
    // made before (added, removed, added again) but its Discord link was moved off it: reuse it
    for (let page = 1; page <= 20 && !id; page++) {
      const { data: l } = await admin.auth.admin.listUsers({ page, perPage: 200 });
      if (!l?.users.length) break;
      id = l.users.find((u) => u.email === email)?.id;
      if (l.users.length < 200) break;
    }
    if (!id) throw new Error(error?.message || "couldn't make an account");
  }
  await linkDiscord(id, discordId, name);
  return { userId: id, made: true };
}

export type FloaterChange = { ok: true; userId: string; text: string } | { ok: false; error: string };

export async function addFloater(a: { leagueId: string; leagueName: string; discordId: string; name: string; by: string }): Promise<FloaterChange> {
  const { userId } = await accountFor(a.discordId, a.name);
  const admin = supabaseAdmin();
  const [{ data: mem }, { data: lg }] = await Promise.all([
    admin.from("league_members").select("team_abbr").eq("league_id", a.leagueId).eq("user_id", userId).maybeSingle(),
    admin.from("leagues").select("owner_id").eq("id", a.leagueId).maybeSingle(),
  ]);
  if (mem || lg?.owner_id === userId) return { ok: false, error: `**${a.name}** is already a member of ${a.leagueName}${mem?.team_abbr ? ` (${mem.team_abbr})` : ""}, so they bet as a member, not a floater.` };
  // a display name for the leaderboard and bet posts (bot-made accounts start as "floater-<id>")
  await admin.from("profiles").update({ display_name: a.name }).eq("id", userId).like("display_name", "floater-%");
  let already = false;
  const r = await updateLeagueSettings(a.leagueId, (s) => {
    already = false;
    const all = floatersOf(s);
    if (activeFloater(all[userId])) { already = true; return null; }
    // added again after a removal: a new stint (the old ones are kept)
    all[userId] = { discord: a.discordId, name: a.name, stints: [...(all[userId]?.stints ?? []), { since: new Date().toISOString() }], by: a.by };
    s.floaters = all;
    return s;
  });
  if (already) return { ok: false, error: `**${a.name}** is already a floater.` };
  if (!r.ok) return { ok: false, error: `Couldn't save that: ${r.error || "try again"}.` };
  return { ok: true, userId, text: `🎈 **${a.name}** is a floater in ${a.leagueName}: they can bet with the weekly chips, same rules and limits as everyone, and they're on the leaderboard. Just bragging rights: no Ticket prizes and no payouts cards.` };
}

export async function removeFloater(a: { leagueId: string; discordId: string; name: string }): Promise<FloaterChange> {
  let hit: string | null = null;
  const r = await updateLeagueSettings(a.leagueId, (s) => {
    hit = null;
    const all = floatersOf(s);
    const id = Object.keys(all).find((k) => all[k].discord === a.discordId && activeFloater(all[k]));
    if (!id) return null;
    hit = id;
    const st = all[id].stints.slice();
    st[st.length - 1] = { ...st[st.length - 1], until: new Date().toISOString() };
    all[id] = { ...all[id], stints: st };
    s.floaters = all;
    return s;
  });
  if (!hit) return { ok: false, error: `**${a.name}** isn't a floater.` };
  if (!r.ok) return { ok: false, error: `Couldn't save that: ${r.error || "try again"}.` };
  return { ok: true, userId: hit, text: `**${a.name}** is no longer a floater: no new bets. Their bets already placed still settle and stay on the leaderboard; the weeks they played as a floater never pay a prize.` };
}
