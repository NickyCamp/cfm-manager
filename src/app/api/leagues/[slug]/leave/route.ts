// POST /api/leagues/<slug>/leave — removes the league from the user's
// "My leagues" and from every place it was theirs: their membership, and their
// Discord /myleague pick (so /league and DMs stop showing it too).
// The league itself stays (its site, data, card art and Discord links keep
// working for everyone else); adding it again from /connect rejoins.
// If the user owned it and others are members, ownership passes to the
// longest-standing member. If nobody is left, the league is marked orphaned:
// it stops syncing, and the sync worker deletes it (data, art, everything) after
// 30 days unless someone adds it again (Nick, 2026-11-14).
// Every read and write is checked, and the membership goes near the end, so a
// failure can be retried; the delete clock only starts once all of it worked.
import { NextResponse } from "next/server";
import { currentUser, supabaseAdmin } from "@/lib/supabase/server";
import { updateLeagueSettings } from "@/lib/leagueSettings";

export const runtime = "nodejs";

function failed(leagueId: string, what: string, why?: string) {
  console.error("leave league", leagueId, what, why ?? "");
  return NextResponse.json({ error: "Couldn't remove it just now. Try again in a minute." }, { status: 500 });
}

export async function POST(_req: Request, { params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  const user = await currentUser();
  if (!user) return NextResponse.json({ error: "Sign in first." }, { status: 401 });
  const admin = supabaseAdmin();
  const { data: lg, error: leagueError } = await admin.from("leagues").select("id, owner_id, settings").eq("slug", slug).maybeSingle();
  if (leagueError) return failed(slug, "league read", leagueError.message);
  if (!lg) return NextResponse.json({ error: "No such league." }, { status: 404 });

  const mine = await admin.from("league_members").select("user_id").eq("league_id", lg.id).eq("user_id", user.id).maybeSingle();
  if (mine.error) return failed(lg.id, "membership read", mine.error.message);
  // Someone who was never in this league changes nothing: without this, any signed-in account could
  // start the 30-day delete clock on a league that has no member rows.
  if (!mine.data && lg.owner_id !== user.id) return NextResponse.json({ ok: true, orphaned: false });

  const next = await admin
    .from("league_members").select("user_id")
    .eq("league_id", lg.id).neq("user_id", user.id).order("joined_at", { ascending: true }).limit(1).maybeSingle();
  if (next.error) return failed(lg.id, "next owner read", next.error.message);
  const heir = next.data;
  if (lg.owner_id === user.id && heir) {
    // the role first: if the owner change then fails, a retry still does both
    const role = await admin.from("league_members").update({ role: "commissioner" }).eq("league_id", lg.id).eq("user_id", heir.user_id);
    if (role.error) return failed(lg.id, "next owner's role", role.error.message);
    const owner = await admin.from("leagues").update({ owner_id: heir.user_id }).eq("id", lg.id);
    if (owner.error) return failed(lg.id, "owner change", owner.error.message);
  }

  // Their Discord /myleague pick goes too.
  const discordId = (user.app_metadata as { discord_id?: string } | undefined)?.discord_id;
  if (discordId) {
    const picked = await updateLeagueSettings(lg.id, (settings) => {
      if (!Array.isArray(settings.discordUsers)) return null;
      const users = (settings.discordUsers as string[]).filter((u) => u !== String(discordId));
      if (users.length === settings.discordUsers.length) return null;
      if (users.length) settings.discordUsers = users; else delete settings.discordUsers;
      return settings;
    });
    if (!picked.ok) return failed(lg.id, "Discord pick", picked.error);
  }

  const { error } = await admin.from("league_members").delete().eq("league_id", lg.id).eq("user_id", user.id);
  if (error) return failed(lg.id, "membership delete", error.message);

  // With nobody left the 30-day clock starts. (The sync worker also starts it for a league with no members.)
  if (!heir) {
    const stamped = await updateLeagueSettings(lg.id, (settings) => {
      if (settings.orphanedAt) return null;
      settings.orphanedAt = new Date().toISOString();
      return settings;
    });
    if (!stamped.ok) return failed(lg.id, "delete clock", stamped.error);
  }

  return NextResponse.json({ ok: true, orphaned: !heir });
}
