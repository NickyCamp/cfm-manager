// Shown under the league header while a league page's data loads (slow phones, cold starts).
export default function LeagueLoading() {
  return (
    <main className="page league-page" aria-busy="true">
      <div className="wrap">
        <p className="sr-only" role="status">Loading…</p>
        <div className="skel skel-title" />
        <div className="skel-grid">
          {Array.from({ length: 4 }, (_, i) => <div key={i} className="skel skel-tile" />)}
        </div>
        <div className="skel skel-panel" />
      </div>
    </main>
  );
}
