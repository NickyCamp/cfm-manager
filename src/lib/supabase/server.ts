import { createServerClient } from "@supabase/ssr";
import { createClient } from "@supabase/supabase-js";
import { cookies } from "next/headers";
import { cache } from "react";

/** Supabase client acting as the signed-in user (cookies). Respects row-level security. */
export async function supabaseUser() {
  if (userStandIn) return userStandIn as ReturnType<typeof createServerClient>;
  const store = await cookies();
  return createServerClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
    {
      cookies: {
        getAll: () => store.getAll(),
        setAll: (list) => {
          try { list.forEach(({ name, value, options }) => store.set(name, value, options)); }
          catch { /* called from a Server Component; middleware refreshes the session instead */ }
        },
      },
    },
  );
}

/** A client that reads and writes no cookies: a sign-in link can be checked (whose is it?) without signing the visitor in. */
export async function supabaseNoCookies() {
  if (userStandIn) return userStandIn as ReturnType<typeof createServerClient>;
  return createServerClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!, { cookies: { getAll: () => [], setAll: () => {} } });
}

let userStandIn: unknown = null;
/** Tests only: what supabaseUser() and supabaseNoCookies() hand out (null: back to the cookie client), so a route can be run outside a request. */
export function standInSupabaseUser(client: unknown) {
  userStandIn = client;
}

/** Service-role client. Bypasses row-level security — server routes only, and
 *  only after checking who the user is. */
export function supabaseAdmin() {
  return standIn ?? serviceClient();
}

let standIn: ReturnType<typeof serviceClient> | null = null;
/** Tests only: what supabaseAdmin() hands out instead of a real client (null: back to real). CI's Node has no
 *  WebSocket, so a test can't build a real one. */
export function standInSupabaseAdmin(client: unknown) {
  standIn = client as ReturnType<typeof serviceClient> | null;
}

function serviceClient() {
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!key) throw new Error("SUPABASE_SERVICE_ROLE_KEY is not set.");
  return createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, key, { auth: { persistSession: false } });
}

/** The signed-in user. One auth lookup per page render (a league page asks several times: the layout,
 *  the card-art and logo checks, the markets viewer), each of which was its own request to Supabase. */
export const currentUser = cache(async () => {
  const sb = await supabaseUser();
  const { data } = await sb.auth.getUser();
  return data.user;
});

export function supabaseConfigured() {
  return Boolean(process.env.NEXT_PUBLIC_SUPABASE_URL && process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY);
}
