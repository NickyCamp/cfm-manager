import Link from "next/link";

/** Shown when a sign-in link is for another account than the one signed in: nothing changes without the tap. */
export function SwitchAccount({ email, current, busy, onSwitch }: { email: string; current: string; busy: boolean; onSwitch: () => void }) {
  return (
    <div className="notice">
      <p>This link signs you in to <strong>{email || "another account"}</strong>. You&apos;re signed in as <strong>{current || "a different account"}</strong> on this device.</p>
      <p>Only continue if you asked for this link yourself.</p>
      <p>
        <button type="button" className="btn btn-primary" onClick={onSwitch} disabled={busy}>Switch account</button>{" "}
        <Link className="btn btn-quiet" href="/dashboard">Stay signed in</Link>
      </p>
    </div>
  );
}
