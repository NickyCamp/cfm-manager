// The player page's Changes tab: every rating, trait, ability, overall, development and position change,
// newest league week first, each labelled with the sync that detected it (playerChanges.ts builds the timeline).
import type { ReactNode } from "react";
import Link from "next/link";
import { DEV_LABEL } from "@/lib/league/types";
import { RATING_LABEL } from "@/lib/league/ratings";
import { pickYear, playerYears, syncTime, traitLabel, traitOnOff, weeksInYear, yearSummary, type TimelineItem, type TimelineWeek } from "@/lib/league/playerChanges";
import { DevName } from "@/components/league/DevIcon";
import { TierPill } from "@/components/league/AbilityInfo";

const sign = (n: number) => `${n > 0 ? "+" : "\u2212"}${Math.abs(n)}`;
const TIER_RANK: Record<string, number> = { bronze: 1, silver: 2, gold: 3, "x-factor": 4, single: 4 };
const rank = (t: string | null) => TIER_RANK[(t || "").toLowerCase()] || 0;
const dir = (d: number) => (d > 0 ? "pos" : d < 0 ? "neg" : "");
const devName = (d: number) => DEV_LABEL[Math.max(0, Math.min(3, d || 0))];
const tier = (t: string | null) => (t ? <TierPill tier={t} /> : <span className="muted">?</span>);

/** What one line says: its words, the from → to, and the signed move. */
function line(it: TimelineItem): { label: string; cls: string; values: ReactNode; delta?: string } {
  switch (it.type) {
    case "rating": {
      const d = it.to - it.from;
      return { label: RATING_LABEL[it.k] || it.k, cls: dir(d), values: `${it.from} \u2192 ${it.to}`, delta: sign(d) };
    }
    case "trait": {
      const d = it.to - it.from, name = traitLabel(it.k);
      if (traitOnOff(it)) return { label: `Trait ${it.to ? "gained" : "lost"}: ${name}`, cls: dir(d), values: `${it.from ? "On" : "Off"} \u2192 ${it.to ? "On" : "Off"}` };
      return { label: `Trait changed: ${name}`, cls: dir(d), values: `${it.from} \u2192 ${it.to}`, delta: sign(d) };
    }
    case "ability":
      if (it.from == null) return { label: `Gained ability: ${it.title}`, cls: "pos", values: tier(it.to) };
      if (it.to == null) return { label: `Lost ability: ${it.title}`, cls: "neg", values: tier(it.from) };
      return {
        label: `Ability tier: ${it.title}`, cls: rank(it.from) && rank(it.to) ? dir(rank(it.to) - rank(it.from)) : "",
        values: <>{tier(it.from)} {"\u2192"} {tier(it.to)}</>,
      };
    case "ovr": {
      const d = it.to - it.from;
      return { label: "Overall", cls: dir(d), values: `${it.from} \u2192 ${it.to}`, delta: sign(d) };
    }
    case "dev":
      return {
        label: it.to > it.from ? `Gained ${devName(it.to)} development` : `Dropped to ${devName(it.to)} development`, cls: dir(it.to - it.from),
        values: <><DevName dev={it.from} /> {"\u2192"} <DevName dev={it.to} /></>,
      };
    case "position":
      return { label: "Position change", cls: "", values: `${it.from} \u2192 ${it.to}` };
  }
}

export function PlayerChanges({ weeks: all, base, pick }: { weeks: TimelineWeek[]; base: string; pick?: string }) {
  const years = playerYears(all), year = pickYear(years, pick);
  const weeks = year == null ? [] : weeksInYear(all, year);
  const summary = yearSummary(weeks);
  return (
    <>
      {all.length === 0 && (
        <p className="muted">
          No changes recorded yet. Rating, trait and ability detail is kept from when this tab launched (Dec 2026); nothing earlier was saved.
          Overall, development and position changes come from the league&apos;s transaction log, which goes back further.
        </p>
      )}
      {years.length > 0 && (
        <nav className="week-chips" aria-label="League year">
          {years.map((y) => (
            <Link key={y} href={`${base}?tab=changes&season=${y}`} scroll={false} aria-current={y === year ? "page" : undefined}>{y}</Link>
          ))}
        </nav>
      )}
      {year != null && (
        <div className="panel tbl-wrap">
          <table className="tbl">
            <caption>{year} summary <span className="muted small">where each stood at the start of the year and at the end</span></caption>
            {summary.length > 0 ? (
              <>
                <thead><tr><th>Change</th><th className="num">Start &rarr; end</th><th className="num">Net</th></tr></thead>
                <tbody>
                  {summary.map((it, i) => {
                    const l = line(it);
                    return (
                      <tr key={i}>
                        <td className={l.cls}>{l.label}</td>
                        <td className="num">{l.values}</td>
                        <td className={`num ${l.cls}`}>{l.delta ?? ""}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </>
            ) : (
              <tbody><tr><td className="muted">Nothing ended the year different from how it started.</td></tr></tbody>
            )}
          </table>
        </div>
      )}
      {weeks.map((w) => (
        <div className="panel tbl-wrap" key={w.key}>
          <table className="tbl">
            <caption>{w.wk.year} {w.wk.title}</caption>
            <thead><tr><th>Sync</th><th>Change</th><th className="num">Was &rarr; now</th><th className="num">Move</th></tr></thead>
            <tbody>
              {w.groups.map((g, gi) => g.items.map((it, i) => {
                const l = line(it);
                return (
                  <tr key={`${gi}:${i}`} className={i === 0 && gi > 0 ? "gap-above" : undefined}>
                    <td className="nw muted small">{i === 0 ? (g.at ? syncTime(g.at) : "time not recorded") : ""}</td>
                    <td className={l.cls}>{l.label}</td>
                    <td className="num">{l.values}</td>
                    <td className={`num ${l.cls}`}>{l.delta ?? ""}</td>
                  </tr>
                );
              }))}
            </tbody>
          </table>
        </div>
      ))}
      {weeks.length > 0 && (
        <p className="hint">
          Each change is stamped with the sync that detected it. Overall, development and position changes come from the league&apos;s
          transaction log, which goes back further, and are logged once per league week, from the first value that week to the latest. Rating,
          trait and ability detail is kept only from when this tab launched (Dec 2026), so earlier years show just those.
        </p>
      )}
    </>
  );
}
