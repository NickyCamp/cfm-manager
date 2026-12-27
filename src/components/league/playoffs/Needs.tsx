"use client";

// "What my team needs": pick a team and read what gets it in. Exact when few enough games are unpicked, else what was
// most common in the simulation.

import { useEffect, useMemo, useState } from "react";
import type { Picks, ScData } from "@/lib/league/scenario";
import type { Sim } from "@/lib/league/scenarioOdds";
import { canCheckAll, EXACT_GAMES, everyOutcome, exactNeed, GOALS, ownText, promises, resultText, simNeed, unpickedGames, type NeedRow } from "@/lib/league/scenarioNeeds";

type Check = ReturnType<typeof everyOutcome>;

/** Checks every combination a slice at a time; null check: not asked for. */
function useEveryOutcome(data: ScData, picks: Picks, team: number, wanted: boolean) {
  const [state, setState] = useState<{ check: Check; done: number; team: number; picks: Picks } | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (!wanted) return;
    let timer: ReturnType<typeof setTimeout>;
    const start = () => {
      try {
        const check = everyOutcome(data, picks, team);
        const slice = () => {
          try {
            const until = performance.now() + 16;
            do check.step(64); while (check.done < check.total && performance.now() < until);
            setState({ check, done: check.done, team, picks });
            if (check.done < check.total) timer = setTimeout(slice, 0);
          } catch (e) { console.error("playoff needs", e); setFailed(true); }
        };
        slice();
      } catch (e) { console.error("playoff needs", e); setFailed(true); }
    };
    timer = setTimeout(start, 150);
    return () => clearTimeout(timer);
  }, [data, picks, team, wanted]);
  // a result for other picks or another team is never shown
  return { state: state && state.team === team && state.picks === picks ? state : null, failed };
}

export function Needs({ data, picks, sim }: { data: ScData; picks: Picks; sim: Sim | null }) {
  const [team, setTeam] = useState(0);
  const exact = Boolean(team) && canCheckAll(data, picks, team);
  const { state, failed } = useEveryOutcome(data, picks, team, exact);
  const confs = [...new Set(data.teams.map((t) => t.conference))].sort();
  const left = unpickedGames(data, picks).length;
  return (
    <section aria-labelledby="pc-needs-h" id="pc-needs">
      <h3 className="po-h" id="pc-needs-h">What my team needs</h3>
      <label className="pc-team">
        <span className="small muted">Team</span>
        <select value={team} onChange={(e) => setTeam(Number(e.target.value))}>
          <option value={0}>Pick a team</option>
          {confs.map((cf) => (
            <optgroup key={cf} label={cf}>
              {data.teams.filter((t) => t.conference === cf).sort((a, b) => a.name.localeCompare(b.name)).map((t) => <option key={t.id} value={t.id}>{t.city} {t.name}</option>)}
            </optgroup>
          ))}
        </select>
      </label>
      {!team ? null : exact ? (
        failed ? <p className="notice">This couldn&apos;t be worked out here. The rest of the calculator isn&apos;t affected.</p>
          : !state || state.done < state.check.total ? <p className="muted small" aria-live="polite">Checking every outcome… {state ? Math.round((state.done / state.check.total) * 100) : 0}%</p>
          : <Exact data={data} team={team} check={state.check} weeks={new Set(state.check.games.map((g) => g.w)).size > 1} />
      ) : sim ? <Likely data={data} picks={picks} team={team} sim={sim} /> : <p className="muted small">Simulating…</p>}
      {team > 0 && !exact && left > EXACT_GAMES && (
        <p className="hint">Exact answers appear once {EXACT_GAMES} or fewer games are unpicked ({left} are now). Pick more games to get there.</p>
      )}
    </section>
  );
}

