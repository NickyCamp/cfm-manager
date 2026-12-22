import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { RulesView } from "@/components/league/RulesView";
import { getLeagueRow } from "@/lib/league/load";
import { rulesPageBySlug, storeVisible } from "@/lib/league/rulesLoad";
import { rulesView } from "@/lib/league/rulesView";

export const metadata: Metadata = { title: "Rules" };
export const dynamic = "force-dynamic"; // the commissioner's save shows straight away
type Props = { params: Promise<{ slug: string }> };

// The league's rules for members: the limits from Admin -> Rules and the written sections, grouped (rulesView.ts).
export default async function RulesPage({ params }: Props) {
  const { slug } = await params;
  // read with the visitor's own access first: the rules below are read with the site's
  if (!(await getLeagueRow(slug))) notFound();
  const view = rulesView(await rulesPageBySlug(slug, { seesStore: await storeVisible(slug) }));
  return (
    <main className="page league-page rules-page">
      <div className="wrap">
        <h2>Rules</h2>
        {view.note && <p className="muted">{view.note}</p>}
        <RulesView view={view} />
      </div>
    </main>
  );
}
