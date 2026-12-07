import type { Metadata } from "next";
import Link from "next/link";
import { getPowerRankings } from "@/lib/league/power-load";
import { CURRENT_SHARE, MARGIN_CAP, ROSTER_SHARE, SIM_WEIGHT, TIERS, lineColor, type PowerRow } from "@/lib/league/power";
import { NoData, TeamBadge } from "@/components/league/bits";

export const metadata: Metadata = { title: "Power Rankings" };
type Props = { params: Promise<{ slug: string }>; searchParams: Promise<{ team?: string }> };

const pct = (x: number) => `${Math.round(x * 100)}%`;
const sign = (x: number, digits = 1) => `${x > 0 ? "+" : x < 0 ? "−" : ""}${Math.abs(x).toFixed(digits)}`;
const ord = (n: number) => {
  const t = n % 100, o = n % 10;
  return `${n}${t >= 11 && t <= 13 ? "th" : o === 1 ? "st" : o === 2 ? "nd" : o === 3 ? "rd" : "th"}`;
};
const rec = (w: number, l: number, t: number) => `${w}-${l}${t ? `-${t}` : ""}`;

function Move({ r }: { r: PowerRow }) {
  if (r.prev == null) return <span className="pr-move muted">–</span>;
  const d = r.prev - r.rank;
  if (!d) return <span className="pr-move muted" title="No change">–</span>;
  return <span className={`pr-move ${d > 0 ? "up" : "down"}`} title={`Was ${r.prev}`}>{d > 0 ? "▲" : "▼"}{Math.abs(d)}</span>;
}

/** Rank by week: 1 at the top, 32 at the bottom. */
function Trend({ r, teams }: { r: PowerRow; teams: number }) {
  const pts = r.trend;
  if (pts.length < 2) return <span className="pr-trend muted small">—</span>;
  const W = 120, H = 34, pad = 3;
  const x = (i: number) => pad + (i * (W - 2 * pad)) / (pts.length - 1);
  const y = (rank: number) => pad + ((rank - 1) * (H - 2 * pad)) / Math.max(1, teams - 1);
  const d = pts.map((p, i) => `${i ? "L" : "M"}${x(i).toFixed(1)},${y(p.rank).toFixed(1)}`).join(" ");
  const last = pts.at(-1)!;
  return (
    <svg className="pr-trend" viewBox={`0 0 ${W} ${H}`} width={W} height={H} role="img" aria-label={`Rank by week: ${pts.map((p) => `${p.label} ${p.rank}`).join(", ")}`}>
      <line x1={pad} x2={W - pad} y1={y(Math.ceil(teams / 2))} y2={y(Math.ceil(teams / 2))} className="mid" />
      <path d={d} style={{ stroke: lineColor(r.team) }} />
      <circle cx={x(pts.length - 1)} cy={y(last.rank)} r={3} style={{ fill: lineColor(r.team) }} />
    </svg>
  );
}

function Part({ label, rank, z, title }: { label: string; rank: number; z: number; title: string }) {
  const w = Math.max(4, Math.min(100, 50 + z * 22));
  return (
    <div className="pr-part" title={title}>
      <span className="pr-part-label">{label}</span>
      <span className="pr-part-bar"><span style={{ width: `${w}%` }} className={z >= 0 ? "pos" : "neg"} /></span>
      <span className="pr-part-rank">{rank ? ord(rank) : "—"}</span>
    </div>
  );
}

