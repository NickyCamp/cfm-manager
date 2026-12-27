// One conference's seeds, drawn the same for the real picture (the server page) and a calculator scenario (the browser).

import Link from "next/link";
import { confRecord, divRecord, recText, tieNote, type Club, type Seed } from "@/lib/league/playoffs";
import { TeamBadge } from "@/components/league/TeamBadge";

export const MARK_TITLE: Record<string, string> = { "*": "Clinched the #1 seed", z: "Clinched the division", x: "Clinched a playoff spot", e: "Eliminated" };
export const MARK_LEGEND = "* clinched the #1 seed · z clinched the division · x clinched a playoff spot · e eliminated.";

export function PoTeam({ slug, c, mark }: { slug: string; c: Club; mark?: string }) {
  return (
    <Link className="team-link" href={`/l/${slug}/teams/${c.team.abbr.toLowerCase()}`}>
      <TeamBadge team={c.team} size={22} /><span>{c.name}</span>
      {mark && <span className="po-mark" title={MARK_TITLE[mark]}>{mark}</span>}
    </Link>
  );
}

export function SeedTable({ slug, conf, seeds }: { slug: string; conf: string; seeds: Seed[] }) {
  const seventh = seeds[6]?.c;
  return (
    <section className="panel tbl-wrap">
      <table className="tbl">
        <caption>{conf}</caption>
        <thead><tr><th className="num">#</th><th>Team</th><th className="num">W-L</th><th className="num hide-sm">Div</th><th className="num hide-sm">Conf</th><th className="num">GB</th></tr></thead>
        <tbody>
          {seeds.map((s, i) => {
            const c = s.c;
            const why = i < 7 ? `${s.how}${i === 0 ? " · first-round bye" : ""}` : "";
            const note = [why, tieNote(s)].filter(Boolean).join(" · ");
            const gb = i < 7 || !seventh ? null : (seventh.w - c.w + (c.l - seventh.l)) / 2;
            return [
              i === 7 && <tr key="hunt" className="po-sep"><td colSpan={6}>In the hunt</td></tr>,
              <tr key={c.id} className={i >= 7 ? (s.mark === "e" ? "po-out" : "po-hunt") : undefined}>
                <td className="num strong">{i < 7 ? s.seed : ""}</td>
                <td><PoTeam slug={slug} c={c} mark={s.mark} />{note && <div className="po-note">{note}</div>}</td>
                <td className="num strong">{recText(c.w, c.l, c.t)}</td>
                <td className="num muted hide-sm">{divRecord(c)}</td>
                <td className="num muted hide-sm">{confRecord(c)}</td>
                <td className="num muted">{gb == null ? "" : gb === 0 ? "—" : gb}</td>
              </tr>,
            ];
          })}
        </tbody>
      </table>
    </section>
  );
}
