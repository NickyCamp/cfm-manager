"use client";
import Link from "next/link";
import { usePathname } from "next/navigation";

// A player, team or game that isn't in this league (yet, or any more). The league header stays above.
export default function LeagueNotFound() {
  const path = usePathname() || "";
  const base = path.split("/").slice(0, 3).join("/"); // /l/<slug>
  const what = path.includes("/players/") ? "player" : path.includes("/teams/") ? "team" : path.includes("/games/") ? "game" : "page";
  const where: Record<string, [string, string]> = {
    player: ["players", "Search players"],
    team: ["teams", "All teams"],
    game: ["scores", "All scores"],
    page: ["", "League home"],
  };
  const [seg, label] = where[what];
  return (
    <main className="page league-page">
      <div className="wrap narrow state-page">
        <div className="panel">
          <h2>{what === "page" ? "Page not found" : `That ${what} isn't in this league`}</h2>
          <p>
            {what === "player"
              ? "He may have retired or been cut and never re-signed, or the link is from another league. Rosters update after every sync."
              : what === "game"
                ? "Games show up once EA has them, after the league advances to that week."
                : "The link may be from another league or missing a letter."}
          </p>
          <div className="state-actions">
            <Link className="btn btn-primary" href={seg ? `${base}/${seg}` : base}>{label}</Link>
            {seg && <Link className="btn btn-quiet" href={base}>League home</Link>}
          </div>
        </div>
      </div>
    </main>
  );
}
