import type { Metadata } from "next";
import Link from "next/link";
import { getLeagueData } from "@/lib/league/load";
import { marketBook, priceIndex } from "@/lib/league/markets";
import { warmMarketBook } from "@/lib/league/marketBookCache";
import { marketsForPage } from "@/lib/marketStore";
import { getBetBoard } from "@/lib/betBoardLoad";
import { fmtAmt, losers, unitName, type BetBoard, type BoardRow, type BoardSort } from "@/lib/league/betBoard";
import { weekTitle } from "@/lib/league/derive";
import { NoData } from "@/components/league/bits";

export const metadata: Metadata = { title: "Leaderboard · Markets" };
type Props = { params: Promise<{ slug: string }>; searchParams: Promise<Record<string, string | undefined>> };

// Betting leaderboard (Nick, 2026-12-08): sorted by the week's, the season's or all-time winnings, plus a loser
// board (who's furthest down and the worst single bets). Discord: /leaderboard draws the same thing as a chart.
export default async function MarketLeaderboard({ params, searchParams }: Props) {
  const { slug } = await params;
  const sp = await searchParams;
  const d = await getLeagueData(slug);
  if (!d) return <NoData />;
  await warmMarketBook(slug, d);
  const { shared, leagueId } = await marketsForPage(slug, marketBook(d), d.season.year, priceIndex, d.season, d);
  const sort: BoardSort = sp.sort === "season" || sp.sort === "all" ? sp.sort : "week";
  const loser = sp.board === "losers";
  const season = Number(sp.season) || undefined;
  const week = Number(sp.week) ? Number(sp.week) - 1 : null;
  let b: BetBoard | null = null, err = "";
  if (leagueId && shared) {
    try { b = await getBetBoard({ leagueId, slug, d, sort, season, week }); }
    catch (e) { err = e instanceof Error ? e.message : "Couldn't load the leaderboard."; }
  }
  const href = (o: Record<string, string | undefined>) => {
    const q = { sort, board: loser ? "losers" : undefined, season: sp.season, week: sp.week, ...o };
    const clean = Object.fromEntries(Object.entries(q).filter(([, v]) => v)) as Record<string, string>;
    return `/l/${slug}/markets/leaderboard${Object.keys(clean).length ? `?${new URLSearchParams(clean)}` : ""}`;
  };
  const unit = b ? unitName(b.currency) : "";
  const list = b ? (loser ? losers(b) : b.rows) : [];
  const max = Math.max(b?.currency === "usd" ? 25 : 2_500, ...list.map((r) => Math.abs(r.net)));
  const prizeCol = Boolean(b && b.currency === "chips" && b.rows.some((r) => r.prize > 0));
  const wkName = (s: number, w: number) => (s === d.season.year ? weekTitle(d, 1, w) : `Week ${w + 1}`);

  return (
    <main className="page league-page markets-page">
      <div className="wrap wide">
        <nav className="mk-crumbs" aria-label="Breadcrumb"><Link href={`/l/${slug}/markets`}>Markets</Link><span aria-hidden> / </span>Leaderboard</nav>
        <div className="mk-detail-head">
          <div>
            <h2>{loser ? "Loser board" : "Betting leaderboard"}</h2>
            <p className="muted">Net {unit || "winnings"} = what came back minus what was bet. A bet counts once it settles (or a season-long bet is cashed out); open bets join when they settle. Game and prop bets cancelled before kickoff and voided bets don&apos;t count.{prizeCol ? " Prize = Tickets won from weekly profit." : ""} Discord: <code>/leaderboard</code>.</p>
          </div>
        </div>

        <nav className="tabs" aria-label="Board">
          <Link href={href({ board: undefined })} aria-current={!loser ? "page" : undefined}>Winners</Link>
          <Link href={href({ board: "losers" })} aria-current={loser ? "page" : undefined}>Loser board</Link>
        </nav>
        <div className="seg" role="group" aria-label="Sort by">
          <Link href={href({ sort: "week" })} aria-current={sort === "week" ? "page" : undefined}>Week&apos;s winnings</Link>
          <Link href={href({ sort: "season", week: undefined })} aria-current={sort === "season" ? "page" : undefined}>Season&apos;s winnings</Link>
          <Link href={href({ sort: "all", week: undefined, season: undefined })} aria-current={sort === "all" ? "page" : undefined}>All years</Link>
        </div>

        {!shared ? (
          <div className="panel"><p>Shared trading isn&apos;t switched on for this league yet, so there&apos;s no leaderboard.</p></div>
        ) : err ? (
          <div className="panel"><p className="mk-msg err">{err}</p></div>
        ) : b && (
          <div className="panel lb-panel">
            {sort !== "all" && (b.sort === "week" ? b.weeks.length > 0 : b.seasons.length > 1) && (
              <div className="lb-pick">
                {sort === "week"
                  ? b.weeks.slice(0, 30).map((w) => (
                    <Link key={`${w.season}-${w.week}`} href={href({ season: String(w.season), week: String(w.week + 1) })} aria-current={w.season === b.season && w.week === b.week ? "page" : undefined}>
                      {wkName(w.season, w.week)}{w.season !== d.season.year ? ` ${w.season}` : ""}
                    </Link>))
                  : b.seasons.map((s) => <Link key={s} href={href({ season: String(s) })} aria-current={s === b.season ? "page" : undefined}>{s}</Link>)}
              </div>
            )}
            <p className="small muted">{b.title} · {b.totals.bets.toLocaleString("en-US")} settled bets · {fmtAmt(b.totals.staked, b.currency, false)}{unit ? ` ${unit}` : ""} wagered · {b.totals.members} members</p>
            {list.length ? (
              <ol className="lb-list">
                {list.map((r, i) => <Row key={r.user} r={r} i={i} max={max} b={b} prize={prizeCol} loser={loser} />)}
              </ol>
            ) : <p className="muted">{loser ? "Nobody is down in this range." : "No settled bets in this range yet."}</p>}

            {loser && (
              <>
                <h3 className="lb-sub">Worst single bets</h3>
                {b.worst.length ? (
                  <ol className="lb-worst">
                    {b.worst.map((w, i) => (
                      <li key={`${w.user}-${w.market}-${w.outcome}-${w.side}-${i}`}>
                        <div><strong>{w.name}</strong>{w.team ? <span className="muted"> · {w.team}</span> : null}: {w.pick}
                          <div className="small muted">{w.where ? `${w.where} · ` : ""}{fmtAmt(w.staked, b.currency, false)} at {w.price}%{w.settled ? "" : " · cashed out"}</div>
                        </div>
                        <span className="lb-net neg">{fmtAmt(w.net, b.currency)}</span>
                      </li>
                    ))}
                  </ol>
                ) : <p className="muted">No losing bets in this range.</p>}
              </>
            )}
          </div>
        )}
      </div>
    </main>
  );
}

