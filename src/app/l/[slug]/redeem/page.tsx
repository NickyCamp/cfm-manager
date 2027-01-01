import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { HeldGrants } from "@/components/league/redemptions/HeldGrants";
import { RedeemOptions } from "@/components/league/redemptions/RedeemOptions";
import { PHASE_TEXT, when } from "@/components/league/redemptions/text";
import { advanceWords, closeTime, isExpired, type MemberEvent } from "@/lib/redemptions/holdings";
import { wheelUseByText } from "@/lib/redemptions/wheel";
import { loadRedeemPage, type UseData } from "@/lib/redemptions/site";
import type { Catalog } from "@/lib/store/catalogDoc/types";
import { storeEnabled } from "@/lib/store/site";

export const metadata: Metadata = { title: "Redeem" };
export const dynamic = "force-dynamic";
type Props = { params: Promise<{ slug: string }> };

// Special redemptions (Nick, 2026-12-21): a member picks one option of an open event (final) and sees what they hold from it. Drafts are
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
      {page.events.map((e) => <Event key={e.event.id} slug={slug} viewer={page.viewer} e={e} catalog={page.catalog} use={page.use} />)}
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

function Event({ slug, viewer, e, catalog, use }: { slug: string; viewer: string; e: MemberEvent; catalog: Catalog; use: UseData | null }) {
  const { event, phase, mine } = e;
  const wheel = event.kind === "wheel";
  const close = closeTime(event), advance = advanceWords(event);
  return (
    <section className="panel" aria-labelledby={`rd-${event.id}`}>
      <h3 id={`rd-${event.id}`} className="rd-h">{event.title} <span className="chip-note">{wheel ? "Wheel" : PHASE_TEXT[phase]}</span></h3>
      <p className="muted small">
        {phase === "open" && close ? `Pick by ${when(close)}. ` : phase === "upcoming" ? `Picking opens ${when(event.opensAt)}. ` : ""}
        {!event.useBy ? (wheel ? `${wheelUseByText(event.useByWeek!)}. ` : advance ? `Picking closes and unused items expire at ${advance}. ` : "Items don't expire. ") : isExpired(event.useBy, new Date()) ? `Unused items expired ${when(event.useBy)}. ` : `Use your items by ${when(event.useBy)}. `}
        {event.storeCaps ? "OTAs from this wheel follow the store's rating caps." : ""}
      </p>
      {!mine ? <RedeemOptions slug={slug} eventId={event.id} title={event.title} options={event.options} catalog={catalog} open={phase === "open"} /> : (
        <>
          <p><strong>{wheel ? `Your wheel reward: ${mine.option}${mine.flip === "doubled" ? " (doubled)" : mine.flip === "busted" ? " (wiped by the coin flip)" : ""}` : `You picked ${mine.option}`}</strong> <span className="muted small">on {when(mine.redeemedAt)}</span></p>
          <HeldGrants slug={slug} viewer={viewer} eventId={event.id} held={mine.held} use={use} superBowl={Boolean(event.useBySuperBowl)} deadlineWeek={wheel ? undefined : event.useByWeek} wheelWeek={wheel ? event.useByWeek : undefined} storeCaps={event.storeCaps} useBySeason={event.useBySeason} />
        </>
      )}
    </section>
  );
}
