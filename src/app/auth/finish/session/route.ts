// Saves the session from an emailed link (tokens read from the URL fragment by
// /auth/finish) into the sign-in cookies. Done on the server: the browser
// Supabase client could hang here because it also tries to read the fragment.
// Only the site's own page may post here (else another site could sign a visitor into its own account), and a link
// waits for a tap that names its account, unless that account is already signed in (a signed-out visitor could have
// been sent someone else's link): POST again with confirm = that account's id. `current` null: nobody is signed in.
import { NextResponse } from "next/server";
import { supabaseUser } from "@/lib/supabase/server";
import { isSameOrigin } from "@/lib/store/csrf";

const UNREAD = "Couldn't check that sign-in link just now. Try again in a minute.";
/** Supabase couldn't be asked (as opposed to answering no). */
const unreachable = (e: { name?: string; status?: number } | null) => Boolean(e && (e.name === "AuthRetryableFetchError" || (e.status ?? 0) >= 500));

export async function POST(request: Request) {
  const json = (request.headers.get("content-type") || "").toLowerCase().startsWith("application/json");
  if (!json || !isSameOrigin(request.headers, process.env.APP_URL)) return NextResponse.json({ error: "That request wasn't understood." }, { status: 403 });
  const body = await request.json().catch(() => ({}));
  const access_token = String(body?.access_token || ""), refresh_token = String(body?.refresh_token || "");
  if (!access_token || !refresh_token) return NextResponse.json({ error: "missing tokens" }, { status: 400 });
  const sb = await supabaseUser();
  // whose link it is, asked of Supabase (the token's own claims could say anything); saves nothing
  const link = await sb.auth.getUser(access_token);
  if (unreachable(link.error)) return NextResponse.json({ error: UNREAD }, { status: 503 });
  if (link.error || !link.data.user) return NextResponse.json({ error: link.error?.message || "invalid sign-in link" }, { status: 400 });
  if (body.confirm !== link.data.user.id) {
    const now = await sb.auth.getUser();
    if (unreachable(now.error)) return NextResponse.json({ error: UNREAD }, { status: 503 });
    const current = now.data.user;
    if (current?.id !== link.data.user.id) {
      return NextResponse.json({ confirm: link.data.user.id, email: link.data.user.email ?? "", current: current ? current.email ?? "" : null }, { status: 409 });
    }
  }
  const { error } = await sb.auth.setSession({ access_token, refresh_token });
  if (error) return NextResponse.json({ error: error.message }, { status: 400 });
  return NextResponse.json({ ok: true });
}
