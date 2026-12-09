"use client";
import Link from "next/link";
import { useEffect } from "react";

export default function AppError({ error, reset }: { error: Error & { digest?: string }; reset: () => void }) {
  useEffect(() => { console.error(error); }, [error]);
  return (
    <main className="page">
      <div className="wrap narrow state-page">
        <div className="panel state-error" role="alert">
          <h2>Something went wrong</h2>
          <p>This page hit an error. Try again, or head back to your leagues.{error.digest ? <> Code: <code>{error.digest}</code></> : null}</p>
          <div className="state-actions">
            <button type="button" className="btn btn-primary" onClick={() => reset()}>Try again</button>
            <Link className="btn btn-quiet" href="/dashboard">My leagues</Link>
          </div>
        </div>
      </div>
    </main>
  );
}
