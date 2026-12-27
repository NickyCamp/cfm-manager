import type { Team } from "@/lib/league/types";
import { onColor } from "@/lib/league/format";
import { logoVar, teamLogo } from "@/lib/league/logos";

/** A team's colored abbreviation, or its logo for signed-in visitors. Kept apart from bits.tsx so client code can use it. */
export function TeamBadge({ team, size = 28 }: { team: Pick<Team, "abbr" | "name" | "primary"> | undefined; size?: number }) {
  if (!team) return <span className="team-badge tbd" style={{ width: size, height: size }}>?</span>;
  return (
    <span className={`team-badge${teamLogo(team) ? " has-logo" : ""}`} style={{ background: team.primary, color: onColor(team.primary), width: size, height: size, fontSize: size * 0.36, ...logoVar(teamLogo(team)) }} aria-hidden>
      {team.abbr}
    </span>
  );
}
