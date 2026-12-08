import type { Metadata } from "next";
import Link from "next/link";
import { getLeagueData } from "@/lib/league/load";
import { isCommissioner, memberNames, viewer } from "@/lib/marketStore";
import { bettingPatterns, settledLines } from "@/lib/marketIntegrity";
import { CAL_MIN_LINES, hitRates } from "@/lib/league/propCal";

export const metadata: Metadata = { title: "Market integrity" };
type Props = { params: Promise<{ slug: string }> };

// Market integrity (Nick, 2026-12-07): betting patterns worth a look, and how often each price range
// really hits (props' prices are nudged toward it once a range has enough results).
export default async function IntegrityPage({ params }: Props) {
  const { slug } = await params;
  const [v, d] = await Promise.all([viewer(slug), getLeagueData(slug)]);
  const commish = Boolean(v.leagueId && v.userId && (await isCommissioner(v.leagueId, v.userId).catch(() => false)));
  if (!commish || !d || !v.leagueId) {
    return (
      <main className="page league-page"><div className="wrap">
        <h2>Market integrity</h2>
        <p className="muted">{!v.userId ? "Sign in to see this page." : "Only the league's commissioner can use the admin panel."}</p>
      </div></main>
    );
  }
  const [patterns, props, games] = await Promise.all([
    bettingPatterns(v.leagueId, d).catch(() => []),
    settledLines(v.leagueId, "prop"),
    settledLines(v.leagueId, "game"),
  ]);
  const names = await memberNames([...new Set(patterns.map((p) => p.userId))]).catch(() => new Map<string, string>());
  const pct = (x: number) => `${Math.round(x * 100)}%`;
  const cal = d.propCal;
  const table = (rows: { model_p: number; shown_p: number; hit: boolean }[], field: "model_p" | "shown_p", showCal: boolean) => {
    const rates = hitRates(rows.map((r) => ({ p: Number(r[field]), hit: Boolean(r.hit) })));
    return (
      <table className="tbl mk-audit">
        <thead><tr><th>Price range</th><th>Lines</th><th>Average price</th><th>Actually hit</th><th>Gap</th>{showCal && <th>New props now open</th>}</tr></thead>
        <tbody>{rates.map((b, i) => {
          const gap = b.n ? b.obs - b.pred : 0;
          const shift = showCal ? cal?.buckets?.[i]?.shift ?? 0 : 0;
          return (
            <tr key={b.lo}>
              <td>{pct(b.lo)}–{pct(b.hi)}</td><td>{b.n}</td><td>{b.n ? pct(b.pred) : "–"}</td><td>{b.n ? pct(b.obs) : "–"}</td>
              <td className={b.n >= 20 && Math.abs(gap) >= 0.08 ? "neg" : ""}>{b.n ? `${gap >= 0 ? "+" : "−"}${Math.round(Math.abs(gap) * 100)} pts` : "–"}</td>
              {showCal && <td>{b.n < CAL_MIN_LINES ? <span className="muted">needs {CAL_MIN_LINES - b.n} more</span> : shift ? `${shift > 0 ? "higher" : "lower"} (${shift > 0 ? "+" : ""}${shift.toFixed(2)} log-odds)` : "unchanged"}</td>}
            </tr>
          );
        })}</tbody>
      </table>
    );
  };
  return (
    <main className="page league-page markets-page">
      <div className="wrap">
        <h2>Market integrity</h2>
        <p className="muted" style={{ maxWidth: "72ch" }}>
          Patterns worth a look and how honest the prices are. Nothing here is proof of anything: it shows where to look. To undo a member&apos;s bets on a game, use <code>/voidbets</code> in Discord (logged publicly with your reason).
          {" "}<Link href={`/l/${slug}/admin`}>Back to Admin</Link> · <Link href={`/l/${slug}/markets/activity`}>Trade log</Link>
        </p>

        <section className="panel">
          <h3>Repeat wins on one manager&apos;s losses <span className="muted small">{d.season.year}</span></h3>
          <p className="muted small">A member with 3 or more winning game bets against the same user-run team this season. Common for a strong bettor against a weak team; worth a look when the prices were long or the games looked off.</p>
          {!patterns.length ? <p>✅ Nothing to flag.</p> : (
            <table className="tbl mk-audit">
              <thead><tr><th>Bettor</th><th>Against</th><th>Wins / bets</th><th>Won</th><th>Avg price</th><th>Games</th></tr></thead>
              <tbody>{patterns.map((p) => (
                <tr key={`${p.userId}|${p.manager}`}>
                  <td>{names.get(p.userId) || "Member"}</td><td>{p.manager} <span className="muted small">{p.team}</span></td>
                  <td>{p.wins} / {p.bets}</td><td>+{p.won.toLocaleString("en-US")}</td><td className={p.avgPrice <= 0.4 ? "neg" : ""}>{pct(p.avgPrice)}</td>
                  <td className="small">{p.games.slice(0, 6).join(" · ")}{p.games.length > 6 ? ` +${p.games.length - 6}` : ""}</td>
                </tr>
              ))}</tbody>
            </table>
          )}
        </section>

        <section className="panel">
          <h3>Player props: how often each price hits <span className="muted small">{props.length} settled lines</span></h3>
          <p className="muted small">The model&apos;s chance right before betting closed, against what happened. A range needs {CAL_MIN_LINES} lines before new props in it are adjusted, and the adjustment grows with more data (capped).{cal ? ` Last rebuilt ${new Date(cal.updatedAt).toLocaleDateString("en-US", { month: "short", day: "numeric" })}.` : ""}</p>
          {props.length ? table(props, "model_p", true) : <p className="muted">No settled props yet: lines are recorded from now on, results after each game.</p>}
        </section>

        <section className="panel">
          <h3>Game lines: how often each price hits <span className="muted small">{games.length} settled</span></h3>
          <p className="muted small">The price members saw at kickoff (after their bets). For reference only: game lines aren&apos;t adjusted.</p>
          {games.length ? table(games, "shown_p", false) : <p className="muted">No settled game lines yet.</p>}
        </section>
      </div>
    </main>
  );
}
