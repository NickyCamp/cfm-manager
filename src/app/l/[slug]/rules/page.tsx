import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { getLeagueRow } from "@/lib/league/load";
import { rulesTextBySlug, storeVisible } from "@/lib/league/rulesLoad";
import { rulesBlocks, sectionAnchor } from "@/lib/league/rulesText";

export const metadata: Metadata = { title: "Rules" };
export const dynamic = "force-dynamic"; // the commissioner's save shows straight away
type Props = { params: Promise<{ slug: string }> };

// The league's rules for members: the limits from Admin -> Rules in plain words, then the written sections (rulesText.ts).
export default async function RulesPage({ params }: Props) {
  const { slug } = await params;
  // read with the visitor's own access first: the rules below are read with the site's
  if (!(await getLeagueRow(slug))) notFound();
  const { sections, note } = await rulesTextBySlug(slug, { seesStore: await storeVisible(slug) });
  return (
    <main className="page league-page rules-page">
      <div className="wrap">
        <h2>Rules</h2>
        {note && <p className="muted">{note}</p>}
        {!sections.length && <p className="muted">This league has no rules written yet.</p>}
        {sections.length > 1 && (
          <nav className="week-chips rules-toc" aria-label="Sections">
            {sections.map((s, i) => <a key={s.title} href={`#${sectionAnchor(s.title, i)}`}>{s.title}</a>)}
          </nav>
        )}
        {sections.map((s, i) => (
          <section className="panel" id={sectionAnchor(s.title, i)} key={s.title}>
            <h3>{s.title}</h3>
            <div className="rules-text">
              {rulesBlocks(s).map((b, j) => (b.list
                ? <ul key={j}>{b.lines.map((l, k) => <li key={k}>{l}</li>)}</ul>
                : <p key={j}>{b.lines.join("\n")}</p>))}
            </div>
          </section>
        ))}
      </div>
    </main>
  );
}
