import type { Metadata } from "next";
import Link from "next/link";
import { AdminRefunds } from "@/components/league/refunds/AdminRefunds";
import { FormerUses } from "@/components/league/refunds/FormerUses";
import { AdminEvents } from "@/components/league/redemptions/AdminEvents";
import { GrantQueue } from "@/components/league/redemptions/GrantQueue";
import { loadAdminRedemptions } from "@/lib/redemptions/site";

export const metadata: Metadata = { title: "Redemptions" };
export const dynamic = "force-dynamic";
type Props = { params: Promise<{ slug: string }> };

// The commissioner's holiday redemptions (Nick, 2026-12-21): events, their options and who redeemed. Rules: src/lib/redemptions/actions.ts.
export default async function AdminRedemptionsPage({ params }: Props) {
  const { slug } = await params;
  const page = await loadAdminRedemptions(slug);
  const shell = (body: React.ReactNode) => (
    <main className="page league-page store-page">
      <div className="wrap">
        <h2>Redemptions</h2>
        {body}
      </div>
    </main>
  );
  if (page.state === "signin") return shell(<p>Sign in to see this page. <Link href={`/login?next=/l/${slug}/admin/redemptions`}>Sign in</Link></p>);
  if (page.state === "forbidden") return shell(<p className="muted">Only the league&apos;s commissioner can use this page.</p>);
  if (page.state === "unavailable") return shell(<p className="muted">{page.error}</p>);
  return shell(
    <>
      <p className="muted" style={{ maxWidth: "70ch" }}>
        Make an event with one or more options. It stays a hidden draft until you post it. Each member then picks one option on the{" "}
        <Link href={`/l/${slug}/redeem`}>Redeem page</Link>, and it&apos;s final unless you cancel it here. When a member uses an item it waits under To apply.{" "}
        What can be granted, and each item&apos;s limits, are set under{" "}
        <Link href={`/l/${slug}/admin?tab=redemption-items`}>Redemption items</Link>.{" "}
        <Link href={`/l/${slug}/admin?tab=redemptions`}>Back to Admin</Link>
      </p>
      <GrantQueue slug={slug} queue={page.queue} />
      <AdminRefunds slug={slug} kind="grant" />
      <FormerUses slug={slug} kind="grant" />
      <AdminEvents slug={slug} events={page.events} items={page.items} />
    </>,
  );
}