function Row({ r, i, max, b, prize, loser }: { r: BoardRow; i: number; max: number; b: BetBoard; prize: boolean; loser: boolean }) {
  const pct = Math.max(r.net ? 2 : 0, Math.round((Math.abs(r.net) / max) * 50));
  const cls = r.net > 0.005 ? "pos" : r.net < -0.005 ? "neg" : "";
  return (
    <li className={!loser && i < 3 ? `lb-top lb-top${i + 1}` : undefined}>
      <span className="lb-rank">{i + 1}</span>
      <div className="lb-who">
        <strong>{r.name}</strong>
        <span className="small muted">{r.team ? `${r.team} · ` : ""}{r.won}-{r.lost}{r.push ? `-${r.push}` : ""} · {r.bets} bet{r.bets === 1 ? "" : "s"}{r.staked ? ` · ${Math.round((r.net / r.staked) * 100)}% ROI` : ""}</span>
      </div>
      <div className="lb-bar" aria-hidden>
        <span className={cls} style={r.net >= 0 ? { left: "50%", width: `${pct}%` } : { right: "50%", width: `${pct}%` }} />
      </div>
      <span className={`lb-net ${cls}`}>{fmtAmt(r.net, b.currency)}</span>
      {prize && <span className="lb-prize">{r.prize ? `🏆 ${Math.round(r.prize).toLocaleString("en-US")}` : "–"}</span>}
    </li>
  );
}
