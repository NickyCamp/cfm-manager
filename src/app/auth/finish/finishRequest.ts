// The request behind /auth/finish (FinishSignIn), apart from the page so it can be run on its own.

export type Tokens = { access_token: string; refresh_token: string };
/** `switch`: the link is for an account that isn't signed in here (`current`: the one that is, null when nobody is).
 *  Send again with its `confirm` to use it. */
export type Finished = { state: "in" } | { state: "switch"; confirm: string; email: string; current: string | null } | { state: "failed"; why: string };

export async function finishRequest(tokens: Tokens, confirm: string | undefined, send: typeof fetch = fetch): Promise<Finished> {
  try {
    const res = await send("/auth/finish/session", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...tokens, confirm }),
    });
    const out = await res.json().catch(() => ({}));
    if (res.status === 409 && out.confirm) return { state: "switch", confirm: String(out.confirm), email: String(out.email || ""), current: out.current == null ? null : String(out.current) };
    if (res.ok) return { state: "in" };
    return { state: "failed", why: /expired|invalid/i.test(out.error || "") ? "That sign-in link has expired or was already used." : out.error || "That sign-in link didn't work." };
  } catch (e) {
    return { state: "failed", why: (e as Error).message };
  }
}
