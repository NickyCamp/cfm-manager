// POST /api/ea/backup  { on }
// Turns "use my EA login as a backup for league syncs" on or off for all of the caller's connections.

import { NextResponse } from "next/server";
import { currentUser, supabaseAdmin } from "@/lib/supabase/server";

export const runtime = "nodejs";

export async function POST(req: Request) {
  const user = await currentUser();
  if (!user) return NextResponse.json({ error: "Sign in first." }, { status: 401 });
  const { on } = (await req.json().catch(() => ({}))) as { on?: unknown };
  if (typeof on !== "boolean") return NextResponse.json({ error: "Choose on or off." }, { status: 400 });
  const { error } = await supabaseAdmin().from("ea_connections").update({ backup_sync: on }).eq("user_id", user.id);
  if (error) return NextResponse.json({ error: "Couldn't save that. Try again in a minute." }, { status: 500 });
  return NextResponse.json({ ok: true });
}