function Exact({ data, team, check, weeks }: { data: ScData; team: number; check: Check; weeks: boolean }) {
  const goals = useMemo(() => GOALS.map((g) => ({ ...g, need: exactNeed(check, team, g.bit) })), [check, team]);
  const help = (row: NeedRow) => {
    if (row.help === "none needed") return "clinches, no other help needed.";
    if (row.help === "no help is enough") return "not enough, whatever else happens.";
    if (row.help === "many results") return "needs several other results to go its way.";
    return `clinches if ${row.help.map((set) => set.map((r) => resultText(data, r, weeks)).join(" and ")).join(", or if ")}${row.more ? " (other combinations also work)" : ""}.`;
  };
  return (
    <>
      <p className="muted small">
        {check.games.length ? `Every win or loss combination of the ${check.games.length} unpicked ${check.games.length === 1 ? "game" : "games"} was checked. Ties aren't counted here.` : "Every game is picked."}
      </p>
      <div className="pc-goals">
        {goals.map(({ goal, title, need }) => (
          <div className="panel" key={goal}>
            <h4>{title}</h4>
            {need.status === "clinched" ? <p>In, whatever happens.</p>
              : need.status === "out" ? <p className="muted">Can&apos;t happen.</p>
              : (
                <ul>
                  {need.rows.map((row, i) => {
                    const own = ownText(data, team, row, need.ownGames), text = help(row);
                    return own ? <li key={i}><strong>{own}</strong>: {text}</li> : <li key={i}>{text[0].toUpperCase() + text.slice(1)}</li>;
                  })}
                </ul>
              )}
          </div>
        ))}
      </div>
    </>
  );
}

const share = (p: number) => (p > 0.995 ? "every time" : p < 0.005 ? "never" : `${Math.round(p * 100)}% of the time`);

function Likely({ data, picks, team, sim }: { data: ScData; picks: Picks; team: number; sim: Sim }) {
  const sure = useMemo(() => promises(data, picks, team), [data, picks, team]);
  const goals = useMemo(() => GOALS.map((g) => ({ ...g, likely: simNeed(sim, team, g.bit) })), [sim, team]);
  return (
    <>
      <p className="muted small">What was most common across {sim.done.toLocaleString("en-US")} simulations, not a guarantee. Only lines marked certain follow from the records.</p>
      <div className="pc-goals">
        {goals.map(({ goal, title, mark, likely }) => {
          const clinched = mark.includes(sure.current), out = sure.current === "e";
          // wins that always or never did it are folded together
          const rows = likely.byWins.filter((r) => r.seasons >= 10);
          const always = rows.findIndex((r) => r.rate <= 0.995), firstNever = rows.findIndex((r) => r.rate < 0.005);
          const top = always === -1 ? rows.length : always, bottom = firstNever === -1 ? rows.length : firstNever;
          const n = likely.ownGames;
          const lines = rows.length && (top === rows.length || bottom === 0)
            ? [`Whatever it does: ${top === rows.length ? "every time" : "never"}`]
            : [
              top > 0 && (rows[top - 1].wins === n ? "Win out: every time" : `Win ${rows[top - 1].wins} or more of ${n}: every time`),
              ...rows.slice(top, bottom).map((r) => `Win ${r.wins} of ${n}: ${share(r.rate)}`),
              bottom < rows.length && bottom >= top && (rows[bottom].wins === 0 ? "Lose out: never" : `Win ${rows[bottom].wins} or fewer of ${n}: never`),
            ].filter(Boolean) as string[];
          return (
            <div className="panel" key={goal}>
              <h4>{title}</h4>
              {clinched ? <p>Already clinched.</p> : out ? <p className="muted">Eliminated.</p> : (
                <>
                  {sure.ownGames > 0 && mark.includes(sure.winOut) && <p><strong>Certain:</strong> win out and they have it.</p>}
                  {sure.loseOut === "e" && goal === "playoffs" && <p><strong>Certain:</strong> lose out and they&apos;re eliminated.</p>}
                  {n > 0 && <ul>{lines.map((l) => <li key={l}>{l}</li>)}</ul>}
                  {likely.help.length > 0 && (
                    <>
                      <p className="small muted">Help that matters most</p>
                      <ul>
                        {likely.help.map((h) => (
                          <li key={h.result.game.id}>{resultText(data, h.result, true)}: {Math.round(h.with * 100)}% with it, {Math.round(h.without * 100)}% without</li>
                        ))}
                      </ul>
                    </>
                  )}
                </>
              )}
            </div>
          );
        })}
      </div>
    </>
  );
}
