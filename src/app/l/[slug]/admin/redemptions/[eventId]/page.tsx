import type { Metadata } from "next";
import Link from "next/link";
import { AdminShell, Refused } from "@/components/league/redemptions/AdminShell";
import { EventStatus } from "@/components/league/redemptions/EventStatus";
import { loadAdminEvent } from "@/lib/redemptions/site";

export const metadata: Metadata = { title: "Redemption" };
export const dynamic = "force-dynamic";
type Props = { params: Promise<{ slug: string; eventId: string }>; searchParams: Promise<{ edit?: string }> };

// One event's status (draft or live). `?edit` opens its editor.
export default async function AdminRedemptionPage({ params, searchParams }: Props) {
  const [{ slug, eventId }, { edit }] = await Promise.all([params, searchParams]);
  const page = await loadAdminEvent(slug, eventId);
  const back = <p><Link href={`/l/${slug}/admin?tab=redemptions`}>Back to Redemptions</Link> · <Link href={`/l/${slug}/admin/redemptions`}>Redemption queue</Link></p>;
  return (
    <AdminShell title="Special redemption">
      {page.state === "ready" ? <>{back}<div className="admin-panel"><EventStatus key={page.row.event.id} slug={slug} row={page.row} items={page.items} startEditing={edit !== undefined} /></div></>
        : page.state === "missing" ? <>{back}<p className="muted">That event doesn&apos;t exist any more.</p></>
        : <Refused slug={slug} page={page} path={`admin/redemptions/${encodeURIComponent(eventId)}`} />}
    </AdminShell>
  );
}
