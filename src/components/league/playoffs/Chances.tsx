"use client";

// The scenario's odds (and, from the same simulated seasons, what a team needs): the unpicked games simulated in the
// browser, a slice at a time so tapping stays quick.

import { useEffect, useState } from "react";
import type { Picture } from "@/lib/league/playoffs";
import type { Picks, ScData } from "@/lib/league/scenario";
import { oddsText, simulation, sureFrom, type Odds, type Sim } from "@/lib/league/scenarioOdds";
import { TeamBadge } from "@/components/league/TeamBadge";
import { Needs } from "./Needs";

/** Runs the scenario's seasons, restarting when the picks change. failed: the section says so and nothing else breaks. */
function useSimulation(data: ScData, picks: Picks, priced: boolean) {
  const [state, setState] = useState<{ sim: Sim; done: number } | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (!priced) return; // without the model's chances the numbers would be coin flips
    let timer: ReturnType<typeof setTimeout>;
    const start = () => {
      setFailed(false);
      try {
        const sim = simulation(data, picks);
        const slice = () => {
          try {
            const until = performance.now() + 16;
            do sim.step(10); while (sim.done < sim.sims && performance.now() < until);
            setState({ sim, done: sim.done });
            if (sim.done < sim.sims) timer = setTimeout(slice, 0);
          } catch (e) { console.error("playoff odds", e); setFailed(true); }
        };
        slice();
      } catch (e) { console.error("playoff odds", e); setFailed(true); }
    };
    timer = setTimeout(start, 150); // a few quick taps run once
    return () => clearTimeout(timer);
  }, [data, picks, priced]);
  return { sim: state?.sim ?? null, done: state?.done ?? 0, failed };
}

/** priced: every unpicked game has the model's chance. Without it there are no odds; the exact needs still work. */
export function Chances({ data, picks, pic, priced }: { data: ScData; picks: Picks; pic: Picture; priced: boolean }) {
  const { sim, done, failed } = useSimulation(data, picks, priced);
  const unavailable = !priced || failed;
  const running = !sim || done < sim.sims;
  const odds = sim?.odds();
  return (
    <>
    <section aria-labelledby="pc-odds-h" id="pc-odds">
      <h3 className="po-h" id="pc-odds-h">Playoff odds</h3>
      {unavailable ? <p className="notice">Odds aren&apos;t available right now. The seeds and bracket above aren&apos;t affected.</p> : (
        <>
          <p className="muted small" aria-live="polite">
            {running ? `Simulating… ${sim ? Math.round((done / sim.sims) * 100) : 0}%`
              : sim.games.length ? `From ${sim.sims.toLocaleString("en-US")} simulations of the ${sim.games.length} ${sim.games.length === 1 ? "game" : "games"} you haven't picked, using the Markets model's chance for each.`
              : "Every game is picked, so there is nothing left to chance."}
          </p>
          {odds && (
            <div className="po-confs">
              {Object.entries(pic.conf).map(([cf, seeds]) => (
                <div className="panel tbl-wrap" key={cf}>
                  <table className="tbl pc-odds">
                    <caption>{cf}</caption>
                    <thead><tr><th>Team</th><th className="num">Playoffs</th><th className="num">Division</th><th className="num">#1 seed</th></tr></thead>
                    <tbody>
                      {[...seeds].sort((a, b) => {
                        const x = odds.get(a.c.id)!, y = odds.get(b.c.id)!;
                        return y.playoffs - x.playoffs || y.division - x.division || y.top - x.top || a.seed - b.seed;
                      }).map((s) => {
                        const o = odds.get(s.c.id)!;
                        const cell = (key: keyof Odds) => <td className="num">{oddsText(o[key], sim!.games.length ? sureFrom(s.mark, key) : o[key] ? "in" : "out")}</td>;
                        return (
                          <tr key={s.c.id}>
                            <td><span className="team-link"><TeamBadge team={s.c.team} size={20} /><span>{s.c.team.name}</span></span></td>
                            {cell("playoffs")}{cell("division")}{cell("top")}
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              ))}
            </div>
          )}
        </>
      )}
    </section>
    <Needs data={data} picks={picks} sim={running ? null : sim} noSim={unavailable} />
    </>
  );
}
