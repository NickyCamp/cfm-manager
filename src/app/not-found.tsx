import Link from "next/link";

export const metadata = { title: "Page not found" };

export default function NotFound() {
  return (
    <main className="page">
      <div className="wrap narrow state-page">
        <div className="panel">
          <h2>Page not found</h2>
          <p>
            Nothing lives at this address. If someone sent you a league link, the league may have been removed from CFM
            Manager or the link may be missing a letter.
          </p>
          <div className="state-actions">
            <Link className="btn btn-primary" href="/dashboard">My leagues</Link>
            <Link className="btn btn-quiet" href="/">Home</Link>
          </div>
        </div>
      </div>
    </main>
  );
}
