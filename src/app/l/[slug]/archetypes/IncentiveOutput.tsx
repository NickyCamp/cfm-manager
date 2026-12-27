"use client";
// The fastest path with "EML Incentives" ticked (Nick, 2026-12-27): the goal reached with incentive purchases alone.
// Its own file so it, and the planner, are only loaded once an EML league's member ticks the box.
import { useMemo } from "react";
import { archetypeScores, bestOf, type CalcArch, type PathInput, type PathTarget } from "@/lib/league/archetypeCalc";
import { incentivePath } from "@/lib/league/incentivePath";
import { RATING_SHORT } from "@/lib/league/ratings";

const points = (n: number) => `${n} incentive point${n === 1 ? "" : "s"}`;

export default function IncentiveOutput({ target, arch, pos, dev, ratings, offset, slots, abilities, labels, has, ovr, edited, onApply }: Omit<PathInput, "arch"> & {
  target: PathTarget; arch: CalcArch; ovr: number;
  /** The ratings, position or dev trait are no longer his own. */
  edited: boolean;
  onApply: (r: number[]) => void;
}) {
  const res = useMemo(() => {
    try {
      return incentivePath(target, { arch, pos, dev, ratings, offset, slots, abilities, labels, has });
    } catch (e) {
      console.error("EML incentive planner", e);
      return null;
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [JSON.stringify(target), arch, pos, dev, ratings, offset, slots, abilities, labels, has]);
  if (!res) return <p className="ac-path-msg">The incentive planner ran into a problem with this goal. The rest of the calculator still works.</p>;

  const tier = target.kind === "ability" ? target.tier : null;
  const heldAt = has === "Single" ? "X-Factor" : has;
  const after = res.ok ? archetypeScores(arch, pos, res.ratings) : null;
  const afterOvr = after ? Math.max(0, Math.min(99, Math.round(bestOf(after)[1]) + offset)) : ovr;
  const gain = afterOvr - ovr;

  return (
    <>
      {res.estimated && <p className="muted small">{tier} requirements are estimated from league data.</p>}
      {!res.ok ? <p className="ac-path-msg">Can&apos;t get there: {res.reason}.</p>
        : res.already === "held" ? <p className="ac-path-msg">He already has it at {heldAt}.</p>
        : res.already ? <p className="ac-path-msg">{!res.estimated || !has ? "Already there."
          : edited ? "He meets the estimated numbers." : `He meets the estimated numbers but has it at ${has}, so the real ones are likely higher.`}</p>
        : <div className="ac-path-out">
          <div className="ac-path-sum">
            <strong>{points(res.cost)}</strong>
            <span className="muted small">{afterOvr} OVR after ({gain > 0 ? "+" : gain < 0 ? "−" : "±"}{Math.abs(gain)}){res.via ? `, overall through ${res.via}` : ""}</span>
            <button type="button" className="btn ac-btn-sm" onClick={() => onApply(res.ratings)}>Apply to ratings</button>
          </div>
          <ul className="ac-path-buys">
            {res.purchases.map((p) => (
              <li key={p.row}>
                <div className="ac-path-buy"><strong>{p.label} × {p.count}</strong><span className="muted">{points(p.cost)}</span></div>
                <div className="ac-path-moves small">
                  {p.changes.map((c, i) => <span key={c.key} title={labels[c.key]}>{RATING_SHORT[c.key] || c.key} {c.from} → {c.to}{i < p.changes.length - 1 ? "," : ""}</span>)}
                </div>
              </li>
            ))}
          </ul>
          <ul className="ac-path-notes muted small">{res.notes.map((n) => <li key={n}>{n}</li>)}</ul>
        </div>}
    </>
  );
}
