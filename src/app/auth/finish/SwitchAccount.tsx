import Link from "next/link";

/** Shown when a sign-in link is for an account that isn't signed in here: nothing changes without the tap.
 *  `current` null: nobody is signed in. */
export function SwitchAccount({ email, current, busy, onSwitch }: { email: string; current: string | null; busy: boolean; onSwitch: () => void }) {
  const signedOut = current === null;
  return (
    <div className="notice">
      <p>This link signs you in to <strong>{email || "another account"}</strong>.{signedOut ? null : <> You&apos;re signed in as <strong>{current || "a different account"}</strong> on this device.</>}</p>
      <p>Only continue if {signedOut ? "that's your account and " : ""}you asked for this link yourself.</p>
      <p>
        <button type="button" className="btn btn-primary" onClick={onSwitch} disabled={busy}>{signedOut ? "Sign in" : "Switch account"}</button>{" "}
        <Link className="btn btn-quiet" href={signedOut ? "/" : "/dashboard"}>{signedOut ? "Cancel" : "Stay signed in"}</Link>
      </p>
    </div>
  );
}
