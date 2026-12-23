"use client";
// Sign-in links from Supabase's standard email land here with the session in
// the URL fragment (#access_token=...). That works in any browser, including a
// mail app's built-in one, unlike the PKCE "?code=" flow.
import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { safeNext } from "@/lib/safeNext";
import { finishRequest, type Finished, type Tokens } from "./finishRequest";
import { SwitchAccount } from "./SwitchAccount";

export function FinishSignIn() {
  const params = useSearchParams();
  const [error, setError] = useState("");
  const [ask, setAsk] = useState<Extract<Finished, { state: "switch" }> & { tokens: Tokens } | null>(null);
  const [busy, setBusy] = useState(false);

  const signIn = useCallback((tokens: Tokens, confirm?: string) => {
    const stop = setTimeout(() => { setAsk(null); setError("Signing in is taking too long."); }, 15000);
    finishRequest(tokens, confirm).then((r) => {
      clearTimeout(stop);
      // Full page load so every part of the app sees the new sign-in cookies.
      if (r.state === "in") window.location.replace(safeNext(params.get("next")));
      else if (r.state === "switch") { setBusy(false); setAsk({ ...r, tokens }); }
      else { setAsk(null); setError(r.why); }
    });
    return () => clearTimeout(stop);
  }, [params]);

  const read = useRef(false); // the fragment is taken out once read: a second run of the effect must not look for it again
  useEffect(() => {
    if (read.current) return;
    read.current = true;
    const hash = new URLSearchParams(window.location.hash.slice(1));
    const access_token = hash.get("access_token"), refresh_token = hash.get("refresh_token");
    if (!access_token || !refresh_token) {
      const why = hash.get("error_description") || params.get("error_description");
      setError(why && /expired|invalid/i.test(why) ? "That sign-in link has expired or was already used." : why || "That sign-in link didn't work.");
      return;
    }
    // out of the address bar and this tab's history: after Cancel, Back can't use them again
    window.history.replaceState(null, "", window.location.pathname + window.location.search);
    signIn({ access_token, refresh_token });
  }, [params, signIn]);

  if (error) return <div className="notice error">{error} <Link href="/login">Send yourself a new one.</Link></div>;
  if (ask) return <SwitchAccount email={ask.email} current={ask.current} busy={busy} onSwitch={() => { setBusy(true); signIn(ask.tokens, ask.confirm); }} />;
  return <p className="muted">One moment.</p>;
}
