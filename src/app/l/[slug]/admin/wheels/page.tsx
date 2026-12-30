import type { Metadata } from "next";
import Link from "next/link";
import { WheelAdmin } from "@/components/league/redemptions/WheelAdmin";
import { loadAdminWheels } from "@/lib/redemptions/wheelSite";

export const metadata: Metadata = { title: "Wheels" };
export const dynamic = "force-dynamic";
type Props = { params: Promise<{ slug: string }> };

// The commissioner's wheels (Nick, 2026-12-29): rewards with their roll numbers, and who got what. Rules: src/lib/redemptions/wheelActions.ts.
export default async function AdminWheelsPage({ params }: Props) {
  const { slug } = await params;
  const page = await loadAdminWheels(slug);
  const shell = (body: React.ReactNode) => (
    <main className="page league-page store-page">
      <div className="wrap">
        <h2>Wheels</h2>
        {body}
      </div>
    </main>
  );
  if (page.state === "signin") return shell(<p>Sign in to see this page. <Link href={`/login?next=/l/${slug}/admin/wheels`}>Sign in</Link></p>);
  if (page.state === "forbidden") return shell(<p className="muted">Only the league&apos;s commissioner can use this page.</p>);
  if (page.state === "unavailable") return shell(<p className="muted">{page.error}</p>);
  return shell(
    <>
      <p className="muted" style={{ maxWidth: "70ch" }}>
        The wheel is spun outside the bot. List its rewards and their roll numbers here; it stays a draft until you post it. After a member rolls, run{" "}
        <code>/wheelassign</code> in Discord, then <code>/wheeldouble</code> or <code>/wheelbust</code> for a coin flip. Uses wait in the{" "}
        <Link href={`/l/${slug}/admin/redemptions`}>redemption queue</Link>.{" "}
        <Link href={`/l/${slug}/admin?tab=redemptions`}>Back to Admin</Link>
      </p>
      <WheelAdmin slug={slug} wheels={page.wheels} items={page.items} />
    </>,
  );
}
