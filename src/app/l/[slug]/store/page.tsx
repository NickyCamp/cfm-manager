import type { Metadata } from "next";
import Link from "next/link";
import { StoreClient } from "@/components/league/store/StoreClient";
import { loadStorePage, UB_AUTHORIZE_URL, type MyUse } from "@/lib/store/site";
import { redeemLink } from "@/lib/redemptions/site";

export const metadata: Metadata = { title: "Store" };
export const dynamic = "force-dynamic";
type Props = { params: Promise<{ slug: string }> };

// The league store (Nick, 2026-12-16, store rebuild phase 2): buy items with Tickets and use them on your team's players.
// Tickets and inventories stay in UnbelievaBoat (src/lib/store/ub.ts); the rules are in src/lib/store (rules.ts, eligibility.ts, limits.ts).
export default async function StorePage({ params }: Props) {
  const { slug } = await params;
  const [page, redeem] = await Promise.all([loadStorePage(slug), redeemLink(slug)]);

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
        Buy items with your Tickets and use them on players on your team. Tickets and items stay in UnbelievaBoat, so its own store and <code>/item use</code> keep working next to this page. An item you use here waits for an admin to apply it in Madden.{page.view.rules.items.some((i) => i.holding === "site") ? " Items your league added are held on this site, not in UnbelievaBoat." : ""}
      </p>
      {redeem && (
        <p className="notice">
          {redeem === "open" ? "A holiday redemption is open. " : "Holiday redemption items. "}
          <Link href={`/l/${slug}/redeem`}>{redeem === "open" ? "Pick yours" : "See what you hold"}</Link>
        </p>
      )}
      <StoreClient slug={slug} view={page.view} viewer={page.viewer} authorizeUrl={UB_AUTHORIZE_URL} />
      <MyUses uses={page.view.myUses} />
      {page.review !== undefined && <AdminLink slug={slug} review={page.review} />}
    </>,
  );
}

const when = (iso: string) => new Date(iso).toLocaleString("en-US", { timeZone: "America/New_York", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }) + " ET";

/** The member's own recent uses and where each stands (an admin applies them in Madden by hand, or cancels them and the item comes back). */
function MyUses({ uses }: { uses: MyUse[] }) {
  return (
    <section className="panel tbl-wrap" aria-labelledby="st-uses">
      <h3 id="st-uses" className="store-h">Your uses</h3>
      {uses.length === 0 ? <p className="muted store-note">Nothing yet. An item you use here shows up with where it stands.</p> : (
        <table className="tbl">
          <thead><tr><th>When</th><th>Item</th><th>Players</th><th>Status</th></tr></thead>
          <tbody>
            {uses.map((u) => (
              <tr key={u.requestId}>
                <td className="nw">{when(u.usedAt)}</td>
                <td>{u.item}</td>
                <td>{u.players.join(", ")}</td>
                <td>{u.text}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </section>
  );
}

/** League admins only: the queue and the "Needs an admin" list moved to their own page. */
function AdminLink({ slug, review }: { slug: string; review: { length: number } | null }) {
  return (
    <p className="muted store-note">
      Admins: <Link href={`/l/${slug}/admin/store`}>Store queue</Link> (uses to apply in Madden){review == null ? " · Couldn't load the requests that need an admin" : review.length > 0 ? ` · ${review.length} request${review.length === 1 ? "" : "s"} need an admin` : ""}.
    </p>
  );
}
