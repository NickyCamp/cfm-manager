import type { Metadata } from "next";
import Link from "next/link";
import { getLeagueData, getLeagueRow } from "@/lib/league/load";
import { gamesForWeek, indexes, leaders, record, streakText } from "@/lib/league/derive";
import { capUnknown, money } from "@/lib/league/format";
import { GameCard, NoData, PlayerLink, TeamBadge } from "@/components/league/bits";
import { getMyTeam } from "@/lib/league/myTeam";
import { currentUser, supabaseUser } from "@/lib/supabase/server";
import { isCommissioner } from "@/lib/marketStore";
import { discordOf, leagueBySlug } from "@/lib/discord/links";
import { BOT_INVITE_URL } from "@/lib/discord/invite";
import { Ticker } from "@/components/league/Ticker";

type Props = { params: Promise<{ slug: string }>; searchParams: Promise<{ new?: string; joined?: string }> };

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const { slug } = await params;
  return { title: (await getLeagueRow(slug))?.name || "League" };
}

export default async function LeagueHome({ params, searchParams }: Props) {
  const { slug } = await params;
  const { new: isNew, joined } = await searchParams;
  const [row, d, mine] = await Promise.all([getLeagueRow(slug), getLeagueData(slug), getMyTeam(slug).catch(() => null)]);

  const notices = (
    <>
      {isNew && <div className="notice ok">League added. The first sync pulls every roster and week from EA; pages fill in when it finishes.</div>}
      {joined && <div className="notice ok">You joined this league.</div>}
      {row?.last_sync_status === "failed" && <FailedNotice leagueId={row.id} slug={slug} />}
    </>
  );
  if (!d) return (<>{notices && <div className="wrap" style={{ paddingTop: 20 }}>{notices}</div>}<NoData syncing={Boolean(isNew) || row?.last_sync_status === "pending"} /></>);

  // Commissioner's next steps until the league is linked to a Discord server (onboarding, 2026-12-09).
  const setup = await (async () => {
    if (!row || row.id === "local") return false;
    const user = await currentUser().catch(() => null);
    if (!user || !(await isCommissioner(row.id, user.id).catch(() => false))) return false;
    const lg = await leagueBySlug(slug).catch(() => null);
    return Boolean(lg && !discordOf(lg));
  })();

  const { teams, players } = indexes(d);
  const isMine = (g: { home: number; away: number }) => Boolean(mine) && (g.home === mine!.id || g.away === mine!.id);
  // The visitor's own game first (signed in and running a team), then the rest in schedule order.
  const thisWeek = gamesForWeek(d, d.season.stage, d.season.week).filter((g) => g.home || g.away)
    .sort((a, b) => Number(isMine(b)) - Number(isMine(a)));
  const best = [...d.teams].sort((a, b) => b.rec.pct - a.rec.pct || (b.rec.pf - b.rec.pa) - (a.rec.pf - a.rec.pa)).slice(0, 6);
  const capRoom = d.teams.filter((t) => !capUnknown(t.cap)).sort((a, b) => b.cap.available - a.cap.available);
  const lead = leaders(d, 1).filter((c) => ["py", "ry", "rcy", "sk", "int"].includes(c.key));

  return (
    <main className="page league-page">
      <div className="wrap">
        {notices}
        {setup && (
          <section className="panel setup-card" aria-labelledby="setup-h">
            <h2 id="setup-h">Finish setting up {row?.name || "your league"}</h2>
            <p className="muted">Only you see this, as the commissioner. It goes away once the league is linked to Discord.</p>
            <ol className="setup-steps">
              <li><strong>Share the league.</strong> Send members this page&apos;s link; they sign in with their EA account and join. <code>/l/{slug}</code></li>
              <li><strong>Add the bot to your Discord.</strong> Someone with Manage Server opens the <a href={BOT_INVITE_URL} target="_blank" rel="noreferrer">invite</a> and picks the server.</li>
              <li><strong>Link it.</strong> In Discord, make a role named <code>admin</code> for your league admins, then run <code>/link league:{slug}</code>. Every Discord command, plus game channels, Markets and trade votes, then works for this league.</li>
            </ol>
          </section>
        )}
        <Ticker d={d} slug={slug} teams={teams} />
        <section>
          <div className="section-head">
            <h2>{d.season.title}</h2>
            <Link href={`/l/${slug}/scores`}>All scores</Link>
          </div>
          {thisWeek.length ? (
            <div className="game-grid">{thisWeek.map((g) => isMine(g)
              ? <div key={g.id} className="my-game"><span className="my-game-label">Your game</span><GameCard slug={slug} game={g} teams={teams} /></div>
              : <GameCard key={g.id} slug={slug} game={g} teams={teams} />)}</div>
          ) : (
            <p className="muted">No games this week.</p>
          )}
        </section>

        <div className="split">
          <section className="panel">
            <div className="section-head"><h3>Best records</h3><Link href={`/l/${slug}/standings`}>Standings</Link></div>
            <table className="tbl compact">
              <tbody>
                {best.map((t) => (
                  <tr key={t.id}>
                    <td><Link className="team-link" href={`/l/${slug}/teams/${t.abbr.toLowerCase()}`}><TeamBadge team={t} size={22} />{t.city} {t.name}</Link></td>
                    <td className="num">{record(t)}</td>
                    <td className="num muted">{streakText(t.rec.streak)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </section>

          <section className="panel">
            <div className="section-head"><h3>Cap space</h3><Link href={`/l/${slug}/cap`}>All teams</Link></div>
            <table className="tbl compact">
              <tbody>
                {[...capRoom.slice(0, 3), ...capRoom.slice(-3)].map((t, i) => (
                  <tr key={t.id} className={i === 3 ? "gap-above" : ""}>
                    <td><Link className="team-link" href={`/l/${slug}/teams/${t.abbr.toLowerCase()}?tab=cap`}><TeamBadge team={t} size={22} />{t.city} {t.name}</Link></td>
                    <td className={`num ${t.cap.available < 0 ? "neg" : ""}`}>{money(t.cap.available)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            <p className="hint">The three teams with the most room, then the three with the least.</p>
          </section>

          <section className="panel">
            <div className="section-head"><h3>Leaders</h3><Link href={`/l/${slug}/leaders`}>All leaders</Link></div>
            {lead.every((c) => !c.rows.length) ? <p className="muted">No regular-season stats yet.</p> : <table className="tbl compact">
              <tbody>
                {lead.map((c) => c.rows[0] && (
                  <tr key={c.key}>
                    <td className="muted">{c.label}</td>
                    <td><PlayerLink slug={slug} player={c.rows[0].player} /> <span className="muted">{teams.get(c.rows[0].team)?.abbr}</span></td>
                    <td className="num">{c.rows[0].value}</td>
                  </tr>
                ))}
              </tbody>
            </table>}
          </section>
        </div>
        <p className="hint">Updated from EA {new Date(d.pulledAt).toLocaleString("en-US", { dateStyle: "medium", timeStyle: "short", timeZone: "America/New_York" })} ET. {players.size.toLocaleString()} players.</p>
      </div>
    </main>
  );
}

async function FailedNotice({ leagueId, slug }: { leagueId: string; slug: string }) {
  const sb = await supabaseUser();
  const { data, error } = await sb.from("sync_runs").select("report").eq("league_id", leagueId).order("started_at", { ascending: false }).limit(1);
  if (error) console.error(`sync report ${slug}: ${error.message}`);
  const line = data?.[0]?.report?.split("\n").find((l: string) => l.includes("**"));
  return <div className="notice error">The last sync didn&apos;t finish. {line ? line.replace(/^[-\s]*/, "").replaceAll("**", "") : ""}</div>;
}
