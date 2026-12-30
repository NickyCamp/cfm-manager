// The frame of the commissioner's redemption pages (/l/<slug>/admin/redemptions...), and what they say to anyone else.
import Link from "next/link";
import type { AdminRefusal } from "@/lib/redemptions/site";

export function AdminShell({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <main className="page league-page store-page">
      <div className="wrap">
        <h2>{title}</h2>
        {children}
      </div>
    </main>
  );
}

/** `path`: the page's own path under the league, for coming back after signing in. */
export function Refused({ slug, page, path }: { slug: string; page: AdminRefusal; path: string }) {
  if (page.state === "signin") return <p>Sign in to see this page. <Link href={`/login?next=/l/${slug}/${path}`}>Sign in</Link></p>;
  if (page.state === "forbidden") return <p className="muted">Only the league&apos;s commissioner can use this page.</p>;
  return <p className="muted">{page.error}</p>;
}
