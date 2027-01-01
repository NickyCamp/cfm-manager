import type { Metadata } from "next";
import { getLeagueData } from "@/lib/league/load";
import { NoData } from "@/components/league/bits";
import { FreeAgentsTable } from "@/components/league/FreeAgentsTable";
import type { TeamLite } from "@/components/league/PlayersTable";
import arch from "@/lib/league/archetypes.json";
import type { CalcArch } from "@/lib/league/archetypeCalc";
import { freeAgentBoard } from "@/lib/league/freeAgentBoard";
import { OFFSEASON_STAGE } from "@/lib/league/phase";

export const metadata: Metadata = { title: "Free Agents" };
type Props = { params: Promise<{ slug: string }>; searchParams: Promise<Record<string, string | undefined>> };

// The big board (Nick, 2026-12-31): every available free agent, Madden's ask, best archetype and the teams he fits. All year.
export default async function FreeAgentsPage({ params, searchParams }: Props) {
  const { slug } = await params;
  const sp = await searchParams;
  const d = await getLeagueData(slug);
  if (!d) return <NoData />;

  const teams: TeamLite[] = d.teams
    .map((t) => ({ id: t.id, abbr: t.abbr, city: t.city, name: t.name, primary: t.primary }))
    .sort((a, b) => `${a.city} ${a.name}`.localeCompare(`${b.city} ${b.name}`));

  const initial: Record<string, string> = {};
  for (const [k, v] of Object.entries(sp)) if (typeof v === "string") initial[k] = v;

  return (
    <main className="page league-page">
      <div className="wrap wide">
        <h2>Free Agents</h2>
        {d.season.stage === OFFSEASON_STAGE && (
          <p className="notice"><strong>It&apos;s free agency.</strong> The league is in the offseason and these players are still unsigned.</p>
        )}
        <p className="muted" style={{ maxWidth: "72ch" }}>
          Every available free agent, {d.season.year} {d.season.title}, with Madden&apos;s ask and the teams he&apos;d help. Click a column header to sort.
        </p>
        <FreeAgentsTable slug={slug} teams={teams} rows={freeAgentBoard(d, arch as unknown as CalcArch)} initial={initial} />
      </div>
    </main>
  );
}
