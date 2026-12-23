import type { Metadata } from "next";
import { getLeagueData } from "@/lib/league/load";
import { capSeason, committedByTeam } from "@/lib/league/derive";
import { isCapSet, leagueCap, projectedLeagueCap } from "@/lib/league/cap";
import { capFlags, capUnknown } from "@/lib/league/format";
import { projectPlayer } from "@/lib/league/projection";
import { NoData } from "@/components/league/bits";
import { ContractTool, type ToolPlayer, type ToolTeam } from "./ContractTool";

export const metadata: Metadata = { title: "Contract tool" };
type Props = { params: Promise<{ slug: string }>; searchParams: Promise<{ player?: string }> };

const YEARS_AHEAD = 12; // long enough for a 7-year deal plus void years starting a few seasons out

export default async function ContractsPage({ params, searchParams }: Props) {
  const { slug } = await params;
  const { player } = await searchParams;
  const d = await getLeagueData(slug);
  if (!d) return <NoData />;

  const year = capSeason(d);
  const baseCap = leagueCap(d.teams);
  const years = Array.from({ length: YEARS_AHEAD + 1 }, (_, i) => year + i);

  const proj = new Map(d.players.filter((p) => !p.gone).map((p) => [p.id, projectPlayer(p, year, baseCap)]));
  const players: ToolPlayer[] = d.players.filter((p) => !p.gone).map((p) => {
    const pr = proj.get(p.id)!;
    return {
      id: p.id, n: `${p.first} ${p.last}`, pos: p.pos, t: p.team, age: p.age, ovr: p.ovr, dev: p.dev, ps: p.ps,
      c: [p.contract.length, p.contract.yearsLeft, p.contract.salary, p.contract.bonus, p.contract.capHit],
      h: years.slice(0, Math.max(0, p.contract.yearsLeft)).map((y) => Math.round(pr.hits[y] || 0)),
      real: pr.source.startsWith("real"), scr: pr.source === "madden", rs: pr.source === "restructured", est: pr.estimated === true, yp: p.yearsPro,
      d: p.desired && p.desired.length > 0 && p.desired.salary + p.desired.bonus > 0 ? [p.desired.length, p.desired.salary, p.desired.bonus] : null,
    };
  });

  // Every team's committed cap by year from current contracts (practice squad left out).
  const committed = committedByTeam(d, years, proj);
  const teams: ToolTeam[] = [...d.teams].sort((a, b) => a.city.localeCompare(b.city)).map((t) => {
    const row = committed.get(t.id)!;
    return {
      id: t.id, abbr: t.abbr, name: `${t.city} ${t.name}`, primary: t.primary,
      committed: row, cap: years.map((y, i) => (i === 0 ? t.cap.room : capUnknown(t.cap) ? 0 : projectedLeagueCap(baseCap, year, y, d.knownCaps))),
      ...capFlags(t.cap),
    };
  });

  return (
    <main className="page league-page">
      <div className="wrap">
        <h2>Contract tool</h2>
        <p className="muted" style={{ maxWidth: "68ch" }}>Look up any player&apos;s deal year by year, build an offer, and see what it does to a team&apos;s cap.</p>
        <ContractTool slug={slug} year={year} years={years} leagueCaps={years.map((y) => projectedLeagueCap(baseCap, year, y, d.knownCaps))} capSet={years.map((y) => isCapSet(year, y, d.knownCaps))} players={players} teams={teams} initialPlayer={player ? Number(player) : null} askCal={d.askCal ?? null} />
      </div>
    </main>
  );
}
