import type { Metadata } from "next";
import Link from "next/link";
import { getLeagueData } from "@/lib/league/load";
import { NoData, TeamBadge } from "@/components/league/bits";
import { NO_PICK_TRADES } from "@/lib/league/pickLedgerLoad";
import { loadDraftPicks } from "@/lib/draft/holdingsLoad";
import { PickChips } from "@/components/league/PickChips";

export const metadata: Metadata = { title: "Draft" };
type Props = { params: Promise<{ slug: string }>; searchParams: Promise<{ team?: string; year?: string }> };

/** Each team and the picks it holds. The checks and pick-trade fixes are on the admin panel's Draft tab. */
export default async function Draft({ params, searchParams }: Props) {
  const { slug } = await params;
  const sp = await searchParams;
  const d = await getLeagueData(slug);
  if (!d) return <NoData />;
  const picks = await loadDraftPicks(slug, d);
  const { years, next } = picks;
  const year = years.find((y) => y === Number(sp.year)) ?? next;
  const held = picks.held(year);
  const focus = sp.team ? d.teams.find((t) => t.abbr.toLowerCase() === sp.team!.toLowerCase()) : undefined;
  const teams = focus ? [focus] : [...d.teams].sort((a, b) => a.abbr.localeCompare(b.abbr));
  const href = (y: number, team = focus) => {
    const q = new URLSearchParams({ ...(y !== next ? { year: String(y) } : {}), ...(team ? { team: team.abbr.toLowerCase() } : {}) }).toString();
    return `/l/${slug}/draft${q ? `?${q}` : ""}`;
  };

  return (
    <main className="page league-page">
      <div className="wrap">
        <h2>{year} Draft</h2>
        {(years.length > 1 || focus) && (
          <nav className="week-chips" aria-label="Draft year">
            {years.map((y) => <Link key={y} href={href(y)} aria-current={y === year ? "page" : undefined}>{y}</Link>)}
            {focus && <Link href={href(year, undefined)}>All teams</Link>}
          </nav>
        )}
        {held && picks.note(year) && <p className="muted small">{picks.note(year)}</p>}
        {!held ? <p className="muted" role="status">{NO_PICK_TRADES} right now. Try again in a minute.</p> : (
          <section className="panel tbl-wrap">
            <table className="tbl draft-holdings">
              <thead><tr><th>Team</th><th>Picks</th></tr></thead>
              <tbody>
                {teams.map((t) => (
                  <tr key={t.id}>
                    <td><Link className="team-link" href={`/l/${slug}/teams/${t.abbr.toLowerCase()}?tab=draft`}><TeamBadge team={t} size={22} /><span>{t.abbr}</span></Link></td>
                    <td><PickChips team={t.id} picks={held.get(t.id)!} /></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </section>
        )}
      </div>
    </main>
  );
}
