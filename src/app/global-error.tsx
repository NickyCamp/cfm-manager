"use client";
import Link from "next/link";
import "./globals.css";

// Last resort when the root layout itself fails: no header, just a way back.
export default function GlobalError({ reset }: { error: Error & { digest?: string }; reset: () => void }) {
  return (
    <html lang="en">
      <body>
        <main className="page">
          <div className="wrap narrow state-page">
            <div className="panel state-error" role="alert">
              <h2>CFM Manager hit an error</h2>
              <p>Try again in a moment. If the whole site stays down, it&apos;s on our side, not your league.</p>
              <div className="state-actions">
                <button type="button" className="btn btn-primary" onClick={() => reset()}>Try again</button>
                <Link className="btn btn-quiet" href="/">Home</Link>
              </div>
            </div>
          </div>
        </main>
      </body>
    </html>
  );
}
