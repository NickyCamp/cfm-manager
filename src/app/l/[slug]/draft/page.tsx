import type { Metadata } from "next";
import Link from "next/link";
import { getLeagueData } from "@/lib/league/load";
import { NoData, TeamBadge } from "@/components/league/bits";
import { NO_PICK_TRADES } from "@/lib/league/pickLedgerLoad";
import { loadDraftPicks } from "@/lib/draft/holdingsLoad";
import { PickChips } from "@/components/league/PickChips";
import { DraftBoard, DraftNight } from "@/components/league/DraftSheet";
import { draftNight, draftSheet, movedSince, sheetHoldings } from "@/lib/draft/sheet";
import { settingsOf } from "@/lib/draft/state";

export const metadata: Metadata = { title: "Draft" };
type Props = { params: Promise<{ slug: string }>; searchParams: Promise<{ team?: string; year?: string }> };

/** Draft night, the board (what the draft channels show) and each team's picks. The checks and pick-trade fixes are on the
 *  admin panel's Draft tab. */
export default async function Draft({ params, searchParams }: Props) {
  const { slug } = await params;
  const sp = await searchParams;
  const d = await getLeagueData(slug);
  if (!d) return <NoData />;
  const picks = await loadDraftPicks(slug, d);
  const { state, ledger } = picks;
  const night = draftNight(d, state, picks.next, Date.now());
  // a finished draft can be behind the tracker's first one
  const years = [...new Set([...picks.years, night.year])].sort((a, b) => a - b);
  const year = years.find((y) => y === Number(sp.year)) ?? night.year;
  const main = year === night.year;
  const sheet = main ? draftSheet(d, { year, ledger, state, cls: night.cls }) : null;
  // under a drafted board the list is the board's own, so the two agree
  const held = sheet?.drafted ? sheetHoldings(d, sheet) : picks.held(year);
  const note = held && !sheet?.drafted ? picks.note(year) : "";
  const times = state ? settingsOf(state).times : null;
  const focus = sp.team ? d.teams.find((t) => t.abbr.toLowerCase() === sp.team!.toLowerCase()) : undefined;
  const teams = focus ? [focus] : [...d.teams].sort((a, b) => a.abbr.localeCompare(b.abbr));
  const href = (y: number, team = focus) => {
    const q = new URLSearchParams({ ...(y !== night.year ? { year: String(y) } : {}), ...(team ? { team: team.abbr.toLowerCase() } : {}) }).toString();
    return `/l/${slug}/draft${q ? `?${q}` : ""}`;
  };

  const boardNotes = !sheet ? [] : sheet.drafted
    ? ["The draft is in: each pick shows who was taken, with Madden's pick number."]
    : [
      !state ? "Couldn't check for a saved order: this one comes from the standings and logged trades."
        : sheet.saved ? "Order checked by the admins." : "Not checked yet: an estimate from the standings and logged trades.",
      note,
      held && movedSince(sheet, held) ? "Picks have been traded since this order was checked. Teams and their picks, below, has who holds them now." : "",
    ].filter(Boolean);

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
        {main && <DraftNight phase={night.phase} at={state?.at ?? null} times={times} />}
        {main && (sheet ? <DraftBoard slug={slug} sheet={sheet} notes={boardNotes} times={times} teams={new Map(d.teams.map((t) => [t.id, t]))} focus={focus} />
          // with no tracker the list below says so
          : held && <section className="panel"><h3>Draft board</h3><p className="muted">The {year} pick order isn&apos;t known yet. It comes from the {year - 1} standings.</p></section>)}
        <h3>Teams and their picks</h3>
        {!sheet && note && <p className="muted small">{note}</p>}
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
