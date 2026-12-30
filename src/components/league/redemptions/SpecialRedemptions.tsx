"use client";
// The Special redemptions section of the admin panel's Redemptions tab: a line per event. Drafts have Edit, Delete and Post here; a live
// event opens its own page. Another redemption type gets its own section beside this one.
import Link from "next/link";
import { useRouter } from "next/navigation";
import type { SummaryEvent } from "@/lib/redemptions/site";
import { DeleteDraft, PostButton } from "./EventActions";
import { PHASE_TEXT } from "./text";

export function SpecialRedemptions({ slug, data }: { slug: string; data: { events: SummaryEvent[] } | { error: string } }) {
  const router = useRouter();
  const base = `/l/${slug}/admin/redemptions`;
  const events = "error" in data ? [] : data.events;
  const drafts = events.filter((e) => !e.live), live = events.filter((e) => e.live);
  return (
    <section className="panel mk-setup" aria-labelledby="rd-special">
      <h3 id="rd-special">Special redemptions</h3>
      <p className="muted small">Free item bundles members choose from, one pick per event. A new event is a hidden draft until you post it.</p>
      {"error" in data ? <p className="muted">{data.error}</p> : (
        <>
          <div className="admin-row"><Link className="btn btn-primary" href={`${base}/new`}>New redemption</Link></div>
          {events.length === 0 && <p className="muted">No events yet.</p>}
          {drafts.length > 0 && (
            <>
              <h4 className="rd-h4">Drafts</h4>
              <ul className="rd-list">
                {drafts.map((e) => (
                  <li key={e.id} className="rd-line">
                    <Link className="rd-title" href={`${base}/${e.id}`}>{e.title}</Link>
                    <div className="rd-tools">
                      <Link className="btn btn-quiet store-btn" href={`${base}/${e.id}?edit`} aria-label={`Edit ${e.title}`}>Edit</Link>
                      {e.deletable && <DeleteDraft slug={slug} eventId={e.id} title={e.title} onDeleted={() => router.refresh()} />}
                      <PostButton slug={slug} eventId={e.id} title={e.title} />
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
                {live.map((e) => (
                  <li key={e.id}>
                    <Link className="rd-line rd-open" href={`${base}/${e.id}`}>
                      <span className="rd-title">{e.title}</span>
                      <span className="rd-meta"><span className={`status${e.phase === "open" ? " synced" : ""}`}>{PHASE_TEXT[e.phase]}</span> <span className="num">{e.picked} redeemed</span> <span aria-hidden="true">›</span></span>
                    </Link>
                  </li>
                ))}
              </ul>
            </>
          )}
        </>
      )}
    </section>
  );
}
