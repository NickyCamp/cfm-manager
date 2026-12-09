"use client";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect } from "react";

// Something threw while building a league page. The league header stays; this replaces the page body.
export default function LeagueError({ error, reset }: { error: Error & { digest?: string }; reset: () => void }) {
  const path = usePathname() || "";
  const base = path.split("/").slice(0, 3).join("/");
  useEffect(() => { console.error(error); }, [error]);
  return (
    <main className="page league-page">
      <div className="wrap narrow state-page">
        <div className="panel state-error" role="alert">
          <h2>This page didn&apos;t load</h2>
          <p>
            Something went wrong building it. Trying again usually fixes it; if it keeps happening, tell your
            commissioner which page it was{error.digest ? <> and this code: <code>{error.digest}</code></> : null}.
          </p>
          <div className="state-actions">
            <button type="button" className="btn btn-primary" onClick={() => reset()}>Try again</button>
            <Link className="btn btn-quiet" href={base || "/"}>League home</Link>
          </div>
        </div>
      </div>
    </main>
  );
}
