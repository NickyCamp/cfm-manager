import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { RedeemOptions } from "@/components/league/redemptions/RedeemOptions";
import { PHASE_TEXT, when } from "@/components/league/redemptions/text";
import type { MemberEvent } from "@/lib/redemptions/holdings";
import { loadRedeemPage } from "@/lib/redemptions/site";
import { storeEnabled } from "@/lib/store/site";

export const metadata: Metadata = { title: "Redeem" };
export const dynamic = "force-dynamic";
type Props = { params: Promise<{ slug: string }> };

// Holiday redemptions (Nick, 2026-12-21): a member picks one option of an open event (final) and sees what they hold from it. Drafts are
// never loaded here (events are surprises). The rules are in src/lib/redemptions.
export default async function RedeemPage({ params }: Props) {
  const { slug } = await params;
  const [page, store] = await Promise.all([loadRedeemPage(slug), storeEnabled(slug)]);

  const shell = (body: React.ReactNode) => (
    <main className="page league-page store-page">
      <div className="wrap">
        <h2>Redeem</h2>
        {body}
      </div>
    </main>
  );

  switch (page.state) {
    case "missing":
      notFound();
    case "signin":
      return shell(<p>Sign in to redeem. <Link href={`/login?next=/l/${slug}/redeem`}>Sign in</Link></p>);
    case "notMember":
      return shell(<p className="muted">Only members of this league can redeem.</p>);
    case "nolink":
      return shell(<p>Link your Discord account first: run <code>/connect</code> in the league&apos;s Discord server and follow the link.</p>);
    case "unavailable":
      return shell(<p className="muted">{page.error}</p>);
  }
  return shell(
    <>
      {page.events.length === 0 && <p className="muted">Nothing to redeem right now.</p>}
      {page.events.map((e) => <Event key={e.event.id} slug={slug} e={e} store={store} />)}
      {store && <p className="muted small"><Link href={`/l/${slug}/store`}>Back to the store</Link></p>}
    </>,
  );
}

function Event({ slug, e, store }: { slug: string; e: MemberEvent; /** The league has the store on: only then is there anything to say about its limits. */ store: boolean }) {
  const { event, phase, mine } = e;
  return (
    <section className="panel" aria-labelledby={`rd-${event.id}`}>
      <h3 id={`rd-${event.id}`} className="rd-h">{event.title} <span className="chip-note">{PHASE_TEXT[phase]}</span></h3>
      <p className="muted small">
        {phase === "open" ? `Pick by ${when(event.closesAt)}. ` : phase === "upcoming" ? `Picking opens ${when(event.opensAt)}. ` : ""}
        {event.useBy ? `Use your items by ${when(event.useBy)}. ` : "Items don't expire. "}
        {!store ? "" : event.countLimits ? "Items count toward your season's store limits. " : "Items don't count toward your season's store limits. "}
        {event.applyRatingCaps ? "Rating caps apply." : "Rating caps don't apply."}
      </p>
      {!mine ? <RedeemOptions slug={slug} eventId={event.id} title={event.title} options={event.options} open={phase === "open"} /> : (
        <>
          <p><strong>You picked {mine.option}</strong> <span className="muted small">on {when(mine.redeemedAt)}</span></p>
          <div className="tbl-wrap"><table className="tbl">
            <thead><tr><th scope="col">Item</th><th scope="col" className="num">Left</th><th scope="col">Use by</th></tr></thead>
            <tbody>
              {mine.held.map((h) => (
                <tr key={h.optionItemId}>
                  <td>{h.label}</td>
                  <td className="num">{h.left} of {h.granted}</td>
                  <td>{!h.useBy ? "No date" : h.expired ? <span className="muted">Expired {when(h.useBy)}</span> : when(h.useBy)}</td>
                </tr>
              ))}
            </tbody>
          </table></div>
          <p className="muted small store-note">Using these items on your players isn&apos;t switched on yet. They stay here until it is.</p>
        </>
      )}
    </section>
  );
}
