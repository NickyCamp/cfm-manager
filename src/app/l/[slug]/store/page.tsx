import type { Metadata } from "next";
import Link from "next/link";
import { StoreClient } from "@/components/league/store/StoreClient";
import { loadStorePage, UB_AUTHORIZE_URL } from "@/lib/store/site";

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
    </>,
  );
}
