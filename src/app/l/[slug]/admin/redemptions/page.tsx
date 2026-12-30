import type { Metadata } from "next";
import Link from "next/link";
import { AdminRefunds } from "@/components/league/refunds/AdminRefunds";
import { FormerUses } from "@/components/league/refunds/FormerUses";
import { AdminShell, Refused } from "@/components/league/redemptions/AdminShell";
import { GrantQueue } from "@/components/league/redemptions/GrantQueue";
import { loadAdminRedemptions } from "@/lib/redemptions/site";

export const metadata: Metadata = { title: "Redemption queue" };
export const dynamic = "force-dynamic";
type Props = { params: Promise<{ slug: string }> };

// The redemption queue: redeemed items' uses to apply in Madden, and refunds. Events are made on the admin panel's Redemptions tab.
export default async function AdminRedemptionsPage({ params }: Props) {
  const { slug } = await params;
  const page = await loadAdminRedemptions(slug);
  if (page.state !== "ready") return <AdminShell title="Redemption queue"><Refused slug={slug} page={page} path="admin/redemptions" /></AdminShell>;
  return (
    <AdminShell title="Redemption queue">
      <p className="muted" style={{ maxWidth: "70ch" }}>
        When a member uses a redeemed item it waits here under To apply.{" "}
        <Link href={`/l/${slug}/admin?tab=redemptions`}>Redemption events</Link> ·{" "}
        <Link href={`/l/${slug}/admin?tab=redemption-items`}>Redemption items</Link>
      </p>
      <GrantQueue slug={slug} queue={page.queue} />
      <AdminRefunds slug={slug} kind="grant" />
      <FormerUses slug={slug} kind="grant" />
    </AdminShell>
  );
}
