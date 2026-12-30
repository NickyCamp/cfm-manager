import type { Metadata } from "next";
import Link from "next/link";
import { AdminShell, Refused } from "@/components/league/redemptions/AdminShell";
import { NewEvent } from "@/components/league/redemptions/NewEvent";
import { loadAdminEventForm } from "@/lib/redemptions/site";

export const metadata: Metadata = { title: "New redemption" };
export const dynamic = "force-dynamic";
type Props = { params: Promise<{ slug: string }> };

export default async function NewRedemptionPage({ params }: Props) {
  const { slug } = await params;
  const page = await loadAdminEventForm(slug);
  return (
    <AdminShell title="New special redemption">
      {page.state !== "ready" ? <Refused slug={slug} page={page} path="admin/redemptions/new" /> : (
        <>
          <p><Link href={`/l/${slug}/admin?tab=redemptions`}>Back to Redemptions</Link></p>
          <div className="admin-panel">
            <section className="panel"><NewEvent slug={slug} items={page.items} /></section>
          </div>
        </>
      )}
    </AdminShell>
  );
}
