import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { HeldGrants } from "@/components/league/redemptions/HeldGrants";
import { RedeemOptions } from "@/components/league/redemptions/RedeemOptions";
import { PHASE_TEXT, when } from "@/components/league/redemptions/text";
import { isExpired, type MemberEvent } from "@/lib/redemptions/holdings";
import { loadRedeemPage, type UseData } from "@/lib/redemptions/site";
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
      {page.useError && <div className="notice error" role="alert">Using items isn&apos;t available right now: {page.useError}</div>}
      {page.events.length === 0 && <p className="muted">Nothing to redeem right now.</p>}
      {page.events.map((e) => <Event key={e.event.id} slug={slug} e={e} storeOn={page.storeOn} use={page.use} />)}
      {page.myUses.length > 0 && (
        <section className="panel tbl-wrap" aria-labelledby="rd-mine">
          <h3 id="rd-mine" className="store-h">Your uses</h3>
          <table className="tbl">
            <thead><tr><th scope="col">Item</th><th scope="col">Status</th></tr></thead>
            <tbody>
              {page.myUses.map((u) => (
                <tr key={u.requestId}>
                  <td>
                    <strong>{u.item}</strong>
                    {u.players.map((p) => <div key={p} className="small">{p}</div>)}
                    {u.note && <div className="small">Note: {u.note}</div>}
                    <div className="muted small">{when(u.usedAt)}</div>
                  </td>
                  <td>{u.text}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>
      )}
      {store && <p className="muted small"><Link href={`/l/${slug}/store`}>Back to the store</Link></p>}
    </>,
  );
}

function Event({ slug, e, storeOn, use }: { slug: string; e: MemberEvent; /** The league has the store on: only then is there anything to say about limits and caps. */ storeOn: boolean; use: UseData | null }) {
  const { event, phase, mine } = e;
  return (
    <section className="panel" aria-labelledby={`rd-${event.id}`}>
      <h3 id={`rd-${event.id}`} className="rd-h">{event.title} <span className="chip-note">{PHASE_TEXT[phase]}</span></h3>
      <p className="muted small">
        {phase === "open" ? `Pick by ${when(event.closesAt)}. ` : phase === "upcoming" ? `Picking opens ${when(event.opensAt)}. ` : ""}
        {!event.useBy ? "Items don't expire. " : isExpired(event.useBy, new Date()) ? `Unused items expired ${when(event.useBy)}. ` : `Use your items by ${when(event.useBy)}. `}
        {!storeOn ? "" : event.countLimits ? "Items count toward your season's store limits. " : "Items don't count toward your season's store limits. "}
        {!storeOn ? "" : event.applyRatingCaps ? "Rating caps apply." : "Rating caps don't apply."}
      </p>
      {!mine ? <RedeemOptions slug={slug} eventId={event.id} title={event.title} options={event.options} open={phase === "open"} /> : (
        <>
          <p><strong>You picked {mine.option}</strong> <span className="muted small">on {when(mine.redeemedAt)}</span></p>
          <HeldGrants slug={slug} eventId={event.id} held={mine.held} use={use} counts={storeOn && event.countLimits} capped={storeOn && event.applyRatingCaps} />
        </>
      )}
    </section>
  );
}
