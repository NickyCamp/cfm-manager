import type { Metadata } from "next";
import Link from "next/link";
import { AdminShell, Refused } from "@/components/league/redemptions/AdminShell";
import { WheelAdmin } from "@/components/league/redemptions/WheelAdmin";
import { loadAdminWheels } from "@/lib/redemptions/wheelSite";

export const metadata: Metadata = { title: "Wheels" };
export const dynamic = "force-dynamic";
type Props = { params: Promise<{ slug: string }>; searchParams: Promise<{ new?: string; edit?: string }> };

// The commissioner's wheels (Nick, 2026-12-29): rewards with their roll numbers, and who got what. Rules: src/lib/redemptions/wheelActions.ts.
// `?new` opens a new wheel's form, `?edit=<id>` one wheel's (the Redemptions tab's buttons).
export default async function AdminWheelsPage({ params, searchParams }: Props) {
  const [{ slug }, query] = await Promise.all([params, searchParams]);
  const page = await loadAdminWheels(slug);
  if (page.state !== "ready") return <AdminShell title="Wheels"><Refused slug={slug} page={page} path="admin/wheels" /></AdminShell>;
  return (
    <AdminShell title="Wheels">
      <p><Link href={`/l/${slug}/admin?tab=redemptions`}>Back to Redemptions</Link> · <Link href={`/l/${slug}/admin/redemptions`}>Redemption queue</Link></p>
      <p className="muted" style={{ maxWidth: "70ch" }}>
        The wheel is spun outside the bot. List its rewards and their roll numbers here; it stays a draft until you post it. After a member rolls, run{" "}
        <code>/wheelassign</code> in Discord, then <code>/wheeldouble</code> or <code>/wheelbust</code> for a coin flip. Uses wait in the redemption queue.
      </p>
      <WheelAdmin slug={slug} wheels={page.wheels} items={page.items} open={query.new !== undefined ? "new" : query.edit ?? null} />
    </AdminShell>
  );
}
