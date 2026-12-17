import type { Metadata } from "next";
import Link from "next/link";
import { ResolveButton } from "@/components/league/store/ResolveButton";
import { StoreClient } from "@/components/league/store/StoreClient";
import { loadStorePage, UB_AUTHORIZE_URL, type ReviewRow } from "@/lib/store/site";

export const metadata: Metadata = { title: "Store" };
export const dynamic = "force-dynamic";
type Props = { params: Promise<{ slug: string }> };

// The league store (Nick, 2026-12-16, store rebuild phase 2): buy items with Tickets and use them on your team's players.
// Tickets and inventories stay in UnbelievaBoat (src/lib/store/ub.ts); the rules are in src/lib/store (rules.ts, eligibility.ts, limits.ts).
export default async function StorePage({ params }: Props) {
  const { slug } = await params;
  const page = await loadStorePage(slug);

  const shell = (body: React.ReactNode) => (
    <main className="page league-page store-page">
      <div className="wrap">
        <h2>Store</h2>
        {body}
      </div>
    </main>
  );

  switch (page.state) {
    case "off":
      return shell(<p className="muted">This league doesn&apos;t have the store turned on yet. It needs Tickets (<Link href={`/l/${slug}/markets/setup`}>Markets setup</Link>) and the store tracker (<code>/storetracker</code> in Discord).</p>);
    case "signin":
      return shell(<p>Sign in to see your Tickets and buy items. <Link href={`/login?next=/l/${slug}/store`}>Sign in</Link></p>);
    case "notMember":
      return shell(<p className="muted">Only members of this league can use the store.</p>);
    case "nolink":
      return shell(<p>Link your Discord account first: run <code>/connect</code> in the league&apos;s Discord server and follow the link. Your Tickets and items live in UnbelievaBoat under that account.</p>);
  }
  return shell(
    <>
      <p className="muted" style={{ maxWidth: "70ch" }}>
        Buy items with your Tickets and use them on players on your team. Tickets and items stay in UnbelievaBoat, so its own store and <code>/item use</code> keep working next to this page. An item you use here waits for an admin to apply it in Madden.
      </p>
      <StoreClient slug={slug} view={page.view} authorizeUrl={UB_AUTHORIZE_URL} />
      {page.review !== undefined && <ReviewList slug={slug} rows={page.review} />}
    </>,
  );
}

const when = (iso: string) => new Date(iso).toLocaleString("en-US", { timeZone: "America/New_York", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }) + " ET";

/** League admins only: purchases and uses whose outcome an admin has to check in UnbelievaBoat. "Mark resolved" clears one (until the admin queue, a later phase). */
function ReviewList({ slug, rows }: { slug: string; rows: ReviewRow[] | null }) {
  return (
    <section className="panel tbl-wrap" aria-labelledby="st-review">
      <h3 id="st-review" className="store-h">Needs an admin</h3>
      {rows == null ? <p className="muted store-note">Couldn&apos;t read the list. The store needs migration 0019 (the needs_review columns) to show it.</p>
        : rows.length === 0 ? <p className="muted store-note">Nothing waiting. Anything that goes wrong halfway, or is still in progress, shows up here with its request id.</p> : (
          <table className="tbl">
            <thead><tr><th>When</th><th>Member</th><th>What</th><th>Request id</th><th>Note</th><th aria-label="Resolve" /></tr></thead>
            <tbody>
              {rows.map((r) => (
                <tr key={`${r.kind}-${r.requestId}`}>
                  <td className="nw">{when(r.at)}</td>
                  <td>{r.who}</td>
                  <td>{r.kind === "use" ? "Use" : r.kind === "refund" ? "Refund" : "Buy"}: {r.item}</td>
                  <td><code>{r.requestId}</code></td>
                  <td>{r.note}</td>
                  <td>
                    {r.own ? <span className="muted small">Your own request: another admin resolves it</span>
                      : r.inProgress ? <span className="muted small">In progress: check back in a couple of minutes</span>
                        : <ResolveButton slug={slug} kind={r.kind} requestId={r.requestId} />}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      <p className="muted small store-note">Check the member&apos;s UnbelievaBoat balance and inventory, fix them by hand, then tap Mark resolved. Until you do, that member can&apos;t buy or use anything. Mark resolved only clears the flag. A use that didn&apos;t happen still counts as pending until the admin queue can cancel it. A purchase or use still &quot;in progress&quot; two minutes after it was made was cut off. A refund&apos;s note says whether the item was taken from the member and whether the Tickets were given back (its request id is the one the member was given). Check UnbelievaBoat, fix whichever is missing, then choose Refund finished (item gone, Tickets given) or Not refunded (the member still has the item and no Tickets; it becomes refundable again).</p>
    </section>
  );
}
