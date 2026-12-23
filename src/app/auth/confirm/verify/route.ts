// Uses a token_hash sign-in link (POST from /auth/confirm). Only from the site's own page: another site's form could
// otherwise sign a visitor into its own account. The link is checked without saving a session, then handed to
// /auth/finish (tokens in the URL fragment, as Supabase's own links have them), which names the account and waits for
// a tap unless it is already the one signed in.
import { NextResponse } from "next/server";
import type { EmailOtpType } from "@supabase/supabase-js";
import { supabaseNoCookies } from "@/lib/supabase/server";
import { safeNext } from "@/lib/safeNext";
import { isSameOrigin } from "@/lib/store/csrf";

const TYPES: EmailOtpType[] = ["email", "magiclink", "signup", "invite", "recovery", "email_change"];

export async function POST(request: Request) {
  const url = new URL(request.url);
  if (!isSameOrigin(request.headers, process.env.APP_URL)) return NextResponse.redirect(new URL("/login?error=link", url.origin), { status: 303 });
  const form = await request.formData();
  const tokenHash = String(form.get("token_hash") || "");
  const type = String(form.get("type") || "email") as EmailOtpType;
  const next = safeNext(String(form.get("next") || ""));
  if (tokenHash && TYPES.includes(type)) {
    const sb = await supabaseNoCookies();
    const { data, error } = await sb.auth.verifyOtp({ token_hash: tokenHash, type });
    if (!error) {
      // no session: a step that signs nobody in (the first half of an email change)
      if (!data.session) return NextResponse.redirect(new URL(next, url.origin), { status: 303 });
      const finish = new URL("/auth/finish", url.origin);
      finish.searchParams.set("next", next);
      finish.hash = new URLSearchParams({ access_token: data.session.access_token, refresh_token: data.session.refresh_token }).toString();
      return NextResponse.redirect(finish, { status: 303 });
    }
  }
  return NextResponse.redirect(new URL("/login?error=link", url.origin), { status: 303 });
}
