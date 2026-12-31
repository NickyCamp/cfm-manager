"use client";
// The Wheels section of the admin panel's Redemptions tab, laid out as the Special one: drafts have Edit, Delete and Post here; a posted
// wheel opens at its place on the Wheels page, which has its rewards and who got what. A passed wheel has no Post: it stays closed.
import Link from "next/link";
import { useRouter } from "next/navigation";
import type { SummaryWheel } from "@/lib/redemptions/wheelSite";
import { DeleteDraft, PostButton } from "./EventActions";

export function WheelRedemptions({ slug, wheels }: { slug: string; wheels: SummaryWheel[] | "error" }) {
  const router = useRouter();
  const base = `/l/${slug}/admin/wheels`;
  if (wheels === "error") {
    return (
      <section className="panel mk-setup" aria-labelledby="rd-wheels">
        <h3 id="rd-wheels">Wheels</h3>
        <p className="store-bad" role="alert">Couldn&apos;t read the wheels. Reload the page to try again.</p>
      </section>
    );
  }
  const drafts = wheels.filter((w) => !w.live), live = wheels.filter((w) => w.live);
  return (
    <section className="panel mk-setup" aria-labelledby="rd-wheels">
      <h3 id="rd-wheels">Wheels</h3>
      <p className="muted small">You spin the wheel outside the bot, then give each member their reward with /wheelassign. A new wheel is a hidden draft until you post it.</p>
      <div className="admin-row"><Link className="btn btn-primary" href={`${base}?new`}>New wheel</Link></div>
      {wheels.length === 0 && <p className="muted">No wheels yet.</p>}
      {drafts.length > 0 && (
        <>
          <h4 className="rd-h4">Drafts</h4>
          <ul className="rd-list">
            {drafts.map((w) => (
              <li key={w.id} className="rd-line">
                <Link className="rd-title" href={`${base}#wh-${w.id}`}>{w.title}</Link>
                <div className="rd-tools">
                  {w.storeCaps && <span className="status">Store caps</span>}
                  {w.closed && <span className="status">Closed</span>}
                  <Link className="btn btn-quiet store-btn" href={`${base}?edit=${w.id}#wh-${w.id}`} aria-label={`Edit ${w.title}`}>Edit</Link>
                  {w.deletable && <DeleteDraft slug={slug} eventId={w.id} title={w.title} onDeleted={() => router.refresh()} />}
                  {!w.closed && <PostButton slug={slug} eventId={w.id} title={w.title} wheel />}
                </div>
              </li>
            ))}
          </ul>
        </>
      )}
      {live.length > 0 && (
        <>
          <h4 className="rd-h4">Live</h4>
          <ul className="rd-list">
            {live.map((w) => (
              <li key={w.id}>
                <Link className="rd-line rd-open" href={`${base}#wh-${w.id}`}>
                  <span className="rd-title">{w.title}</span>
                  <span className="rd-meta"><span className={`status${w.closed ? "" : " synced"}`}>{w.closed ? "Closed" : "Open"}</span> <span className="num">Week {w.week} · {w.given} given{w.storeCaps ? " · Store caps" : ""}</span> <span aria-hidden="true">›</span></span>
                </Link>
              </li>
            ))}
          </ul>
        </>
      )}
    </section>
  );
}
