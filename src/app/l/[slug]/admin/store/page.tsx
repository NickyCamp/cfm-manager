import type { Metadata } from "next";
import Link from "next/link";
import { AdminRefunds } from "@/components/league/refunds/AdminRefunds";
import { FormerUses } from "@/components/league/refunds/FormerUses";
import { QueueButtons } from "@/components/league/store/QueueButtons";
import { ResolveButton } from "@/components/league/store/ResolveButton";
import { UsePlayers } from "@/components/league/store/UsePlayers";
import { loadQueuePage } from "@/lib/store/queueSite";
import { isSiteKey } from "@/lib/store/catalogDoc/lookup";
import type { ReviewRow } from "@/lib/store/site";
import type { QueueView } from "@/lib/store/queueText";
import { verifyLine } from "@/lib/store/verify";

export const metadata: Metadata = { title: "Store queue" };
export const dynamic = "force-dynamic";
type Props = { params: Promise<{ slug: string }> };

const day = (iso: string) => new Date(iso).toLocaleDateString("en-US", { timeZone: "America/New_York", month: "short", day: "numeric" });
const when = (iso: string) => new Date(iso).toLocaleString("en-US", { timeZone: "America/New_York", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }) + " ET";

// The store's admin queue (Nick, 2026-12-16, store rebuild phase 5): uses made on the site or with /store wait here until an admin has applied
// them in Madden by hand (Applied) or cancels them (the item goes back to the member in UnbelievaBoat). The same list is posted in the
// admins' Discord channel with the same buttons. Rules: src/lib/store/queue.ts.
export default async function StoreQueuePage({ params }: Props) {
  const { slug } = await params;
  const page = await loadQueuePage(slug);
  const shell = (body: React.ReactNode) => (
    <main className="page league-page store-page">
      <div className="wrap">
        <h2>Store queue</h2>
        {body}
      </div>
    </main>
  );
  if (page.state === "off") return shell(<p className="muted">This league doesn&apos;t have the store turned on yet.</p>);
  if (page.state === "unread") return shell(<p className="notice error" role="alert">Couldn&apos;t load the store queue just now. Reload to try again.</p>);
  if (page.state === "signin") return shell(<p>Sign in to see this page. <Link href={`/login?next=/l/${slug}/admin/store`}>Sign in</Link></p>);
  if (page.state === "forbidden") return shell(<p className="muted">Only the league&apos;s admins can use the store queue.</p>);

  return shell(
    <>
      <p className="muted" style={{ maxWidth: "70ch" }}>
        Uses the members made in the store wait here. Do each one in Madden by hand, then tap Applied. Cancel gives the item back to the member.{" "}
        <Link href={`/l/${slug}/admin?tab=store`}>Back to Admin</Link> · <Link href={`/l/${slug}/store`}>Store</Link>
        {!page.channel && <> · The admins&apos; Discord channel isn&apos;t set up (run <code>/storetracker</code>), so uses aren&apos;t posted there.</>}
      </p>
      {page.problems.length > 0 && (
        <div className="notice error" role="alert">{page.problems.map((p) => <p key={p} style={{ margin: 0 }}>{p}</p>)}</div>
      )}

      <section className="panel tbl-wrap" aria-labelledby="sq-todo">
        <h3 id="sq-todo" className="store-h">To apply ({page.pending.length})</h3>
        {page.pending.length === 0 ? <p className="muted store-note">Nothing waiting.</p> : (
          <table className="tbl">
            <thead><tr><th>When</th><th>Member</th><th>Item and players</th><th>Request id</th><th aria-label="Handle" /></tr></thead>
            <tbody>
              {page.pending.map((u) => (
                <tr key={u.requestId}>
                  <td className="nw">{when(u.usedAt)}</td>
                  <td>{u.member}{u.team ? <div className="muted small">{u.team}</div> : null}</td>
                  <td><Details u={u} /></td>
                  <td><code>{u.requestId}</code></td>
                  <td><QueueButtons slug={slug} requestId={u.requestId} item={u.item} cancelReady={page.cancelReady} canCancel={u.cancellable} onSite={isSiteKey(u.itemKey)} /></td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        {!page.cancelReady && <p className="muted small store-note">Cancel is off until migration 0021 is run in Supabase. Applied works now.</p>}
      </section>

      <AdminRefunds slug={slug} kind="store" />
      <FormerUses slug={slug} kind="store" />

      <ReviewList slug={slug} rows={page.review} />

      <section className="panel tbl-wrap" aria-labelledby="sq-miss">
        <h3 id="sq-miss" className="store-h">Applied but not seen in Madden{page.notMatched ? ` (${page.notMatched.length})` : ""}</h3>
        {!page.notMatched ? <p className="notice error" role="alert">Couldn&apos;t load this list just now. Reload to try again.</p> : page.notMatched.length === 0 ? <p className="muted store-note">Nothing. After a use is applied, the next league syncs are compared with the player&apos;s ratings from before (OTA points, Steroid, Bulking Diet, dev upgrades); a use that never shows up lands here and in the admins&apos; Discord channel.</p> : (
          <table className="tbl">
            <thead><tr><th>Applied</th><th>Member</th><th>Item and players</th><th>What was seen</th></tr></thead>
            <tbody>
              {page.notMatched.map((u) => (
                <tr key={u.requestId}>
                  <td className="nw">{u.at ? when(u.at) : "–"}<div className="muted small">by {u.by ?? "?"}</div></td>
                  <td>{u.member}{u.team ? <div className="muted small">{u.team}</div> : null}</td>
                  <td><Details u={u} /></td>
                  <td>{u.verifyNote ?? "Not seen in the synced ratings."}<div className="muted small"><code>{u.requestId}</code></div></td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        <p className="muted small store-note">Check the use was applied to the right player and that the league has synced since. A player who was released can&apos;t be checked. Items that aren&apos;t in the synced data (names, throwing motion, amnesty) are never checked.</p>
      </section>

      <section className="panel tbl-wrap" aria-labelledby="sq-hist">
        <h3 id="sq-hist" className="store-h">Recent history</h3>
        {page.history.length === 0 ? <p className="muted store-note">Nothing handled yet.</p> : (
          <table className="tbl">
            <thead><tr><th>Handled</th><th>Member</th><th>Item and players</th><th>Outcome</th></tr></thead>
            <tbody>
              {page.history.map((u) => (
                <tr key={u.requestId}>
                  <td className="nw">{u.at ? when(u.at) : "–"}</td>
                  <td>{u.member}{u.team ? <div className="muted small">{u.team}</div> : null}</td>
                  <td><Details u={u} /></td>
                  <td>
                    {u.status === "applied" ? "Applied" : u.status === "refunded" ? "Refunded" : u.byHand ? "Cancelled (an admin settled it by hand)" : u.reason ? `Cancelled: ${u.reason}` : "Cancelled"}
                    <div className="muted small">by {u.by ?? "?"}</div>
                    {u.status === "applied" && verifyLine(u.verify, day) && <div className="small">{verifyLine(u.verify, day)}</div>}
                    {u.status === "applied" && u.verifyNote && <div className="muted small">{u.verifyNote}</div>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>
    </>,
  );
}

/** The item, each player and exactly what to do for him. */
function Details({ u }: { u: QueueView }) {
  return (
    <>
      <strong>{u.item}</strong>
      <UsePlayers players={u.players} />
      {u.note && <p className="small" style={{ margin: "4px 0 0" }}>Note: {u.note}</p>}
    </>
  );
}

/** Purchases, uses, refunds and cancels whose outcome an admin has to check in UnbelievaBoat (it used to be on the Store page). */
function ReviewList({ slug, rows }: { slug: string; rows: ReviewRow[] | null }) {
  return (
    <section className="panel tbl-wrap" aria-labelledby="st-review">
      <h3 id="st-review" className="store-h">Needs an admin</h3>
      {rows == null ? <p className="muted store-note">Couldn&apos;t load the list of requests that need an admin. Reload to try again.</p>
        : rows.length === 0 ? <p className="muted store-note">Nothing waiting. Anything that goes wrong halfway, or is still in progress, shows up here with its request id.</p> : (
          <table className="tbl">
            <thead><tr><th>When</th><th>Member</th><th>What</th><th>Request id</th><th>Note</th><th aria-label="Resolve" /></tr></thead>
            <tbody>
              {rows.map((r) => (
                <tr key={`${r.kind}-${r.requestId}`}>
                  <td className="nw">{when(r.at)}</td>
                  <td>{r.who}</td>
                  <td>{r.kind === "use" ? "Use" : r.kind === "refund" ? "Refund" : "Buy"}: {r.item}</td>
                  <td><code>{r.requestId}</code></td>
                  <td>{r.note}</td>
                  <td>
                    {r.own ? <span className="muted small">Your own request: another admin resolves it</span>
                      : r.inProgress ? <span className="muted small">In progress: check back in a few minutes</span>
                        : <ResolveButton slug={slug} kind={r.kind} requestId={r.requestId} onSite={r.onSite} />}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      <p className="muted small store-note">Check the member&apos;s UnbelievaBoat balance and inventory, fix them by hand, then tap Mark resolved. Until you do, that member can&apos;t buy or use anything. Mark resolved only clears the flag. A use whose note says &quot;cancel&quot; is a cancel that wasn&apos;t confirmed: check whether the item is back in the member&apos;s inventory (give it back by hand if not), then Mark resolved; the use stays cancelled. Any other use that is marked and resolved goes on To apply (and into the Discord channel). A purchase or use still &quot;in progress&quot; two minutes after it was made was cut off (a cancel gets eleven minutes). A refund&apos;s note says whether the item was taken from the member and whether the Tickets were given back (its request id is the one the member was given). Check UnbelievaBoat, fix whichever is missing, then choose Refund finished (item gone, Tickets given) or Not refunded (the member still has the item and no Tickets; it becomes refundable again). Items your league added are held on this site, not in UnbelievaBoat: only their Tickets are there to check. A flagged purchase is either kept (Mark resolved: the Tickets were taken and the member has the item) or removed (it never happened: no Tickets were taken, or you gave them back, and the member didn&apos;t get the item). A removed purchase no longer counts in any limit or total.</p>
    </section>
  );
}
