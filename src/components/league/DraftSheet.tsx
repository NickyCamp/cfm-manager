// The public Draft tab's first two sections: draft night and the board (lib/draft/sheet.ts).
import Link from "next/link";
import { TeamBadge } from "./TeamBadge";
import { fullName } from "@/lib/league/derive";
import type { Team } from "@/lib/league/types";
import type { Night, Sheet } from "@/lib/draft/sheet";
import { clockText, whenET } from "@/lib/draft/state";

/** `at`, `times`: from the draft settings (`times` null: none saved). `unread`: the settings couldn't be read. */
export function DraftNight({ phase, at, times, unread }: { phase: Night["phase"]; at: string | null; times: number[] | null; unread: boolean }) {
  const finished = phase === "finished";
  return (
    <section className="panel">
      <h3>Draft night</h3>
      {unread ? <p className="muted" role="status">Couldn&apos;t read the draft date right now. Try again in a minute.</p> : (
        <>
          {/* a finished draft's date is cleared once /draftsync closes it off */}
          {(at || !finished) && <p className="draft-when">{at ? whenET(at) : "Date not set yet"}</p>}
          {finished && <p className="draft-when">The draft is finished.</p>}
          {phase === "started" && <p>The draft has started.</p>}
          {!times ? (finished ? null : <p className="muted">Pick clocks not set yet</p>) : (
            <>
              <p className="muted small">Time per pick</p>
              <dl className="draft-clocks">
                {times.map((s, i) => <div key={i}><dt>Round {i + 1}</dt><dd>{clockText(s)}</dd></div>)}
              </dl>
            </>
          )}
        </>
      )}
    </section>
  );
}

/** `focus`: the team the page is filtered to; its picks are marked and every round starts folded, the list being next. */
export function DraftBoard({ slug, sheet, notes, times, teams, focus }: {
  slug: string; sheet: Sheet; notes: string[]; times: number[] | null; teams: Map<number, Team>; focus?: Team;
}) {
  return (
    <section className="panel">
      <h3>Draft board</h3>
      {notes.map((n) => <p key={n} className="muted small">{n}</p>)}
      {sheet.rounds.map((picks, i) => (
        <details key={i} className="draft-round" open={i === 0 && !focus}>
          <summary>Round {i + 1}{times && <span className="muted small">{times[i] ? `${clockText(times[i])} per pick` : "Simmed"}</span>}</summary>
          <ol className="draft-board">
            {picks.map((p) => {
              const now = p.player && p.player.team !== p.owner.id ? (p.player.team ? `now on ${teams.get(p.player.team)?.abbr ?? "another team"}` : "now a free agent") : "";
              return (
                <li key={`${p.round}-${p.orig.id}`} className={focus?.id === p.owner.id ? "mine" : undefined}>
                  <span className="draft-no">{p.pick ?? "-"}</span>
                  <TeamBadge team={p.owner} size={24} />
                  <span className="draft-holder">
                    <b>{p.owner.abbr}</b>
                    {p.orig.id !== p.owner.id && <span className="muted small">via {p.orig.abbr}</span>}
                  </span>
                  {sheet.drafted && (
                    <span className="draft-taken">
                      {p.player ? (
                        <>
                          <Link href={`/l/${slug}/players/${p.player.id}`}>{fullName(p.player)}</Link>
                          <span className="muted small">{[p.player.pos, `${p.player.ovr} OVR`, now].filter(Boolean).join(" · ")}</span>
                        </>
                      ) : <span className="muted small">No player listed</span>}
                    </span>
                  )}
                </li>
              );
            })}
          </ol>
        </details>
      ))}
    </section>
  );
}
