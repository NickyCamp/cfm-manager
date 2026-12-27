import type { Metadata } from "next";
import Link from "next/link";
import { headers } from "next/headers";
import { getLeagueData } from "@/lib/league/load";
import { playoffPicture, PLAYOFF_ROUNDS, recText, REG_WEEKS, tieNote } from "@/lib/league/playoffs";
import { NoData, TeamBadge } from "@/components/league/bits";
import type { Team } from "@/lib/league/types";
import { MARK_LEGEND, PoTeam, SeedTable } from "@/components/league/playoffs/SeedTable";
import { PlayoffTabs } from "@/components/league/playoffs/PlayoffTabs";
import { Calculator } from "@/components/league/playoffs/Calculator";
import { scenarioData } from "@/lib/league/scenarioData";
import { bracket } from "@/lib/league/scenarioBracket";
import { decodeScenario, regularDone, scenarioImagePath, scenarioVersion, seasonOver, type ScData } from "@/lib/league/scenario";

type Props = { params: Promise<{ slug: string }>; searchParams: Promise<{ s?: string | string[] }> };

/** A scenario link (?s=…) previews as its own picture when pasted into Discord. */
export async function generateMetadata({ params, searchParams }: Props): Promise<Metadata> {
  const plain: Metadata = { title: "Playoff picture" };
  try {
    const [{ slug }, { s }] = await Promise.all([params, searchParams]);
    if (typeof s !== "string" || !s) return plain;
    const d = await getLeagueData(slug);
    if (!d || !decodeScenario(scenarioData(d, slug), s).ok) return plain;
    const h = await headers();
    const host = h.get("x-forwarded-host") ?? h.get("host");
    if (!host) return plain;
    const image = `${h.get("x-forwarded-proto") ?? "https"}://${host}${scenarioImagePath(slug, s, scenarioVersion(d))}`;
    const title = `${slug.toUpperCase()} playoff scenario`;
    const description = "Seeds and bracket with these picks. Open the link to change them.";
    return {
      title: "Playoff scenario", description,
      openGraph: { title, description, images: [{ url: image }] },
      twitter: { card: "summary_large_image", title, description, images: [image] },
    };
  } catch (e) {
    console.error("playoff scenario preview", (e as Error).message);
    return plain;
  }
}