export default async function PowerRankingsPage({ params, searchParams }: Props) {
  const { slug } = await params;
  const { team: teamQ = "" } = await searchParams;
  const pr = await getPowerRankings(slug);
  if (!pr) return <NoData />;
  const n = pr.rows.length;
  const hy = pr.historyYears;
  // ?team=sea (Nick, 2026-12-07): one team's power ranking instead of the whole list.
  const one = teamQ ? pr.rows.find((r) => r.team.abbr.toLowerCase() === teamQ.toLowerCase()) : undefined;
  const shown = one ? [one] : pr.rows;
  const histSpan = hy.length ? (hy.length === 1 ? `${hy[0]}` : `${hy.at(-1)}–${hy[0]}`) : "";

  return (
    <main className="page league-page power-page">
      <div className="wrap">
        <div className="pr-head">
          <div>
            <h2>Power Rankings</h2>
            <p className="muted">{pr.year} · {pr.asOf}{pr.gamesPlayed > 0 ? ` · ${pr.gamesPlayed.toFixed(pr.gamesPlayed % 1 ? 1 : 0)} games a team` : ""}{pr.simmedGames ? ` · ${pr.simmedGames} simmed (count ${pct(SIM_WEIGHT)})` : ""}</p>
          </div>
          <div className="pr-weights" aria-label="What goes into this week's rankings">
            <div className="pr-weight-bar">
              {pr.weights.current > 0 && <span className="w-cur" style={{ width: pct(pr.weights.current) }} />}
              {pr.weights.history > 0 && <span className="w-hist" style={{ width: pct(pr.weights.history) }} />}
              <span className="w-ros" style={{ width: pct(pr.weights.roster) }} />
            </div>
            <div className="pr-weight-key small">
              {pr.weights.current > 0 && <span><i className="w-cur" />This season {pct(pr.weights.current)}</span>}
              {pr.weights.history > 0 && <span><i className="w-hist" />History {pct(pr.weights.history)} ({histSpan})</span>}
              <span><i className="w-ros" />Roster {pct(pr.weights.roster)}</span>
            </div>
          </div>
        </div>

        <form className="pr-pick" method="get" action={`/l/${slug}/power`}>
          <label htmlFor="pr-team" className="muted small">Show</label>
          <select id="pr-team" name="team" defaultValue={one ? one.team.abbr.toLowerCase() : ""}>
            <option value="">All teams</option>
            {[...pr.rows].sort((a, b) => `${a.team.city} ${a.team.name}`.localeCompare(`${b.team.city} ${b.team.name}`)).map((r) => (
              <option key={r.team.id} value={r.team.abbr.toLowerCase()}>{r.team.city} {r.team.name} (#{r.rank})</option>
            ))}
          </select>
          <button type="submit" className="btn btn-primary">Go</button>
          {one && <Link href={`/l/${slug}/power`} className="small">Back to all teams</Link>}
        </form>
        {teamQ && !one && <p className="muted">No team &ldquo;{teamQ}&rdquo;. Showing every team.</p>}

        <ol className="pr-list">
          {shown.map((r, i) => {
            const s = r.current.season;
            const newTier = i === 0 || shown[i - 1].tier !== r.tier;
            const parts = (
              <>
                <Part label="Season" rank={r.current.season ? r.current.rank : 0} z={r.current.z} title="This season's play: schedule-adjusted margin, record, points, yards, turnovers and form" />
                <Part label="History" rank={pr.historyYears.length ? r.history.rank : 0} z={r.history.z} title="Earlier league seasons, newest counting most" />
                <Part label="Roster" rank={r.roster.rank} z={r.roster.z} title={`Team overall ${r.roster.ovr}`} />
              </>
            );
            return (
              <li key={r.team.id} className="pr-item">
                {newTier && <div className="pr-tier">{r.tier}</div>}
                <details className="pr-row" open={Boolean(one)} style={{ ["--tc" as string]: r.team.primary }}>
                  <summary>
                    <span className={`pr-rank${r.rank <= 3 ? ` medal-${r.rank}` : ""}`}>{r.rank}</span>
                    <Move r={r} />
                    <span className="pr-team">
                      <TeamBadge team={r.team} size={36} />
                      <span className="pr-team-text">
                        <span className="pr-team-name">{r.team.city} {r.team.name}</span>
                        <span className="muted small">
                          {s ? rec(s.w, s.l, s.t) : "0-0"}{r.team.user ? ` · ${r.team.user}` : " · CPU"}{r.note ? <> · <span className="pr-note">{r.note}</span></> : null}
                        </span>
                      </span>
                    </span>
                    <span className="pr-parts">{parts}</span>
                    <Trend r={r} teams={n} />
                    <span className="pr-score" title="Power score: 50 is league average">{r.score}</span>
                  </summary>
                  <div className="pr-detail">
                    <div className="pr-parts-m">{parts}</div>
                    <div>
                      <h4>{pr.year} so far</h4>
                      {s ? (
                        <dl className="pr-stats">
                          <div><dt>Record</dt><dd>{rec(s.w, s.l, s.t)}{s.pw + s.pl ? ` (${s.pw}-${s.pl} playoffs)` : ""}</dd></div>
                          <div><dt>Simmed games</dt><dd>{s.sims ? `${s.sims} (count ${pct(SIM_WEIGHT)})` : "None"}</dd></div>
                          <div><dt>Points</dt><dd>{s.pf}–{s.pa} ({sign((s.pf - s.pa) / s.gp)}/g)</dd></div>
                          <div><dt>Adj. margin (SRS)</dt><dd>{sign(s.srs)}</dd></div>
                          <div><dt>Schedule (SOS)</dt><dd>{sign(s.sos)}</dd></div>
                          {s.yds != null && <div><dt>Yards diff / g</dt><dd>{sign(s.yds, 0)}</dd></div>}
                          {s.to != null && <div><dt>Turnovers / g</dt><dd>{sign(s.to, 2)}</dd></div>}
                          <div><dt>Last 4 (adj.)</dt><dd>{sign(s.form)}</dd></div>
                          <div><dt>Roster OVR</dt><dd>{r.roster.ovr}</dd></div>
                        </dl>
                      ) : <p className="muted small">No games yet. Roster overall {r.roster.ovr}.</p>}
                    </div>
                    <div>
                      <h4>History{r.history.titles ? ` · ${r.history.titles} title${r.history.titles > 1 ? "s" : ""}` : ""}</h4>
                      {r.history.seasons.length ? (
                        <ul className="pr-hist">
                          {r.history.seasons.map((h) => (
                            <li key={h.year} className={h.champ ? "champ" : undefined}>
                              <span className="yr">{h.year}</span>
                              <span>{rec(h.w, h.l, h.t)}</span>
                              <span className="muted">{h.champ ? "🏆 Won Super Bowl" : h.finish}</span>
                              <span className="muted small">{ord(h.rank)} · {pct(h.weight * (1 - CURRENT_SHARE))} of seasons</span>
                            </li>
                          ))}
                        </ul>
                      ) : <p className="muted small">{r.history.owner ? "No earlier seasons with this user yet." : "No earlier seasons saved for this league yet."}</p>}
                      {r.history.owner && <p className="muted small">{r.history.owner}.</p>}
                      <p className="small"><Link href={`/l/${slug}/teams/${r.team.abbr.toLowerCase()}`}>Team page →</Link></p>
                    </div>
                  </div>
                </details>
              </li>
            );
          })}
        </ol>

        <section className="panel pr-how">
          <h3>How it works</h3>
          <ul>
            <li><strong>This season:</strong> schedule-adjusted point margin (SRS: margin plus the strength of everyone you played; blowouts count up to {MARGIN_CAP}), win %, points-based expected win %, yards per game differential, turnover margin and the last 4 games, plus credit for every playoff win. Regular season and playoffs, every game Madden has a final for.</li>
            <li><strong>Simmed games</strong> (EA sims and admin forces) count {pct(SIM_WEIGHT)} as much as played games in every stat and in playoff credit, so a sim doesn&apos;t make a user look much better or worse. Records still show every game. Past seasons are treated the same way.</li>
            <li><strong>History:</strong> every earlier season the team&apos;s <em>current user</em> ran it (a new user doesn&apos;t inherit the old user&apos;s seasons or titles; CPU teams have none), rated the same way, with playoff runs and Super Bowl titles on top. A season under another user counts as league average.</li>
            <li><strong>Roster:</strong> Madden&apos;s team overall, {pct(ROSTER_SHARE)} of the ranking.</li>
            <li><strong>How the seasons split:</strong> the seasons make up {pct(1 - ROSTER_SHARE)} of the ranking. This season is {pct(CURRENT_SHARE)} of that and the earlier seasons split the other {pct(1 - CURRENT_SHARE)} evenly (two earlier seasons: 25% each; three: about 17% each). Before Week 1 the earlier seasons are all of it; with no earlier seasons, this season is. The trend line is each week&apos;s rank (top = 1st).</li>
            <li>Tiers by power score: {TIERS.map(([min, label]) => (Number.isFinite(min) ? `${label} ${Math.round(50 + 16 * min)}+` : label)).join(" · ")}. 50 is league average.</li>
          </ul>
        </section>
      </div>
    </main>
  );
}