export default async function Playoffs({ params, searchParams }: Props) {
  const { slug } = await params;
  const { s } = await searchParams;
  const code = typeof s === "string" ? s : "";
  const d = await getLeagueData(slug);
  if (!d) return <NoData />;
  const pic = playoffPicture(d);
  const realPO = d.games.filter((g) => g.stage === 1 && g.week >= REG_WEEKS && g.home && g.away);
  const teams = new Map(d.teams.map((t) => [t.id, t]));
  const confs = Object.keys(pic.conf);
  // the calculator is an extra: if it can't be set up, the page is the real picture alone
  let calc: ScData | null = null, calcFailed = false;
  try {
    const data = scenarioData(d, slug);
    // gone once the Super Bowl is played; after the regular season it's only the bracket, so it needs one
    if (data.games.length && !seasonOver(data) && (!regularDone(data) || bracket(data, pic))) calc = data;
  } catch (e) {
    calcFailed = true;
    console.error("playoff calculator data", slug, e);
  }

  const picture = (
      <>
        <p className="muted" style={{ maxWidth: "70ch" }}>
          {pic.regularSeasonDone ? "Final regular-season standings." : pic.throughWeek ? `If the season ended today, through Week ${pic.throughWeek}.` : "No regular-season games played yet."}{" "}
          Seeds and ties follow the NFL&apos;s tiebreaking procedures; the note under a team says which tiebreaker decided it.
        </p>

        <div className="po-confs">
          {confs.map((cf) => <SeedTable key={cf} slug={slug} conf={cf} seeds={pic.conf[cf]} />)}
        </div>
        <p className="hint">{MARK_LEGEND} The marks are conservative: they only appear once no remaining results could change them.</p>

        <h3 className="po-h">Bracket</h3>
        <div className="po-bracket">
          {realPO.length > 0
            ? PLAYOFF_ROUNDS.map(([wk, label]) => {
              const gs = realPO.filter((g) => g.week === wk);
              if (!gs.length) return null;
              return (
                <div className="panel po-round" key={wk}>
                  <h4>{label}</h4>
                  {gs.map((g) => <Matchup key={g.id} slug={slug} away={teams.get(g.away)} home={teams.get(g.home)} scores={g.final ? [g.as, g.hs] : null} gameId={g.id} />)}
                </div>
              );
            })
            : confs.map((cf) => {
              const s = pic.conf[cf];
              if (s.length < 7) return null;
              return (
                <div className="panel po-round" key={cf}>
                  <h4>{cf} Wild Card round <span className="muted small">projected</span></h4>
                  <p className="small muted">Bye: #1 {s[0].c.name}</p>
                  {[[1, 6], [2, 5], [3, 4]].map(([h, a]) => <Matchup key={h} slug={slug} away={s[a].c.team} home={s[h].c.team} seeds={[a + 1, h + 1]} />)}
                </div>
              );
            })}
        </div>

        <h3 className="po-h">Division races</h3>
        <div className="po-divs">
          {[...pic.divRows.entries()].map(([div, rows]) => {
            const lead = rows[0].c;
            return (
              <div className="panel" key={div}>
                <h4>{div}</h4>
                <ul className="po-div">
                  {rows.map((r, i) => {
                    const c = r.c, gb = (lead.w - c.w + (c.l - lead.l)) / 2, note = tieNote(r);
                    return (
                      <li key={c.id}>
                        <div><PoTeam slug={slug} c={c} />{note && <div className="po-note">{note}</div>}</div>
                        <span className="num">{recText(c.w, c.l, c.t)}{i > 0 && <span className="muted small"> {gb ? `${gb} GB` : "tied"}</span>}</span>
                      </li>
                    );
                  })}
                </ul>
              </div>
            );
          })}
        </div>
        <p className="hint">
          Tiebreakers follow <a href="https://www.nfl.com/standings/tie-breaking-procedures" target="_blank" rel="noopener noreferrer">the NFL&apos;s procedures</a> in order: head-to-head, division, common games, conference, strength of victory, strength of schedule, points rankings, net points, net touchdowns.
          Two stand-ins: net touchdowns come from the box scores (return touchdowns aren&apos;t in EA&apos;s data), and a coin toss is replaced by alphabetical order.
          Madden&apos;s own seeds can differ when its tiebreakers do.
        </p>
      </>
  );

  return (
    <main className="page league-page">
      <div className="wrap">
        <h2>Playoff picture</h2>
        {code && !calc && <p className="notice">{calcFailed ? "The calculator couldn't be set up, so this is the real picture." : "This scenario link has nothing left to pick, so this is the real picture."}</p>}
        {calc
          ? <PlayoffTabs startOn={code ? "calc" : "picture"} label={regularDone(calc) ? "Pick the bracket" : "Calculator"} picture={picture}><Calculator slug={slug} data={calc} code={code} version={scenarioVersion(d)} /></PlayoffTabs>
          : picture}
      </div>
    </main>
  );
}

function Matchup({ slug, away, home, seeds, scores, gameId }: { slug: string; away?: Team; home?: Team; seeds?: [number, number]; scores?: [number, number] | null; gameId?: number }) {
  const row = (t: Team | undefined, seed: number | undefined, sc: number | undefined) => (
    <div className="po-team">
      <span className="team-link">{seed != null && <span className="muted small po-seed">#{seed}</span>}<TeamBadge team={t} size={20} />{t ? `${t.city} ${t.name}` : "TBD"}</span>
      <span className="strong">{sc ?? ""}</span>
    </div>
  );
  const body = <>{row(away, seeds?.[0], scores?.[0])}{row(home, seeds?.[1], scores?.[1])}</>;
  return scores && gameId ? <Link className="po-match" href={`/l/${slug}/games/${gameId}`}>{body}</Link> : <div className="po-match">{body}</div>;
}
